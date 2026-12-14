import type { Usage } from "./domain.ts";
import type { EvidenceLink, HypothesisStatus } from "./store.ts";

export const serviceTools = ["container_state", "upstream_http"] as const;
export type ServiceTool = typeof serviceTools[number];
export const serviceCauses = ["container_stopped", "running_upstream_failed", "upstream_healthy", "inconclusive"] as const;
export type ServiceCause = typeof serviceCauses[number];
export type ServiceObservation =
  | { id: string; tool: "container_state"; signal: "stopped" | "running" | "unknown" }
  | { id: string; tool: "upstream_http"; signal: "healthy" | "http_error" | "timeout" | "connection_error"; httpStatus: number | null };
export type ServiceContext = {
  monitoredHttpStatus: number | null;
  available: ServiceTool[];
  observations: ServiceObservation[];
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
      !Array.isArray(decision.evidence) || decision.evidence.length < 1 || decision.evidence.length > 2 ||
      !decision.evidence.every(id => typeof id === "string" && id.length <= 64) ||
      new Set(decision.evidence).size !== decision.evidence.length) return null;
  return { kind: decision.kind, cause: decision.cause as ServiceCause, evidence: decision.evidence };
}

export function serviceHypotheses(name: string, observations: ServiceObservation[], available: ServiceTool[]) {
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
  return hypotheses;
}

export function validateServiceConclusion(decision: Conclusion, context: ServiceContext): boolean {
  const cited = context.observations.filter(row => decision.evidence.includes(row.id));
  if (cited.length !== decision.evidence.length) return false;
  const all = serviceHypotheses("", context.observations, context.available);
  if (decision.cause === "inconclusive") {
    return cited.length === context.available.length && !all.some(row => row.status === "supported");
  }
  // Check all observations for contradictions and require the specific supporting
  // observations in the citations. Neither test accepts a cause from proxy HTTP alone.
  const proposal = all.find(row => row.cause === decision.cause && row.status === "supported");
  return Boolean(proposal && proposal.links.every(([id, relation]) => relation !== "supports" || (id && decision.evidence.includes(id))));
}
