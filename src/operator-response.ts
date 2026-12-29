import type { Store } from "./store.ts";
import { suggestRunbookFix } from "./runbooks.ts";

type Ownership = { operator: string; acknowledged_at: string };

function monitoredOwner(store: Store, incident: string) {
  const row = store.get<{ owner: string | null }>(`
    SELECT (SELECT details FROM audit_events WHERE incident_id=i.id AND type='operator_acknowledged') AS owner
    FROM incidents i WHERE i.id=?
      AND i.correlation_key IN ('monitor:' || i.resource_id, 'disk:' || i.resource_id)
      AND i.state NOT IN ('RESOLVED','ESCALATED','CANCELLED')`, incident);
  if (!row) throw new Error("Choose an open incident from a service or disk monitor");
  return row.owner ? JSON.parse(row.owner) as Ownership : undefined;
}

export function acknowledgeIncident(store: Store, incident: string, operator: string, now = Date.now()) {
  if (!/^[\w.@-]{1,80}$/.test(operator)) throw new Error("Invalid operator");
  return store.transaction(() => {
    const owner = monitoredOwner(store, incident);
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
    if (monitoredOwner(store, incident)?.operator !== operator) throw new Error("Only the acknowledging operator can record a fix");
    const last = store.get<{ id: string; details: string; timestamp: number }>(`SELECT id,details,timestamp FROM audit_events
      WHERE incident_id=? AND type='operator_fix_recorded' ORDER BY rowid DESC LIMIT 1`, incident);
    if (last?.details === JSON.stringify(details)) return { fix_id: last.id, ...details, recorded_at: new Date(last.timestamp).toISOString() };
    const fix_id = store.audit(now, incident, "operator_fix_recorded", "Operator recorded a change", null, details);
    return { fix_id, ...details, recorded_at: new Date(now).toISOString() };
  });
}

export function confirmOperatorFix(store: Store, incident: string, fixId: string, operator: string, now = Date.now()) {
  return store.transaction(() => {
    const fix = store.get<{ details: string }>(`SELECT f.details FROM audit_events f JOIN incidents i ON i.id=f.incident_id
      WHERE i.id=? AND i.state='RESOLVED' AND f.type='operator_fix_recorded' AND f.id=?
      AND json_extract(f.details,'$.operator')=? AND EXISTS (
        SELECT 1 FROM audit_events a WHERE a.incident_id=i.id AND a.type='operator_acknowledged'
        AND json_extract(a.details,'$.operator')=?
      )`, incident, fixId, operator, operator);
    if (!fix) throw new Error("Choose your recorded fix from a resolved incident");
    const prior = store.get<{ details: string }>("SELECT details FROM audit_events WHERE incident_id=? AND type='operator_fix_confirmed'", incident);
    if (prior) {
      const confirmed = JSON.parse(prior.details);
      if (confirmed.fix_id !== fixId) throw new Error("A different fix is already confirmed for this incident");
      return confirmed;
    }
    const details = { fix_id: fixId, operator, confirmed_at: new Date(now).toISOString() };
    store.audit(now, incident, "operator_fix_confirmed", "Operator confirmed the effective change", null, details);
    const suggestion = suggestRunbookFix(store, incident, fixId, JSON.parse(fix.details).change, now);
    return { ...details, suggestion };
  });
}
