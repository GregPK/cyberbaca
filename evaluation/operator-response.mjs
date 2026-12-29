// Run from the project root. Only the disposable snapshot goes to stdout.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { monitorIntervalMs, pollMonitoredServices } from "../src/monitor.ts";
import { Store } from "../src/store.ts";

const directory = mkdtempSync(join(tmpdir(), "cyberbaca-operator-"));
const database = join(directory, "runtime.sqlite");
const configPath = join(directory, "monitors.json");
const cli = async (...args) => {
  const { stdout } = await promisify(execFile)(process.execPath, ["src/cli.ts", "--db", database, ...args], {
    env: { SRE_MONITOR_CONFIG: configPath }
  });
  return stdout;
};

let healthy = false;
const server = createServer((_request, response) => response.writeHead(healthy ? 200 : 503).end());
let store = new Store(database);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const config = JSON.stringify({ services: [{ id: "svc-trial", name: "Operator trial",
    probe: { url: base + "/health" }, upstream: { url: base + "/direct" } }] });
  writeFileSync(configPath, config);
  const targets = parseMonitorConfig(config);
  let now = Date.now() - 2 * monitorIntervalMs;
  async function sample() {
    const [reading] = await pollMonitoredServices(store, targets, () => now);
    now += monitorIntervalMs;
    assert.equal(reading.sample.http_status, healthy ? 200 : 503);
  }

  for (let count = 0; count < 3; count++) await sample();
  await cli("run", "--once");
  const incident = store.snapshot().incidents[0];
  assert.equal(incident.state, "INVESTIGATING");
  // Exercise the operator workflow without granting Docker access or restarting a service.
  store.audit(Date.now(), incident.id, "runbook_recovery_skipped", "Blocked recovery drill", null,
    { blockers: ["Operator review required for this drill"] });
  const owner = JSON.parse(await cli("incident", "acknowledge", incident.id));
  store.close();
  store = new Store(database);
  await cli("run", "--once");
  healthy = true;
  const fix = JSON.parse(await cli("incident", "fix", incident.id, "--change", "Restored the test endpoint",
    "--reason", "The endpoint was returning HTTP 503"));
  const states = [];
  for (let count = 0; count < 3; count++) {
    await sample();
    states.push(store.snapshot().incidents[0].state);
  }
  assert.deepEqual(states, ["INVESTIGATING", "INVESTIGATING", "RESOLVED"]);
  const snapshot = JSON.parse(await cli("snapshot"));
  assert.equal(snapshot.audit_events.find(row => row.type === "operator_acknowledged").details.operator, owner.operator);
  assert.equal(snapshot.audit_events.find(row => row.type === "operator_fix_recorded").details.change, fix.change);
  assert.deepEqual(snapshot.evidence.findLast(row => row.source === "http_monitor").result.map(row => row.http_status), [200, 200, 200]);
  console.error("Recovery checks", states.join(" → "));
  console.log(JSON.stringify(snapshot));
} finally {
  server.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
