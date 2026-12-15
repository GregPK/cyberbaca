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
export type Context = { observations: Observation[]; hypothesis: Cause | null; allowProposal: boolean; feedback?: string };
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

const requiredSignals: Record<Cause, Partial<Record<Tool, string>>> = {
  dependency_down: { database: "unavailable", application: "dependency_unavailable" },
  crash_loop: { container: "crash_loop" },
  bad_credentials: { application: "authentication_failed", database: "available" },
  dns_failure: { dns: "unresolved", application: "dns_error" },
  bad_health_check: { health_check: "failing", application: "healthy" }
};

function missingSupport(cause: Cause, observations: Observation[]) {
  return tools.filter(tool => requiredSignals[cause][tool] !== undefined &&
    !observations.some(row => row.tool === tool && row.signal === requiredSignals[cause][tool]));
}

export function supports(cause: Cause, observations: Observation[]): boolean {
  return missingSupport(cause, observations).length === 0;
}

export function hypothesisFeedback(decision: Extract<Decision, { kind: "hypothesis" }>, observations: Observation[]) {
  const cited = observations.filter(row => decision.evidence.includes(row.id));
  if (cited.length !== decision.evidence.length) {
    return "Some cited IDs do not identify observations in this investigation. Use IDs from the current observations.";
  }
  const missing = missingSupport(decision.cause, observations);
  const unchecked = missing.filter(tool => !observations.some(row => row.tool === tool));
  if (unchecked.length) return "The conclusion lacks required observations. Request these unused diagnostics: " + unchecked.join(", ") + ".";
  if (missing.length) return "The recorded diagnostic signals do not support this conclusion. Reconsider the cause or escalate.";
  if (!supports(decision.cause, cited)) return "The citations omit required evidence. Cite the existing observations supporting this cause.";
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
