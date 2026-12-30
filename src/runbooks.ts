import { randomUUID } from "node:crypto";
import { serviceObservation } from "./service-diagnostics.ts";
import { dependencyObservation, serviceCauses, serviceHypotheses, serviceTools, validateServiceConclusion } from "./service-investigation.ts";
import type { ServiceCause, ServiceContext, ServiceTool } from "./service-investigation.ts";
import type { Store } from "./store.ts";

type RunbookCause = Exclude<ServiceCause, "inconclusive">;
class RunbookEvidenceError extends Error {}
const checkPlans: Record<RunbookCause, ServiceTool[]> = {
  container_stopped: ["container_state"],
  running_upstream_failed: ["container_state", "upstream_http"],
  upstream_healthy: ["upstream_http"],
  container_log_errors: ["container_logs"],
  container_cpu_high: ["container_metrics"],
  container_memory_high: ["container_metrics"],
  network_dns_failed: ["network_reachability"],
  network_tcp_failed: ["network_reachability"],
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
  recovery_authorization: string | null;
};

function recordedDiagnosis(store: Store, incidentId: string) {
  const incident = store.get<{ resource_id: string; state: string }>("SELECT resource_id,state FROM incidents WHERE id=?", incidentId);
  if (!incident || incident.state !== "RESOLVED") throw new RunbookEvidenceError("Choose a resolved service incident");
  const diagnosis = store.get<{ details: string; title: string }>(`SELECT details,title FROM audit_events
    WHERE incident_id=? AND type='service_diagnosed' ORDER BY rowid DESC LIMIT 1`, incidentId);
  const pick = diagnosis && JSON.parse(diagnosis.details) as { cause?: ServiceCause; evidence?: string[] };
  if (!pick?.cause || pick.cause === "inconclusive" || !serviceCauses.includes(pick.cause) || !pick.evidence?.length ||
      diagnosis?.title === "Recorded validated runbook conclusion") {
    throw new RunbookEvidenceError("Choose an independent diagnosis with supporting evidence");
  }
  const proxy = store.get<{ result: string }>("SELECT result FROM evidence WHERE incident_id=? AND source='monitored_http'", incidentId);
  const check = proxy && JSON.parse(proxy.result);
  if (!check?.config_fingerprint || check.outcome === "healthy") throw new RunbookEvidenceError("Missing failed check or monitor configuration fingerprint");
  const rows = store.all<{ id: string; source: string; result: string }>("SELECT id,source,result FROM evidence WHERE incident_id=?", incidentId);
  const observations = rows.filter(row => serviceTools.includes(row.source as ServiceTool)).flatMap(row => {
    const observation = serviceObservation(row.id, row.source as ServiceTool, JSON.parse(row.result));
    return observation ? [observation] : [];
  });
  const dependencies = rows.filter(row => row.source === "dependency_health" && pick.evidence!.includes(row.id)).flatMap(row => {
    const observation = dependencyObservation(row.id, JSON.parse(row.result));
    return observation ? [observation] : [];
  });
  const context: ServiceContext = { monitoredHttpStatus: check.http_status ?? null,
    available: observations.map(row => row.tool), observations, dependencies };
  if (!validateServiceConclusion({ kind: "conclude_service", cause: pick.cause, evidence: pick.evidence }, context)) {
    throw new RunbookEvidenceError("Recorded conclusion lacks matching observations");
  }
  return { resource: incident.resource_id, cause: pick.cause as RunbookCause, fingerprint: String(check.config_fingerprint),
    evidence: pick.evidence, context,
    dependency: pick.cause === "dependency_overlap" ? dependencies.find(row => row.finding === "overlapping_failure")?.resourceId ?? null : null };
}

type RecordedDiagnosis = ReturnType<typeof recordedDiagnosis>;

function createCandidate(store: Store, incident: string, source: RecordedDiagnosis, now: number) {
  const id = randomUUID();
  store.run(`INSERT INTO service_runbooks
    (id,resource_id,source_incident_id,cause,dependency_resource_id,config_fingerprint,tools,source_evidence,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,'candidate',?,?)`, id, source.resource, incident, source.cause, source.dependency,
    source.fingerprint, JSON.stringify(checkPlans[source.cause]), JSON.stringify(source.evidence), now, now);
  store.audit(now, incident, "runbook_proposed", "Proposed read-only diagnostic runbook", null, { runbook_id: id });
  return getRunbook(store, id);
}

export function proposeRunbook(store: Store, incident: string, now = Date.now()) {
  return store.transaction(() => createCandidate(store, incident, recordedDiagnosis(store, incident), now));
}

export function getRunbook(store: Store, id: string) {
  const runbook = store.get<ServiceRunbook>("SELECT * FROM service_runbooks WHERE id=?", id);
  if (!runbook) throw new Error("Runbook not found");
  return runbook;
}

type RunbookPlan = Pick<ServiceRunbook,"cause" | "dependency_resource_id" | "tools">;

function replayPlan(book: RunbookPlan, trial: RecordedDiagnosis) {
  const tools = JSON.parse(book.tools) as ServiceTool[];
  const context = { ...trial.context, available: tools,
    observations: trial.context.observations.filter(row => tools.includes(row.tool)) };
  if (!tools.every(tool => context.observations.some(row => row.tool === tool))) return;
  return matchRunbook(book, "", context);
}

function saveValidation(store: Store, id: string, incident: string, evidence: string[], now: number) {
  store.run(`UPDATE service_runbooks SET status='validated',validation_incident_id=?,validation_evidence=?,updated_at=? WHERE id=?`,
    incident, JSON.stringify(evidence), now, id);
  store.audit(now, incident, "runbook_validated", "Validated runbook against an independent recorded investigation", null, { runbook_id: id });
  return getRunbook(store, id);
}

export function validateRunbook(store: Store, id: string, incident: string, now = Date.now()) {
  return store.transaction(() => {
    const book = getRunbook(store, id);
    if (book.status !== "candidate" || incident === book.source_incident_id) throw new Error("Validate a candidate using a different resolved incident");
    const trial = recordedDiagnosis(store, incident);
    if (trial.resource !== book.resource_id || trial.cause !== book.cause || trial.fingerprint !== book.config_fingerprint ||
        trial.dependency !== book.dependency_resource_id) throw new Error("Validation incident does not match the candidate's scope and diagnosis");
    const match = replayPlan(book, trial);
    if (!match) throw new Error("Runbook steps could not reproduce the independent diagnosis");
    return saveValidation(store, id, incident, match.evidence, now);
  });
}

function eligibleDiagnosis(store: Store, incident: string) {
  try { return recordedDiagnosis(store, incident); }
  catch (error) { if (error instanceof RunbookEvidenceError) return; throw error; }
}

// Called in the monitor's resolution transaction, so discovery and deduplication
// survive worker replacement and concurrent monitor processes.
export function discoverRunbook(store: Store, incident: string, now: number) {
  const trial = eligibleDiagnosis(store, incident);
  if (!trial) return;
  if (store.get(`SELECT id FROM service_runbooks WHERE resource_id=? AND cause=? AND config_fingerprint=?
    AND dependency_resource_id IS ?`, trial.resource, trial.cause, trial.fingerprint, trial.dependency)) return;
  const plan: RunbookPlan = { cause: trial.cause, dependency_resource_id: trial.dependency, tools: JSON.stringify(checkPlans[trial.cause]) };
  const match = replayPlan(plan, trial);
  if (!match) return;
  const earlier = store.all<{ id: string }>(`SELECT id FROM incidents WHERE resource_id=? AND state='RESOLVED'
    AND rowid < (SELECT rowid FROM incidents WHERE id=?) ORDER BY rowid DESC`, trial.resource, incident);
  for (const prior of earlier) {
    const source = eligibleDiagnosis(store, prior.id);
    if (!source || source.cause !== trial.cause || source.fingerprint !== trial.fingerprint || source.dependency !== trial.dependency ||
        !replayPlan(plan, source)) continue;
    const book = createCandidate(store, prior.id, source, now);
    const validated = saveValidation(store, book.id, incident, match.evidence, now);
    store.audit(now, incident, "runbook_discovered", "Recurring diagnosis produced a validated runbook for review", null, { runbook_id: book.id });
    return validated;
  }
}

export function discoverExistingRunbooks(store: Store, now = Date.now()) {
  return store.transaction(() => store.all<{ id: string }>(`SELECT id FROM incidents WHERE state='RESOLVED'
    AND EXISTS (SELECT 1 FROM audit_events WHERE incident_id=incidents.id AND type='service_diagnosed') ORDER BY rowid`)
    .flatMap(row => {
      const book = discoverRunbook(store, row.id, now);
      return book ? [book] : [];
    }));
}

// Called inside the confirmation transaction. A suggestion references a diagnostic
// runbook and two independently checked fixes. It carries no execution authority.
export function suggestRunbookFix(store: Store, incident: string, fixId: string, change: string, now: number) {
  const trial = eligibleDiagnosis(store, incident);
  if (!trial) return;
  const matches = store.all<{ incident_id: string; fix_id: string }>(`
    SELECT c.incident_id, f.id AS fix_id FROM audit_events c
    JOIN audit_events f ON f.id=json_extract(c.details,'$.fix_id') AND f.incident_id=c.incident_id
    JOIN incidents i ON i.id=c.incident_id
    WHERE c.type='operator_fix_confirmed' AND f.type='operator_fix_recorded'
      AND i.resource_id=? AND i.id<>? AND json_extract(f.details,'$.change')=?
    ORDER BY i.rowid DESC`, trial.resource, incident, change);
  for (const prior of matches) {
    const source = eligibleDiagnosis(store, prior.incident_id);
    if (!source || source.cause !== trial.cause || source.fingerprint !== trial.fingerprint ||
        source.dependency !== trial.dependency) continue;
    const book = store.get<ServiceRunbook>(`SELECT * FROM service_runbooks WHERE resource_id=? AND cause=?
      AND config_fingerprint=? AND dependency_resource_id IS ? AND status<>'disabled'
      ORDER BY status='approved' DESC, status='validated' DESC, rowid LIMIT 1`, trial.resource, trial.cause, trial.fingerprint, trial.dependency)
      ?? discoverRunbook(store, incident, now) ?? discoverRunbook(store, prior.incident_id, now);
    if (!book || !replayPlan(book, source) || !replayPlan(book, trial)) continue;
    if (store.get(`SELECT id FROM audit_events WHERE type='runbook_fix_suggested'
      AND json_extract(details,'$.runbook_id')=? AND json_extract(details,'$.change')=?`, book.id, change)) return;
    const suggestion = { runbook_id: book.id, change, source_incident_id: prior.incident_id, source_fix_id: prior.fix_id,
      validation_incident_id: incident, validation_fix_id: fixId };
    store.audit(now, incident, "runbook_fix_suggested", "Recurring confirmed fix ready for runbook review", null, suggestion);
    return suggestion;
  }
}

export function reviewFixSuggestion(store: Store, id: string, decision: "accepted" | "dismissed", reviewer: string,
  reason: string, now = Date.now()) {
  if (!["accepted", "dismissed"].includes(decision) || !/^[\w.@-]{1,80}$/.test(reviewer)) {
    throw new Error("Choose a review decision and a valid operator");
  }
  const rationale = reason.trim();
  if (!rationale || rationale.length > 2000) throw new Error("Provide a review reason of 1 to 2000 characters");
  return store.transaction(() => {
    const suggestion = store.get<{ incident_id: string; details: string }>(`SELECT e.incident_id,e.details
      FROM audit_events e JOIN service_runbooks b ON b.id=json_extract(e.details,'$.runbook_id')
      WHERE e.id=? AND e.type='runbook_fix_suggested' AND b.status<>'disabled'`, id);
    if (!suggestion) throw new Error("Choose a suggestion from an enabled runbook");
    const prior = store.get<{ details: string }>(`SELECT details FROM audit_events WHERE type='runbook_fix_reviewed'
      AND json_extract(details,'$.suggestion_id')=?`, id);
    if (prior) {
      const review = JSON.parse(prior.details);
      if (review.decision === decision && review.reviewer === reviewer && review.reason === rationale) return review;
      throw new Error("This suggestion has already been reviewed");
    }
    const { runbook_id, change } = JSON.parse(suggestion.details);
    const review = { suggestion_id: id, runbook_id, decision, reviewer, reason: rationale,
      reviewed_at: new Date(now).toISOString(), ...(decision === "accepted" && { manual_step: change }) };
    store.audit(now, suggestion.incident_id, "runbook_fix_reviewed", "Operator " + decision + " the suggested fix", null, review);
    return review;
  });
}

export function reviewRunbook(store: Store, id: string, status: "approved" | "disabled", reviewer: string, now = Date.now()) {
  return store.transaction(() => {
    const book = getRunbook(store, id);
    if (status === "approved" && (book.status !== "validated" || !book.validation_incident_id)) throw new Error("Runbook requires independent validation before approval");
    if (status === "approved" && store.get("SELECT id FROM service_runbooks WHERE resource_id=? AND status='approved'", book.resource_id)) {
      throw new Error("Disable the resource's existing approved runbook first");
    }
    store.run("UPDATE service_runbooks SET status=?,reviewer=?,reviewed_at=?,updated_at=?,recovery_authorization=NULL WHERE id=?", status, reviewer, now, now, id);
    store.audit(now, book.source_incident_id, "runbook_" + status, "Operator " + status + " runbook", null, { runbook_id: id });
    return getRunbook(store, id);
  });
}

export function matchRunbook(book: RunbookPlan, name: string, context: ServiceContext) {
  const dependencies = context.dependencies?.filter(row => row.resourceId === book.dependency_resource_id);
  const scoped = { ...context, dependencies };
  const proposal = serviceHypotheses(name, scoped.observations, scoped.available, dependencies)
    .find(row => row.cause === book.cause && row.status === "supported");
  if (!proposal) return;
  const evidence = proposal.links.flatMap(([id, relation]) => id && relation === "supports" ? [id] : []);
  if (!validateServiceConclusion({ kind: "conclude_service", cause: book.cause, evidence }, scoped)) return;
  return { proposal, evidence };
}
