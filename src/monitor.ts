import { randomUUID } from "node:crypto";
import { Store } from "./store.ts";

const resource = "svc-homepage";
const correlation = "monitor:" + resource;
const threshold = 3;
export const monitorIntervalMs = 30_000;
const timeoutMs = 5_000;
const retention = 120;

type Sample = {
  timestamp: number;
  endpoint: string;
  http_status: number | null;
  latency_ms: number;
  outcome: "healthy" | "http_error" | "timeout" | "connection_error";
};

type MonitorState = {
  endpoint: string;
  last_sample_at: number;
  consecutive_failures: number;
  consecutive_successes: number;
};

export function monitorStatus(store: Store) {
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

export class HomepageMonitor {
  readonly endpoint: URL;
  readonly store: Store;
  readonly clock: () => number;

  constructor(store: Store, endpoint: string, clock = Date.now) {
    this.store = store;
    this.clock = clock;
    this.endpoint = new URL(endpoint);
    if (!["http:", "https:"].includes(this.endpoint.protocol) || this.endpoint.username || this.endpoint.password ||
        this.endpoint.search || this.endpoint.hash) {
      throw new Error("SRE_MONITOR_URL must be an HTTP(S) URL without credentials, a query, or a fragment");
    }
  }

  async poll() {
    const started = performance.now();
    const timeout = AbortSignal.timeout(timeoutMs);
    let status: number | null = null;
    let outcome: Sample["outcome"];
    try {
      const response = await fetch(this.endpoint, {
        method: "GET", redirect: "manual", signal: timeout, cache: "no-store"
      });
      status = response.status;
      outcome = response.ok ? "healthy" : "http_error";
      // The response body is neither stored nor sent to a model.
      void response.body?.cancel().catch(() => undefined);
    } catch {
      outcome = timeout.aborted ? "timeout" : "connection_error";
    }

    const sample: Sample = {
      timestamp: this.clock(), endpoint: this.endpoint.href, http_status: status,
      latency_ms: Math.round(performance.now() - started), outcome
    };
    return this.store.transaction(() => this.record(sample));
  }

  private record(sample: Sample) {
    const { timestamp: now, endpoint } = sample;
    const state = this.store.get<MonitorState>("SELECT * FROM monitor_state WHERE resource_id=?", resource);
    const gap = state ? now - state.last_sample_at : Infinity;
    if (gap < monitorIntervalMs) return null;
    const continuous = state?.endpoint === endpoint && gap <= monitorIntervalMs * 2;
    const successes = sample.outcome === "healthy" ? (continuous ? state.consecutive_successes : 0) + 1 : 0;
    const failures = sample.outcome === "healthy" ? 0 : (continuous ? state.consecutive_failures : 0) + 1;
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
    if (failures >= threshold && previous?.state !== "OPEN") {
      const id = randomUUID();
      this.store.run(`INSERT INTO incidents (id, correlation_key, resource_id, summary, severity, state, parent_incident_id, opened_at, updated_at)
        VALUES (?, ?, ?, 'Homepage HTTP check failed', 'medium', 'OPEN', ?, ?, ?)`, id, correlation, resource, previous?.id ?? null, now, now);
      this.transitionEvidence(id, now, "http_unhealthy", "Homepage health check failed");
    } else if (successes >= threshold && previous?.state === "OPEN") {
      const message = "Homepage passed three consecutive HTTP checks";
      this.store.run("UPDATE incidents SET state='RESOLVED', outcome=?, updated_at=?, version=version+1 WHERE id=?",
        message, now, previous.id);
      this.transitionEvidence(previous.id, now, "http_recovered", message);
    }
    return sample;
  }

  private transitionEvidence(incident: string, now: number, type: string, title: string) {
    const event = randomUUID();
    this.store.run("INSERT INTO events VALUES (?, 'homepage_http', ?, ?, ?, ?)", event, event, type, resource, now);
    this.store.run("INSERT INTO incident_events VALUES (?, ?, ?)", randomUUID(), incident, event);
    const samples = this.store.all<Sample>(
      "SELECT * FROM monitor_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT ?", resource, threshold).reverse();
    this.store.run(`INSERT INTO evidence (id, incident_id, title, source, result, observed_at, collected_at, provenance)
      VALUES (?, ?, ?, 'homepage_http', ?, ?, ?, 'Read-only HTTP monitor')`,
      randomUUID(), incident, title,
      JSON.stringify(samples.map(sample => ({ ...sample, timestamp: new Date(sample.timestamp).toISOString() }))), now, now);
    this.store.audit(now, incident, type, title);
  }
}
