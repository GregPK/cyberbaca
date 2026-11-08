CREATE TABLE resources (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL);
CREATE TABLE resource_edges (
  id TEXT PRIMARY KEY, source_resource_id TEXT NOT NULL REFERENCES resources(id),
  target_resource_id TEXT NOT NULL REFERENCES resources(id), type TEXT NOT NULL, provenance TEXT NOT NULL
);
INSERT INTO resources VALUES ('svc-app', 'Fixture HTTP app', 'service'), ('svc-db', 'Fixture SQLite dependency', 'service');
INSERT INTO resource_edges VALUES ('edge-app-db', 'svc-app', 'svc-db', 'DEPENDS_ON', 'declared');

CREATE TABLE incidents (
  id TEXT PRIMARY KEY, correlation_key TEXT NOT NULL, resource_id TEXT NOT NULL REFERENCES resources(id),
  summary TEXT NOT NULL, severity TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  parent_incident_id TEXT REFERENCES incidents(id), opened_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, outcome TEXT
);
CREATE UNIQUE INDEX one_active_incident ON incidents(correlation_key) WHERE state NOT IN ('RESOLVED', 'ESCALATED', 'CANCELLED');
CREATE TABLE events (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, type TEXT NOT NULL,
  resource_id TEXT NOT NULL REFERENCES resources(id), timestamp INTEGER NOT NULL, UNIQUE(source, source_id)
);
CREATE TABLE incident_events (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), event_id TEXT NOT NULL UNIQUE REFERENCES events(id)
);
CREATE TABLE hypotheses (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), claim TEXT NOT NULL,
  status TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(incident_id, claim)
);
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), name TEXT NOT NULL,
  fingerprint TEXT NOT NULL, status TEXT NOT NULL, duration_ms INTEGER, timestamp INTEGER NOT NULL,
  UNIQUE(incident_id, fingerprint)
);
CREATE TABLE evidence (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), tool_call_id TEXT UNIQUE REFERENCES tool_calls(id),
  title TEXT NOT NULL, source TEXT NOT NULL, result TEXT NOT NULL, observed_at INTEGER NOT NULL, collected_at INTEGER NOT NULL,
  provenance TEXT NOT NULL
);
CREATE TABLE hypothesis_evidence (
  id TEXT PRIMARY KEY, hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id), evidence_id TEXT NOT NULL REFERENCES evidence(id),
  type TEXT NOT NULL, UNIQUE(hypothesis_id, evidence_id)
);
CREATE TABLE jobs (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL UNIQUE REFERENCES incidents(id), continuation TEXT NOT NULL, due_at INTEGER NOT NULL,
  status TEXT NOT NULL, lease_owner TEXT, lease_expires_at INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX due_jobs ON jobs(status, due_at);
CREATE TABLE action_attempts (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), resource_id TEXT NOT NULL REFERENCES resources(id),
  contract TEXT NOT NULL, contract_version INTEGER NOT NULL, arguments_digest TEXT NOT NULL, intent TEXT NOT NULL,
  dispatch_status TEXT NOT NULL, result TEXT, idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  dispatched_at INTEGER
);
CREATE INDEX action_target ON action_attempts(resource_id, dispatched_at);
CREATE TABLE approvals (
  id TEXT PRIMARY KEY, action_attempt_id TEXT NOT NULL UNIQUE REFERENCES action_attempts(id), action_binding TEXT NOT NULL,
  approver TEXT, decision TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE TABLE wait_conditions (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), action_attempt_id TEXT REFERENCES action_attempts(id),
  job_id TEXT NOT NULL REFERENCES jobs(id), type TEXT NOT NULL, status TEXT NOT NULL, deadline INTEGER NOT NULL,
  resume_target TEXT NOT NULL, first_good_at INTEGER, last_good_at INTEGER, required_ms INTEGER NOT NULL
);
CREATE TABLE resource_locks (
  id TEXT PRIMARY KEY, resource_id TEXT NOT NULL UNIQUE REFERENCES resources(id), action_attempt_id TEXT NOT NULL REFERENCES action_attempts(id),
  acquired_at INTEGER NOT NULL, status TEXT NOT NULL
);
CREATE TABLE budget_ledger (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id), type TEXT NOT NULL, used INTEGER NOT NULL,
  limit_value INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(incident_id, type)
);
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY, incident_id TEXT REFERENCES incidents(id), action_attempt_id TEXT REFERENCES action_attempts(id),
  type TEXT NOT NULL, title TEXT NOT NULL, details TEXT, timestamp INTEGER NOT NULL
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO settings VALUES ('mutations_enabled','false');
