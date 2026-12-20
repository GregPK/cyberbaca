import { serviceObservation } from "../src/service-diagnostics.ts";
import type { ServiceToolResult } from "../src/service-diagnostics.ts";
import { dependencyObservation, maxDependencyObservations, parseServiceDecision, serviceCauses, serviceHypotheses, serviceTools, validateServiceConclusion } from "../src/service-investigation.ts";
import type { ServiceCause, ServiceContext, ServiceObservation, ServiceReasoner } from "../src/service-investigation.ts";
import type { readSnapshot } from "../src/records.ts";

type Snapshot = ReturnType<typeof readSnapshot>;

export function isDeterministicDiagnosis(row: Record<string, unknown>) {
  return row.type === "service_diagnosed" && row.title === "Recorded read-only service hypotheses";
}

function httpStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
  return null;
}

export async function replayService(snapshot: Snapshot, incidentId: string, reasoner: ServiceReasoner) {
  const incident = snapshot.incidents.find(row => row.id === incidentId);
  const diagnosis = snapshot.audit_events.findLast(row =>
    row.incident_id === incidentId && isDeterministicDiagnosis(row));
  if (!incident || !diagnosis) throw new Error("Choose an incident with a recorded deterministic service diagnosis");
  const resource = snapshot.resources.find(row => row.id === incident.resource_id);
  const rows = snapshot.evidence.filter(row => row.incident_id === incidentId);
  const proxy = rows.find(row => row.source === "monitored_http");
  const observations: ServiceObservation[] = [];
  for (const tool of serviceTools) {
    const row = rows.find(entry => entry.source === tool);
    if (!row) continue;
    if (!row.result || typeof row.result !== "object") throw new Error("Invalid recorded diagnostic evidence");
    const observation = serviceObservation("observation-" + (observations.length + 1), tool, row.result as ServiceToolResult["result"]);
    if (observation?.tool === "container_state" && ["stopped", "running", "unknown"].includes(observation.signal)) {
      observations.push(observation);
    } else if (observation?.tool === "upstream_http" && ["healthy", "http_error", "timeout", "connection_error"].includes(observation.signal)) {
      observations.push({ ...observation, httpStatus: httpStatus(observation.httpStatus) });
    } else {
      throw new Error("Invalid recorded diagnostic signal");
    }
  }
  const recordedDependencies = (diagnosis.details as { dependency_evidence?: unknown } | null)?.dependency_evidence;
  const dependencyIds = Array.isArray(recordedDependencies) ? recordedDependencies.slice(0, maxDependencyObservations) : [];
  const dependencies = dependencyIds.map((id, index) => {
    const row = rows.find(entry => entry.id === id && entry.source === "dependency_health");
    const observation = dependencyObservation("dependency-" + (index + 1), row?.result);
    if (!observation) throw new Error("Invalid recorded dependency evidence");
    return { ...observation, resourceId: "resource-" + (index + 1),
      ...(observation.affectedResources ? { affectedResources: observation.affectedResources.map((_, peer) => "peer-" + (peer + 1)) } : {}) };
  });
  if (!proxy || (!observations.length && !dependencies.length)) throw new Error("The incident has no comparable service diagnostics");

  const context: ServiceContext = {
    monitoredHttpStatus: httpStatus((proxy.result as { http_status?: unknown } | null)?.http_status),
    available: observations.map(row => row.tool),
    observations,
    ...(dependencies.length ? { dependencies } : {})
  };
  const hypotheses = serviceHypotheses(String(resource?.name ?? ""), observations, context.available);
  const recorded = (diagnosis.details as { cause?: unknown } | null)?.cause;
  // Older snapshots record supported claims in hypotheses and leave audit details empty.
  const deterministic = recorded ?? hypotheses.find(hypothesis => snapshot.hypotheses.some(row =>
    row.incident_id === incidentId && row.status === "supported" && row.claim === hypothesis.claim))?.cause ??
    (hypotheses.every(hypothesis => hypothesis.status !== "supported") ? "inconclusive" : null);
  if (!serviceCauses.includes(deterministic as ServiceCause)) throw new Error("Could not recover the recorded deterministic diagnosis");
  const began = performance.now();
  const response = await reasoner.decide(structuredClone(context));
  const decision = parseServiceDecision(response.decision);
  const accepted = decision?.kind === "conclude_service" && validateServiceConclusion(decision, context);
  return {
    mode: "recorded service replay",
    incident_id: incidentId,
    resource_id: incident.resource_id,
    deterministic_cause: deterministic,
    proposed_cause: decision?.kind === "conclude_service" ? decision.cause : null,
    pi_cause: accepted ? decision.cause : null,
    agreement: accepted && decision.cause === deterministic,
    evidence_valid: accepted,
    observations,
    ...(dependencies.length ? { dependencies } : {}),
    cited_observations: accepted ? decision.evidence : [],
    model_calls: 1,
    elapsed_ms: Math.round(performance.now() - began),
    usage: response.usage ?? null
  };
}
