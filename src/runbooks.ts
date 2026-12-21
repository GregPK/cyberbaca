import { randomUUID } from "node:crypto";
import { serviceObservation } from "./service-diagnostics.ts";
import type { ServiceToolResult } from "./service-diagnostics.ts";
import { dependencyObservation, serviceCauses, serviceHypotheses, serviceTools, validateServiceConclusion } from "./service-investigation.ts";
import type { ServiceCause, ServiceContext, ServiceTool } from "./service-investigation.ts";
import type { Store } from "./store.ts";

type RunbookCause = Exclude<ServiceCause, "inconclusive">;
const checkPlans: Record<RunbookCause, ServiceTool[]> = {
  container_stopped: ["container_state"],
  running_upstream_failed: ["container_state", "upstream_http"],
  upstream_healthy: ["upstream_http"],
  dependency_overlap: []
};

export type ServiceRunbook = {
  id: string;
  resource_id: string;
  source_incident_id: string;
  cause: RunbookCause;
  trigger: "monitored_http_failure";
  verification: "three_consecutive_http_successes";
  dependency_resource_id: string | null;
  config_fingerprint: string;
  tools: string;
  source_evidence: string;
  validation_incident_id: string | null;
  validation_evidence: string | null;
  status: "candidate" | "validated" | "approved" | "disabled";
  reviewer: string | null;
  reviewed_at: number | null;
  created_at: number;
  updated_at: number;
};

function recordedDiagnosis(store: Store, incidentId: string) {
  const incident = store.get<{ resource_id: string; state: string }>("SELECT resource_id,state FROM incidents WHERE id=?", incidentId);
  if (!incident || incident.state !== "RESOLVED") throw new Error("Choose a resolved service incident");
  const diagnosis = store.get<{ details: string; title: string }>(`SELECT details,title FROM audit_events
    WHERE incident_id=? AND type='service_diagnosed' ORDER BY rowid DESC LIMIT 1`, incidentId);
  const pick = diagnosis && JSON.parse(diagnosis.details) as { cause?: ServiceCause; evidence?: string[] };
  if (!pick?.cause || pick.cause === "inconclusive" || !serviceCauses.includes(pick.cause) || !pick.evidence?.length ||
      diagnosis?.title === "Recorded validated runbook conclusion") {
    throw new Error("Choose an independent diagnosis with supporting evidence");
  }
  const proxy = store.get<{ result: string }>("SELECT result FROM evidence WHERE incident_id=? AND source='monitored_http'", incidentId);
  const check = proxy && JSON.parse(proxy.result);
  if (!check?.config_fingerprint || check.outcome === "healthy") throw new Error("Missing failed check or monitor configuration fingerprint");
  const rows = store.all<{ id: string; source: string; result: string }>("SELECT id,source,result FROM evidence WHERE incident_id=?", incidentId);
  const observations = rows.filter(row => serviceTools.includes(row.source as ServiceTool)).flatMap(row => {
    const observation = serviceObservation(row.id, row.source as ServiceTool, JSON.parse(row.result) as ServiceToolResult["result"]);
    return observation ? [observation] : [];
  });
  const dependencies = rows.filter(row => row.source === "dependency_health" && pick.evidence!.includes(row.id)).flatMap(row => {
    const observation = dependencyObservation(row.id, JSON.parse(row.result));
    return observation ? [observation] : [];
  });
  const context: ServiceContext = { monitoredHttpStatus: check.http_status ?? null,
    available: observations.map(row => row.tool), observations, dependencies };
  if (!validateServiceConclusion({ kind: "conclude_service", cause: pick.cause, evidence: pick.evidence }, context)) {
    throw new Error("Recorded conclusion lacks matching observations");
  }
  return { resource: incident.resource_id, cause: pick.cause as RunbookCause, fingerprint: String(check.config_fingerprint),
    evidence: pick.evidence, context,
    dependency: pick.cause === "dependency_overlap" ? dependencies.find(row => row.finding === "overlapping_failure")?.resourceId ?? null : null };
}

export function proposeRunbook(store: Store, incident: string, now = Date.now()) {
  return store.transaction(() => {
    const source = recordedDiagnosis(store, incident);
    const id = randomUUID();
    store.run(`INSERT INTO service_runbooks
      (id,resource_id,source_incident_id,cause,dependency_resource_id,config_fingerprint,tools,source_evidence,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'candidate',?,?)`, id, source.resource, incident, source.cause, source.dependency,
      source.fingerprint, JSON.stringify(checkPlans[source.cause]), JSON.stringify(source.evidence), now, now);
    store.audit(now, incident, "runbook_proposed", "Proposed read-only diagnostic runbook", null, { runbook_id: id });
    return getRunbook(store, id);
  });
}

export function getRunbook(store: Store, id: string) {
  const runbook = store.get<ServiceRunbook>("SELECT * FROM service_runbooks WHERE id=?", id);
  if (!runbook) throw new Error("Runbook not found");
  return runbook;
}

export function validateRunbook(store: Store, id: string, incident: string, now = Date.now()) {
  return store.transaction(() => {
    const book = getRunbook(store, id);
    if (book.status !== "candidate" || incident === book.source_incident_id) throw new Error("Validate a candidate using a different resolved incident");
    const trial = recordedDiagnosis(store, incident);
    if (trial.resource !== book.resource_id || trial.cause !== book.cause || trial.fingerprint !== book.config_fingerprint ||
        trial.dependency !== book.dependency_resource_id) throw new Error("Validation incident does not match the candidate's scope and diagnosis");
    const tools = JSON.parse(book.tools) as ServiceTool[];
    const context = { ...trial.context, available: tools,
      observations: trial.context.observations.filter(row => tools.includes(row.tool)) };
    const match = matchRunbook(book, "", context);
    if (!match || !tools.every(tool => context.observations.some(row => row.tool === tool))) {
      throw new Error("Runbook steps could not reproduce the independent diagnosis");
    }
    store.run(`UPDATE service_runbooks SET status='validated',validation_incident_id=?,validation_evidence=?,updated_at=? WHERE id=?`,
      incident, JSON.stringify(match.evidence), now, id);
    store.audit(now, incident, "runbook_validated", "Validated runbook against an independent recorded investigation", null, { runbook_id: id });
    return getRunbook(store, id);
  });
}

export function reviewRunbook(store: Store, id: string, status: "approved" | "disabled", reviewer: string, now = Date.now()) {
  return store.transaction(() => {
    const book = getRunbook(store, id);
    if (status === "approved" && (book.status !== "validated" || !book.validation_incident_id)) throw new Error("Runbook requires independent validation before approval");
    if (status === "approved" && store.get("SELECT id FROM service_runbooks WHERE resource_id=? AND status='approved'", book.resource_id)) {
      throw new Error("Disable the resource's existing approved runbook first");
    }
    store.run("UPDATE service_runbooks SET status=?,reviewer=?,reviewed_at=?,updated_at=? WHERE id=?", status, reviewer, now, now, id);
    store.audit(now, book.source_incident_id, "runbook_" + status, "Operator " + status + " runbook", null, { runbook_id: id });
    return getRunbook(store, id);
  });
}

export function matchRunbook(book: ServiceRunbook, name: string, context: ServiceContext) {
  const dependencies = context.dependencies?.filter(row => row.resourceId === book.dependency_resource_id);
  const scoped = { ...context, dependencies };
  const proposal = serviceHypotheses(name, scoped.observations, scoped.available, dependencies)
    .find(row => row.cause === book.cause && row.status === "supported");
  if (!proposal) return;
  const evidence = proposal.links.flatMap(([id, relation]) => id && relation === "supports" ? [id] : []);
  if (!validateServiceConclusion({ kind: "conclude_service", cause: book.cause, evidence }, scoped)) return;
  return { proposal, evidence };
}
