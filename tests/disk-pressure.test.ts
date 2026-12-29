import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ingestAlertmanager } from "../src/alertmanager.ts";
import { Lab } from "../fixtures/lab.ts";
import { recordDiskSample } from "../src/disk-pressure.ts";
import { scripted } from "../src/domain.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { acknowledgeIncident, recordOperatorFix } from "../src/operator-response.ts";

test("disk pressure resumes from persisted evidence, records growth, and resolves on a fresh recovery reading", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-disk-"));
  const database = join(directory, "runtime.sqlite");
  let store = new Store(database);
  const fixture = new Lab();
  let now = Date.now();
  const disk = (used: number, device = "1") => ({
    path: directory, device, capacity_bytes: 1000, used_bytes: used,
    available_bytes: 1000 - used, threshold_pct: 90, timestamp: now
  });
  try {
    recordDiskSample(store, "disk-example", disk(820));
    now += 60_000;
    const alert = recordDiskSample(store, "disk-example", disk(930));
    assert.ok(alert.incident_id);
    acknowledgeIncident(store, alert.incident_id, "operator", now);
    assert.ok(recordDiskSample(store, "disk-example", disk(950)).ignored);
    store.close();
    store = new Store(database);
    const worker = new Runtime(store, fixture, scripted, { clock: () => now });
    assert.equal(await worker.tick(), true);
    assert.equal(await worker.tick(), false);
    const diagnosed = store.snapshot();
    assert.equal(diagnosed.incidents[0].state, "INVESTIGATING");
    const growth = diagnosed.evidence.find(row => row.source === "disk_growth");
    assert.deepEqual(growth?.result, { used_bytes_change: 110, interval_ms: 60_000 });
    assert.ok(diagnosed.hypothesis_evidence.some(row => row.evidence_id === growth?.id && row.type === "supports"));
    assert.equal(diagnosed.action_attempts.length, 0);
    recordOperatorFix(store, alert.incident_id, "operator", "Removed old archives", "Disk usage exceeded the threshold", now);

    now += 60_000;
    recordDiskSample(store, "disk-example", disk(850));
    assert.equal(store.snapshot().incidents[0].state, "RESOLVED");
    assert.throws(() => acknowledgeIncident(store, alert.incident_id, "operator", now), /open incident/);

    now += 60_000;
    recordDiskSample(store, "disk-example", disk(970, "2"));
    assert.equal(await worker.tick(), true);
    const next = store.snapshot();
    assert.equal(next.incidents[1].parent_incident_id, alert.incident_id);
    assert.equal(next.evidence.filter(row => row.source === "disk_growth").at(-1)?.result.used_bytes_change, null);
    assert.equal(next.hypotheses.filter(row => row.incident_id === next.incidents[1].id).at(-1)?.status, "inconclusive");
  } finally { store.close(); fixture.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("duplicate Alertmanager deliveries retain one incident and the replacement worker reads the filesystem", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-disk-alert-"));
  const database = join(directory, "runtime.sqlite");
  const config = join(directory, "disk.json");
  const resource = "disk-test";
  writeFileSync(config, JSON.stringify({ resource, path: directory, threshold: 100, alertOnly: true }));
  let store = new Store(database);
  const fixture = new Lab();
  const now = Date.now() - 1000;
  const payload = { version: "4", alerts: [{ status: "firing", labels: { alertname: "DiskPressure", resource },
    fingerprint: "ae11", startsAt: new Date(now).toISOString() }] };
  try {
    const [first] = ingestAlertmanager(store, payload, resource, now);
    const [repeat] = ingestAlertmanager(store, payload, resource, now + 1);
    assert.deepEqual(repeat, { ...first, duplicate: true });
    const healthy = { timestamp: now + 2, path: directory, device: "1", capacity_bytes: 1000,
      used_bytes: 10, available_bytes: 990, threshold_pct: 100 };
    recordDiskSample(store, resource, healthy, true);
    assert.equal(store.snapshot().incidents[0].state, "OPEN");
    store.close();
    store = new Store(database);
    const runtime = new Runtime(store, fixture, scripted, { diskConfigPath: config });
    assert.equal(await runtime.tick(), true);
    const records = store.snapshot();
    assert.equal(records.incidents.length, 1);
    assert.equal(records.events.length, 1);
    assert.equal(records.jobs.length, 1);
    const evidence = records.evidence.find(row => row.source === "disk_usage");
    assert.equal(evidence?.title, "Filesystem usage at diagnosis");
    assert.ok(evidence.result.timestamp > now);
    assert.ok(records.audit_events.some(row => row.type === "disk_diagnosed"));
    recordDiskSample(store, resource, { ...healthy, timestamp: Date.now() + 1 }, true);
    assert.equal(store.snapshot().incidents[0].state, "RESOLVED");
    assert.equal(ingestAlertmanager(store, payload, resource)[0].duplicate, true);
    assert.equal(store.snapshot().incidents.length, 1);
  } finally { store.close(); fixture.close(); rmSync(directory, { recursive: true, force: true }); }
});
