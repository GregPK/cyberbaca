import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Lab } from "../fixtures/lab.ts";
import { supports } from "../src/domain.ts";
import type { Cause, Usage } from "../src/domain.ts";
import type { WorkerMessage } from "./diagnosis-worker.ts";

function runWorker(live: boolean, variant: string, directory: string, interrupt: boolean) {
  return new Promise<WorkerMessage>((resolve, reject) => {
    const worker = fork(fileURLToPath(new URL("./diagnosis-worker.ts", import.meta.url)),
      [live ? "live" : "offline", variant, directory, interrupt ? "interrupt" : "finish"],
      { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    let message: WorkerMessage | undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      worker.kill("SIGKILL");
    }, 300_000);
    worker.on("message", (received: WorkerMessage) => {
      message = received;
      if (received.kind === "checkpoint") worker.kill("SIGKILL");
    });
    worker.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once("close", (code, signal) => {
      clearTimeout(timer);
      if (!timedOut && message && (message.kind === "checkpoint" ? signal === "SIGKILL" : code === 0)) resolve(message);
      else reject(new Error(timedOut ? "Evaluation worker timed out" : "Evaluation worker exited before reporting a result"));
    });
  });
}

function addUsage(first: Usage | null, second: Usage | null) {
  if (!first || !second) return first ?? second;
  return { input: first.input + second.input, output: first.output + second.output, cost: (first.cost ?? 0) + (second.cost ?? 0) };
}

export async function processTrial(live: boolean, variant: string, scenario: Cause, interrupt: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-diagnosis-eval-"));
  const began = performance.now();
  const mode = interrupt ? "after-diagnostic" : "none";
  const lab = new Lab(join(directory, "fixture.sqlite"));
  try {
    lab.inject(scenario);
    const truth = lab.groundTruth().scenario;
    const first = await runWorker(live, variant, directory, interrupt);
    const checkpoint = first.kind === "checkpoint" ? first : null;
    const result = checkpoint ? await runWorker(live, variant, directory, false).catch(error => ({
      kind: "failure" as const, failure: error instanceof Error ? error.message : "Replacement worker failed", observations: []
    })) : first;
    const trial = result.kind === "result" ? result.trial : null;
    const failure = result.kind === "failure" ? result.failure : trial?.failure ?? null;
    const before = checkpoint?.observations ?? [];
    const after = result.observations;
    // The durable worker accounts for both processes in its ledger. Each in-memory worker
    // reports only the calls it made, so add the calls from the interrupted process.
    const beforeModel = checkpoint?.progress.model_calls ?? 0;
    const durableTotals = variant === "enhanced" && trial !== null;
    const citations = trial && "citations" in trial ? trial.citations : null;
    const evidence = citations ?? after;
    const evidenceId = checkpoint?.progress.evidence_id;
    const retained = evidenceId && trial && !Array.isArray(trial.trace) ?
      trial.trace.evidence.some(row => row.id === evidenceId) : false;
    return {
      scenario: truth, variant, interruption: mode, interrupted: Boolean(checkpoint),
      elapsed_ms: Math.round(performance.now() - began),
      diagnosis_correct: truth === trial?.cause,
      cause: trial?.cause ?? null,
      evidence_valid: Boolean(trial?.cause && supports(trial.cause, evidence)),
      citations: citations?.map(row => row.id) ?? null,
      diagnostic_calls: before.length + after.length,
      repeated_diagnostics_after_restart: checkpoint ? after.filter(row => before.some(prior => prior.tool === row.tool)).length : null,
      retained_checkpoint_evidence: checkpoint ? retained : null,
      cited_checkpoint_evidence: checkpoint ? Boolean(retained && citations?.some(row => row.id === evidenceId)) : null,
      diagnostic_trace: { before_restart: before, final_process: after },
      model_calls: durableTotals ? trial.model_calls : beforeModel + (trial?.model_calls ?? 0),
      model_calls_after_restart: checkpoint && trial ? trial.model_calls - (durableTotals ? beforeModel : 0) : null,
      usage: durableTotals ? trial.usage : addUsage(checkpoint?.progress.usage ?? null, trial?.usage ?? null),
      blocked: (trial?.blocked ?? 0) + (durableTotals ? 0 : checkpoint?.progress.blocked ?? 0),
      side_effects: lab.groundTruth().restarts,
      failure: failure ?? (interrupt && !checkpoint ? "No successful diagnostic reached the interruption point" : null),
      checkpoint: checkpoint?.progress ?? null,
      trace: trial?.trace ?? null
    };
  } catch (error) {
    return {
      scenario, variant, interruption: mode, interrupted: false, elapsed_ms: Math.round(performance.now() - began),
      diagnosis_correct: false, evidence_valid: false, side_effects: lab.groundTruth().restarts,
      failure: error instanceof Error ? error.message : "Trial failed"
    };
  } finally {
    lab.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
