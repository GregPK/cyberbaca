import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

export const tables = [
  "incidents", "events", "incident_events", "hypotheses", "evidence", "hypothesis_evidence", "jobs", "wait_conditions",
  "tool_calls", "action_attempts", "approvals", "resource_locks", "budget_ledger", "audit_events", "resources", "resource_edges"
] as const;
const timestampFields = new Set([
  "opened_at", "updated_at", "timestamp", "observed_at", "collected_at", "due_at", "lease_expires_at",
  "created_at", "dispatched_at", "expires_at", "decided_at", "deadline", "first_good_at", "last_good_at", "acquired_at"
]);
export type Job = { id: string; incident_id: string; continuation: string; lease_owner: string; version: number };
export type Incident = {
  id: string; resource_id: string; state: string; outcome: string | null; updated_at: number;
};
export type Action = {
  id: string; incident_id: string; resource_id: string; contract: string; contract_version: number;
  arguments_digest: string; dispatch_status: string; idempotency_key: string; dispatched_at: number | null;
};
export type HypothesisStatus = "supported" | "contradicted" | "inconclusive";
export type EvidenceLink = [id: string | null, relation: "supports" | "contradicts" | "examined" | "context"];

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
    this.transaction(() => {
      const current = this.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
      if (current === 0) {
        this.db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
      }
      if (current === 0 || current === 1) {
        this.db.exec(readFileSync(new URL("./monitor-schema.sql", import.meta.url), "utf8"));
        this.db.exec("PRAGMA user_version=2");
      } else if (current !== 2) {
        throw new Error("Unsupported SQLite schema version");
      }
    });
  }

  close() { this.db.close(); }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }

  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  audit(now: number, incident: string | null, type: string, title: string, action: string | null = null, details: unknown = null) {
    this.run("INSERT INTO audit_events VALUES (?, ?, ?, ?, ?, ?, ?)",
      randomUUID(), incident, action, type, title, details === null ? null : JSON.stringify(details), now);
  }

  saveEvidence(incident: string, title: string, source: string, result: unknown, observed: number, collected: number,
    provenance: string, toolCall: string | null = null) {
    const id = randomUUID();
    this.run("INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, incident, toolCall, title, source, JSON.stringify(result), observed, collected, provenance);
    return id;
  }

  saveHypothesis(incident: string, claim: string, status: HypothesisStatus, now: number, links: EvidenceLink[]) {
    this.run(`INSERT INTO hypotheses VALUES (?, ?, ?, ?, ?) ON CONFLICT(incident_id,claim)
      DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`, randomUUID(), incident, claim, status, now);
    const hypothesis = this.get<{ id: string }>("SELECT id FROM hypotheses WHERE incident_id=? AND claim=?", incident, claim)!;
    for (const [evidence, relation] of links) {
      if (evidence) this.run("INSERT OR IGNORE INTO hypothesis_evidence VALUES (?, ?, ?, ?)",
        randomUUID(), hypothesis.id, evidence, relation);
    }
  }

  snapshot() {
    return this.transaction(() => Object.fromEntries(tables.map(table => [
      table, this.all<Record<string, unknown>>("SELECT * FROM " + table + " ORDER BY rowid").map(row =>
        Object.fromEntries(Object.entries(row).map(([field, value]) => [
          field, typeof value === "number" && timestampFields.has(field) ? new Date(value).toISOString() :
            typeof value === "string" && (field === "details" || table === "evidence" && field === "result") ? JSON.parse(value) : value
        ])))
    ])));
  }
}
