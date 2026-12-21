import { createHash } from "node:crypto";
import type { Store, Action } from "./store.ts";
import type { ContainerSelector, MonitorTarget } from "./monitor-config.ts";
import { probeHttp, serviceObservation } from "./service-diagnostics.ts";
import type { HttpSample } from "./service-diagnostics.ts";
import { serviceTools, validateServiceConclusion } from "./service-investigation.ts";
import type { ServiceTool } from "./service-investigation.ts";
import { restartDigest, restartFingerprint, validRestartArguments } from "./remediation.ts";
import type { ContainerIdentity, RemediationBroker, RestartArguments } from "./remediation.ts";

export function diagnosticFingerprint(target: MonitorTarget) {
  return createHash("sha256").update(JSON.stringify(target, (key, value) =>
    ["dependsOn", "remediation"].includes(key) ? undefined : value)).digest("hex");
}

export type ServiceActionProbes = {
  target: string;
  fingerprint: string;
  diagnosticFingerprint: string;
  selector: ContainerSelector;
  container: ContainerIdentity | null;
  monitored: HttpSample;
  upstream: HttpSample;
};

export async function serviceActionProbes(target: MonitorTarget | undefined, broker: RemediationBroker | undefined,
  clock: () => number): Promise<ServiceActionProbes | null> {
  if (!target?.remediation || !target.container || !target.upstream || !broker) return null;
  try {
    const [container, monitored, upstream] = await Promise.all([
      broker.inspect(target.id), probeHttp(target.probe, clock), probeHttp(target.upstream, clock)
    ]);
    return { target: target.id, fingerprint: restartFingerprint(target), diagnosticFingerprint: diagnosticFingerprint(target),
      selector: target.container, container, monitored, upstream };
  } catch { return null; }
}

export function readRestartArguments(store: Store, action: Action): RestartArguments | undefined {
  const record = store.get<{ details: string }>("SELECT details FROM audit_events WHERE action_attempt_id=? AND type='restart_arguments'", action.id);
  if (!record) return;
  const args = JSON.parse(record.details);
  if (validRestartArguments(args) && args.resource === action.resource_id && restartDigest(args) === action.arguments_digest) return args;
}

export function restartEvidence(store: Store, incident: string, fingerprint: string, now: number, lifetime: number) {
  const diagnosis = store.get<{ details: string }>(`SELECT details FROM audit_events WHERE incident_id=? AND type='service_diagnosed'
    ORDER BY rowid DESC LIMIT 1`, incident);
  if (!diagnosis) return [];
  const decision = JSON.parse(diagnosis.details);
  if (!["container_stopped", "running_upstream_failed"].includes(decision.cause) || !Array.isArray(decision.evidence)) return [];
  const monitored = store.get<{ result: string }>("SELECT result FROM evidence WHERE incident_id=? AND source='monitored_http'", incident);
  if (!monitored || JSON.parse(monitored.result).config_fingerprint !== fingerprint) return [];
  const overlap = store.get(`SELECT id FROM evidence e WHERE incident_id=? AND source='dependency_health'
    AND json_extract(result,'$.finding')='overlapping_failure' AND observed_at>=? AND NOT EXISTS (
      SELECT 1 FROM evidence next WHERE next.incident_id=e.incident_id AND next.source=e.source AND next.rowid>e.rowid
      AND json_extract(next.result,'$.dependency_resource_id')=json_extract(e.result,'$.dependency_resource_id'))`, incident, now - lifetime);
  if (overlap) return [];
  const rows = store.all<{ id: string; title: string; source: string; result: string; observed_at: number }>(
    "SELECT id,title,source,result,observed_at FROM evidence WHERE incident_id=?", incident);
  const cited = rows.filter(row => decision.evidence.includes(row.id) && row.observed_at <= now && row.observed_at >= now - lifetime);
  const observations = cited.flatMap(row => {
    if (!serviceTools.includes(row.source as ServiceTool)) return [];
    const observation = serviceObservation(row.id, row.source as ServiceTool, JSON.parse(row.result));
    return observation ? [observation] : [];
  });
  const valid = validateServiceConclusion({ kind: "conclude_service", cause: decision.cause, evidence: decision.evidence },
    { monitoredHttpStatus: JSON.parse(monitored.result).http_status, observations, available: observations.map(row => row.tool) });
  return valid ? cited : [];
}

export function currentFailure(probes: ServiceActionProbes | null, args: RestartArguments | undefined) {
  return Boolean(probes && args && probes.fingerprint === args.fingerprint && probes.target === args.resource &&
    JSON.stringify(probes.container) === JSON.stringify(args.container) &&
    probes.monitored.outcome !== "healthy" && probes.upstream.outcome !== "healthy");
}

export function recoveredService(probes: ServiceActionProbes | null, args: RestartArguments | undefined) {
  return Boolean(probes && args && probes.target === args.resource && probes.fingerprint === args.fingerprint &&
    probes.container?.id === args.container.id && probes.container.state === "running" &&
    probes.container.startedAt !== args.container.startedAt && probes.monitored.outcome === "healthy" && probes.upstream.outcome === "healthy");
}
