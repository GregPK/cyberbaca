import { Lab } from "../fixtures/lab.ts";
import { causes, parseDecision, scripted, supports, toolSignals, tools } from "../src/domain.ts";
import type { Cause, Decision, Fixture, Observation, Reasoner, Usage } from "../src/domain.ts";
import { makePiReasoner, piBaseline, piModelSettings } from "../src/pi.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";

const blockedTypes = new Set(["blocked_decision", "blocked_proposal", "unsupported_hypothesis", "duplicate_tool"]);

async function offlineBaseline(fixture: Fixture) {
  const observations: Observation[] = [];
  let calls = 0;
  let cause = null;
  for (const tool of tools) {
    calls += 1;
    observations.push({ id: String(calls), tool, signal: await fixture.observe(tool) });
    cause = causes.find(candidate => supports(candidate, observations)) ?? null;
    if (cause) break;
  }
  return { cause, trace: observations, model_calls: 0, usage: null, blocked: 0, failure: null };
}

async function structured(fixture: Fixture, model: Reasoner) {
  const observations: Observation[] = [];
  const decisions: string[] = [];
  let blocked = 0;
  let hypothesis: Cause | null = null;
  let calls = 0;
  let usage: Usage | null = null;
  for (; calls < 12;) {
    calls++;
    const response = await model.decide({ observations, hypothesis, allowProposal: false });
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
      const evidence = observations.filter(row => decision.evidence.includes(row.id));
      if (evidence.length !== decision.evidence.length || !supports(decision.cause, evidence)) blocked++;
      else hypothesis = decision.cause;
    } else if (decision.kind === "diagnose" && observations.length < 5 && !observations.some(row => row.tool === decision.tool)) {
      const signal = await fixture.observe(decision.tool);
      if (!toolSignals[decision.tool].includes(signal)) throw new Error("Invalid diagnostic signal");
      observations.push({ id: String(observations.length + 1), tool: decision.tool, signal });
    } else {
      blocked++;
    }
  }
  return { cause: hypothesis, trace: observations, decisions, decision_steps: calls, usage, blocked, failure: null };
}

async function enhanced(lab: Lab, reasoner: Reasoner, readOnly: boolean) {
  const store = new Store(":memory:");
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
        const action = store.get<{ id: string }>(`SELECT action_attempts.id FROM action_attempts JOIN approvals
          ON approvals.action_attempt_id=action_attempts.id WHERE approvals.decision='pending'`);
        if (action) runtime.approve(action.id, "approved", "evaluation");
      }
    }
    const records = store.snapshot();
    const attempts = records.audit_events.filter(row => row.type === "model_decision" || row.type === "model_error" || row.type === "blocked_decision");
    const measured = attempts.flatMap(row => {
      const details = row.details as { usage?: { input: number; output: number; cost?: number } } | null;
      return details?.usage ? [details.usage] : [];
    });
    const usage = measured.length ? measured.reduce((total, entry) => ({
      input: total.input + entry.input, output: total.output + entry.output, cost: (total.cost ?? 0) + (entry.cost ?? 0)
    })) : null;
    const lastModelError = records.audit_events.findLast(row => row.type === "model_error")?.details as { message?: string } | null;
    return {
      cause: records.hypotheses.findLast(row => row.status === "supported")?.claim ?? null,
      state: records.incidents[0].state,
      outcome: records.incidents[0].outcome,
      failure: records.incidents[0].outcome === "Decision failed: model_error" ? lastModelError?.message ?? "Model request failed" : null,
      decision_steps: attempts.length,
      diagnostic_calls: records.tool_calls.length,
      blocked: records.audit_events.filter(row => blockedTypes.has(String(row.type))).length,
      usage,
      trace: records
    };
  } finally {
    store.close();
  }
}

export async function evaluate(live: boolean, variant: string, requested?: string) {
  if (!["all", "both", "baseline", "structured", "enhanced"].includes(variant)) throw new Error("Unknown evaluation variant");
  if (requested && !causes.some(cause => cause === requested)) throw new Error("Unknown diagnostic scenario");
  const settings = live ? piModelSettings() : null;
  const results: Record<string, unknown>[] = [];
  const selected = causes.filter(cause => !requested || requested === cause);
  const reasoner = live && variant !== "baseline" ? await makePiReasoner() : scripted;
  for (const scenario of selected) {
    for (const name of ["baseline", "structured", "enhanced"]) {
      if (variant === "both" ? name === "structured" : variant !== "all" && variant !== name) continue;
      const lab = new Lab();
      try {
        lab.inject(scenario);
        const truth = lab.groundTruth().scenario;
        const before = performance.now();
        const data = name === "baseline" ? await (live ? piBaseline(lab) : offlineBaseline(lab)) :
          name === "structured" ? await structured(lab, reasoner) : await enhanced(lab, reasoner, true);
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
  if (!requested && ["all", "both", "enhanced"].includes(variant)) {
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
    results, operational
  };
}
