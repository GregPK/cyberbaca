import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scripted } from "../src/domain.ts";
import { FixtureClient } from "../src/fixture-client.ts";
import { pollMonitoredServices, monitorIntervalMs } from "../src/monitor.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { makePiServiceReasoner, piModelSettings } from "../src/pi.ts";
import { Runtime } from "../src/runtime.ts";
import type { ServiceCause, ServiceReasoner, ServiceTool } from "../src/service-investigation.ts";
import { Store } from "../src/store.ts";
import { compareServiceIncidents } from "./service-shadow.ts";

const cases = {
  container_stopped: { directStatus: 503, stale: false, state: "exited", expected: "container_stopped" },
  proxy_failure: { directStatus: 200, stale: false, state: "running", expected: "upstream_healthy" },
  stale_container_state: { directStatus: 503, stale: true, state: "exited", expected: "inconclusive" },
  dependency_overlap: { directStatus: 503, stale: true, state: "exited", expected: "dependency_overlap", dependencyStatus: 503 },
  healthy_dependency: { directStatus: 503, stale: true, state: "exited", expected: "inconclusive", dependencyStatus: 200 },
  container_log_errors: { directStatus: 503, stale: true, state: "exited", expected: "container_log_errors" },
  container_cpu_high: { directStatus: 503, stale: true, state: "exited", expected: "container_cpu_high" },
  container_memory_high: { directStatus: 503, stale: true, state: "exited", expected: "container_memory_high" },
  network_tcp_failed: { directStatus: 503, stale: true, state: "exited", expected: "network_tcp_failed" }
} as const;
type Scenario = keyof typeof cases;
const evaluationResource = "svc-eval-http";

const requiredEvidence: Record<ServiceCause, (ServiceTool | "dependency_health")[]> = {
  container_stopped: ["container_state"],
  running_upstream_failed: ["container_state", "upstream_http"],
  upstream_healthy: ["upstream_http"],
  dependency_overlap: ["dependency_health"],
  container_log_errors: ["container_logs"],
  container_cpu_high: ["container_metrics"],
  container_memory_high: ["container_metrics"],
  network_dns_failed: ["network_reachability"],
  network_tcp_failed: ["network_reachability"],
  inconclusive: ["container_state", "upstream_http"]
};

function selectedCases(requested?: string) {
  if (requested && !Object.hasOwn(cases, requested)) throw new Error("Unknown service diagnosis scenario");
  return (Object.keys(cases) as Scenario[]).filter(scenario => !requested || requested === scenario);
}

async function trial(scenario: Scenario, reasoner?: ServiceReasoner) {
  const { directStatus, state, stale, expected } = cases[scenario];
  const dependencyStatus = "dependencyStatus" in cases[scenario] ? cases[scenario].dependencyStatus : undefined;
  const store = new Store(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-service-eval-"));
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/upstream" ? directStatus :
      request.url === "/dependency" ? dependencyStatus ?? 200 : 502).end();
  });
  const began = performance.now();

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing evaluation fixture port");
    const origin = "http://127.0.0.1:" + address.port;
    let proxy = origin + "/proxy";
    if (scenario === "network_tcp_failed") {
      const closed = createServer();
      closed.listen(0, "127.0.0.1");
      await once(closed, "listening");
      const endpoint = closed.address();
      await new Promise<void>(resolve => closed.close(() => resolve()));
      if (!endpoint || typeof endpoint === "string") throw new Error("Missing network fixture port");
      proxy = "http://127.0.0.1:" + endpoint.port + "/proxy";
    }
    const diagnostics = scenario === "container_log_errors" ? { containerLogs: true } :
      scenario === "container_cpu_high" || scenario === "container_memory_high" ? { containerMetrics: { cpuPercent: 100, memoryPercent: 90 } } :
      scenario === "network_tcp_failed" ? { network: true } : undefined;
    const selector = { name: "test-service", project: "fixture", service: "test-service" };
    const services = parseMonitorConfig(JSON.stringify({ services: [{
      id: evaluationResource, name: "Evaluation service", probe: { url: proxy },
      upstream: { url: origin + "/upstream" }, container: selector,
      diagnostics,
      ...(dependencyStatus !== undefined ? { dependsOn: ["svc-eval-dependency"] } : {})
    }, ...(dependencyStatus !== undefined ? [
      { id: "svc-eval-dependency", name: "Evaluation dependency", probe: { url: origin + "/dependency" } },
      { id: "svc-eval-peer", name: "Evaluation peer", probe: { url: origin + "/peer" }, dependsOn: ["svc-eval-dependency"] }
    ] : [])] }));
    const [target] = services;

    let now = Date.now();
    const clock = () => now;
    for (let count = 0; count < 3; count++) { await pollMonitoredServices(store, services, clock); if (count < 2) now += monitorIntervalMs; }
    writeFileSync(join(directory, target.id + ".json"), JSON.stringify({
      container_name: selector.name, project: selector.project, service: selector.service,
      state, started_at: new Date(now - 120_000).toISOString(),
      finished_at: new Date(state === "exited" ? now - 61_000 : 0).toISOString(),
      observed_at: new Date(stale ? now - 90_000 : now).toISOString()
    }));
    if (diagnostics) {
      const observed_at = new Date(now).toISOString();
      writeFileSync(join(directory, target.id + ".diagnostics.json"), JSON.stringify({
        container_name: selector.name, project: selector.project, service: selector.service,
        logs: diagnostics.containerLogs ? { observed_at, line_count: 10, error_lines: 2, warning_lines: 0,
          signatures: { connection_refused: 1, timeout: 1, dns: 0, out_of_memory: 0, authentication: 0 } } : null,
        metrics: diagnostics.containerMetrics ? { observed_at, cpu_percent: scenario === "container_cpu_high" ? 150 : 5,
          memory_percent: scenario === "container_memory_high" ? 95 : 20 } : null
      }));
    }

    const runtime = new Runtime(store, new FixtureClient(origin), scripted, {
      clock, readMonitorTargets: async () => services, monitorTelemetryDir: directory, serviceReasoner: reasoner,
      modelServiceIds: new Set([evaluationResource])
    });
    for (let step = 0; step < 32; step++) {
      if (!(await runtime.tick())) {
        const job = store.get<{ due_at: number }>("SELECT due_at FROM jobs WHERE status='queued'");
        if (!job) break;
        now = Math.max(now + 1, job.due_at);
      }
    }

    const trace = store.snapshot();
    const incident = trace.incidents.find(row => row.resource_id === evaluationResource);
    const conclusion = trace.audit_events.find(row => row.type === "service_diagnosed" && row.incident_id === incident?.id)?.details as
      { cause: ServiceCause; evidence: string[] } | undefined;
    const linked = conclusion?.evidence.every(id => trace.evidence.some(row => row.id === id) &&
      trace.hypothesis_evidence.some(row => row.evidence_id === id && (conclusion.cause === "inconclusive" || row.type === "supports")));
    const fallback = trace.audit_events.find(row => row.type === "service_model_fallback");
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
      failure: trace.audit_events.find(row => row.type === "service_investigation_incomplete")?.title ?? fallback?.title ?? null,
      ...(fallback && { investigator: "deterministic_fallback" }),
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
  const selected = selectedCases(requested);
  const model = live ? piModelSettings() : null;
  const reasoner = live ? await makePiServiceReasoner() : undefined;
  const results = [];
  for (const scenario of selected) {
    results.push(await trial(scenario));
    if (reasoner) results.push(await trial(scenario, reasoner));
  }
  return { mode: live ? "live" : "offline", model, trials_per_scenario_per_variant: 1, results };
}

export async function evaluateShadowTrials(reasoner: ServiceReasoner, repeats: number, requested?: string) {
  const selected = selectedCases(requested);
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("Trials must be a positive integer");
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-shadow-eval-"));
  const resources = new Set([evaluationResource]);
  const results = [];
  try {
    const database = join(directory, "shadow.sqlite");
    for (const scenario of selected) {
      const { expected } = cases[scenario];
      for (let repetition = 1; repetition <= repeats; repetition++) {
        const recorded = await trial(scenario);
        const [shadow] = await compareServiceIncidents(recorded.trace, resources, database, reasoner);
        const comparison = shadow && "proposed_cause" in shadow ? shadow : null;
        const citedTools: (ServiceTool | "dependency_health")[] = comparison?.observations.filter(row => comparison.cited_observations.includes(row.id))
          .map(row => row.tool) ?? [];
        if (comparison?.dependencies?.some(row => comparison.cited_observations.includes(row.id))) citedTools.push("dependency_health");
        const proposed = comparison?.proposed_cause ?? null;
        results.push({
          scenario, repetition, expected,
          deterministic: {
            cause: recorded.conclusion,
            correct: recorded.diagnosis_correct,
            evidence_valid: Boolean(recorded.evidence_valid && recorded.conclusion &&
              requiredEvidence[recorded.conclusion].every(tool => recorded.evidence_sources.includes(tool)))
          },
          shadow: {
            cause: proposed,
            correct: proposed === expected,
            evidence_valid: Boolean(comparison?.evidence_valid && proposed &&
              requiredEvidence[proposed].every(tool => citedTools.includes(tool))),
            failure: shadow && "error" in shadow ? shadow.error : comparison ? null : "No shadow comparison recorded"
          },
          agreement: comparison?.agreement ?? false,
          side_effects: recorded.side_effects,
          comparison,
          trace: recorded.trace
        });
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }

  const scorecard = selected.map(scenario => {
    const rows = results.filter(row => row.scenario === scenario);
    const score = (variant: "deterministic" | "shadow") => ({
      correct: rows.filter(row => row[variant].correct).length,
      valid_evidence: rows.filter(row => row[variant].evidence_valid).length,
      correct_with_valid_evidence: rows.filter(row => row[variant].correct && row[variant].evidence_valid).length
    });
    return {
      scenario, expected: cases[scenario].expected, trials: rows.length,
      deterministic: score("deterministic"), shadow: score("shadow"),
      agreements: rows.filter(row => row.agreement).length
    };
  });
  return { mode: "controlled shadow trial", trials_per_scenario: repeats, scorecard, results };
}
