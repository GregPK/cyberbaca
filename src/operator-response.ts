import type { Store } from "./store.ts";

type Ownership = { operator: string; acknowledged_at: string };

function openHandoff(store: Store, incident: string) {
  const row = store.get<{ state: string; owner: string | null }>(`
    SELECT i.state, (SELECT details FROM audit_events WHERE incident_id=i.id AND type='operator_acknowledged') AS owner
    FROM incidents i WHERE i.id=? AND EXISTS (
      SELECT 1 FROM audit_events WHERE incident_id=i.id AND type='runbook_recovery_skipped'
    )`, incident);
  if (!row || row.state !== "INVESTIGATING") throw new Error("Choose an open incident with blocked automatic recovery");
  return row.owner ? JSON.parse(row.owner) as Ownership : undefined;
}

export function acknowledgeIncident(store: Store, incident: string, operator: string, now = Date.now()) {
  if (!/^[\w.@-]{1,80}$/.test(operator)) throw new Error("Invalid operator");
  return store.transaction(() => {
    const owner = openHandoff(store, incident);
    if (owner?.operator === operator) return owner;
    if (owner) throw new Error("Incident already acknowledged by " + owner.operator);
    const details = { operator, acknowledged_at: new Date(now).toISOString() };
    store.audit(now, incident, "operator_acknowledged", "Operator took ownership", null, details);
    return details;
  });
}

export function recordOperatorFix(store: Store, incident: string, operator: string, change: string, reason: string, now = Date.now()) {
  const details = { operator, change: change.trim(), reason: reason.trim() };
  if (!details.change || !details.reason || details.change.length > 2000 || details.reason.length > 2000) {
    throw new Error("Provide a change and reason of 1 to 2000 characters each");
  }
  return store.transaction(() => {
    if (openHandoff(store, incident)?.operator !== operator) throw new Error("Only the acknowledging operator can record a fix");
    const last = store.get<{ details: string; timestamp: number }>(`SELECT details,timestamp FROM audit_events
      WHERE incident_id=? AND type='operator_fix_recorded' ORDER BY rowid DESC LIMIT 1`, incident);
    if (last?.details === JSON.stringify(details)) return { ...details, recorded_at: new Date(last.timestamp).toISOString() };
    store.audit(now, incident, "operator_fix_recorded", "Operator recorded a change", null, details);
    return { ...details, recorded_at: new Date(now).toISOString() };
  });
}
