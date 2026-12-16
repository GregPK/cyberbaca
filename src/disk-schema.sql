CREATE TABLE disk_samples (
  resource_id TEXT NOT NULL REFERENCES resources(id),
  timestamp INTEGER NOT NULL,
  path TEXT NOT NULL,
  device TEXT NOT NULL,
  capacity_bytes INTEGER NOT NULL,
  used_bytes INTEGER NOT NULL,
  available_bytes INTEGER NOT NULL,
  threshold_pct REAL NOT NULL,
  PRIMARY KEY (resource_id, timestamp)
);
