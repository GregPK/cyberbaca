INSERT INTO resources VALUES ('svc-homepage', 'Homepage', 'service');

CREATE TABLE monitor_state (
  resource_id TEXT PRIMARY KEY REFERENCES resources(id),
  endpoint TEXT NOT NULL,
  last_sample_at INTEGER NOT NULL,
  consecutive_failures INTEGER NOT NULL,
  consecutive_successes INTEGER NOT NULL
);
CREATE TABLE monitor_samples (
  resource_id TEXT NOT NULL REFERENCES resources(id),
  timestamp INTEGER NOT NULL,
  endpoint TEXT NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('healthy', 'http_error', 'timeout', 'connection_error')),
  PRIMARY KEY (resource_id, timestamp)
);
