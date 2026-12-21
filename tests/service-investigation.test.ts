import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replayService } from "../evaluation/service-replay.ts";
import { compareServiceIncidents } from "../evaluation/service-shadow.ts";
import { evaluateShadowTrials } from "../evaluation/services.ts";
import { Lab } from "../fixtures/lab.ts";
import { ModelRequestFailure, scripted } from "../src/domain.ts";
import { ServiceMonitor, monitorIntervalMs, pollMonitoredServices } from "../src/monitor.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { Runtime } from "../src/runtime.ts";
import { parseServiceDecision, validateServiceConclusion } from "../src/service-investigation.ts";
import type { ServiceContext } from "../src/service-investigation.ts";
import { Store } from "../src/store.ts";

test("the shadow scorecard distinguishes a correct cause from valid citations", async () => {
  let calls = 0;
  const { scorecard, results } = await evaluateShadowTrials({
    async decide({ observations }) {
      assert.deepEqual(observations.map(row => row.signal), ["unknown", "http_error"]);
      const cited = ++calls === 1 ? observations : observations.slice(0, 1);
      return { decision: { kind: "conclude_service", cause: "inconclusive", evidence: cited.map(row => row.id) } };
    }
  }, 2, "stale_container_state");
  assert.deepEqual(scorecard, [{
    scenario: "stale_container_state", expected: "inconclusive", trials: 2,
    deterministic: { correct: 2, valid_evidence: 2, correct_with_valid_evidence: 2 },
    shadow: { correct: 2, valid_evidence: 1, correct_with_valid_evidence: 1 },
    agreements: 1
  }]);
  assert.ok(results.every(row => row.side_effects === 0));
});

test("the dependency shadow trial replays typed dependency evidence and validates the citation", async () => {
  const { scorecard, results } = await evaluateShadowTrials({
    async decide(context) {
      assert.deepEqual(context.dependencies, [{
        id: "dependency-1", resourceId: "resource-1", finding: "overlapping_failure", affectedResources: ["peer-1"]
      }]);
      return { decision: { kind: "conclude_service", cause: "dependency_overlap", evidence: ["dependency-1"] } };
    }
  }, 1, "dependency_overlap");
  assert.equal(scorecard[0].shadow.correct_with_valid_evidence, 1);
  assert.equal(scorecard[0].agreements, 1);
  assert.equal(results[0].side_effects, 0);
});

test("the shadow trial exposes typed log observations and validates a log diagnosis", async () => {
  const { scorecard, results } = await evaluateShadowTrials({
    async decide(context) {
      const log = context.observations.find(row => row.tool === "container_logs");
      assert.deepEqual(log && { signal: log.signal, errorLines: log.errorLines, signatures: log.signatures },
        { signal: "errors", errorLines: 2, signatures: { connection_refused: 1, timeout: 1 } });
      return { decision: { kind: "conclude_service", cause: "container_log_errors", evidence: [log!.id] } };
    }
  }, 1, "container_log_errors");
  assert.equal(scorecard[0].shadow.correct_with_valid_evidence, 1);
  assert.equal(results[0].side_effects, 0);
});

test("service replay gives Pi only typed observations and checks its citations", async () => {
  const store = new Store(":memory:");
  const snapshot = store.snapshot();
  store.close();
  snapshot.incidents.push({ id: "incident", resource_id: "service" });
  snapshot.resources.push({ id: "service", name: "Service" });
  snapshot.audit_events.push({ incident_id: "incident", type: "service_diagnosed", title: "Recorded read-only service hypotheses" });
  snapshot.hypotheses.push({ incident_id: "incident", status: "supported", claim: "Service container was stopped during the failed check" });
  snapshot.evidence.push(
    { incident_id: "incident", source: "monitored_http", result: { endpoint: "http://internal.example/", http_status: 502 } },
    { incident_id: "incident", source: "container_state", result: { selector: { name: "internal" }, state_at_http_check: "stopped" } }
  );
  const result = await replayService(snapshot, "incident", {
    async decide(context) {
      assert.deepEqual(context, { monitoredHttpStatus: 502, available: ["container_state"],
        observations: [{ id: "observation-1", tool: "container_state", signal: "stopped" }] });
      return { decision: { kind: "conclude_service", cause: "container_stopped", evidence: ["observation-1"] } };
    }
  });
  assert.equal(result.agreement, true);
  const unsupported = await replayService(snapshot, "incident", {
    async decide() {
      return { decision: { kind: "conclude_service", cause: "container_stopped", evidence: ["other-incident"] } };
    }
  });
  assert.equal(unsupported.evidence_valid, false);
  assert.equal(unsupported.pi_cause, null);
});

test("shadow comparisons resume a transient failure and skip completed or out-of-scope incidents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cyberbaca-shadow-"));
  const database = join(dir, "shadow.sqlite");
  const store = new Store(":memory:");
  const snapshot = store.snapshot();
  store.close();
  for (const id of ["one", "two"]) {
    snapshot.incidents.push({ id, resource_id: id === "one" ? "allowed-service" : "other-service" });
    snapshot.audit_events.push({ incident_id: id, type: "service_diagnosed", title: "Recorded read-only service hypotheses",
      details: { cause: "container_stopped" } });
    snapshot.evidence.push({ incident_id: id, source: "monitored_http", result: { http_status: 502 } },
      { incident_id: id, source: "container_state", result: { state_at_http_check: "stopped" } });
  }
  let now = Date.now();
  let calls = 0;
  const run = () => compareServiceIncidents(snapshot, new Set(["allowed-service"]), database, {
    async decide() {
      if (++calls === 1) throw new ModelRequestFailure("Temporary model error", true);
      return { decision: { kind: "conclude_service", cause: "container_stopped", evidence: ["observation-1"] } };
    }
  }, () => now);
  try {
    const [first] = await run();
    assert.equal(first.status, "pending");
    assert.equal(first.incident_id, "one");
    assert.deepEqual(await run(), []);
    now += 120_000;
    const [second] = await run();
    assert.equal(second.status, "complete");
    assert.equal(second.attempt, 2);
    assert.ok("agreement" in second && second.agreement);
    assert.deepEqual(await run(), []);
    assert.equal(calls, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("service conclusions require present evidence and stale state stays inconclusive", () => {
  const available = ["container_state", "upstream_http"] as const;
  const context: ServiceContext = {
    monitoredHttpStatus: 502,
    available: [...available],
    observations: [
      { id: "state-1", tool: "container_state", signal: "unknown" },
      { id: "upstream-1", tool: "upstream_http", signal: "http_error", httpStatus: 503 }
    ]
  };
  assert.equal(parseServiceDecision({ kind: "restart", tool: "container_state" }), null);
  assert.equal(parseServiceDecision({ kind: "check_service", tool: "upstream_http", url: "http://other.invalid" }), null);
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "container_stopped", evidence: ["state-1"] }, context), false);
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "inconclusive", evidence: ["state-1"] }, context), false);
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "inconclusive", evidence: ["another-incident"] }, context), false);
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "inconclusive", evidence: ["state-1", "upstream-1"] }, context), true);
  context.observations[0] = { id: "state-1", tool: "container_state", signal: "running" };
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "running_upstream_failed", evidence: ["upstream-1"] }, context), false);
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "running_upstream_failed", evidence: ["state-1", "upstream-1"] }, context), true);
});

test("Pi investigates a declared common dependency, rejects unrelated citations, and revises the finding after recovery", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  t.after(() => { store.close(); lab.close(); });
  const targets = parseMonitorConfig(JSON.stringify({ services: ["app-one", "app-two", "gateway"].map(id => ({
    id, name: id, probe: { url: "http://local.test/" + id }, ...(id === "gateway" ? {} : { dependsOn: ["gateway"] })
  })) }));
  let now = Date.now();
  let gatewayStatus = 200;
  const clock = () => now;
  t.mock.method(globalThis, "fetch", async (url: URL) => new Response(null, {
    status: url.pathname === "/gateway" ? gatewayStatus : 503
  }));
  async function poll(times: number) {
    for (let count = 0; count < times; count++) {
      now += monitorIntervalMs;
      await pollMonitoredServices(store, targets, clock);
    }
  }
  const oldEvidence = new Set<string>();
  const rejected = new Set<string>();
  const runtime = new Runtime(store, lab, scripted, {
    clock, readMonitorTargets: async () => targets,
    serviceReasoner: { async decide(context) {
      const [dependency] = context.dependencies ?? [];
      assert.equal(dependency.resourceId, "gateway");
      assert.equal(context.available.length, 0);
      if (dependency.finding === "overlapping_failure") {
        assert.equal(dependency.affectedResources?.length, 1);
        if (!rejected.has(dependency.id)) {
          rejected.add(dependency.id);
          return { decision: { kind: "conclude_service", cause: "dependency_overlap", evidence: [...oldEvidence].slice(0, 1) } };
        }
        return { decision: { kind: "conclude_service", cause: "dependency_overlap", evidence: [dependency.id] } };
      }
      oldEvidence.add(dependency.id);
      return { decision: { kind: "conclude_service", cause: "inconclusive", evidence: [dependency.id] } };
    } }
  });
  async function drain() { for (let i = 0; i < 10 && await runtime.tick(); i++) { /* Run due investigation steps. */ } }
  await poll(3);
  await drain();
  const conclusions = () => store.snapshot().audit_events.filter(row => row.type === "service_diagnosed");
  assert.deepEqual(conclusions().map(row => row.details.cause), ["inconclusive", "inconclusive"]);
  gatewayStatus = 503;
  await poll(3);
  await drain();
  let records = store.snapshot();
  const gateway = records.incidents.find(row => row.resource_id === "gateway")!;
  const overlap = conclusions().filter(row => row.details.cause === "dependency_overlap");
  assert.equal(overlap.length, 2);
  assert.equal(records.audit_events.filter(row => row.type === "service_decision_rejected").length, 2);
  for (const conclusion of overlap) {
    const cited = records.evidence.find(row => row.id === conclusion.details.evidence[0])!;
    assert.equal(cited.incident_id, conclusion.incident_id);
    assert.equal(cited.result.related_incident_id, gateway.id);
    assert.equal(cited.result.finding, "overlapping_failure");
    assert.equal(cited.result.peer_checks.length, 1);
    assert.notEqual(cited.result.peer_checks[0].incident_id, conclusion.incident_id);
  }
  gatewayStatus = 200;
  await poll(3);
  await drain();
  records = store.snapshot();
  assert.deepEqual(conclusions().slice(-2).map(row => row.details.cause), ["inconclusive", "inconclusive"]);
  assert.ok(records.incidents.filter(row => row.resource_id !== "gateway").every(row => row.state === "INVESTIGATING"));
  assert.equal(records.action_attempts.length, 0);
});

test("a dependency change during a model request invalidates the earlier overlap decision", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  t.after(() => { store.close(); lab.close(); });
  const targets = parseMonitorConfig(JSON.stringify({ services: [
    { id: "app", name: "App", probe: { url: "http://local.test/app" }, dependsOn: ["gateway"] },
    { id: "gateway", name: "Gateway", probe: { url: "http://local.test/gateway" } }
  ] }));
  let now = Date.now();
  let gatewayStatus = 503;
  const clock = () => now;
  t.mock.method(globalThis, "fetch", async (url: URL) => new Response(null, {
    status: url.pathname === "/gateway" ? gatewayStatus : 503
  }));
  async function poll() { now += monitorIntervalMs; await pollMonitoredServices(store, targets, clock); }
  for (let i = 0; i < 3; i++) await poll();
  const runtime = new Runtime(store, lab, scripted, {
    clock, readMonitorTargets: async () => targets,
    serviceReasoner: { async decide(context) {
      const [dependency] = context.dependencies ?? [];
      if (dependency.finding === "overlapping_failure") {
        gatewayStatus = 200;
        await poll();
        return { decision: { kind: "conclude_service", cause: "dependency_overlap", evidence: [dependency.id] } };
      }
      assert.equal(dependency.finding, "healthy");
      return { decision: { kind: "conclude_service", cause: "inconclusive", evidence: [dependency.id] } };
    } }
  });
  assert.equal(await runtime.tick(), true);
  assert.equal(await runtime.tick(), true);
  assert.equal(await runtime.tick(), false);
  const diagnoses = store.snapshot().audit_events.filter(row => row.type === "service_diagnosed");
  assert.deepEqual(diagnoses.map(row => row.details.cause), ["inconclusive"]);
});

test("the model investigates only selected service resources", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  const targets = parseMonitorConfig(JSON.stringify({ services: ["svc-selected", "svc-other"].map(id => ({
    id, name: id, probe: { url: "http://127.0.0.1:7777/proxy" },
    upstream: { url: "http://127.0.0.1:7777/direct" }
  })) }));
  let time = Date.now();
  const clock = () => time;
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    new Response(null, { status: url.pathname === "/direct" ? 200 : 502 }));
  try {
    for (let sample = 0; sample < 3; sample++) {
      for (const target of targets) await new ServiceMonitor(store, target, clock).poll();
      time += monitorIntervalMs;
    }
    const runtime = new Runtime(store, lab, scripted, {
      clock, readMonitorTargets: async () => targets, modelServiceIds: new Set(["svc-selected"]),
      serviceReasoner: {
        async decide({ observations }) {
          if (!observations.length) return { decision: { kind: "check_service", tool: "upstream_http" } };
          return { decision: { kind: "conclude_service", cause: "upstream_healthy", evidence: [observations[0].id] } };
        }
      }
    });
    for (let step = 0; step < 3; step++) assert.equal(await runtime.tick(), true);
    assert.equal(await runtime.tick(), false);
    const records = store.snapshot();
    const selected = records.incidents.find(row => row.resource_id === "svc-selected")?.id;
    const other = records.incidents.find(row => row.resource_id === "svc-other")?.id;
    const decisions = records.audit_events.filter(row => row.type === "service_model_decision");
    assert.deepEqual(decisions.map(row => row.incident_id), [selected, selected]);
    assert.ok(records.audit_events.some(row => row.incident_id === other &&
      row.title === "Recorded read-only service hypotheses"));
    assert.equal(records.action_attempts.length, 0);
  } finally { store.close(); lab.close(); }
});

test("a replacement worker resumes model-directed diagnosis from saved tool evidence", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-service-resume-"));
  const file = join(directory, "state.sqlite");
  let store = new Store(file);
  const lab = new Lab();
  const proxy = "http://127.0.0.1:7777/proxy";
  const direct = "http://127.0.0.1:7777/direct";
  const targets = parseMonitorConfig(JSON.stringify({ services: [{
    id: "svc-resume-test", name: "Resume test", probe: { url: proxy }, upstream: { url: direct }
  }] }));
  let time = Date.now();
  let probeCount = 0;
  let decisions = 0;
  const clock = () => time;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.href === direct) probeCount++;
    return new Response(null, { status: url.href === direct ? 200 : 502 });
  });
  const options = { clock, readMonitorTargets: async () => targets };
  try {
    const monitor = new ServiceMonitor(store, targets[0], clock);
    for (let n = 0; n < 3; n++) { await monitor.poll(); time += monitorIntervalMs; }
    const first = new Runtime(store, lab, scripted, {
      ...options, serviceReasoner: {
        async decide(context) {
          assert.deepEqual(context.observations, []);
          return { decision: { kind: "check_service", tool: "upstream_http" } };
        }
      }
    });
    assert.equal(await first.tick(), true);
    assert.equal(store.snapshot().jobs[0].status, "queued");
    assert.equal(probeCount, 1);
    store.close();
    store = new Store(file);
    const replacement = new Runtime(store, lab, scripted, {
      ...options, serviceReasoner: {
        async decide(context) {
          assert.equal(context.observations.length, 1);
          const observation = context.observations[0];
          assert.equal(observation.signal, "healthy");
          const evidence = decisions++ ? [observation.id] : ["invented-evidence"];
          return { decision: { kind: "conclude_service", cause: "upstream_healthy", evidence } };
        }
      }
    });

    assert.equal(await replacement.tick(), true);
    assert.equal(store.snapshot().hypotheses.length, 0);
    assert.equal(await replacement.tick(), true);
    assert.equal(await replacement.tick(), false);
    const records = store.snapshot();
    assert.equal(probeCount, 1);
    assert.equal(records.tool_calls.length, 1);
    assert.equal(records.hypotheses[0].status, "supported");
    const upstream = records.evidence.find(row => row.source === "upstream_http")!;
    assert.equal(upstream.tool_call_id, records.tool_calls[0].id);
    assert.ok(records.hypothesis_evidence.some(row => row.evidence_id === upstream.id && row.type === "supports"));
    assert.ok(records.audit_events.some(row => row.type === "service_decision_rejected"));
    assert.ok(!JSON.stringify(records).includes("invented-evidence"));
    assert.equal(records.action_attempts.length, 0);
  } finally { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("service fallback survives worker replacement and reuses the saved diagnostic", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-service-fallback-"));
  const path = join(directory, "state.sqlite");
  let store = new Store(path);
  const lab = new Lab();
  const targets = parseMonitorConfig(JSON.stringify({ services: [{
    id: "svc-fallback-test", name: "Fallback test", probe: { url: "http://127.0.0.1:7777/proxy" },
    upstream: { url: "http://127.0.0.1:7777/direct" }
  }] }));
  let time = Date.now();
  let probes = 0;
  const clock = () => time;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.pathname !== "/direct") return new Response(null, { status: 502 });
    probes++;
    return new Response(null, { status: 200 });
  });
  const options = { clock, readMonitorTargets: async () => targets };
  try {
    const monitor = new ServiceMonitor(store, targets[0], clock);
    for (let n = 0; n < 3; n++) { await monitor.poll(); time += monitorIntervalMs; }
    const first = new Runtime(store, lab, scripted, {
      ...options, serviceReasoner: {
        async decide({ observations }) {
          if (!observations.length) return { decision: { kind: "check_service", tool: "upstream_http" } };
          throw new ModelRequestFailure("Provider unavailable", false);
        }
      }
    });
    assert.equal(await first.tick(), true);
    assert.equal(await first.tick(), true);
    const saved = store.snapshot().evidence.find(row => row.source === "upstream_http")?.id;
    store.close();
    store = new Store(path);
    const replacement = new Runtime(store, lab, scripted, {
      ...options, serviceReasoner: { async decide() { assert.fail("A fallback must not call the model again"); } }
    });
    assert.equal(await replacement.tick(), true);
    assert.equal(await replacement.tick(), false);
    const records = store.snapshot();
    assert.equal(probes, 1);
    assert.equal(records.jobs[0].status, "done");
    assert.equal(records.incidents[0].state, "INVESTIGATING");
    assert.equal(records.action_attempts.length, 0);
    assert.equal(records.audit_events.filter(row => row.type === "service_model_fallback").length, 1);
    const diagnosis = records.audit_events.find(row => row.type === "service_diagnosed");
    assert.equal(diagnosis?.title, "Recorded read-only service hypotheses after model fallback");
    assert.deepEqual(diagnosis?.details, { cause: "upstream_healthy", evidence: [saved] });
  } finally { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); }
});
