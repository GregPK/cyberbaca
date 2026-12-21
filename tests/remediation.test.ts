import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { monitorIntervalMs, pollMonitoredServices } from "../src/monitor.ts";
import { createRemediationServer } from "../src/remediation-broker.ts";
import { restartFingerprint, SocketRemediationBroker } from "../src/remediation.ts";
import type { ContainerIdentity, RemediationBroker } from "../src/remediation.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";

const resource = "svc-recovery";
const selector = { name: "recovery-fixture", project: "recovery", service: "app" };
const config = { id: resource, name: "Recovery fixture", probe: { url: "http://fixture.test/health" },
  upstream: { url: "http://fixture.test/direct" }, container: selector, remediation: { restartContainer: true } };
const targets = () => parseMonitorConfig(JSON.stringify({ services: [config] }));
const identity = { id: "a".repeat(64), state: "running", startedAt: "2026-01-01T00:00:00Z" };

test("restart configuration requires an isolated named target and independent direct probe", () => {
  for (const bad of [{ ...config, upstream: undefined }, { ...config, upstream: config.probe },
    { ...config, container: { ...selector, project: "cyberbaca" } }, { ...config, remediation: { restartContainer: false } }]) {
    assert.throws(() => parseMonitorConfig(JSON.stringify({ services: [bad] })), /remediation/);
  }
  assert.throws(() => parseMonitorConfig(JSON.stringify({ services: [config, { ...config, id: "svc-other" }] })), /Duplicate restart/);
});

test("broker rechecks the approved identity, persists receipts and refuses uncertain retries", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-broker-"));
  const db = new DatabaseSync(join(directory, "receipts.sqlite"));
  let current = { ...identity };
  let restarts = 0;
  let fail = false;
  const server = createRemediationServer(db, async () => targets(), {
    async inspect() { return current; },
    async restart(id) {
      assert.equal(id, current.id);
      restarts++;
      if (fail) throw new Error("Ambiguous Docker response");
      current = { ...current, startedAt: "2026-01-02T00:00:00Z" };
    }
  });
  const socket = join(directory, "broker.sock");
  server.listen(socket);
  await once(server, "listening");
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const broker = new SocketRemediationBroker(socket);
  const args = { resource, fingerprint: restartFingerprint(targets()[0]), container: identity };
  const key = "a".repeat(36);
  assert.deepEqual(await broker.inspect(resource), identity);
  assert.equal(await broker.inspect("svc-unconfigured"), null);
  assert.equal(await broker.restart(key, { ...args, fingerprint: "b".repeat(64) }), false);
  assert.equal(await broker.restart(key, { ...args, container: { ...identity, id: "b".repeat(64) } }), false);
  assert.equal(await broker.restart(key, args), true);
  assert.equal(await broker.restart(key, args), true);
  assert.equal(await broker.receipt(key, args), true);
  assert.equal(restarts, 1);
  assert.equal(await broker.restart("b".repeat(36), args), false);
  fail = true;
  const next = { ...args, container: current };
  await assert.rejects(broker.restart("b".repeat(36), next));
  await assert.rejects(broker.restart("b".repeat(36), next));
  await assert.rejects(broker.receipt("b".repeat(36), next));
  assert.equal(restarts, 2);
  current = { ...identity, id: "c".repeat(64) };
  const uncertain = { ...args, container: current };
  await assert.rejects(broker.restart("c".repeat(36), uncertain));
  await assert.rejects(broker.restart("d".repeat(36), uncertain));
  assert.equal(restarts, 3);
});

for (const scenario of ["verified", "denied", "identity_changed", "not_recovered", "interrupted", "ambiguous", "spontaneous_recovery"] as const) {
  test("configured container recovery: " + scenario, async t => {
    const store = new Store(":memory:");
    const lab = new Lab();
    const directory = mkdtempSync(join(tmpdir(), "cyberbaca-recovery-"));
    t.after(() => { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); });
    let now = Date.now();
    const clock = () => now;
    let status = 503;
    let current: ContainerIdentity = { ...identity };
    let restarts = 0;
    let receipt = false;
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
    const broker: RemediationBroker = {
      async inspect() { return current; },
      async restart(_key, args) {
        assert.deepEqual(args.container, current);
        restarts++;
        if (scenario === "ambiguous") throw Error("No receipt");
        current = { ...current, startedAt: new Date(now).toISOString() };
        receipt = true;
        if (scenario !== "not_recovered") status = 200;
        if (scenario === "interrupted") {
          // Simulate loss of the worker lease after the broker committed the receipt.
          store.run("UPDATE jobs SET lease_expires_at=? WHERE continuation='dispatch'", now);
        }
        return true;
      },
      async receipt() { return receipt; }
    };
    const options = { clock, monitorTelemetryDir: directory, readMonitorTargets: async () => targets(),
      remediationBroker: broker, sampleMs: 100, sustainedMs: 300, timeoutMs: 1000 };
    let runtime = new Runtime(store, lab, scripted, options);
    for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, targets(), clock); }
    writeFileSync(join(directory, resource + ".json"), JSON.stringify({
      container_name: selector.name, project: selector.project, service: selector.service,
      state: "running", started_at: identity.startedAt, finished_at: "0001-01-01T00:00:00Z", observed_at: new Date(now).toISOString()
    }));
    while (await runtime.tick()) { /* Drain the investigation. */ }
    const incident = store.snapshot().incidents[0].id;
    const action = await runtime.proposeServiceRestart(String(incident));
    assert.equal(action.contract, "restart_container");
    assert.equal(store.snapshot().approvals[0].decision, "pending");
    assert.equal(restarts, 0);
    await assert.rejects(runtime.proposeServiceRestart(String(incident)));
    const pending = await runtime.reviewAction(action.id);
    assert.ok(pending.blockers.includes("Recovery actions are disabled"));
    runtime.setMutations(true);
    // A monitor cycle while approval is pending must not create another incident or close this one.
    now += monitorIntervalMs;
    await pollMonitoredServices(store, targets(), clock);
    assert.equal(store.snapshot().incidents.length, 1);
    assert.equal(store.snapshot().incidents[0].state, "WAITING_APPROVAL");
    if (scenario === "spontaneous_recovery") {
      status = 200;
      for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, targets(), clock); }
      assert.equal(store.snapshot().incidents[0].state, "RESOLVED");
      assert.equal(store.snapshot().approvals[0].decision, "cancelled");
      assert.equal(store.snapshot().action_attempts[0].dispatch_status, "cancelled");
      assert.equal(restarts, 0);
      return;
    }
    runtime.approve(action.id, scenario === "denied" ? "denied" : "approved", "tester");
    if (scenario === "identity_changed") current = { ...current, id: "b".repeat(64) };
    await runtime.tick();
    await runtime.tick();
    if (scenario === "interrupted") runtime = new Runtime(store, lab, scripted, options);
    for (let count = 0; count < 15; count++) { await runtime.tick(); now += 100; }
    const records = store.snapshot();
    const successful = scenario === "verified" || scenario === "interrupted";
    assert.equal(records.incidents[0].state, successful ? "RESOLVED" : "ESCALATED");
    assert.equal(records.action_attempts[0].dispatch_status, successful ? "verified" : scenario === "ambiguous" ? "ambiguous" : "failed");
    assert.equal(restarts, scenario === "denied" || scenario === "identity_changed" ? 0 : 1);
    assert.equal(records.resource_locks.length, scenario === "ambiguous" ? 1 : 0);
    if (scenario === "interrupted") assert.equal(records.audit_events.filter(row => row.type === "dispatch_reconciled").length, 1);
  });
}
