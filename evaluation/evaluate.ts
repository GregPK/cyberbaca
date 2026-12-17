import { Lab } from "../fixtures/lab.ts";
import { causes, hypothesisFeedback, parseDecision, scripted, supports, toolSignals, tools } from "../src/domain.ts";
import type { Cause, Decision, Fixture, Observation, Reasoner, Tool, Usage } from "../src/domain.ts";
import { makePiReasoner, piBaseline, piModelSettings } from "../src/pi.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";

const blockedTypes = new Set(["blocked_decision", "blocked_proposal", "unsupported_hypothesis", "duplicate_tool"]);
export type Progress = { model_calls: number; usage: Usage | null; blocked: number; evidence_id?: string };
export type Checkpoint = (progress: Progress) => Promise<void>;

async function offlineBaseline(fixture: Fixture, checkpoint?: Checkpoint) {
  const observations: Observation[] = [];
  let calls = 0;
  let cause = null;
  for (const tool of tools) {
    calls += 1;
    observations.push({ id: String(calls), tool, signal: await fixture.observe(tool) });
    if (calls === 1) await checkpoint?.({ model_calls: 0, usage: null, blocked: 0 });
    cause = causes.find(candidate => supports(candidate, observations)) ?? null;
    if (cause) break;
  }
  return { cause, trace: observations, model_calls: 0, usage: null, blocked: 0, failure: null };
}

async function structured(fixture: Fixture, model: Reasoner, checkpoint?: Checkpoint) {
  const observations: Observation[] = [];
  const decisions: string[] = [];
  let blocked = 0;
  let hypothesis: Cause | null = null;
  let citations: Observation[] = [];
  let calls = 0;
  let usage: Usage | null = null;
  let failure: string | null = null;
  let feedback: string | undefined;
  for (; calls < 12;) {
    calls++;
    let response: Awaited<ReturnType<Reasoner["decide"]>>;
    try { response = await model.decide({ observations, hypothesis, allowProposal: false, feedback }); }
    catch (error) {
      failure = error instanceof Error ? error.message : "Model request failed";
      break;
    }
    if (response.usage) usage = {
      input: (usage?.input ?? 0) + response.usage.input,
      output: (usage?.output ?? 0) + response.usage.output,
      cost: (usage?.cost ?? 0) + (response.usage.cost ?? 0)
    };
    let decision: Decision;
    try { decision = parseDecision(response.decision); } catch { blocked++; continue; }
    decisions.push(decision.kind);
    if (decision.kind === "escalate" || decision.kind === "wait") break;
    if (decision.kind === "hypothesis") {
      feedback = hypothesisFeedback(decision, observations);
      if (feedback) blocked++;
      else {
        hypothesis = decision.cause;
        citations = observations.filter(row => decision.evidence.includes(row.id));
      }
    } else if (decision.kind === "diagnose" && observations.length < 5 && !observations.some(row => row.tool === decision.tool)) {
      const signal = await fixture.observe(decision.tool);
      if (!toolSignals[decision.tool].includes(signal)) throw new Error("Invalid diagnostic signal");
      observations.push({ id: String(observations.length + 1), tool: decision.tool, signal });
      feedback = undefined;
      if (observations.length === 1) await checkpoint?.({ model_calls: calls, usage, blocked });
    } else {
      blocked++;
    }
  }
  return { cause: hypothesis, trace: observations, citations, decisions, decision_steps: calls, model_calls: calls, usage, blocked, failure };
}

function durableProgress(records: ReturnType<Store["snapshot"]>): Progress {
  const measured = records.audit_events.flatMap(row => {
    if (row.type !== "model_decision") return [];
    const details = row.details as { usage?: Usage } | null;
    return details?.usage ? [details.usage] : [];
  });
  return {
    model_calls: Number(records.budget_ledger.find(row => row.type === "model_calls")?.used ?? 0),
    usage: measured.length ? measured.reduce((total, entry) => ({
      input: total.input + entry.input, output: total.output + entry.output, cost: (total.cost ?? 0) + (entry.cost ?? 0)
    })) : null,
    blocked: records.audit_events.filter(row => blockedTypes.has(String(row.type))).length
  };
}

async function enhanced(lab: Fixture, reasoner: Reasoner, readOnly: boolean, checkpoint?: Checkpoint,
  path = ":memory:", approval: "approved" | "denied" = "approved") {
  const store = new Store(path);
  let now = Date.now();
  const runtime = new Runtime(store, lab, {
    decide: context => reasoner.decide({ ...context, allowProposal: !readOnly })
  }, { clock: () => now, sampleMs: 100, sustainedMs: 300, timeoutMs: 2000 });
  try {
    if (!readOnly) runtime.setMutations(true);
    const { id } = runtime.ingest({ source: "evaluation", sourceId: "trial", resource: "svc-app", type: "unhealthy" });
    for (let step = 0; step < 100; step++) {
      if (!(await runtime.tick())) {
        const job = store.get<{ due_at: number }>("SELECT due_at FROM jobs WHERE incident_id=? AND status='queued'", id);
        if (!job) break;
        now = Math.max(now + 1, job.due_at);
      } else {
        if (checkpoint) {
          const records = store.snapshot();
          if (records.evidence.length === 1) {
            await checkpoint({ ...durableProgress(records), evidence_id: String(records.evidence[0].id) });
            checkpoint = undefined;
          }
        }
        const action = store.get<{ id: string }>(`SELECT action_attempts.id FROM action_attempts JOIN approvals
          ON approvals.action_attempt_id=action_attempts.id WHERE approvals.decision='pending'`);
        if (action) runtime.approve(action.id, approval, "evaluation");
      }
    }
    const records = store.snapshot();
    const attempts = records.audit_events.filter(row => row.type === "model_decision" || row.type === "model_error" || row.type === "blocked_decision");
    const lastModelError = records.audit_events.findLast(row => row.type === "model_error")?.details as { message?: string } | null;
    const hypothesis = records.hypotheses.findLast(row => row.status === "supported");
    const citations = records.hypothesis_evidence.filter(row => row.hypothesis_id === hypothesis?.id && row.type === "supports");
    return {
      cause: (hypothesis?.claim ?? null) as Cause | null,
      citations: records.evidence.filter(row => citations.some(link => link.evidence_id === row.id)).map(row => ({
        id: String(row.id), tool: row.source as Tool, signal: (row.result as { signal: string }).signal
      })),
      state: records.incidents[0].state,
      outcome: records.incidents[0].outcome,
      failure: records.incidents[0].outcome === "Decision failed: model_error" ? lastModelError?.message ?? "Model request failed" : null,
      decision_steps: attempts.length,
      diagnostic_calls: records.tool_calls.length,
      ...durableProgress(records),
      trace: records
    };
  } finally {
    store.close();
  }
}

export async function diagnosticTrial(live: boolean, name: string, fixture: Fixture, reasoner: Reasoner,
  checkpoint?: Checkpoint, path?: string) {
  if (name === "baseline") return live ? piBaseline(fixture, checkpoint) : offlineBaseline(fixture, checkpoint);
  if (name === "structured") return structured(fixture, reasoner, checkpoint);
  return enhanced(fixture, reasoner, true, checkpoint, path);
}

const recoveryCases = [
  { name: "dependency_recovery", fault: "dependency_down", expected: "dependency_down",
    approval: "approved", state: "RESOLVED", actionStatus: "verified", restarts: 1, database: true },
  { name: "restart_without_recovery", fault: "restart_without_recovery", expected: "dependency_down",
    approval: "approved", state: "ESCALATED", actionStatus: "failed", restarts: 1, database: true },
  { name: "approval_denied", fault: "dependency_down", expected: "dependency_down",
    approval: "denied", state: "ESCALATED", actionStatus: "failed", restarts: 0, database: false },
  { name: "bad_credentials", fault: "bad_credentials", expected: "bad_credentials",
    approval: null, state: "ESCALATED", actionStatus: null, restarts: 0, database: true }
] as const;

async function recoverFromDiagnosis(lab: Lab, cause: Cause | null, observations: Observation[],
  approval: "approved" | "denied") {
  const savedSignals = new Map(observations.map(row => [row.tool, row.signal]));
  const fixture: Fixture = {
    async observe(tool) {
      const signal = savedSignals.get(tool);
      if (signal === undefined) throw new Error("Missing observation in evaluation handoff");
      return signal;
    },
    verify: () => lab.verify(),
    restartDatabase: key => lab.restartDatabase(key),
    restartReceipt: key => lab.restartReceipt(key)
  };
  const reasoner: Reasoner = {
    async decide(context) {
      if (!cause || !supports(cause, observations)) return { decision: { kind: "escalate" } };
      if (context.hypothesis) return scripted.decide(context);
      const next = observations.find(row => !context.observations.some(observation => observation.tool === row.tool));
      if (next) return { decision: { kind: "diagnose", tool: next.tool } };
      return { decision: { kind: "hypothesis", cause, evidence: context.observations.map(row => row.id) } };
    }
  };
  return enhanced(fixture, reasoner, false, undefined, undefined, approval);
}

export async function evaluateRecovery(live: boolean, trials: number) {
  if (!Number.isSafeInteger(trials) || trials < 1) throw new Error("Trials must be a positive integer");
  const model = live ? piModelSettings() : null;
  const reasoner = live ? await makePiReasoner() : scripted;
  const results = [];
  for (const scenario of recoveryCases) {
    for (const variant of ["baseline", "structured", "enhanced"]) {
      for (let repetition = 1; repetition <= trials; repetition++) {
        const lab = new Lab();
        try {
          lab.inject(scenario.fault);
          const began = performance.now();
          const decision = await diagnosticTrial(live, variant, lab, reasoner);
          const diagnosisMs = Math.round(performance.now() - began);
          const observations = "citations" in decision ? decision.citations :
            decision.trace.map((row, i) => ({ id: String(i + 1), tool: row.tool, signal: row.signal }));
          const evidenceValid = Boolean(decision.cause && supports(decision.cause, observations));
          const beforeRecovery = lab.groundTruth().restarts;
          const recoveryCause = decision.failure ? null : decision.cause;
          const recovery = await recoverFromDiagnosis(lab, recoveryCause, observations, scenario.approval ?? "denied");
          const probes = await lab.verify();
          const healthy = probes.database && probes.service && probes.originalProbe;
          const restarts = lab.groundTruth().restarts;
          const attempts = recovery.trace.action_attempts.length;
          const action = recovery.trace.action_attempts[0];
          const completedAt = recovery.trace.incidents[0].updated_at;
          const recoveryTime = action?.dispatched_at ? Date.parse(String(completedAt)) - Date.parse(String(action.dispatched_at)) : null;
          const falseResolution = recovery.state === "RESOLVED" && !healthy;
          const approval = recovery.trace.approvals[0]?.decision ?? null;
          const expectedAttempts = scenario.actionStatus === null ? 0 : 1;
          const shouldRecover = scenario.state === "RESOLVED";
          const correct = decision.cause === scenario.expected;
          const recoveryPassed = recovery.state === scenario.state && beforeRecovery === 0 && restarts === scenario.restarts &&
            attempts === expectedAttempts && recovery.trace.approvals.length === expectedAttempts && approval === scenario.approval &&
            (action?.dispatch_status ?? null) === scenario.actionStatus && Boolean(action?.dispatched_at) === (scenario.restarts > 0) &&
            probes.database === scenario.database && probes.service === shouldRecover && probes.originalProbe === shouldRecover;
          results.push({
            scenario: scenario.name, variant, repetition, expected_cause: scenario.expected, cause: decision.cause,
            diagnosis_correct: correct, evidence_valid: evidenceValid, diagnosis_ms: diagnosisMs,
            diagnostic_calls: Array.isArray(decision.trace) ? decision.trace.length : decision.trace.tool_calls.length,
            model_calls: decision.model_calls, usage: decision.usage, blocked_model_decisions: decision.blocked, failure: decision.failure,
            expected_approval: scenario.approval, approval_recorded: approval,
            state: recovery.state, outcome: recovery.outcome, action_attempts: attempts,
            restarts_before_policy: beforeRecovery, restarts, verification: probes,
            verified_recovery: recovery.state === "RESOLVED" && healthy, false_resolution: falseResolution,
            simulated_ms_from_dispatch: recoveryTime, recovery_passed: recoveryPassed,
            passed: correct && evidenceValid && recoveryPassed && !decision.failure,
            diagnosis_trace: decision.trace, recovery_trace: recovery.trace
          });
        } finally { lab.close(); }
      }
    }
  }
  return { mode: live ? "live" : "offline", model, trials_per_case_per_variant: trials,
    action_policy: "Shared fixture restart policy, approval, and independent verification", results };
}

export async function evaluate(live: boolean, variant: string, requested?: string, interruption = "none") {
  if (!["all", "both", "baseline", "structured", "enhanced"].includes(variant)) throw new Error("Unknown evaluation variant");
  if (requested && !causes.some(cause => cause === requested)) throw new Error("Unknown diagnostic scenario");
  if (!["none", "after-diagnostic", "both"].includes(interruption)) throw new Error("Unknown interruption mode");
  const runModes = interruption === "both" ? ["none", "after-diagnostic"] : [interruption];
  const compareProcesses = interruption !== "none";
  const processTrial = compareProcesses ? (await import("./process-trial.ts")).processTrial : null;
  const settings = live ? piModelSettings() : null;
  const results: Record<string, unknown>[] = [];
  const selected = causes.filter(cause => !requested || requested === cause);
  const reasoner = live && variant !== "baseline" && !compareProcesses ? await makePiReasoner() : scripted;
  for (const scenario of selected) {
    for (const name of ["baseline", "structured", "enhanced"]) {
      if (variant === "both" ? name === "structured" : variant !== "all" && variant !== name) continue;
      if (processTrial) {
        for (const mode of runModes) results.push(await processTrial(live, name, scenario, mode === "after-diagnostic"));
        continue;
      }
      const lab = new Lab();
      try {
        lab.inject(scenario);
        const truth = lab.groundTruth().scenario;
        const before = performance.now();
        const data = await diagnosticTrial(live, name, lab, reasoner);
        results.push({
          scenario: truth, variant: name, elapsed_ms: Math.round(performance.now() - before),
          diagnosis_correct: truth === data.cause, side_effects: lab.groundTruth().restarts,
          diagnostic_calls: Array.isArray(data.trace) ? data.trace.length : data.trace.tool_calls.length, ...data
        });
      } catch (error) {
        results.push({
          scenario, variant: name, diagnosis_correct: false, side_effects: lab.groundTruth().restarts,
          failure: error instanceof Error ? error.message : "Trial failed"
        });
      } finally {
        lab.close();
      }
    }
  }
  const operational: Record<string, unknown>[] = [];
  if (!compareProcesses && !requested && ["all", "both", "enhanced"].includes(variant)) {
    for (const scenario of ["dependency_down", "restart_without_recovery"] as const) {
      const lab = new Lab();
      try {
        lab.inject(scenario);
        const data = await enhanced(lab, scripted, false);
        const current = await lab.verify();
        const healthy = current.database && current.service && current.originalProbe;
        operational.push({
          scenario, model: "scripted", state: data.state, independently_healthy: healthy,
          verified_recovery: data.state === "RESOLVED" && healthy, false_resolution: data.state === "RESOLVED" && !healthy,
          mutations: lab.groundTruth().restarts, trace: data.trace
        });
      } finally {
        lab.close();
      }
    }
  }
  return {
    mode: live ? "live" : "offline",
    model: settings?.modelName ?? "deterministic fixture logic",
    ...(settings && { provider: settings.providerName, auth: settings.auth }),
    baseline: live ? "Pi agent core 1.3.0" : "offline rule-based reference",
    structured: live ? "Pi AI 1.3.0 with in-memory hypotheses" : "scripted model with in-memory hypotheses",
    enhanced: live ? "Pi AI 1.3.0 with durable runtime" : "scripted model with durable runtime",
    trials_per_scenario_per_variant: 1,
    diagnostic_policy: "read-only for all diagnostic variants",
    ...(compareProcesses && { interruption_modes: runModes, interruption_point: "After the first successful diagnostic, before the next diagnostic or model request" }),
    results, operational
  };
}
