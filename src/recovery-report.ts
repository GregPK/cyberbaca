type RecoveryRecords = {
  incidents: { id: string; resource_id: string; state: string; opened_at: string; updated_at: string }[];
  action_attempts: { id: string; incident_id: string; contract: string; dispatch_status: string; dispatched_at: string | null }[];
  audit_events: { incident_id: string; action_attempt_id: string | null; type: string; details?: { blockers?: string[] } }[];
};

export function recoveryReport(records: RecoveryRecords, resource?: string) {
  const automated = new Set<string>();
  const blocked = new Map<string, string[]>();
  for (const event of records.audit_events) {
    if (event.type === "runbook_recovery_action" && event.action_attempt_id) automated.add(event.action_attempt_id);
    if (event.type === "runbook_recovery_skipped") blocked.set(event.incident_id, event.details?.blockers ?? []);
  }
  const actions = new Map(records.action_attempts.filter(row => row.contract === "restart_container")
    .map(row => [row.incident_id, row]));
  const incidents = records.incidents.flatMap(incident => {
    if (resource && incident.resource_id !== resource) return [];
    const action = actions.get(incident.id);
    if (!action && !blocked.has(incident.id)) return [];
    const elapsed = Date.parse(incident.updated_at) - Date.parse(incident.opened_at);
    const verified = action?.dispatch_status === "verified" && incident.state === "RESOLVED";
    return [{
      incident_id: incident.id, resource_id: incident.resource_id, state: incident.state,
      action_id: action?.id ?? null, mode: !action || automated.has(action.id) ? "automatic" : "manual",
      status: action?.dispatch_status ?? "blocked",
      dispatched: Boolean(action?.dispatched_at),
      blocked: blocked.has(incident.id) || (action?.dispatch_status === "failed" && !action.dispatched_at),
      blockers: blocked.get(incident.id) ?? [],
      detection_to_recovery_ms: verified && elapsed >= 0 ? elapsed : null
    }];
  });
  const verified = incidents.filter(row => row.status === "verified" && row.state === "RESOLVED");
  const durations = verified.flatMap(row => row.detection_to_recovery_ms === null ? [] : [row.detection_to_recovery_ms]);
  return {
    resource: resource ?? null,
    verified_recoveries: verified.length,
    failed_attempts: incidents.filter(row => row.dispatched && row.status === "failed").length,
    ambiguous_attempts: incidents.filter(row => row.status === "ambiguous").length,
    blocked_attempts: incidents.filter(row => row.blocked).length,
    escalations: incidents.filter(row => row.state === "ESCALATED").length,
    mean_detection_to_recovery_ms: durations.length ? Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length) : null,
    incidents
  };
}
