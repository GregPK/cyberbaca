import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import { pollMonitoredServices, monitorIntervalMs } from "../src/monitor.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { inspectServiceTool, serviceObservation, toolsForService } from "../src/service-diagnostics.ts";
import { validateServiceConclusion } from "../src/service-investigation.ts";
import type { ServiceContext } from "../src/service-investigation.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";

const selector = { name: "test-app", project: "fixture", service: "app" };
const config = {
  id: "svc-diagnostics", name: "App", probe: { url: "http://127.0.0.1:8080/health" }, container: selector,
  diagnostics: { containerLogs: true, containerMetrics: { cpuPercent: 100, memoryPercent: 90 }, network: true }
};
const targets = (value: unknown) => parseMonitorConfig(JSON.stringify({ services: [value] }));

test("the host collector publishes bounded log counts and numeric metrics only for matching containers", async t => {
  if (spawnSync("jq", ["--version"]).status !== 0 || spawnSync("timeout", ["--version"]).status !== 0) {
    t.skip("Host collector requires jq and timeout"); return;
  }
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-collector-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  const telemetry = join(directory, ".monitor-telemetry");
  for (const path of [bin, telemetry, join(directory, "config")]) mkdirSync(path);
  writeFileSync(join(directory, "config/monitors.json"), JSON.stringify({ services: [config] }));
  const containerId = "a".repeat(64);
  writeFileSync(join(bin, "docker"), `#!/bin/sh
set -eu
shift 2
case "$1" in
container)
  [ "$2" = inspect ] && [ "$3" = test-app ]
  printf '{"id":"${containerId}","project":"%s","service":"app","state":"running","started_at":"2026-01-01T00:00:00Z","finished_at":"0001-01-01T00:00:00Z"}\\n' "$SRE_TEST_PROJECT"
  ;;
logs)
  [ "$6" = "${containerId}" ]
  if [ "$SRE_TEST_LOG_FAILURE" = 1 ]; then exit 1; fi
  printf 'ERROR connection refused private token do not publish\\nWARN slow request\\nINFO ready\\n'
  ;;
stats)
  [ "$5" = "${containerId}" ]
  printf '{"CPUPerc":"135.5%%","MemPerc":"91.2%%"}\\n'
  ;;
*) exit 1 ;;
esac
`, { mode: 0o755 });
  const script = new URL("../deploy/collect-container-state.sh", import.meta.url);
  const env = { ...process.env, PATH: bin + ":" + process.env.PATH, SRE_COLLECTOR_STACK: directory,
    SRE_TEST_PROJECT: "fixture", SRE_TEST_LOG_FAILURE: "0" };
  function collect(extra: Record<string,string> = {}) {
    const result = spawnSync("bash", [script.pathname], { env: { ...env, ...extra }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(join(telemetry, config.id + ".diagnostics.json"), "utf8");
  }
  const raw = collect();
  assert.ok(!raw.includes("private token"));
  const [target] = targets(config);
  const now = Date.now();
  const logs = await inspectServiceTool("container_logs", target, telemetry, now, () => now);
  const metrics = await inspectServiceTool("container_metrics", target, telemetry, now, () => now);
  assert.deepEqual(serviceObservation("logs", logs.tool, logs.result), {
    id: "logs", tool: "container_logs", signal: "errors", errorLines: 1, warningLines: 1, signatures: { connection_refused: 1 }
  });
  assert.deepEqual(serviceObservation("metrics", metrics.tool, metrics.result), {
    id: "metrics", tool: "container_metrics", signal: "both_high", cpuPercent: 135.5, memoryPercent: 91.2
  });
  const stale = await inspectServiceTool("container_metrics", target, telemetry, now + 90_000, () => now + 90_000);
  assert.equal(serviceObservation("stale", stale.tool, stale.result)?.signal, "unknown");
  assert.equal(JSON.parse(collect({ SRE_TEST_LOG_FAILURE: "1" })).logs, null);
  assert.deepEqual(JSON.parse(collect({ SRE_TEST_PROJECT: "other" })), {});
});

test("network diagnostics use the configured endpoint and identify DNS and TCP failures", async t => {
  const server = createServer(socket => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const [target] = targets({ id: "svc-network", name: "Network", probe: { url: "http://127.0.0.1:" + address.port + "/" }, diagnostics: { network: true } });
  try {
    const result = await inspectServiceTool("network_reachability", target, undefined, Date.now(), Date.now);
    assert.deepEqual(result.result, { dns: "skipped", tcp: "reachable" });
    const [hostnameTarget] = targets({ id: "svc-network", name: "Network", probe: { url: "http://localhost:" + address.port + "/" }, diagnostics: { network: true } });
    const resolved = await inspectServiceTool("network_reachability", hostnameTarget, undefined, Date.now(), Date.now);
    assert.deepEqual(resolved.result, { dns: "resolved", tcp: "reachable" });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  const unavailable = await inspectServiceTool("network_reachability", target, undefined, Date.now(), Date.now);
  assert.deepEqual(unavailable.result, { dns: "skipped", tcp: "unreachable" });
  assert.equal(serviceObservation("network", unavailable.tool, unavailable.result)?.signal, "tcp_failed");
  const context: ServiceContext = { monitoredHttpStatus: null, available: ["network_reachability"], observations: [
    { id: "network", tool: "network_reachability", signal: "tcp_failed" }
  ] };
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "network_tcp_failed", evidence: ["network"] }, context), true);
  assert.equal(validateServiceConclusion({ kind: "conclude_service", cause: "network_dns_failed", evidence: ["network"] }, context), false);
  const mocked = t.mock.method(dns, "lookup", async () => { throw Object.assign(new Error("Fixture name error"), { code: "ENOTFOUND" }); });
  syncBuiltinESMExports();
  try {
    const [unresolvedTarget] = targets({ id: "svc-dns", name: "DNS", probe: { url: "http://fixture.invalid/" }, diagnostics: { network: true } });
    const unresolved = await inspectServiceTool("network_reachability", unresolvedTarget, undefined, Date.now(), Date.now);
    assert.deepEqual(unresolved.result, { dns: "failed", tcp: "unknown" });
    assert.equal(serviceObservation("dns", unresolved.tool, unresolved.result)?.signal, "dns_failed");
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test("the model can use container metrics and a repeated diagnosis discovers a runbook", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-diagnostics-"));
  t.after(() => { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); });
  const configured = targets({ ...config, diagnostics: { containerMetrics: { cpuPercent: 100, memoryPercent: 90 } } });
  assert.deepEqual(toolsForService(configured[0]), ["container_state", "container_metrics"]);
  let now = Date.now();
  let probeStatus = 503;
  const clock = () => now;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: probeStatus }));
  const runtime = new Runtime(store, lab, scripted, {
    clock, readMonitorTargets: async () => configured, monitorTelemetryDir: directory,
    serviceReasoner: { async decide(context) {
      const metric = context.observations.find(row => row.tool === "container_metrics");
      if (!metric) return { decision: { kind: "check_service", tool: "container_metrics" } };
      assert.equal(metric.signal, "memory_high");
      return { decision: { kind: "conclude_service", cause: "container_memory_high", evidence: [metric.id] } };
    } }
  });
  for (let episode = 0; episode < 2; episode++) {
    for (const status of [503, 200]) {
      probeStatus = status;
      for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, configured, clock); }
      writeFileSync(join(directory, config.id + ".diagnostics.json"), JSON.stringify({
        container_name: selector.name, project: selector.project, service: selector.service,
        metrics: { observed_at: new Date(now).toISOString(), cpu_percent: 5, memory_percent: 95 }
      }));
      while (await runtime.tick()) { /* Drain due work. */ }
    }
  }
  const records = store.snapshot();
  assert.equal(records.audit_events.filter(row => row.type === "service_diagnosed" && row.details.cause === "container_memory_high").length, 2);
  assert.equal(records.service_runbooks[0].status, "validated");
  assert.deepEqual(records.service_runbooks[0].tools, ["container_metrics"]);
  assert.equal(records.action_attempts.length, 0);
});
