import { randomUUID } from "node:crypto";
import { Store } from "./store.ts";
import { httpEndpoint, probeHttp, readHomepageState, stateAtHttpCheck } from "./homepage-diagnostics.ts";
import type { HttpSample as Sample } from "./homepage-diagnostics.ts";

const resource = "svc-homepage";
const correlation = "monitor:" + resource;
const threshold = 3;
export const monitorIntervalMs = 30_000;
const retention = 120;
type Diagnostics = { upstream?: string; containerStatePath?: string };
type HypothesisStatus = "supported" | "contradicted" | "inconclusive";
type EvidenceLink = [id: string | null, relation: "supports" | "contradicts" | "examined"];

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
  readonly upstream: URL | undefined;
  readonly containerStatePath: string | undefined;

  constructor(store: Store, endpoint: string, clock = Date.now, diagnostics: Diagnostics = {}) {
    this.store = store;
    this.clock = clock;
    this.endpoint = httpEndpoint(endpoint);
    this.upstream = diagnostics.upstream ? httpEndpoint(diagnostics.upstream) : undefined;
    this.containerStatePath = diagnostics.containerStatePath;
    if (this.upstream && this.upstream.hostname !== this.endpoint.hostname) {
      throw new Error("The Homepage upstream must use the monitored hostname");
    }
  }

  async poll() {
    const sample = await probeHttp(this.endpoint, this.clock);
    const result = this.store.transaction(() => this.record(sample));
    if (!result) return null;
    if (result.diagnose && (this.upstream || this.containerStatePath)) {
      await this.diagnose(result.diagnose, sample);
    }
    return sample;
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
      return { diagnose: id };
    } else if (successes >= threshold && previous?.state === "OPEN") {
      const message = "Homepage passed three consecutive HTTP checks";
      this.store.run("UPDATE incidents SET state='RESOLVED', outcome=?, updated_at=?, version=version+1 WHERE id=?",
        message, now, previous.id);
      this.transitionEvidence(previous.id, now, "http_recovered", message);
    }
    return { diagnose: failures > 0 && previous?.state === "OPEN" && !this.hasDiagnosis(previous.id) ? previous.id : null };
  }

  private hasDiagnosis(incident: string) {
    return this.store.get("SELECT id FROM audit_events WHERE incident_id=? AND type='homepage_diagnosed'", incident);
  }

  private async diagnose(incident: string, failed: Sample) {
    const [upstream, container] = await Promise.all([
      this.upstream ? probeHttp(this.upstream, this.clock, this.endpoint.hostname) : null,
      readHomepageState(this.containerStatePath, failed.timestamp)
    ]);
    const observed = this.clock();
    const state = stateAtHttpCheck(container, failed.timestamp);
    this.store.transaction(() => {
      const current = this.store.get<{ state: string; opened_at: number }>("SELECT state, opened_at FROM incidents WHERE id=?", incident);
      if (current?.state !== "OPEN" || this.hasDiagnosis(incident)) return;
      const proxyId = current.opened_at === failed.timestamp ? this.store.get<{ id: string }>(
        "SELECT id FROM evidence WHERE incident_id=? AND source='homepage_http' ORDER BY rowid LIMIT 1", incident)!.id :
        this.saveEvidence(incident, "Reverse-proxied HTTP check at diagnosis", "homepage_proxy_http",
          { ...failed, timestamp: new Date(failed.timestamp).toISOString() }, failed.timestamp, observed);
      const containerId = this.containerStatePath ? this.saveEvidence(incident, "Homepage container state", "homepage_container_state",
        { sample: container, state_at_http_check: state }, container ? Date.parse(container.observed_at) : observed, observed) : null;
      const upstreamId = upstream ? this.saveEvidence(incident, "Direct Homepage HTTP check", "homepage_upstream_http",
        { ...upstream, timestamp: new Date(upstream.timestamp).toISOString() }, upstream.timestamp, observed) : null;

      this.saveHypothesis(incident, "Homepage container was stopped during the failed proxy check",
        state === "stopped" ? "supported" : state === "running" ? "contradicted" : "inconclusive", observed, proxyId,
        [[containerId, state === "stopped" ? "supports" : state === "running" ? "contradicts" : "examined"]]);
      const directFailed = upstream && upstream.outcome !== "healthy";
      const runningAndFailed = state === "running" && directFailed;
      this.saveHypothesis(incident, "Homepage was running but its direct endpoint failed",
        runningAndFailed ? "supported" : state === "stopped" || upstream?.outcome === "healthy" ? "contradicted" : "inconclusive",
        observed, proxyId, [
          [containerId, state === "stopped" ? "contradicts" : runningAndFailed ? "supports" : "examined"],
          [upstreamId, upstream?.outcome === "healthy" ? "contradicts" : runningAndFailed ? "supports" : "examined"]
        ]);
      this.saveHypothesis(incident, "Homepage responded directly after the reverse-proxied check failed",
        upstream ? upstream.outcome === "healthy" ? "supported" : "contradicted" : "inconclusive", observed, proxyId,
        [[upstreamId, upstream?.outcome === "healthy" ? "supports" : "contradicts"]]);
      this.store.audit(observed, incident, "homepage_diagnosed", "Recorded read-only Homepage hypotheses");
    });
  }

  private saveEvidence(incident: string, title: string, source: string, result: unknown, observed: number, collected: number) {
    const id = randomUUID();
    this.store.run(`INSERT INTO evidence (id, incident_id, title, source, result, observed_at, collected_at, provenance)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'Homepage monitor')`, id, incident, title, source, JSON.stringify(result), observed, collected);
    return id;
  }

  private saveHypothesis(incident: string, claim: string, status: HypothesisStatus, now: number, proxy: string, evidence: EvidenceLink[]) {
    const id = randomUUID();
    this.store.run("INSERT INTO hypotheses VALUES (?, ?, ?, ?, ?)", id, incident, claim, status, now);
    this.store.run("INSERT INTO hypothesis_evidence VALUES (?, ?, ?, 'context')", randomUUID(), id, proxy);
    for (const [reference, relation] of evidence) {
      if (reference) this.store.run("INSERT INTO hypothesis_evidence VALUES (?, ?, ?, ?)", randomUUID(), id, reference, relation);
    }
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
