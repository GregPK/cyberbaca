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
  limits?: RecoveryLimits;
};

type RecoveryLimits = { cooldownSeconds: number; maxAttempts: number };
const defaultLimits = { cooldownSeconds: 300, maxAttempts: 1 };

function validLimits(limits: RecoveryLimits) {
  return Number.isInteger(limits.cooldownSeconds) && limits.cooldownSeconds >= 0 && limits.cooldownSeconds <= 86400 &&
    Number.isInteger(limits.maxAttempts) && limits.maxAttempts >= 1 && limits.maxAttempts <= 2;
}

export type AuthorizedRecovery = { runbookId: string; resource: string; authorization: RecoveryAuthorization };

export function recoveryAuthorization(book: ServiceRunbook): RecoveryAuthorization | undefined {
  if (book.status !== "approved" || !book.recovery_authorization) return;
  const grant = JSON.parse(book.recovery_authorization) as RecoveryAuthorization;
  if (grant?.contract === restartContract && grant.version === 1 && typeof grant.id === "string" &&
      typeof grant.operator === "string" && /^[\w.@-]{1,80}$/.test(grant.operator) &&
      /^[a-f0-9]{64}$/.test(grant.fingerprint) && /^[a-f0-9]{64}$/.test(grant.containerId) &&
      typeof grant.proofActionId === "string" && (grant.limits === undefined || grant.limits && validLimits(grant.limits))) return grant;
}

export function authorizeRunbookRecovery(store: Store, id: string, proofActionId: string, target: MonitorTarget,
  operator: string, now = Date.now(), limits = defaultLimits) {
  if (!/^[\w.@-]{1,80}$/.test(operator)) throw new Error("Invalid operator");
  if (!validLimits(limits)) throw new Error("Cooldown must be 0–86400 seconds and hourly attempts must be 1 or 2");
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
      fingerprint: args.fingerprint, containerId: args.container.id, proofActionId, operator, authorizedAt: new Date(now).toISOString(), limits };
    store.run("UPDATE service_runbooks SET recovery_authorization=?,updated_at=? WHERE id=?", JSON.stringify(grant), now, id);
    store.audit(now, book.source_incident_id, "runbook_recovery_authorized", "Operator authorized autonomous recovery", null,
      { runbook_id: id, authorization: grant });
    return grant;
  });
}

// Count committed dispatches across incidents and grants. Reissuing a grant
// cannot reset the hourly budget or clear a failure with an older proof.
export function recoveryLimits(store: Store, recovery: AuthorizedRecovery, now: number) {
  const { limits = defaultLimits, proofActionId } = recovery.authorization;
  const attempts = store.all<{ id: string; incident_id: string; dispatched_at: number; dispatch_status: string; updated_at: number }>(`
    SELECT a.id,a.incident_id,a.dispatched_at,a.dispatch_status,a.updated_at FROM action_attempts a
    JOIN audit_events e ON e.action_attempt_id=a.id AND e.type='runbook_recovery_action'
    WHERE a.dispatched_at IS NOT NULL AND json_extract(e.details,'$.runbook_id')=?
    ORDER BY a.dispatched_at DESC`, recovery.runbookId);
  const latest = attempts[0];
  if (!latest) return { blockers: [] };
  const proof = store.get<{ updated_at: number }>("SELECT updated_at FROM action_attempts WHERE id=? AND dispatch_status='verified'", proofActionId);
  const blockers = [];
  const previous = latest.dispatch_status !== "verified" && (!proof || proof.updated_at <= latest.updated_at)
    ? { previous_action_id: latest.id, previous_incident_id: latest.incident_id } : undefined;
  if (previous) {
    blockers.push("Previous automatic restart did not verify recovery. Operator review and a new verified manual restart are required");
  }
  const next = latest.dispatched_at + limits.cooldownSeconds * 1000;
  if (now < next) blockers.push("Runbook cooldown until " + new Date(next).toISOString());
  if (attempts.filter(row => row.dispatched_at > now - 3600000).length >= limits.maxAttempts) {
    blockers.push("Runbook hourly automatic restart budget exhausted");
  }
  return { blockers, previous };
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
