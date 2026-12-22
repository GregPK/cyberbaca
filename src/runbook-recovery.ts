import { randomUUID } from "node:crypto";
import { getRunbook } from "./runbooks.ts";
import type { ServiceRunbook } from "./runbooks.ts";
import { diagnosticFingerprint, readRestartArguments } from "./service-remediation.ts";
import { restartContract, restartFingerprint } from "./remediation.ts";
import type { RestartArguments } from "./remediation.ts";
import type { MonitorTarget } from "./monitor-config.ts";
import type { Action, Store } from "./store.ts";

export type RecoveryAuthorization = {
  id: string;
  contract: typeof restartContract;
  version: 1;
  fingerprint: string;
  containerId: string;
  proofActionId: string;
  operator: string;
  authorizedAt: string;
};

export type AuthorizedRecovery = { runbookId: string; resource: string; authorization: RecoveryAuthorization };

export function recoveryAuthorization(book: ServiceRunbook): RecoveryAuthorization | undefined {
  if (book.status !== "approved" || !book.recovery_authorization) return;
  const grant = JSON.parse(book.recovery_authorization) as RecoveryAuthorization;
  if (grant?.contract === restartContract && grant.version === 1 && typeof grant.id === "string" &&
      typeof grant.operator === "string" && /^[\w.@-]{1,80}$/.test(grant.operator) &&
      /^[a-f0-9]{64}$/.test(grant.fingerprint) && /^[a-f0-9]{64}$/.test(grant.containerId) &&
      typeof grant.proofActionId === "string") return grant;
}

export function authorizeRunbookRecovery(store: Store, id: string, proofActionId: string, target: MonitorTarget,
  operator: string, now = Date.now()) {
  if (!/^[\w.@-]{1,80}$/.test(operator)) throw new Error("Invalid operator");
  return store.transaction(() => {
    const book = getRunbook(store, id);
    if (book.status !== "approved" || !["container_stopped", "running_upstream_failed"].includes(book.cause)) {
      throw new Error("Choose an approved container outage runbook");
    }
    if (book.recovery_authorization) throw new Error("Revoke the existing recovery authorization first");
    if (target.id !== book.resource_id || !target.remediation || diagnosticFingerprint(target) !== book.config_fingerprint) {
      throw new Error("Current remediation configuration does not match the runbook");
    }
    const proof = store.get<Action>(`SELECT a.* FROM action_attempts a JOIN incidents i ON i.id=a.incident_id
      JOIN approvals p ON p.action_attempt_id=a.id WHERE a.id=? AND a.contract=? AND a.contract_version=1
      AND a.resource_id=? AND a.dispatch_status='verified' AND i.state='RESOLVED' AND p.decision='approved'
      AND p.approver IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit_events WHERE action_attempt_id=a.id AND type='runbook_recovery_action')`,
      proofActionId, restartContract, book.resource_id);
    const args = proof && readRestartArguments(store, proof);
    const recorded = proof && store.get<{ details: string }>(`SELECT details FROM audit_events WHERE incident_id=? AND type='service_diagnosed'
      ORDER BY rowid DESC LIMIT 1`, proof.incident_id);
    const diagnosis = recorded && JSON.parse(recorded.details);
    const supportedPattern = proof && diagnosis?.cause === book.cause &&
      ([book.source_incident_id, book.validation_incident_id].includes(proof.incident_id) || diagnosis.runbook_id === book.id);
    if (!proof || !args || !supportedPattern ||
        args.fingerprint !== restartFingerprint(target)) {
      throw new Error("Choose a verified manually approved restart from a source, validation or matching runbook incident with the current configuration");
    }
    const grant: RecoveryAuthorization = { id: randomUUID(), contract: restartContract, version: 1,
      fingerprint: args.fingerprint, containerId: args.container.id, proofActionId, operator, authorizedAt: new Date(now).toISOString() };
    store.run("UPDATE service_runbooks SET recovery_authorization=?,updated_at=? WHERE id=?", JSON.stringify(grant), now, id);
    store.audit(now, book.source_incident_id, "runbook_recovery_authorized", "Operator authorized autonomous recovery", null,
      { runbook_id: id, authorization: grant });
    return grant;
  });
}

export function revokeRunbookRecovery(store: Store, id: string, operator: string, now = Date.now()) {
  if (!/^[\w.@-]{1,80}$/.test(operator)) throw new Error("Invalid operator");
  return store.transaction(() => {
    const book = getRunbook(store, id);
    if (!book.recovery_authorization) throw new Error("Runbook has no recovery authorization");
    store.run("UPDATE service_runbooks SET recovery_authorization=NULL,updated_at=? WHERE id=?", now, id);
    store.audit(now, book.source_incident_id, "runbook_recovery_revoked", "Operator revoked autonomous recovery", null,
      { runbook_id: id, authorization: JSON.parse(book.recovery_authorization), operator });
    return getRunbook(store, id);
  });
}

// The diagnosis records the exact grant that existed when the runbook matched.
// A replacement or revocation of that grant invalidates queued recovery work.
export function matchedRecovery(store: Store, incidentId: string): AuthorizedRecovery | undefined {
  const row = store.get<{ details: string; title: string }>(`SELECT details,title FROM audit_events
    WHERE incident_id=? AND type='service_diagnosed' ORDER BY rowid DESC LIMIT 1`, incidentId);
  if (!row || row.title !== "Recorded validated runbook conclusion") return;
  const details = JSON.parse(row.details);
  if (typeof details.runbook_id !== "string" || typeof details.recovery_authorization_id !== "string") return;
  const book = store.get<ServiceRunbook>(`SELECT b.* FROM service_runbooks b JOIN incidents i ON i.resource_id=b.resource_id
    WHERE b.id=? AND b.cause=? AND i.id=?`, details.runbook_id, details.cause, incidentId);
  const authorization = book && recoveryAuthorization(book);
  if (book && authorization?.id === details.recovery_authorization_id) return { runbookId: book.id, resource: book.resource_id, authorization };
}

export function recoveryMatches(args: RestartArguments | undefined, recovery: AuthorizedRecovery | undefined) {
  return Boolean(args && recovery && args.resource === recovery.resource && args.fingerprint === recovery.authorization.fingerprint &&
    args.container.id === recovery.authorization.containerId);
}

export function actionRecovery(store: Store, actionId: string): { runbook_id: string; authorization_id: string } | undefined {
  const record = store.get<{ details: string }>("SELECT details FROM audit_events WHERE action_attempt_id=? AND type='runbook_recovery_action'", actionId);
  return record && JSON.parse(record.details);
}

export function recoveryApprovalValid(store: Store, action: Action) {
  const reference = actionRecovery(store, action.id);
  if (!reference) return true;
  const recovery = matchedRecovery(store, action.incident_id);
  return Boolean(action.contract === restartContract && action.contract_version === 1 &&
    recovery?.runbookId === reference.runbook_id && recovery.authorization.id === reference.authorization_id &&
    recoveryMatches(readRestartArguments(store, action), recovery));
}
