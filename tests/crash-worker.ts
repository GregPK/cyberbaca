import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import type { Fixture } from "../src/domain.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/store.ts";

const [mode, state, fixture, time] = process.argv.slice(2);
const lab = new Lab(fixture);
const store = new Store(state);
const crash = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("SIGKILL did not terminate the worker");
};
const adapter: Fixture = {
  observe: tool => lab.observe(tool),
  verify: () => lab.verify(),
  restartReceipt: key => lab.restartReceipt(key),
  restartDatabase: async key => {
    const received = await lab.restartDatabase(key);
    if (mode === "after-dispatch" && received) crash();
    return received;
  }
};
const runtime = new Runtime(store, adapter, scripted, {
  clock: () => Number(time), sampleMs: 100, sustainedMs: 300, timeoutMs: 2000, approvalMs: 5000
});
while (await runtime.tick()) { /* Drain only eligible jobs. */ }
if (mode === "while-waiting") crash();
throw new Error("Unexpected end of crash scenario");
