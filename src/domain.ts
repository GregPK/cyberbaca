export const tools = ["database", "application", "container", "dns", "health_check"] as const;
export type Tool = typeof tools[number];
export const causes = ["dependency_down", "crash_loop", "bad_credentials", "dns_failure", "bad_health_check"] as const;
export type Cause = typeof causes[number];
export const toolSignals: Record<Tool, readonly string[]> = {
  database: ["available", "unavailable"],
  application: ["healthy", "dependency_unavailable", "authentication_failed", "dns_error", "container_unavailable"],
  container: ["running", "crash_loop"],
  dns: ["resolved", "unresolved"],
  health_check: ["passing", "failing"],
};
export type Observation = { id: string; tool: Tool; signal: string };
export type Context = { observations: Observation[]; hypothesis: Cause | null; allowProposal: boolean };
export type Decision =
  | { kind: "diagnose"; tool: Tool }
  | { kind: "hypothesis"; cause: Cause; evidence: string[] }
  | { kind: "propose"; contract: "restart_database"; target: "svc-db" }
  | { kind: "wait"; seconds: number }
  | { kind: "escalate" };
export type Usage = { input: number; output: number; cost?: number };
export interface Reasoner {
  decide(context: Context): Promise<{ decision: unknown; usage?: Usage }>;
}

export class ModelRequestFailure extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}
export type Verification = { database: boolean; service: boolean; originalProbe: boolean };
export interface Fixture {
  observe(tool: Tool): Promise<string>;
  verify(): Promise<Verification>;
  restartDatabase(key: string): Promise<boolean>;
  restartReceipt(key: string): Promise<boolean>;
}

export function parseDecision(raw: unknown): Decision {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid decision");
  const decision = raw as Record<string, unknown>;
  const exact = (...keys: string[]) => Object.keys(decision).length === keys.length + 1 &&
    keys.every(key => Object.hasOwn(decision, key));
  if (decision.kind === "diagnose" && exact("tool") && tools.includes(decision.tool as Tool)) {
    return { kind: "diagnose", tool: decision.tool as Tool };
  }
  if (decision.kind === "hypothesis" && exact("cause", "evidence") && causes.includes(decision.cause as Cause) &&
      Array.isArray(decision.evidence) && decision.evidence.length >= 1 && decision.evidence.length <= tools.length &&
      decision.evidence.every(id => typeof id === "string" && id.length <= 64)) {
    return { kind: "hypothesis", cause: decision.cause as Cause, evidence: [...new Set(decision.evidence)] };
  }
  if (decision.kind === "propose" && exact("contract", "target") &&
      decision.contract === "restart_database" && decision.target === "svc-db") {
    return { kind: "propose", contract: decision.contract, target: decision.target };
  }
  if (decision.kind === "wait" && exact("seconds") && typeof decision.seconds === "number" &&
      Number.isInteger(decision.seconds) && decision.seconds >= 1 && decision.seconds <= 60) {
    return { kind: "wait", seconds: decision.seconds };
  }
  if (decision.kind === "escalate" && exact()) return { kind: "escalate" };
  throw new Error("Decision does not match an allowed schema");
}

export function supports(cause: Cause, observations: Observation[]): boolean {
  const has = (tool: Tool, signal: string) => observations.some(row => row.tool === tool && row.signal === signal);
  switch (cause) {
    case "dependency_down": return has("database", "unavailable") && has("application", "dependency_unavailable");
    case "crash_loop": return has("container", "crash_loop");
    case "bad_credentials": return has("application", "authentication_failed") && has("database", "available");
    case "dns_failure": return has("dns", "unresolved") && has("application", "dns_error");
    case "bad_health_check": return has("health_check", "failing") && has("application", "healthy");
  }
}

export const scripted: Reasoner = {
  async decide(context) {
    if (context.hypothesis === "dependency_down" && context.allowProposal) {
      return { decision: { kind: "propose", contract: "restart_database", target: "svc-db" } };
    }
    if (context.hypothesis) return { decision: { kind: "escalate" } };
    const cause = causes.find(candidate => supports(candidate, context.observations));
    if (cause) return { decision: { kind: "hypothesis", cause, evidence: context.observations.map(row => row.id) } };
    const tool = tools.find(candidate => !context.observations.some(row => row.tool === candidate));
    return { decision: tool ? { kind: "diagnose", tool } : { kind: "escalate" } };
  }
};
