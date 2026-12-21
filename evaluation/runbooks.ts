import { once } from "node:events";
import { createServer } from "node:http";
import { Lab } from "../fixtures/lab.ts";
import { scripted } from "../src/domain.ts";
import { pollMonitoredServices, monitorIntervalMs } from "../src/monitor.ts";
import { parseMonitorConfig } from "../src/monitor-config.ts";
import { makePiServiceReasoner, piModelSettings } from "../src/pi.ts";
import { Runtime } from "../src/runtime.ts";
import { proposeRunbook, validateRunbook, reviewRunbook } from "../src/runbooks.ts";
import type { ServiceReasoner } from "../src/service-investigation.ts";
import { Store } from "../src/store.ts";

const reference: ServiceReasoner = {
  async decide(context) {
    const direct = context.observations.find(row => row.tool === "upstream_http");
    if (!direct) return { decision: { kind: "check_service", tool: "upstream_http" } };
    return { decision: { kind: "conclude_service", cause: direct.signal === "healthy" ? "upstream_healthy" : "inconclusive", evidence: [direct.id] } };
  }
};

export async function evaluateRunbooks(live: boolean) {
  const model = live ? piModelSettings() : null;
  const reasoner = live ? await makePiServiceReasoner() : reference;
  const store = new Store(":memory:");
  const lab = new Lab();
  let routeStatus = 200;
  let directStatus = 200;
  let now = Date.now();
  const clock = () => now;
  const server = createServer((request, response) => response.writeHead(request.url === "/direct" ? directStatus : routeStatus).end());
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing evaluation fixture port");
    const origin = "http://127.0.0.1:" + address.port;
    const targets = parseMonitorConfig(JSON.stringify({ services: [{
      id: "svc-eval-runbook", name: "Runbook evaluation service",
      probe: { url: origin + "/health" }, upstream: { url: origin + "/direct" }
    }] }));
    const runtime = new Runtime(store, lab, scripted, { clock, readMonitorTargets: async () => targets, serviceReasoner: reasoner });
    async function poll(status: number) {
      routeStatus = status;
      for (let count = 0; count < 3; count++) { now += monitorIntervalMs; await pollMonitoredServices(store, targets, clock); }
    }
    const results = [];
    async function trial(stage: string, upstream: number) {
      directStatus = upstream;
      await poll(503);
      const incident = store.snapshot().incidents.at(-1)!;
      for (let count = 0; count < 32; count++) {
        if (await runtime.tick()) continue;
        const job = store.get<{ due_at: number }>("SELECT due_at FROM jobs WHERE incident_id=? AND status='queued'", incident.id);
        if (!job) break;
        now = Math.max(now + 1, job.due_at);
      }
      const trace = store.snapshot();
      const diagnosis = trace.audit_events.findLast(row => row.incident_id === incident.id && row.type === "service_diagnosed");
      const calls = trace.budget_ledger.find(row => row.incident_id === incident.id && row.type === "model_calls")?.used ?? 0;
      const beforeRecovery = trace.incidents.find(row => row.id === incident.id)?.state;
      const evidence = diagnosis?.details.evidence ?? [];
      const supported = evidence.length > 0 && evidence.every((id: string) => trace.hypothesis_evidence.some(row =>
        row.evidence_id === id && (diagnosis?.details.cause === "inconclusive" || row.type === "supports")));
      await poll(200);
      const state = store.snapshot().incidents.find(row => row.id === incident.id)?.state;
      const expected = upstream === 200 ? "upstream_healthy" : "inconclusive";
      const passed = diagnosis?.details.cause === expected && supported && beforeRecovery === "INVESTIGATING" && state === "RESOLVED";
      results.push({ stage, incident_id: incident.id, expected, cause: diagnosis?.details.cause ?? null,
        runbook_used: Boolean(diagnosis?.details.runbook_id), model_calls: calls,
        diagnostic_calls: trace.tool_calls.filter(row => row.incident_id === incident.id).length,
        evidence_valid: supported, before_recovery: beforeRecovery, state, passed });
      if (!passed) throw new Error("Runbook evaluation failed during " + stage);
      return String(incident.id);
    }
    const source = await trial("source", 200);
    const book = proposeRunbook(store, source, now);
    const validation = await trial("validation", 200);
    validateRunbook(store, book.id, validation, now);
    reviewRunbook(store, book.id, "approved", "evaluation", now);
    await trial("recurrence", 200);
    await trial("changed_symptom", 503);
    const trace = store.snapshot();
    return { mode: live ? "live" : "offline", model, results, side_effects: trace.action_attempts.length, trace };
  } finally { server.close(); store.close(); lab.close(); }
}
