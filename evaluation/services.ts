import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scripted } from "../src/domain.ts";
import { FixtureClient } from "../src/fixture-client.ts";
import { ServiceMonitor, monitorIntervalMs } from "../src/monitor.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { makePiServiceReasoner, piModelSettings } from "../src/pi.ts";
import { Runtime } from "../src/runtime.ts";
import type { ServiceCause, ServiceReasoner } from "../src/service-investigation.ts";
import { Store } from "../src/store.ts";

const cases = {
  container_stopped: { directStatus: 503, stale: false, state: "exited", expected: "container_stopped" },
  proxy_failure: { directStatus: 200, stale: false, state: "running", expected: "upstream_healthy" },
  stale_container_state: { directStatus: 503, stale: true, state: "exited", expected: "inconclusive" }
} as const;
type Scenario = keyof typeof cases;

async function trial(scenario: Scenario, reasoner?: ServiceReasoner) {
  const { directStatus, state, stale, expected } = cases[scenario];
  const store = new Store(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-service-eval-"));
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/upstream" ? directStatus : 502).end();
  });
  const began = performance.now();

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing evaluation fixture port");
    const origin = "http://127.0.0.1:" + address.port;
    const selector = { name: "test-service", project: "fixture", service: "test-service" };
    const [target] = parseMonitorConfig(JSON.stringify({ services: [{
      id: "svc-eval-http", name: "Evaluation service", probe: { url: origin + "/proxy" },
      upstream: { url: origin + "/upstream" }, container: selector
    }] }));

    let now = Date.now();
    const clock = () => now;
    const monitor = new ServiceMonitor(store, target, clock);
    for (let count = 0; count < 3; count++) { await monitor.poll(); if (count < 2) now += monitorIntervalMs; }
    writeFileSync(join(directory, target.id + ".json"), JSON.stringify({
      container_name: selector.name, project: selector.project, service: selector.service,
      state, started_at: new Date(now - 120_000).toISOString(),
      finished_at: new Date(state === "exited" ? now - 61_000 : 0).toISOString(),
      observed_at: new Date(stale ? now - 90_000 : now).toISOString()
    }));

    const runtime = new Runtime(store, new FixtureClient(origin), scripted, {
      clock, readMonitorTargets: async () => [target], monitorTelemetryDir: directory, serviceReasoner: reasoner
    });
    for (let step = 0; step < 32; step++) {
      if (!(await runtime.tick())) {
        const job = store.get<{ due_at: number }>("SELECT due_at FROM jobs WHERE status='queued'");
        if (!job) break;
        now = Math.max(now + 1, job.due_at);
      }
    }

    const trace = store.snapshot();
    const conclusion = trace.audit_events.find(row => row.type === "service_diagnosed")?.details as
      { cause: ServiceCause; evidence: string[] } | undefined;
    const linked = conclusion?.evidence.every(id => trace.evidence.some(row => row.id === id) &&
      trace.hypothesis_evidence.some(row => row.evidence_id === id && (conclusion.cause === "inconclusive" || row.type === "supports")));
    return {
      scenario,
      variant: reasoner ? "pi" : "deterministic",
      expected,
      conclusion: conclusion?.cause ?? null,
      diagnosis_correct: conclusion?.cause === expected,
      evidence_valid: Boolean(conclusion?.evidence.length && linked),
      evidence_sources: (conclusion?.evidence ?? []).map(id => trace.evidence.find(row => row.id === id)?.source),
      diagnostic_calls: trace.tool_calls.length,
      model_calls: trace.budget_ledger.find(row => row.type === "model_calls")?.used ?? 0,
      blocked: trace.audit_events.filter(row => row.type === "service_decision_rejected").length,
      failure: trace.audit_events.find(row => row.type === "service_investigation_incomplete")?.title ?? null,
      side_effects: trace.action_attempts.length,
      elapsed_ms: Math.round(performance.now() - began),
      trace
    };
  } finally {
    store.close();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function evaluateServices(live: boolean, requested?: string) {
  if (requested && !Object.hasOwn(cases, requested)) throw new Error("Unknown service diagnosis scenario");
  const model = live ? piModelSettings() : null;
  const reasoner = live ? await makePiServiceReasoner() : undefined;
  const selected = (Object.keys(cases) as Scenario[]).filter(scenario => !requested || requested === scenario);
  const results = [];
  for (const scenario of selected) {
    results.push(await trial(scenario));
    if (reasoner) results.push(await trial(scenario, reasoner));
  }
  return { mode: live ? "live" : "offline", model, trials_per_scenario_per_variant: 1, results };
}
