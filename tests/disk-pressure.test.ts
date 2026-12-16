import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Lab } from "../fixtures/lab.ts";
import { recordDiskSample } from "../src/disk-pressure.ts";
import { scripted } from "../src/domain.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";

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

    now += 60_000;
    recordDiskSample(store, "disk-example", disk(850));
    assert.equal(store.snapshot().incidents[0].state, "RESOLVED");

    now += 60_000;
    recordDiskSample(store, "disk-example", disk(970, "2"));
    assert.equal(await worker.tick(), true);
    const next = store.snapshot();
    assert.equal(next.incidents[1].parent_incident_id, alert.incident_id);
    assert.equal(next.evidence.filter(row => row.source === "disk_growth").at(-1)?.result.used_bytes_change, null);
    assert.equal(next.hypotheses.filter(row => row.incident_id === next.incidents[1].id).at(-1)?.status, "inconclusive");
  } finally { store.close(); fixture.close(); rmSync(directory, { recursive: true, force: true }); }
});
