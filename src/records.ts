import { DatabaseSync } from "node:sqlite";

const tables = [
  "incidents", "events", "incident_events", "hypotheses", "evidence", "hypothesis_evidence", "jobs", "wait_conditions",
  "tool_calls", "action_attempts", "approvals", "resource_locks", "budget_ledger", "audit_events", "resources", "resource_edges", "service_runbooks"
] as const;
const timestampFields = new Set([
  "opened_at", "updated_at", "timestamp", "observed_at", "collected_at", "due_at", "lease_expires_at",
  "created_at", "dispatched_at", "expires_at", "decided_at", "deadline", "first_good_at", "last_good_at", "acquired_at", "reviewed_at"
]);

export function readSnapshot(db: DatabaseSync) {
  db.exec("BEGIN");
  try {
    const records = Object.fromEntries(tables.map(table => [
      table, (table === "service_runbooks" && !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
        ? [] : db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all()).map(row =>
        Object.fromEntries(Object.entries(row).map(([field, value]) => [
          field, typeof value === "number" && timestampFields.has(field) ? new Date(value).toISOString() :
            typeof value === "string" && (field === "details" || table === "evidence" && field === "result" ||
              table === "service_runbooks" && ["tools", "source_evidence", "validation_evidence", "recovery_authorization"].includes(field)) ? JSON.parse(value) : value
        ])))
    ]));
    db.exec("COMMIT");
    return records;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function readLiveSnapshot(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=250");
    return readSnapshot(db);
  } finally {
    db.close();
  }
}
