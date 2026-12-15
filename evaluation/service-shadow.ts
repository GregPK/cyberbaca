import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ModelRequestFailure } from "../src/domain.ts";
import type { ServiceReasoner } from "../src/service-investigation.ts";
import { isDeterministicDiagnosis, replayService } from "./service-replay.ts";

type Snapshot = Parameters<typeof replayService>[0];
const maxAttempts = 3;
const retryIntervalMs = 120_000;

export async function compareServiceIncidents(
  snapshot: Snapshot, resources: Set<string>, path: string, reasoner: ServiceReasoner, clock = Date.now
) {
  const diagnosed = new Set(snapshot.audit_events.filter(isDeterministicDiagnosis).map(row => row.incident_id));
  const incidents = snapshot.incidents.filter(row => typeof row.id === "string" &&
    typeof row.resource_id === "string" && resources.has(row.resource_id) && diagnosed.has(row.id));
  const reports = [];
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS comparisons (
        incident_id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', report TEXT
      )`);
    const add = db.prepare("INSERT OR IGNORE INTO comparisons (incident_id,resource_id) VALUES (?,?)");
    const claim = db.prepare(`UPDATE comparisons SET attempts=attempts+1,retry_at=?
      WHERE incident_id=? AND status='pending' AND attempts<? AND retry_at<=? RETURNING attempts`);
    const save = db.prepare("UPDATE comparisons SET status=?,report=? WHERE incident_id=? AND attempts=?");
    const expire = db.prepare(`UPDATE comparisons SET status='failed',report=?
      WHERE incident_id=? AND status='pending' AND attempts>=? AND retry_at<=?`);
    for (const incident of incidents) {
      if (reports.length >= 3) break;
      const { id, resource_id } = incident;
      add.run(id, resource_id);
      const now = clock();
      const attempt = claim.get(now + retryIntervalMs, id, maxAttempts, now)?.attempts;
      if (typeof attempt !== "number") {
        const expired = { incident_id: id, resource_id, status: "failed", attempt: maxAttempts,
          checked_at: new Date(now).toISOString(), error: "The last shadow attempt was interrupted" };
        if (expire.run(JSON.stringify(expired), id, maxAttempts, now).changes) reports.push(expired);
        continue;
      }
      let report;
      let status = "complete";
      try {
        report = await replayService(snapshot, id, reasoner);
      } catch (error) {
        const retryable = error instanceof ModelRequestFailure && error.retryable;
        status = retryable && attempt < maxAttempts ? "pending" : "failed";
        report = { incident_id: id, resource_id, error: error instanceof ModelRequestFailure ?
          error.message : "The snapshot or shadow configuration could not be evaluated" };
      }
      const result = { ...report, status, attempt, checked_at: new Date(clock()).toISOString() };
      if (save.run(status, JSON.stringify(result), id, attempt).changes) reports.push(result);
    }
    return reports;
  } finally { db.close(); }
}

export async function readServiceRecords(url: URL): Promise<Snapshot> {
  const response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Records endpoint returned HTTP " + response.status);
  const snapshot = await response.json() as Snapshot;
  if (!snapshot || !["incidents", "audit_events", "resources", "evidence", "hypotheses"].every(
    table => Array.isArray(snapshot[table])
  )) throw new Error("Records endpoint did not return a runtime snapshot");
  return snapshot;
}
