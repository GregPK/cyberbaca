import type { Usage } from "./domain.ts";
import type { EvidenceLink, HypothesisStatus } from "./store.ts";

export const serviceTools = ["container_state", "upstream_http", "container_logs", "container_metrics", "network_reachability"] as const;
export type ServiceTool = typeof serviceTools[number];
export const serviceCauses = ["container_stopped", "running_upstream_failed", "upstream_healthy", "dependency_overlap",
  "container_log_errors", "container_cpu_high", "container_memory_high", "network_dns_failed", "network_tcp_failed", "inconclusive"] as const;
export type ServiceCause = typeof serviceCauses[number];
export const maxDependencyObservations = 8;
export const maxServiceCitations = serviceTools.length + maxDependencyObservations;
export const logSignatures = ["connection_refused", "timeout", "dns", "out_of_memory", "authentication"] as const;
export type LogSignature = typeof logSignatures[number];
export type DependencyObservation = {
  id: string;
  resourceId: string;
  finding: "overlapping_failure" | "healthy" | "inconclusive";
  affectedResources?: string[];
};
export type ServiceObservation =
  | { id: string; tool: "container_state"; signal: "stopped" | "running" | "unknown" }
  | { id: string; tool: "upstream_http"; signal: "healthy" | "http_error" | "timeout" | "connection_error"; httpStatus: number | null }
  | { id: string; tool: "container_logs"; signal: "errors" | "clear" | "unknown"; errorLines: number | null; warningLines: number | null;
    signatures?: Partial<Record<LogSignature, number>> }
  | { id: string; tool: "container_metrics"; signal: "cpu_high" | "memory_high" | "both_high" | "normal" | "unknown";
    cpuPercent: number | null; memoryPercent: number | null }
  | { id: string; tool: "network_reachability"; signal: "dns_failed" | "tcp_failed" | "reachable" | "unknown" };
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
  const logs = observations.find(entry => entry.tool === "container_logs");
  const metrics = observations.find(entry => entry.tool === "container_metrics");
  const network = observations.find(entry => entry.tool === "network_reachability");
  const additional: { cause: ServiceCause; claim: string; tool: ServiceTool; observation: ServiceObservation | undefined; supporting: string[] }[] = [
    { cause: "container_log_errors", claim: name + " emitted error lines or failure signatures in the recent container log window",
      tool: "container_logs", observation: logs, supporting: ["errors"] },
    { cause: "container_cpu_high", claim: name + " reached its configured CPU usage threshold",
      tool: "container_metrics", observation: metrics, supporting: ["cpu_high", "both_high"] },
    { cause: "container_memory_high", claim: name + " reached its configured memory usage threshold",
      tool: "container_metrics", observation: metrics, supporting: ["memory_high", "both_high"] },
    { cause: "network_dns_failed", claim: "Name resolution failed for " + name + "'s configured probe target",
      tool: "network_reachability", observation: network, supporting: ["dns_failed"] },
    { cause: "network_tcp_failed", claim: "A TCP connection could not be established to " + name + "'s configured probe target",
      tool: "network_reachability", observation: network, supporting: ["tcp_failed"] }
  ];
  for (const { cause, claim, tool, observation, supporting } of additional) {
    if (!available.includes(tool)) continue;
    const supported = observation && supporting.includes(observation.signal);
    const known = observation && observation.signal !== "unknown" &&
      !(cause === "network_tcp_failed" && observation.signal === "dns_failed");
    hypotheses.push({ cause, claim, status: supported ? "supported" : known ? "contradicted" : "inconclusive",
      links: [[observation?.id ?? null, supported ? "supports" : known ? "contradicts" : "examined"]] });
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
