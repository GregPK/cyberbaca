import { randomUUID } from "node:crypto";
import { Store } from "./store.ts";
import { probeHttp, toolsForService } from "./service-diagnostics.ts";
import type { HttpSample as Sample } from "./service-diagnostics.ts";
import type { MonitorTarget } from "./monitor-config.ts";
import { discoverRunbook } from "./runbooks.ts";

const threshold = 3;
export const monitorIntervalMs = 30_000;
export const dependencyEvidenceMaxAgeMs = monitorIntervalMs * 3;
const retention = 120;
const dependencyEdgePrefix = "monitor-dependency:";

type MonitorState = {
  endpoint: string;
  last_sample_at: number;
  consecutive_failures: number;
  consecutive_successes: number;
};

export async function pollMonitoredServices(store: Store, targets: MonitorTarget[], clock = Date.now) {
  const readings = await Promise.all(targets.map(target => probeHttp(target.probe, clock)));
  return store.transaction(() => {
    const samples = targets.map((target, index) => ({
      resource: target.id, sample: new ServiceMonitor(store, target, clock).record(readings[index])
    }));
    const now = clock();
    const byId = new Map(targets.map(target => [target.id, target]));
    const observed = new Map(samples.map(({ resource, sample }) => [resource, sample]));
    const edges = new Set<string>();
    for (const target of targets) {
      for (const dependency of target.dependsOn ?? []) {
        const upstream = byId.get(dependency)!;
        const edge = dependencyEdgePrefix + target.id + ":" + upstream.id;
        edges.add(edge);
        for (const resource of [target, upstream]) {
          store.run(`INSERT INTO resources VALUES (?, ?, 'service')
            ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`, resource.id, resource.name);
        }
        store.run("INSERT OR IGNORE INTO resource_edges VALUES (?, ?, ?, 'DEPENDS_ON', 'declared')",
          edge, target.id, upstream.id);
        const sample = observed.get(target.id);
        if (sample && sample.outcome !== "healthy") {
          recordDependencyFinding(store, target.id, sample, upstream, observed.get(upstream.id), targets, observed, now);
        }
      }
    }
    for (const row of store.all<{ id: string }>("SELECT id FROM resource_edges WHERE id GLOB ?", dependencyEdgePrefix + "*")) {
      if (!edges.has(row.id)) store.run("DELETE FROM resource_edges WHERE id=?", row.id);
    }
    return samples;
  });
}

function activeMonitorIncident(store: Store, resource: string) {
  return store.get<{ id: string }>("SELECT id FROM incidents WHERE correlation_key=? AND state IN ('OPEN','INVESTIGATING','WAITING_APPROVAL','EXECUTING','VERIFYING')",
    "monitor:" + resource)?.id;
}

function recordDependencyFinding(store: Store, resource: string, sample: Sample, upstream: MonitorTarget,
  upstreamSample: Sample | null | undefined, targets: MonitorTarget[], observed: Map<string, Sample | null>, now: number) {
  const incident = activeMonitorIncident(store, resource);
  if (!incident) return;
  const state = store.get<MonitorState>("SELECT * FROM monitor_state WHERE resource_id=?", resource);
  if (state?.last_sample_at !== sample.timestamp || state.endpoint !== sample.endpoint) return;

  const upstreamState = store.get<MonitorState>("SELECT * FROM monitor_state WHERE resource_id=?", upstream.id);
  const current = upstreamSample && upstreamState?.last_sample_at === upstreamSample.timestamp &&
    upstreamState.endpoint === upstreamSample.endpoint && upstreamSample.endpoint === upstream.probe.url.href &&
    Math.abs(sample.timestamp - upstreamSample.timestamp) <= monitorIntervalMs
    ? upstreamSample : null;
  const relatedIncident = current && current.outcome !== "healthy" && (upstreamState?.consecutive_failures ?? 0) >= threshold
    ? activeMonitorIncident(store, upstream.id) ?? null : null;
  const finding = relatedIncident ? "overlapping_failure" : current?.outcome === "healthy" ? "healthy" : "inconclusive";
  const peers = relatedIncident && current ? targets.flatMap(peer => {
    if (peer.id === resource || !peer.dependsOn?.includes(upstream.id)) return [];
    const check = observed.get(peer.id);
    if (!check || check.outcome === "healthy" || Math.abs(check.timestamp - current.timestamp) > monitorIntervalMs) return [];
    const peerIncident = activeMonitorIncident(store, peer.id);
    return peerIncident ? [{ resource_id: peer.id, incident_id: peerIncident, check: exportCheck(check) }] : [];
  }) : [];
  const peerIds = peers.map(peer => peer.incident_id).sort();
  const previous = store.get<{ finding: string; related_incident_id: string | null; observed_at: number;
    service_endpoint: string; dependency_endpoint: string | null; peer_ids: string | null }>(`SELECT observed_at,
    json_extract(result,'$.finding') AS finding, json_extract(result,'$.related_incident_id') AS related_incident_id,
    json_extract(result,'$.service_check.endpoint') AS service_endpoint,
    json_extract(result,'$.dependency_check.endpoint') AS dependency_endpoint,
    json_extract(result,'$.peer_incident_ids') AS peer_ids
    FROM evidence WHERE incident_id=? AND source='dependency_health' AND json_extract(result,'$.dependency_resource_id')=?
    ORDER BY rowid DESC LIMIT 1`, incident, upstream.id);
  const changed = previous?.finding !== finding || previous.related_incident_id !== relatedIncident ||
    previous.service_endpoint !== sample.endpoint || previous.dependency_endpoint !== (current?.endpoint ?? null) ||
    (previous.peer_ids ?? "[]") !== JSON.stringify(peerIds);
  let resume = changed;
  if (!changed) {
    if (sample.timestamp - previous!.observed_at <= monitorIntervalMs * 2) return;
    const job = store.get<{ status: string }>("SELECT status FROM jobs WHERE incident_id=?", incident);
    if (!job) return;
    if (job.status === "done") {
      const diagnosis = store.get<{ dependency_evidence: string | null }>(`SELECT
        json_extract(details,'$.dependency_evidence') AS dependency_evidence FROM audit_events
        WHERE incident_id=? AND type IN ('service_diagnosed','service_investigation_incomplete')
        ORDER BY rowid DESC LIMIT 1`, incident);
      if (diagnosis?.dependency_evidence) return;
      resume = true;
    }
  }

  const evidence = store.saveEvidence(incident, "Dependency check for " + upstream.name, "dependency_health", {
    finding, dependency_resource_id: upstream.id, dependency_name: upstream.name,
    related_incident_id: relatedIncident, service_check: exportCheck(sample), dependency_check: current && exportCheck(current),
    peer_incident_ids: peerIds, peer_checks: peers
  }, sample.timestamp, now, "Declared dependency and recorded HTTP checks");
  const claim = "HTTP failure overlapped with a sustained failure of dependency " + upstream.id;
  const hypothesis = store.get<{ id: string }>("SELECT id FROM hypotheses WHERE incident_id=? AND claim=?", incident, claim);
  if (hypothesis) store.run("DELETE FROM hypothesis_evidence WHERE hypothesis_id=?", hypothesis.id);
  const status = relatedIncident ? "supported" : finding === "healthy" ? "contradicted" : "inconclusive";
  const relation = relatedIncident ? "supports" : finding === "healthy" ? "contradicts" : "examined";
  store.saveHypothesis(incident, claim, status, now, [[evidence, relation]]);
  store.audit(now, incident, "dependency_checked", "Recorded dependency check for " + upstream.name, null, { evidence_id: evidence });
  if (resume) {
    store.run(`UPDATE jobs SET status='queued', due_at=?, version=version+1
      WHERE incident_id=? AND continuation='inspect_http_service' AND status='done'`, now, incident);
  }
}

function exportCheck(sample: Sample) {
  return { ...sample, timestamp: new Date(sample.timestamp).toISOString() };
}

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

  // The caller records samples and their dependency findings in one transaction.
  record(sample: Sample) {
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
    const investigating = previous?.state === "OPEN" || previous?.state === "INVESTIGATING";
    const active = investigating || ["WAITING_APPROVAL", "EXECUTING", "VERIFYING"].includes(previous?.state ?? "");
    if (failures >= threshold && !active) {
      const id = randomUUID();
      this.store.run(`INSERT INTO incidents (id, correlation_key, resource_id, summary, severity, state, parent_incident_id, opened_at, updated_at)
        VALUES (?, ?, ?, ?, 'medium', 'OPEN', ?, ?, ?)`, id, correlation, resource, name + " HTTP check failed", previous?.id ?? null, now, now);
      this.transitionEvidence(id, now, "http_unhealthy", name + " health check failed");
      this.queueInvestigation(id, now);
    } else if (successes >= threshold && previous && (investigating || previous.state === "WAITING_APPROVAL")) {
      const message = name + " passed three consecutive HTTP checks";
      if (previous.state === "WAITING_APPROVAL") {
        const action = this.store.get<{ id: string }>("SELECT id FROM action_attempts WHERE incident_id=? AND dispatch_status='awaiting_approval'", previous.id);
        if (action) {
          this.store.run("UPDATE action_attempts SET dispatch_status='cancelled', result=?, updated_at=? WHERE id=?", message, now, action.id);
          this.store.run("UPDATE approvals SET decision='cancelled' WHERE action_attempt_id=? AND decision='pending'", action.id);
          this.store.audit(now, previous.id, "action_cancelled", "Service recovered before dispatch", action.id);
        }
      }
      this.store.run("UPDATE incidents SET state='RESOLVED', outcome=?, updated_at=?, version=version+1 WHERE id=?",
        message, now, previous.id);
      this.store.run(`UPDATE jobs SET status='done', lease_owner=NULL, lease_expires_at=NULL, version=version+1
        WHERE incident_id=? AND status<>'done'`, previous.id);
      this.transitionEvidence(previous.id, now, "http_recovered", message);
      discoverRunbook(this.store, previous.id, now);
    } else if (failures > 0 && previous && investigating) {
      // An outage from before the scheduler integration may have no job.
      const legacy = this.store.get("SELECT id FROM audit_events WHERE incident_id=? AND type='homepage_diagnosed'", previous.id);
      if (!legacy) this.queueInvestigation(previous.id, now);
    }
    return sample;
  }

  private queueInvestigation(incident: string, now: number) {
    if (toolsForService(this.target).length || this.target.dependsOn?.length) {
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
      samples.map(exportCheck), now, now, "Read-only HTTP monitor");
    this.store.audit(now, incident, type, title);
  }
}
