CREATE TABLE service_runbooks (
  id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resources(id),
  source_incident_id TEXT NOT NULL REFERENCES incidents(id),
  cause TEXT NOT NULL CHECK(cause IN ('container_stopped','running_upstream_failed','upstream_healthy','dependency_overlap')),
  trigger TEXT NOT NULL DEFAULT 'monitored_http_failure' CHECK(trigger='monitored_http_failure'),
  verification TEXT NOT NULL DEFAULT 'three_consecutive_http_successes' CHECK(verification='three_consecutive_http_successes'),
  dependency_resource_id TEXT REFERENCES resources(id),
  config_fingerprint TEXT NOT NULL,
  tools TEXT NOT NULL,
  source_evidence TEXT NOT NULL,
  validation_incident_id TEXT REFERENCES incidents(id),
  validation_evidence TEXT,
  status TEXT NOT NULL CHECK(status IN ('candidate','validated','approved','disabled')),
  reviewer TEXT,
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK(validation_incident_id IS NULL OR validation_incident_id<>source_incident_id),
  CHECK(status NOT IN ('validated','approved') OR (validation_incident_id IS NOT NULL AND validation_evidence IS NOT NULL)),
  CHECK(status<>'approved' OR (reviewer IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK(cause<>'dependency_overlap' OR dependency_resource_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_approved_service_runbook ON service_runbooks(resource_id) WHERE status='approved';
