import { randomUUID } from "node:crypto";
import { Store } from "./store.ts";
import { probeHttp } from "./service-diagnostics.ts";
import type { HttpSample as Sample } from "./service-diagnostics.ts";
import type { MonitorTarget } from "./monitor-config.ts";

const threshold = 3;
export const monitorIntervalMs = 30_000;
const retention = 120;

type MonitorState = {
  endpoint: string;
  last_sample_at: number;
  consecutive_failures: number;
  consecutive_successes: number;
};

export function monitorStatus(store: Store, resource: string) {
  const state = store.get<MonitorState>("SELECT * FROM monitor_state WHERE resource_id=?", resource);
  const recent = store.all<Sample>("SELECT * FROM monitor_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT 10", resource);
  return {
    monitor: resource,
    endpoint: state?.endpoint ?? null,
    consecutive_failures: state?.consecutive_failures ?? 0,
    consecutive_successes: state?.consecutive_successes ?? 0,
    recent_samples: recent.map(sample => ({ ...sample, timestamp: new Date(sample.timestamp).toISOString() }))
  };
}

export class ServiceMonitor {
  readonly store: Store;
  readonly target: MonitorTarget;
  readonly clock: () => number;

  constructor(store: Store, target: MonitorTarget, clock = Date.now) {
    this.store = store;
    this.target = target;
    this.clock = clock;
  }

  async poll() {
    const sample = await probeHttp(this.target.probe, this.clock);
    return this.store.transaction(() => this.record(sample));
  }

  private record(sample: Sample) {
    const { id: resource, name } = this.target;
    const correlation = "monitor:" + resource;
    const { timestamp: now, endpoint } = sample;
    const state = this.store.get<MonitorState>("SELECT * FROM monitor_state WHERE resource_id=?", resource);
    const gap = state ? now - state.last_sample_at : Infinity;
    if (gap < monitorIntervalMs) return null;
    const continuous = state?.endpoint === endpoint && gap <= monitorIntervalMs * 2;
    const successes = sample.outcome === "healthy" ? (continuous ? state.consecutive_successes : 0) + 1 : 0;
    const failures = sample.outcome === "healthy" ? 0 : (continuous ? state.consecutive_failures : 0) + 1;
    this.store.run(`INSERT INTO resources VALUES (?, ?, 'service')
      ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`, resource, name);
    this.store.run("INSERT INTO monitor_samples VALUES (?, ?, ?, ?, ?, ?)",
      resource, now, endpoint, sample.http_status, sample.latency_ms, sample.outcome);
    this.store.run(`INSERT INTO monitor_state VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(resource_id) DO UPDATE SET endpoint=excluded.endpoint, last_sample_at=excluded.last_sample_at,
        consecutive_failures=excluded.consecutive_failures, consecutive_successes=excluded.consecutive_successes`,
      resource, endpoint, now, failures, successes);
    this.store.run(`DELETE FROM monitor_samples WHERE resource_id=? AND timestamp IN (
      SELECT timestamp FROM monitor_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT -1 OFFSET ?)`,
      resource, resource, retention);

    const previous = this.store.get<{ id: string; state: string }>(
      "SELECT id, state FROM incidents WHERE correlation_key=? ORDER BY rowid DESC LIMIT 1", correlation);
    const active = previous?.state === "OPEN" || previous?.state === "INVESTIGATING";
    if (failures >= threshold && !active) {
      const id = randomUUID();
      this.store.run(`INSERT INTO incidents (id, correlation_key, resource_id, summary, severity, state, parent_incident_id, opened_at, updated_at)
        VALUES (?, ?, ?, ?, 'medium', 'OPEN', ?, ?, ?)`, id, correlation, resource, name + " HTTP check failed", previous?.id ?? null, now, now);
      this.transitionEvidence(id, now, "http_unhealthy", name + " health check failed");
      this.queueInvestigation(id, now);
    } else if (successes >= threshold && previous && active) {
      const message = name + " passed three consecutive HTTP checks";
      this.store.run("UPDATE incidents SET state='RESOLVED', outcome=?, updated_at=?, version=version+1 WHERE id=?",
        message, now, previous.id);
      this.store.run(`UPDATE jobs SET status='done', lease_owner=NULL, lease_expires_at=NULL, version=version+1
        WHERE incident_id=? AND status<>'done'`, previous.id);
      this.transitionEvidence(previous.id, now, "http_recovered", message);
    } else if (failures > 0 && previous && active) {
      // An outage from before the scheduler integration may have no job.
      const legacy = this.store.get("SELECT id FROM audit_events WHERE incident_id=? AND type='homepage_diagnosed'", previous.id);
      if (!legacy) this.queueInvestigation(previous.id, now);
    }
    return sample;
  }

  private queueInvestigation(incident: string, now: number) {
    if (this.target.container || this.target.upstream) {
      this.store.run(`INSERT OR IGNORE INTO jobs (id, incident_id, continuation, due_at, status)
        VALUES (?, ?, 'inspect_http_service', ?, 'queued')`, randomUUID(), incident, now);
    }
  }

  private transitionEvidence(incident: string, now: number, type: string, title: string) {
    const resource = this.target.id;
    const event = randomUUID();
    this.store.run("INSERT INTO events VALUES (?, 'http_monitor', ?, ?, ?, ?)", event, event, type, resource, now);
    this.store.run("INSERT INTO incident_events VALUES (?, ?, ?)", randomUUID(), incident, event);
    const samples = this.store.all<Sample>(
      "SELECT * FROM monitor_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT ?", resource, threshold).reverse();
    this.store.saveEvidence(incident, title, "http_monitor",
      samples.map(sample => ({ ...sample, timestamp: new Date(sample.timestamp).toISOString() })), now, now, "Read-only HTTP monitor");
    this.store.audit(now, incident, type, title);
  }
}
