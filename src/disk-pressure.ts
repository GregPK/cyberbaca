import { randomUUID } from "node:crypto";
import { readFile, stat, statfs } from "node:fs/promises";
import { resolve } from "node:path";
import type { Store } from "./store.ts";

type DiskSample = {
  timestamp: number; path: string; device: string; capacity_bytes: number;
  used_bytes: number; available_bytes: number; threshold_pct: number;
};
type DiskConfig = { resource: string; path: string; threshold: number; alertOnly?: boolean };

export function diskUsagePercent(sample: DiskSample) {
  const capacityForUsers = sample.used_bytes + sample.available_bytes;
  return capacityForUsers > 0 ? 100 * sample.used_bytes / capacityForUsers : 100;
}

export async function readDiskConfig(configPath: string): Promise<DiskConfig> {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  if (!config || typeof config.resource !== "string" || typeof config.path !== "string" ||
      !config.path.startsWith("/") || typeof config.threshold !== "number" ||
      (config.alertOnly !== undefined && typeof config.alertOnly !== "boolean")) {
    throw new Error("Disk configuration requires a resource, an absolute path, and a numeric threshold");
  }
  validateDiskConfig(config.resource, config.threshold);
  return config;
}

export async function sampleConfiguredDisk(store: Store, configPath: string) {
  const config = await readDiskConfig(configPath);
  return recordDiskSample(store, config.resource, await readDiskSample(config.path, config.threshold), config.alertOnly);
}

function validateDiskConfig(resource: string, threshold: number) {
  if (!/^disk-[a-z0-9][a-z0-9-]{0,57}$/.test(resource)) throw new Error("Disk resource IDs must start with disk-");
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 100) throw new Error("Disk threshold must be greater than 0 and at most 100");
}

export async function sampleDisk(store: Store, resource: string, selectedPath: string, threshold: number) {
  validateDiskConfig(resource, threshold);
  return recordDiskSample(store, resource, await readDiskSample(selectedPath, threshold));
}

export async function readDiskSample(selectedPath: string, threshold: number): Promise<DiskSample> {
  const path = resolve(selectedPath);
  const [filesystem, file] = await Promise.all([statfs(path, { bigint: true }), stat(path, { bigint: true })]);
  const capacity = Number(filesystem.blocks * filesystem.bsize);
  const used = Number((filesystem.blocks - filesystem.bfree) * filesystem.bsize);
  const available = Number(filesystem.bavail * filesystem.bsize);
  if (capacity <= 0 || ![capacity, used, available].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("Filesystem returned unsupported capacity values");
  }
  return { timestamp: Date.now(), path, device: String(file.dev),
    capacity_bytes: capacity, used_bytes: used, available_bytes: available, threshold_pct: threshold };
}

function diskIncident(store: Store, resource: string) {
  const latest = store.get<{ id: string; state: string }>(
    "SELECT id,state FROM incidents WHERE correlation_key=? ORDER BY rowid DESC LIMIT 1", "disk:" + resource);
  const active = latest?.state === "OPEN" || latest?.state === "INVESTIGATING" ? latest : undefined;
  return { latest, active };
}

function openDiskIncident(store: Store, resource: string, now: number, previous?: string) {
  const id = randomUUID();
  store.run(`INSERT INTO incidents (id,correlation_key,resource_id,summary,severity,state,parent_incident_id,opened_at,updated_at)
    VALUES (?, ?, ?, ?, 'medium','OPEN',?, ?, ?)`, id, "disk:" + resource, resource,
    resource + " disk pressure", previous ?? null, now, now);
  store.run(`INSERT INTO jobs (id,incident_id,continuation,due_at,status)
    VALUES (?, ?, 'inspect_disk_pressure', ?, 'queued')`, randomUUID(), id, now);
  return id;
}

function registerDiskResource(store: Store, resource: string) {
  store.run("INSERT OR IGNORE INTO resources VALUES (?, ?, 'filesystem')", resource, resource);
  if (store.get<{ type: string }>("SELECT type FROM resources WHERE id=?", resource)?.type !== "filesystem") {
    throw new Error("Resource ID is already in use");
  }
}

function oldestComparableSample(store: Store, resource: string, sample: DiskSample) {
  return store.get<DiskSample>(`SELECT * FROM disk_samples
    WHERE resource_id=? AND path=? AND device=? AND capacity_bytes=? AND timestamp>=? AND timestamp<?
    ORDER BY timestamp LIMIT 1`, resource, sample.path, sample.device, sample.capacity_bytes,
    sample.timestamp - 3_600_000, sample.timestamp);
}

export function recordDiskSample(store: Store, resource: string, sample: DiskSample, alertOnly = false) {
  return store.transaction(() => {
    const now = sample.timestamp;
    registerDiskResource(store, resource);
    const previous = store.get<DiskSample>("SELECT * FROM disk_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT 1", resource);
    if (previous && now <= previous.timestamp) return { resource, ignored: true };
    if (previous && previous.path !== sample.path) throw new Error("Use a new disk resource ID for a different path");
    store.run("INSERT INTO disk_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?)", resource, now, sample.path, sample.device,
      sample.capacity_bytes, sample.used_bytes, sample.available_bytes, sample.threshold_pct);
    store.run(`DELETE FROM disk_samples WHERE resource_id=? AND timestamp IN (
      SELECT timestamp FROM disk_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT -1 OFFSET 120)`, resource, resource);
    const { latest, active: incident } = diskIncident(store, resource);
    const usedPercent = diskUsagePercent(sample);
    const aboveThreshold = usedPercent >= sample.threshold_pct;
    let incidentId = incident?.id;
    if (aboveThreshold && !incident && !alertOnly) {
      incidentId = openDiskIncident(store, resource, now, latest?.id);
      recordDiskEvent(store, incidentId, resource, "disk_pressure", sample, oldestComparableSample(store, resource, sample));
    } else if (!aboveThreshold && incident && canResolveDisk(store, incident.id)) {
      const outcome = "Filesystem usage returned below the configured threshold";
      store.run("UPDATE incidents SET state='RESOLVED',outcome=?,updated_at=?,version=version+1 WHERE id=?", outcome, now, incident.id);
      store.run(`UPDATE jobs SET status='done',lease_owner=NULL,lease_expires_at=NULL,version=version+1
        WHERE incident_id=? AND status<>'done'`, incident.id);
      recordDiskEvent(store, incident.id, resource, "disk_recovered", sample);
    }
    return { resource, incident_id: incidentId ?? null, used_percent: usedPercent, above_threshold: aboveThreshold };
  });
}

function canResolveDisk(store: Store, incident: string) {
  return !store.get(`SELECT jobs.id FROM jobs JOIN audit_events ON audit_events.incident_id=jobs.incident_id
    WHERE jobs.incident_id=? AND jobs.status<>'done' AND audit_events.type='disk_alert_opened_externally'`, incident);
}

export function ingestDiskAlert(store: Store, resource: string, sourceId: string, now: number) {
  return store.transaction(() => {
    const duplicate = store.get<{ incident_id: string }>(`SELECT incident_id FROM incident_events JOIN events ON event_id=events.id
      WHERE source='alertmanager' AND source_id=?`, sourceId);
    if (duplicate) return { incident_id: duplicate.incident_id, duplicate: true };
    registerDiskResource(store, resource);
    const { latest, active } = diskIncident(store, resource);
    const incident = active?.id ?? openDiskIncident(store, resource, now, latest?.id);
    const event = randomUUID();
    store.run("INSERT INTO events VALUES (?, 'alertmanager', ?, 'disk_pressure', ?, ?)", event, sourceId, resource, now);
    store.run("INSERT INTO incident_events VALUES (?, ?, ?)", randomUUID(), incident, event);
    store.audit(now, incident, active ? "event_linked" : "disk_alert_opened_externally", "Alertmanager disk pressure alert received");
    return { incident_id: incident, duplicate: false };
  });
}

function recordDiskEvent(store: Store, incident: string, resource: string, type: string, sample: DiskSample, previous?: DiskSample) {
  const id = randomUUID();
  const now = sample.timestamp;
  const alert = type === "disk_pressure";
  const title = alert ? "Disk usage reached the configured threshold" : "Disk usage returned below the configured threshold";
  store.run("INSERT INTO events VALUES (?, 'disk_monitor', ?, ?, ?, ?)", id, id, type, resource, now);
  store.run("INSERT INTO incident_events VALUES (?, ?, ?)", randomUUID(), incident, id);
  store.saveEvidence(incident, title, alert ? "disk_alert" : "disk_recovery", { sample, previous }, now, now, "Filesystem statistics");
  store.audit(now, incident, type, title);
}

// Called inside the runtime's job lease transaction.
export function diagnoseDiskPressure(store: Store, incident: string, resource: string, now: number, fresh?: DiskSample) {
  const input = store.get<{ result: string }>("SELECT result FROM evidence WHERE incident_id=? AND source='disk_alert'", incident);
  const reading = fresh ? { sample: fresh, previous: oldestComparableSample(store, resource, fresh) } :
    input ? JSON.parse(input.result) as { sample: DiskSample; previous?: DiskSample } : null;
  if (!reading) {
    store.audit(now, incident, "disk_investigation_incomplete", "Disk alert evidence is unavailable");
    return;
  }
  const { sample, previous } = reading;
  const aboveThreshold = diskUsagePercent(sample) >= sample.threshold_pct;
  const usage = store.saveEvidence(incident, fresh ? "Filesystem usage at diagnosis" : "Filesystem usage at alert", "disk_usage",
    { ...sample, used_percent: diskUsagePercent(sample) }, sample.timestamp, now, "Filesystem statistics");
  store.saveHypothesis(incident, aboveThreshold ? "Filesystem usage reached the configured threshold" :
    "Filesystem usage is below the configured threshold", "supported", now, [[usage, "supports"]]);

  const elapsed = previous ? sample.timestamp - previous.timestamp : 0;
  const comparable = previous && previous.device === sample.device && previous.capacity_bytes === sample.capacity_bytes &&
    elapsed > 0 && elapsed <= 3_600_000;
  const change = comparable ? sample.used_bytes - previous.used_bytes : null;
  const growth = store.saveEvidence(incident, "Recent filesystem usage change", "disk_growth", {
    used_bytes_change: change, interval_ms: comparable ? elapsed : null
  }, sample.timestamp, now, "Filesystem sample history");
  const status = change === null ? "inconclusive" : change > 0 ? "supported" : "contradicted";
  store.saveHypothesis(incident, "Filesystem usage increased between recent samples", status, now,
    [[growth, change === null ? "examined" : change > 0 ? "supports" : "contradicts"]]);
  store.audit(now, incident, "disk_diagnosed", "Recorded filesystem pressure diagnosis", null,
    { cause: aboveThreshold ? "disk_pressure" : "disk_below_threshold", evidence: change !== null && change > 0 ? [usage, growth] : [usage] });
}
