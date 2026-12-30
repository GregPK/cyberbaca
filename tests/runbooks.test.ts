import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import { pollMonitoredServices, monitorIntervalMs } from "../src/monitor.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { Runtime } from "../src/runtime.ts";
import { discoverExistingRunbooks, proposeRunbook, reviewFixSuggestion, reviewRunbook, validateRunbook } from "../src/runbooks.ts";
import { Store } from "../src/store.ts";
import { acknowledgeIncident, confirmOperatorFix, recordOperatorFix } from "../src/operator-response.ts";

test("related incidents retain conflicting fixes and suggest review only after two matching confirmations", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  t.after(() => { store.close(); lab.close(); });
  const targets = parseMonitorConfig(JSON.stringify({ services: [{
    id: "svc-route", name: "Route", probe: { url: "http://local.test/health" }, upstream: { url: "http://local.test/direct" }
  }] }));
  let now = Date.now();
  let status = 503;
  const clock = () => now;
  t.mock.method(globalThis, "fetch", async (url: URL) => new Response(null, { status: url.pathname === "/direct" ? 200 : status }));
  const worker = new Runtime(store, lab, scripted, { clock, readMonitorTargets: async () => targets });
  const dashboard = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
  function summary() {
    return runInNewContext(dashboard + `\nconst index = buildIndex(normalize(snapshot));
      investigationSummary(index, index.tables.incidents.at(-1))`, { snapshot: store.snapshot() });
  }
  async function poll(result: number) {
    status = result;
    for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, targets, clock); }
    while (await worker.tick()) { /* Drain the investigation. */ }
  }
  async function episode(change: string, reason: string) {
    await poll(503);
    const incident = String(store.snapshot().incidents.at(-1)!.id);
    acknowledgeIncident(store, incident, "alex", now);
    const note = recordOperatorFix(store, incident, "alex", change, reason, now);
    assert.throws(() => confirmOperatorFix(store, incident, note.fix_id, "alex", now), /resolved/);
    await poll(200);
    assert.throws(() => confirmOperatorFix(store, incident, note.fix_id, "sam", now), /your recorded fix/);
    return { incident, note };
  }
  const first = await episode("Restored the original route", "The proxy pointed to an old endpoint");
  confirmOperatorFix(store, first.incident, first.note.fix_id, "alex", now);
  const second = await episode("Cleared the proxy cache", "The cache retained an error response");
  assert.throws(() => confirmOperatorFix(store, second.incident, first.note.fix_id, "alex", now), /your recorded fix/);
  confirmOperatorFix(store, second.incident, second.note.fix_id, "alex", now);
  assert.equal(summary().suggestions.length, 0);
  const third = await episode(first.note.change, "The new route failed its health check");
  const before = summary();
  assert.equal(before.history.length, 2);
  assert.equal(before.history[0].fixes[0].change, second.note.change);
  assert.equal(before.history[1].fixes[0].change, first.note.change);
  assert.equal(before.history[0].recovery.record.result.length, 3);
  assert.equal(before.history[1].fixes[0].confirmed, true);
  assert.equal(before.suggestions.length, 0);
  const confirmed = confirmOperatorFix(store, third.incident, third.note.fix_id, "alex", now);
  assert.equal(confirmed.suggestion?.source_fix_id, first.note.fix_id);
  assert.equal(confirmed.suggestion?.validation_fix_id, third.note.fix_id);
  confirmOperatorFix(store, third.incident, third.note.fix_id, "alex", now);
  assert.equal(summary().suggestions.length, 1);
  assert.equal(summary().suggestions[0].change, first.note.change);
  assert.equal(summary().suggestions[0].book.status, "validated");
  const suggestion = summary().suggestions[0].entry;
  const comparison = runInNewContext(dashboard + `\nconst index = buildIndex(normalize(snapshot));
    fixReview(index, index.byKey.get(recordKey("audit_events", suggestionId)))`, { snapshot: store.snapshot(), suggestionId: suggestion.id });
  assert.equal(comparison.cases.length, 2);
  assert.equal(comparison.cases[0].fix.reason, first.note.reason);
  assert.equal(comparison.cases[1].fix.reason, third.note.reason);
  assert.equal(comparison.cases[0].checks.length, 3);
  assert.equal(comparison.alternatives.length, 1);
  assert.equal(comparison.alternatives[0].fix.change, second.note.change);
  assert.throws(() => reviewFixSuggestion(store, suggestion.id, "accepted", "alex", " ", now), /review reason/);
  const review = reviewFixSuggestion(store, suggestion.id, "accepted", "alex", "Both routes recovered", now);
  assert.equal(review.manual_step, first.note.change);
  assert.deepEqual(reviewFixSuggestion(store, suggestion.id, "accepted", "alex", review.reason, now + 1), review);
  assert.throws(() => reviewFixSuggestion(store, suggestion.id, "dismissed", "sam", "Different cause", now), /already been reviewed/);
  await poll(503);
  assert.equal(summary().manualSteps[0].review.manual_step, first.note.change);
  assert.equal(summary().suggestions.length, 0);
  assert.equal(store.snapshot().incidents.at(-1)?.state, "INVESTIGATING");
  await poll(200);
  const other = await episode(second.note.change, "The same error remained cached");
  confirmOperatorFix(store, other.incident, other.note.fix_id, "alex", now);
  const rejected = summary().suggestions[0].entry;
  reviewFixSuggestion(store, rejected.id, "dismissed", "sam", "Cache clearing is irrelevant to the route", now);
  await poll(503);
  assert.equal(summary().suggestions.length, 0);
  assert.equal(summary().manualSteps.length, 1);
  assert.equal(store.snapshot().audit_events.filter(row => row.type === "runbook_fix_reviewed").length, 2);
  assert.equal(store.snapshot().action_attempts.length, 0);
  assert.equal(store.snapshot().service_runbooks[0].recovery_authorization, null);
});

test("a reviewed runbook reuses a validated investigation with no model calls and falls back when observations differ", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-runbook-"));
  const path = join(directory, "state.sqlite");
  let store = new Store(path);
  const lab = new Lab();
  t.after(() => { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); });
  const targets = parseMonitorConfig(JSON.stringify({ services: [{
    id: "svc-app-one", name: "App", probe: { url: "http://local.test/health" },
    upstream: { url: "http://local.test/direct" }
  }] }));
  let now = Date.now();
  let probeStatus = 503;
  let directStatus = 200;
  let modelCalls = 0;
  let directCalls = 0;
  const clock = () => now;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.pathname === "/direct") directCalls++;
    return new Response(null, { status: url.pathname === "/direct" ? directStatus : probeStatus });
  });
  const options = { clock, readMonitorTargets: async () => targets, serviceReasoner: {
    async decide(context: import("../src/service-investigation.ts").ServiceContext) {
      modelCalls++;
      const checked = context.observations.find(row => row.tool === "upstream_http");
      if (!checked) return { decision: { kind: "check_service", tool: "upstream_http" } };
      return { decision: { kind: "conclude_service", cause: checked.signal === "healthy" ? "upstream_healthy" : "inconclusive",
        evidence: [checked.id] } };
    }
  } };
  let runtime = new Runtime(store, lab, scripted, options);
  async function poll(status: number) {
    probeStatus = status;
    for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, targets, clock); }
  }
  async function drain() { for (let step = 0; step < 12 && await runtime.tick(); step++) { /* Process due work. */ } }
  function latestIncident() { return String(store.snapshot().incidents.at(-1)!.id); }
  function cause(id: string) {
    return store.snapshot().audit_events.findLast(row => row.incident_id === id && row.type === "service_diagnosed")?.details.cause;
  }
  async function completeIncident(status: number) {
    directStatus = status;
    await poll(503); await drain();
    const id = latestIncident();
    await poll(200);
    return id;
  }

  const source = await completeIncident(200);
  assert.equal(cause(source), "upstream_healthy");
  const candidate = proposeRunbook(store, source, now);
  assert.equal(candidate.status, "candidate");
  assert.throws(() => reviewRunbook(store, candidate.id, "approved", "tester", now), /validation/);
  assert.throws(() => validateRunbook(store, candidate.id, source, now), /different/);
  const different = await completeIncident(503);
  assert.throws(() => validateRunbook(store, candidate.id, different, now), /supporting evidence|does not match/);
  const validation = await completeIncident(200);
  assert.equal(validateRunbook(store, candidate.id, validation, now).status, "validated");
  assert.equal(reviewRunbook(store, candidate.id, "approved", "tester", now).status, "approved");
  const saved = store.snapshot().service_runbooks;
  store.run("PRAGMA user_version=4");
  store.close();
  store = new Store(path);
  assert.equal(store.get<{ user_version: number }>("PRAGMA user_version")?.user_version, 6);
  assert.deepEqual(store.snapshot().service_runbooks, saved);
  // Recreate the previous schema and verify that approved diagnostic runbooks remain diagnostic-only.
  store.run("ALTER TABLE service_runbooks DROP COLUMN recovery_authorization");
  store.run("PRAGMA user_version=5");
  store.close();
  store = new Store(path);
  assert.equal(store.get<{ user_version: number }>("PRAGMA user_version")?.user_version, 6);
  assert.deepEqual(store.snapshot().service_runbooks, saved);
  runtime = new Runtime(store, lab, scripted, options);

  directStatus = 200;
  await poll(503);
  const recurring = latestIncident();
  const priorModelCalls = modelCalls;
  const priorDirectCalls = directCalls;
  assert.equal(await runtime.tick(), true);
  // A fresh worker reads the saved direct check and finishes the runbook.
  store.close();
  store = new Store(path);
  runtime = new Runtime(store, lab, scripted, options);
  await drain();
  assert.equal(modelCalls, priorModelCalls);
  assert.equal(directCalls - priorDirectCalls, 1);
  assert.equal(cause(recurring), "upstream_healthy");
  let records = store.snapshot();
  assert.equal(records.incidents.find(row => row.id === recurring)?.state, "INVESTIGATING");
  assert.equal(records.audit_events.find(row => row.incident_id === recurring && row.type === "service_diagnosed")?.details.runbook_id, candidate.id);
  assert.ok(!records.budget_ledger.some(row => row.incident_id === recurring && row.type === "model_calls"));
  await poll(200);
  assert.equal(store.snapshot().incidents.find(row => row.id === recurring)?.state, "RESOLVED");

  const beforeMismatch = modelCalls;
  const beforeCheck = directCalls;
  const mismatch = await completeIncident(503);
  assert.equal(cause(mismatch), "inconclusive");
  assert.equal(modelCalls - beforeMismatch, 1);
  assert.equal(directCalls - beforeCheck, 1);
  records = store.snapshot();
  assert.ok(records.audit_events.some(row => row.incident_id === mismatch && row.type === "service_runbook_mismatch"));
  assert.equal(records.action_attempts.length, 0);
  assert.deepEqual(records.service_runbooks[0].tools, ["upstream_http"]);
  assert.equal(records.service_runbooks[0].validation_incident_id, validation);

  reviewRunbook(store, candidate.id, "disabled", "tester", now);
  const beforeDisabled = modelCalls;
  await completeIncident(200);
  assert.equal(modelCalls - beforeDisabled, 2);
});

test("two independent recurring diagnoses discover one validated runbook and wait for operator approval", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  t.after(() => { store.close(); lab.close(); });
  const targets = parseMonitorConfig(JSON.stringify({ services: [{
    id: "svc-recurring", name: "Recurring", probe: { url: "http://local.test/health" },
    upstream: { url: "http://local.test/direct" }
  }] }));
  let now = Date.now();
  let probeStatus = 503;
  let directStatus = 200;
  const clock = () => now;
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    new Response(null, { status: url.pathname === "/direct" ? directStatus : probeStatus }));
  const runtime = new Runtime(store, lab, scripted, { clock, readMonitorTargets: async () => targets });
  async function episode(direct: number) {
    directStatus = direct;
    for (const status of [503, 200]) {
      probeStatus = status;
      for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, targets, clock); }
      while (await runtime.tick()) { /* Process the investigation. */ }
    }
    return store.snapshot().incidents.at(-1)!.id;
  }
  const first = await episode(200);
  assert.equal(store.snapshot().service_runbooks.length, 0);
  await episode(503);
  assert.equal(store.snapshot().service_runbooks.length, 0);
  const second = await episode(200);
  const [book] = store.snapshot().service_runbooks;
  assert.equal(book.status, "validated");
  assert.equal(book.source_incident_id, first);
  assert.equal(book.validation_incident_id, second);
  assert.equal(book.reviewer, null);
  await episode(200);
  assert.equal(store.snapshot().service_runbooks.length, 1);
  assert.deepEqual(discoverExistingRunbooks(store, now), []);
  assert.equal(store.snapshot().audit_events.filter(row => row.type === "service_runbook_matched").length, 0);
  reviewRunbook(store, String(book.id), "disabled", "tester", now);
  await episode(200);
  assert.equal(store.snapshot().service_runbooks.length, 1);
  assert.equal(store.snapshot().service_runbooks[0].status, "disabled");
  assert.deepEqual(discoverExistingRunbooks(store, now), []);
  // Simulate history collected before runbook discovery was enabled.
  store.run("DELETE FROM service_runbooks");
  const [discovered] = discoverExistingRunbooks(store, now);
  assert.equal(discovered.status, "validated");
  assert.equal(discovered.source_incident_id, first);
  assert.equal(discovered.validation_incident_id, second);
  assert.deepEqual(discoverExistingRunbooks(store, now), []);
});
