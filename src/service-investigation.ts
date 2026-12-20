import type { Usage } from "./domain.ts";
import type { EvidenceLink, HypothesisStatus } from "./store.ts";

export const serviceTools = ["container_state", "upstream_http"] as const;
export type ServiceTool = typeof serviceTools[number];
export const serviceCauses = ["container_stopped", "running_upstream_failed", "upstream_healthy", "dependency_overlap", "inconclusive"] as const;
export type ServiceCause = typeof serviceCauses[number];
export const maxDependencyObservations = 8;
export const maxServiceCitations = serviceTools.length + maxDependencyObservations;
export type DependencyObservation = {
  id: string;
  resourceId: string;
  finding: "overlapping_failure" | "healthy" | "inconclusive";
  affectedResources?: string[];
};
export type ServiceObservation =
  | { id: string; tool: "container_state"; signal: "stopped" | "running" | "unknown" }
  | { id: string; tool: "upstream_http"; signal: "healthy" | "http_error" | "timeout" | "connection_error"; httpStatus: number | null };
export type ServiceContext = {
  monitoredHttpStatus: number | null;
  available: ServiceTool[];
  observations: ServiceObservation[];
  dependencies?: DependencyObservation[];
  feedback?: string;
};
export interface ServiceReasoner {
  decide(context: ServiceContext): Promise<{ decision: unknown; usage?: Usage }>;
}
type Conclusion = { kind: "conclude_service"; cause: ServiceCause; evidence: string[] };
export type ServiceDecision = { kind: "check_service"; tool: ServiceTool } | Conclusion;

export function parseServiceDecision(raw: unknown): ServiceDecision | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const decision = raw as Record<string, unknown>;
  const keys = Object.keys(decision).length;
  if (decision.kind === "check_service" && keys === 2 && serviceTools.includes(decision.tool as ServiceTool)) {
    return { kind: decision.kind, tool: decision.tool as ServiceTool };
  }
  if (decision.kind !== "conclude_service" || keys !== 3 || !serviceCauses.includes(decision.cause as ServiceCause) ||
      !Array.isArray(decision.evidence) || decision.evidence.length < 1 || decision.evidence.length > maxServiceCitations ||
      !decision.evidence.every(id => typeof id === "string" && id.length <= 64) ||
      new Set(decision.evidence).size !== decision.evidence.length) return null;
  return { kind: decision.kind, cause: decision.cause as ServiceCause, evidence: decision.evidence };
}

export function dependencyObservation(id: string, result: unknown): DependencyObservation | null {
  if (!result || typeof result !== "object") return null;
  const row = result as Record<string, unknown>;
  if (typeof row.dependency_resource_id !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(row.dependency_resource_id)) return null;
  const finding = row.finding;
  if (finding !== "healthy" && finding !== "inconclusive" && finding !== "overlapping_failure") return null;
  const serviceCheck = row.service_check as { outcome?: unknown } | null;
  const dependencyCheck = row.dependency_check as { outcome?: unknown } | null;
  const failed = (outcome: unknown) => outcome === "http_error" || outcome === "timeout" || outcome === "connection_error";
  if (!failed(serviceCheck?.outcome)) return null;
  if (finding === "healthy" && dependencyCheck?.outcome !== "healthy") return null;
  if (finding === "overlapping_failure" && (typeof row.related_incident_id !== "string" || !row.related_incident_id ||
      !failed(dependencyCheck?.outcome))) return null;
  const affectedResources = finding === "overlapping_failure" && Array.isArray(row.peer_checks) ?
    row.peer_checks.flatMap(peer => typeof peer?.resource_id === "string" &&
      /^[a-z][a-z0-9-]{0,62}$/.test(peer.resource_id) && failed(peer.check?.outcome) ? [peer.resource_id] : []).slice(0, 8) : [];
  return { id, resourceId: row.dependency_resource_id, finding,
    ...(affectedResources.length ? { affectedResources } : {}) };
}

export function serviceHypotheses(name: string, observations: ServiceObservation[], available: ServiceTool[],
  dependencies: DependencyObservation[] = []) {
  const hypotheses: { cause: ServiceCause; claim: string; status: HypothesisStatus; links: EvidenceLink[] }[] = [];
  const container = observations.find(entry => entry.tool === "container_state");
  const upstream = observations.find(entry => entry.tool === "upstream_http");
  const stopped = container?.signal === "stopped";
  const running = container?.signal === "running";
  const directHealthy = upstream?.signal === "healthy";
  const runningAndFailed = running && upstream !== undefined && !directHealthy;

  if (available.includes("container_state")) {
    hypotheses.push({
      cause: "container_stopped", claim: name + " container was stopped during the failed check",
      status: stopped ? "supported" : running ? "contradicted" : "inconclusive",
      links: [[container?.id ?? null, stopped ? "supports" : running ? "contradicts" : "examined"]]
    });
  }
  if (available.includes("upstream_http")) {
    if (available.includes("container_state")) {
      hypotheses.push({
        cause: "running_upstream_failed", claim: name + " was running but its direct endpoint failed",
        status: runningAndFailed ? "supported" : stopped || directHealthy ? "contradicted" : "inconclusive",
        links: [[container?.id ?? null, stopped ? "contradicts" : runningAndFailed ? "supports" : "examined"],
          [upstream?.id ?? null, directHealthy ? "contradicts" : runningAndFailed ? "supports" : "examined"]]
      });
    }
    hypotheses.push({
      cause: "upstream_healthy", claim: name + " responded directly after the monitored check failed",
      status: upstream ? directHealthy ? "supported" : "contradicted" : "inconclusive",
      links: [[upstream?.id ?? null, directHealthy ? "supports" : "contradicts"]]
    });
  }
  for (const dependency of dependencies) {
    hypotheses.push({
      cause: "dependency_overlap", claim: "HTTP failure overlapped with a sustained failure of dependency " + dependency.resourceId,
      status: dependency.finding === "overlapping_failure" ? "supported" : dependency.finding === "healthy" ? "contradicted" : "inconclusive",
      links: [[dependency.id, dependency.finding === "overlapping_failure" ? "supports" :
        dependency.finding === "healthy" ? "contradicts" : "examined"]]
    });
  }
  return hypotheses;
}

export function validateServiceConclusion(decision: Conclusion, context: ServiceContext): boolean {
  const cited = [...context.observations, ...(context.dependencies ?? [])].filter(row => decision.evidence.includes(row.id));
  if (cited.length !== decision.evidence.length) return false;
  if (decision.cause === "inconclusive") {
    const all = serviceHypotheses("", context.observations, context.available, context.dependencies);
    return cited.length === context.available.length + (context.dependencies?.length ?? 0) && !all.some(row => row.status === "supported");
  }
  return Boolean(supportedServiceHypothesis("", decision, context));
}

export function supportedServiceHypothesis(name: string, decision: Conclusion, context: ServiceContext) {
  // Check all observations for contradictions and require the specific supporting
  // observations in the citations. Neither test accepts a cause from proxy HTTP alone.
  return serviceHypotheses(name, context.observations, context.available, context.dependencies)
    .find(row => row.cause === decision.cause && row.status === "supported" &&
      row.links.every(([id, relation]) => relation !== "supports" || (id && decision.evidence.includes(id))));
}
