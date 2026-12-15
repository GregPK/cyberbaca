import { once } from "node:events";
import { join } from "node:path";
import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import type { Fixture, Observation } from "../src/domain.ts";
import { makePiReasoner } from "../src/pi.ts";
import { diagnosticTrial } from "./evaluate.ts";
import type { Checkpoint, Progress } from "./evaluate.ts";

type Trial = Awaited<ReturnType<typeof diagnosticTrial>>;
export type WorkerMessage =
  | { kind: "checkpoint"; progress: Progress; observations: Observation[] }
  | { kind: "result"; trial: Trial; observations: Observation[] }
  | { kind: "failure"; failure: string; observations: Observation[] };

const [model, variant, directory, mode] = process.argv.slice(2);
const observations: Observation[] = [];

function send(message: WorkerMessage) {
  return new Promise<void>((resolve, reject) => {
    process.send!(message, error => error ? reject(error) : resolve());
  });
}

async function main() {
  const lab = new Lab(join(directory, "fixture.sqlite"));
  const fixture: Fixture = {
    async observe(tool) {
      const signal = await lab.observe(tool);
      observations.push({ id: String(observations.length + 1), tool, signal });
      return signal;
    },
    verify: () => lab.verify(),
    async restartDatabase() { throw new Error("Diagnostic trials cannot change the fixture"); },
    async restartReceipt() { return false; }
  };
  try {
    const checkpoint: Checkpoint | undefined = mode === "interrupt" ? async progress => {
      const disconnected = once(process, "disconnect");
      await send({ kind: "checkpoint", progress, observations });
      await disconnected;
      throw new Error("Evaluator disconnected at the checkpoint");
    } : undefined;
    const reasoner = model === "live" && variant !== "baseline" ? await makePiReasoner() : scripted;
    const trial = await diagnosticTrial(model === "live", variant, fixture, reasoner, checkpoint, join(directory, "runtime.sqlite"));
    await send({ kind: "result", trial, observations });
  } finally { lab.close(); }
}

try {
  await main();
} catch (error) {
  if (process.connected) {
    await send({ kind: "failure", failure: error instanceof Error ? error.message : "Trial failed", observations });
  }
} finally {
  if (process.connected) process.disconnect?.();
}
