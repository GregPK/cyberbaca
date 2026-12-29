import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { monitorIntervalMs, pollMonitoredServices } from "../src/monitor.ts";
import type { ContainerIdentity, RemediationBroker } from "../src/remediation.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { reviewRunbook } from "../src/runbooks.ts";
import { authorizeRunbookRecovery, revokeRunbookRecovery } from "../src/runbook-recovery.ts";
import { recoveryReport } from "../src/recovery-report.ts";
import { acknowledgeIncident, recordOperatorFix } from "../src/operator-response.ts";

const resource = "svc-autonomous";
const selector = { name: "autonomous-fixture", project: "recovery", service: "app" };
const config = { id: resource, name: "Recovery fixture", probe: { url: "http://fixture.test/health" },
  upstream: { url: "http://fixture.test/direct" }, container: selector, remediation: { restartContainer: true } };
const targets = () => parseMonitorConfig(JSON.stringify({ services: [config] }));

for (const scenario of ["verified", "diagnostic_only", "revoked_before_dispatch", "replaced_container", "changed_configuration",
  "disabled_mutations", "mismatched_diagnosis", "disabled_runbook", "failed_recovery", "cooldown", "budget",
  "second_attempt_after_cooldown"] as const) {
  test("autonomous runbook recovery: " + scenario, async t => {
    const directory = mkdtempSync(join(tmpdir(), "cyberbaca-autonomous-"));
    const database = join(directory, "runtime.sqlite");
    let store = new Store(database);
    const lab = new Lab();
    t.after(() => { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); });
    let configured = targets();
    let now = Date.now();
    const clock = () => now;
    let monitored = 503;
    let direct = 503;
    let identity: ContainerIdentity = { id: "a".repeat(64), state: "running", startedAt: "2026-01-01T00:00:00Z" };
    let restarts = 0;
    const receipts = new Set<string>();
    t.mock.method(globalThis, "fetch", async (url: URL) => new Response(null, {
      status: url.pathname === "/dependency" ? 200 : url.pathname === "/direct" ? direct : monitored
    }));
    const broker: RemediationBroker = {
      async inspect() { return identity; },
      async restart(key, args) {
        assert.deepEqual(args.container, identity);
        restarts++;
        receipts.add(key);
        identity = { ...identity, startedAt: new Date(now).toISOString() };
        if (scenario !== "failed_recovery" || restarts === 1) monitored = direct = 200;
        return true;
      },
      async receipt(key) { return receipts.has(key); }
    };
    const notifications: string[] = [];
    const options = { clock, monitorTelemetryDir: directory, readMonitorTargets: async () => configured,
      notifyOperator: async (message: import("../src/handoff.ts").Handoff) => { notifications.push(message.incident_id); },
      remediationBroker: broker, sampleMs: 100, sustainedMs: 300, timeoutMs: 1000 };
    let runtime = new Runtime(store, lab, scripted, options);
    async function poll(status: number, count = 3) {
      monitored = status;
      for (let step = 0; step < count; step++) {
        now += monitorIntervalMs;
        await pollMonitoredServices(store, configured, clock);
      }
    }
    function telemetry() {
      writeFileSync(join(directory, resource + ".json"), JSON.stringify({
        container_name: selector.name, project: selector.project, service: selector.service,
        state: "running", started_at: identity.startedAt, finished_at: "0001-01-01T00:00:00Z", observed_at: new Date(now).toISOString()
      }));
    }
    async function drain() { for (let step = 0; step < 20 && await runtime.tick(); step++) { /* Process current work. */ } }
    async function verify() { for (let step = 0; step < 14; step++) { await runtime.tick(); now += 100; } }
    function latest() { return String(store.snapshot().incidents.at(-1)!.id); }
    async function outage(directStatus = 503) {
      direct = directStatus;
      await poll(503);
      telemetry();
      return latest();
    }
    // First independent diagnosis and manually approved, verified recovery.
    const source = await outage();
    await drain();
    const proof = await runtime.proposeServiceRestart(source);
    runtime.setMutations(true);
    runtime.approve(proof.id, "approved", "tester");
    await drain();
    await verify();
    assert.equal(store.snapshot().incidents[0].state, "RESOLVED");
    assert.equal(restarts, 1);
    await poll(200, 1);
    // Second independent diagnosis resolves spontaneously and discovers the diagnostic runbook.
    const validation = await outage();
    await drain();
    direct = 200;
    await poll(200);
    const [book] = store.snapshot().service_runbooks;
    assert.equal(book.source_incident_id, source);
    assert.equal(book.validation_incident_id, validation);
    assert.throws(() => authorizeRunbookRecovery(store, String(book.id), proof.id, configured[0], "tester", now), /approved/);
    reviewRunbook(store, String(book.id), "approved", "tester", now);
    assert.throws(() => authorizeRunbookRecovery(store, String(book.id), "missing", configured[0], "tester", now), /verified/);
    if (scenario !== "diagnostic_only") {
      assert.throws(() => authorizeRunbookRecovery(store, String(book.id), proof.id, configured[0], "tester", now,
        { cooldownSeconds: -1, maxAttempts: 3 }), /Cooldown/);
      const grant = authorizeRunbookRecovery(store, String(book.id), proof.id, configured[0], "tester", now,
        scenario === "cooldown" || scenario === "second_attempt_after_cooldown" ? { cooldownSeconds: 600, maxAttempts: 2 } : undefined);
      assert.equal(grant.containerId, identity.id);
      assert.equal(grant.proofActionId, proof.id);
      // Persist the grant across a worker/store replacement.
      store.close();
      store = new Store(database);
      runtime = new Runtime(store, lab, scripted, options);
      assert.deepEqual(store.snapshot().service_runbooks[0].recovery_authorization, grant);
    }
    if (scenario === "disabled_mutations") runtime.setMutations(false);
    if (scenario === "replaced_container") identity = { ...identity, id: "b".repeat(64) };
    if (scenario === "changed_configuration") {
      // Changing only declared dependencies does not invalidate a diagnostic runbook,
      // but does invalidate the full recovery configuration fingerprint.
      configured = parseMonitorConfig(JSON.stringify({ services: [{ ...config, dependsOn: ["svc-dependency"] },
        { id: "svc-dependency", name: "Dependency", probe: { url: "http://fixture.test/dependency" } }] }));
    }
    if (scenario === "disabled_runbook") reviewRunbook(store, String(book.id), "disabled", "tester", now);
    if (scenario === "second_attempt_after_cooldown") now += 3600000;
    const recurrence = await outage(scenario === "mismatched_diagnosis" ? 200 : 503);
    if (scenario === "second_attempt_after_cooldown") {
      await drain();
      await verify();
      assert.equal(restarts, 2);
      await poll(200, 1);
      now += 600000;
      await outage();
      await drain();
      await verify();
      assert.equal(restarts, 3);
      assert.equal(store.snapshot().incidents.at(-1)?.state, "RESOLVED");
      return;
    }
    if (scenario === "revoked_before_dispatch") {
      // Two read-only diagnostics, runbook conclusion, action creation and approval transition.
      for (let count = 0; count < 8; count++) {
        await runtime.tick();
        if (store.snapshot().incidents.find(row => row.id === recurrence)?.state === "EXECUTING") break;
      }
      const action = store.snapshot().action_attempts.find(row => row.incident_id === recurrence)!;
      assert.equal(action.dispatch_status, "awaiting_approval");
      revokeRunbookRecovery(store, String(book.id), "tester", now);
      authorizeRunbookRecovery(store, String(book.id), proof.id, configured[0], "tester", now);
      assert.equal((await runtime.reviewAction(String(action.id))).approval.state, "revoked");
      await drain();
      const report = recoveryReport(store.snapshot());
      assert.equal(report.blocked_attempts, 1);
      assert.equal(report.failed_attempts, 0);
      assert.equal(store.snapshot().incidents.find(row => row.id === recurrence)?.state, "ESCALATED");
      assert.equal(restarts, 1);
      return;
    }
    if (scenario === "failed_recovery" || scenario === "cooldown" || scenario === "budget") {
      await drain();
      await verify();
      assert.equal(restarts, 2);
      if (scenario === "failed_recovery") {
        assert.equal(store.snapshot().incidents.at(-1)?.state, "ESCALATED");
        now += 3600000;
        revokeRunbookRecovery(store, String(book.id), "tester", now);
        authorizeRunbookRecovery(store, String(book.id), proof.id, configured[0], "tester", now);
      } else {
        await poll(200, 1);
        if (scenario === "budget") now += 300000;
      }
      store.close();
      store = new Store(database);
      runtime = new Runtime(store, lab, scripted, options);
      const next = await outage();
      await drain();
      const records = store.snapshot();
      assert.equal(restarts, 2);
      assert.equal(records.action_attempts.length, 2);
      const skipped = records.audit_events.find(row => row.incident_id === next && row.type === "runbook_recovery_skipped");
      assert.match(skipped?.details.blockers.join(" "), scenario === "failed_recovery" ? /Operator review/ :
        scenario === "cooldown" ? /cooldown/ : /budget exhausted/);
      const report = recoveryReport(records, resource);
      assert.equal(report.verified_recoveries, scenario === "failed_recovery" ? 1 : 2);
      assert.equal(report.failed_attempts, scenario === "failed_recovery" ? 1 : 0);
      assert.equal(report.escalations, report.failed_attempts);
      assert.equal(report.blocked_attempts, 1);
      assert.equal(report.incidents.length, 3);
      assert.equal(report.incidents[0].mode, "manual");
      assert.equal(report.incidents[1].mode, "automatic");
      assert.equal(report.incidents[2].status, "blocked");
      assert.equal(report.incidents[2].detection_to_recovery_ms, null);
      assert.equal(report.mean_detection_to_recovery_ms, 300);
      assert.equal(recoveryReport(records, "svc-other").mean_detection_to_recovery_ms, null);
      if (scenario === "failed_recovery") {
        assert.equal(skipped?.details.previous_action_id, records.action_attempts[1].id);
        assert.equal(skipped?.details.previous_incident_id, recurrence);
        assert.deepEqual(notifications, [next]);
        const fix = () => recordOperatorFix(store, next, "alex", "Removed the fault flag", "It kept both routes unhealthy", now);
        assert.throws(fix, /acknowledging operator/);
        const owner = acknowledgeIncident(store, next, "alex", now);
        assert.deepEqual(acknowledgeIncident(store, next, "alex", now + 1), owner);
        store.close();
        store = new Store(database);
        runtime = new Runtime(store, lab, scripted, options);
        await drain();
        assert.deepEqual(notifications, [next]);
        assert.throws(() => acknowledgeIncident(store, next, "sam", now), /already acknowledged by alex/);
        assert.throws(() => recordOperatorFix(store, next, "sam", "Changed a setting", "Test", now), /acknowledging operator/);
        assert.throws(() => recordOperatorFix(store, next, "alex", "Changed a setting", "  ", now), /change and reason/);
        assert.deepEqual(fix(), fix());
        assert.equal(latest(), next);
        assert.equal(store.snapshot().incidents.at(-1)?.state, "INVESTIGATING");
        direct = 200;
        await poll(200, 2);
        assert.equal(store.snapshot().incidents.at(-1)?.state, "INVESTIGATING");
        await poll(200, 1);
        assert.equal(store.snapshot().incidents.at(-1)?.state, "RESOLVED");
        assert.throws(fix, /open incident/);
        const dashboard = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
        const summary = runInNewContext(dashboard + `\nconst index = buildIndex(normalize(snapshot));
          investigationSummary(index, index.tables.incidents.at(-1))`, { snapshot: store.snapshot() });
        assert.deepEqual(summary.owner, owner);
        assert.equal(summary.fixes.length, 1);
        assert.equal(summary.fixes[0].change, "Removed the fault flag");
        assert.equal(summary.fixes[0].reason, "It kept both routes unhealthy");
        assert.equal(summary.recoveryEvidence.record.result.length, 3);
        assert.ok(summary.recoveryEvidence.record.result.every(check => check.http_status === 200));
        assert.equal(restarts, 2);
        return;
      }
      assert.deepEqual(notifications, []);
      assert.equal((await runtime.proposeServiceRestart(next)).dispatch_status, "awaiting_approval");
      return;
    }
    if (scenario === "verified") {
      for (let count = 0; count < 4; count++) await runtime.tick();
      // The persisted continuation or approved action must survive worker replacement.
      store.close();
      store = new Store(database);
      runtime = new Runtime(store, lab, scripted, options);
    }
    await drain();
    await verify();
    const records = store.snapshot();
    const action = records.action_attempts.find(row => row.incident_id === recurrence);
    if (scenario === "verified") {
      assert.equal(restarts, 2);
      assert.equal(action?.dispatch_status, "verified");
      assert.equal(records.incidents.find(row => row.id === recurrence)?.state, "RESOLVED");
      assert.equal(records.approvals.find(row => row.action_attempt_id === action?.id)?.approver, "tester");
      assert.ok(records.audit_events.some(row => row.action_attempt_id === action?.id && row.type === "runbook_recovery_action"));
      assert.ok(!records.budget_ledger.some(row => row.incident_id === recurrence && row.type === "model_calls"));
    } else {
      assert.equal(restarts, 1);
      assert.equal(action, undefined);
      assert.equal(records.incidents.find(row => row.id === recurrence)?.state, "INVESTIGATING");
      if (scenario === "replaced_container") {
        const newProof = await runtime.proposeServiceRestart(recurrence);
        runtime.approve(newProof.id, "approved", "tester");
        await drain();
        await verify();
        revokeRunbookRecovery(store, String(book.id), "tester", now);
        const replacement = authorizeRunbookRecovery(store, String(book.id), newProof.id, configured[0], "tester", now);
        assert.equal(replacement.containerId, identity.id);
        assert.equal(replacement.proofActionId, newProof.id);
        assert.equal(restarts, 2);
      }
    }
  });
}
