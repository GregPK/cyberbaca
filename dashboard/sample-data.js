"use strict";

const sampleSnapshot = {
  incidents: [
    { id: "INC-042", summary: "App unavailable after database outage", state: "WAITING_APPROVAL", severity: "high", version: 4, correlation_key: "fixture:app:unhealthy", resource_ids: ["svc-app", "svc-db"], opened_at: "2026-12-11T13:40:00Z", updated_at: "2026-12-11T13:46:00Z" },
    { id: "INC-041", summary: "Intermittent DNS resolution failures", state: "INVESTIGATING", severity: "medium", version: 3, correlation_key: "fixture:dns:timeout", resource_ids: ["svc-dns", "svc-app"], opened_at: "2026-12-11T13:20:00Z", updated_at: "2026-12-11T13:41:00Z" },
    { id: "INC-040", summary: "Web container crash loop", state: "RESOLVED", severity: "high", version: 8, correlation_key: "fixture:app:crash", resource_ids: ["svc-app"], opened_at: "2026-12-11T12:15:00Z", updated_at: "2026-12-11T12:27:00Z", outcome: "HTTP probes passed throughout the verification window." },
    { id: "INC-039", summary: "Database rejected application credentials", state: "ESCALATED", severity: "medium", version: 5, correlation_key: "fixture:db:auth", resource_ids: ["svc-app", "svc-db"], opened_at: "2026-12-11T11:10:00Z", updated_at: "2026-12-11T11:19:00Z", outcome: "Configuration review required." }
  ],
  events: [
    { id: "EV-101", title: "Application health probe failed", source_id: "alertmanager:app-unhealthy:101", type: "alert", resource_id: "svc-app", timestamp: "2026-12-11T13:40:00Z", payload_ref: "fixtures/alerts/101" },
    { id: "EV-102", title: "Database container exited", source_id: "docker:db:exit:102", type: "container_exit", resource_id: "svc-db", timestamp: "2026-12-11T13:40:04Z", payload_ref: "fixtures/events/102" },
    { id: "EV-103", title: "DNS lookup timed out", source_id: "probe:dns:timeout:103", type: "alert", resource_id: "svc-dns", timestamp: "2026-12-11T13:20:00Z" },
    { id: "EV-104", title: "Application container restarted", source_id: "docker:app:restart:104", type: "container_restart", resource_id: "svc-app", timestamp: "2026-12-11T12:15:00Z" },
    { id: "EV-105", title: "Database authentication failed", source_id: "probe:db:authentication:105", type: "alert", resource_id: "svc-db", timestamp: "2026-12-11T11:10:00Z" }
  ],
  incident_events: [
    { id: "IE-01", incident_id: "INC-042", event_id: "EV-101", type: "trigger", timestamp: "2026-12-11T13:40:01Z" },
    { id: "IE-02", incident_id: "INC-042", event_id: "EV-102", type: "correlated", timestamp: "2026-12-11T13:40:05Z" },
    { id: "IE-03", incident_id: "INC-041", event_id: "EV-103", type: "trigger", timestamp: "2026-12-11T13:20:01Z" },
    { id: "IE-04", incident_id: "INC-040", event_id: "EV-104", type: "trigger", timestamp: "2026-12-11T12:15:01Z" },
    { id: "IE-05", incident_id: "INC-039", event_id: "EV-105", type: "trigger", timestamp: "2026-12-11T11:10:01Z" }
  ],
  hypotheses: [
    { id: "HYP-01", incident_id: "INC-042", claim: "The database dependency is unavailable", status: "supported", candidate_tests: ["inspect_service_health", "probe_dependency"], updated_at: "2026-12-11T13:44:00Z" },
    { id: "HYP-02", incident_id: "INC-042", claim: "The HTTP health check is misconfigured", status: "contradicted", candidate_tests: ["probe_http"], updated_at: "2026-12-11T13:45:00Z" },
    { id: "HYP-03", incident_id: "INC-041", claim: "The local resolver intermittently fails", status: "untested", candidate_tests: ["probe_dns"], updated_at: "2026-12-11T13:41:00Z" }
  ],
  evidence: [
    { id: "EVD-01", incident_id: "INC-042", tool_call_id: "CALL-01", title: "Database container state", source: "docker inspect", parameters: { service: "database" }, result: { status: "exited", exit_code: 1 }, observed_at: "2026-12-11T13:42:00Z", collected_at: "2026-12-11T13:42:01Z", provenance: "Isolated Compose fixture" },
    { id: "EVD-02", incident_id: "INC-042", tool_call_id: "CALL-02", title: "App cannot connect to database", source: "dependency probe", parameters: { source: "app", target: "database" }, result: { connection: "refused" }, observed_at: "2026-12-11T13:43:00Z", collected_at: "2026-12-11T13:43:01Z", provenance: "Isolated Compose fixture" },
    { id: "EVD-03", incident_id: "INC-042", title: "Primary endpoint also returns HTTP 503", source: "HTTP probe", result: { status: 503 }, observed_at: "2026-12-11T13:44:00Z", collected_at: "2026-12-11T13:44:01Z", provenance: "Isolated Compose fixture" }
  ],
  hypothesis_evidence: [
    { id: "HE-01", hypothesis_id: "HYP-01", evidence_id: "EVD-01", type: "supports" },
    { id: "HE-02", hypothesis_id: "HYP-01", evidence_id: "EVD-02", type: "supports" },
    { id: "HE-03", hypothesis_id: "HYP-02", evidence_id: "EVD-03", type: "contradicts" }
  ],
  jobs: [
    { id: "JOB-01", incident_id: "INC-041", continuation: "investigate", status: "scheduled", due_at: "2026-12-11T13:50:00Z", lease_owner: null, lease_expires_at: null, attempt_count: 0, version: 1 },
    { id: "JOB-02", incident_id: "INC-040", action_attempt_id: "ACT-08", continuation: "verify_action", status: "completed", due_at: "2026-12-11T12:27:00Z", lease_owner: null, lease_expires_at: null, attempt_count: 1, version: 3 }
  ],
  wait_conditions: [
    { id: "WAIT-01", incident_id: "INC-042", action_attempt_id: "ACT-09", type: "approval", status: "waiting", deadline: "2026-12-11T14:00:00Z", resume_target: "revalidate_action" },
    { id: "WAIT-02", incident_id: "INC-040", job_id: "JOB-02", action_attempt_id: "ACT-08", type: "metric", status: "satisfied", deadline: "2026-12-11T12:28:00Z", observation_progress: { required_seconds: 30, observed_seconds: 30 }, resume_target: "verify_action" }
  ],
  tool_calls: [
    { id: "CALL-01", incident_id: "INC-042", name: "inspect_service_health", fingerprint: "inspect:svc-db", result_ref: "EVD-01", status: "completed", duration_ms: 84, model_correlation_id: "turn-01", timestamp: "2026-12-11T13:42:01Z" },
    { id: "CALL-02", incident_id: "INC-042", name: "probe_dependency", fingerprint: "probe:svc-app:svc-db", result_ref: "EVD-02", status: "completed", duration_ms: 126, model_correlation_id: "turn-02", timestamp: "2026-12-11T13:43:01Z" }
  ],
  action_attempts: [
    { id: "ACT-09", incident_id: "INC-042", resource_id: "svc-db", contract: "restart_container", contract_version: 1, arguments_digest: "sample-db-digest", intent: "Restart the allowlisted fixture database", dispatch_status: "awaiting_approval", result: null, idempotency_key: "fixture-inc-042-act-09", created_at: "2026-12-11T13:46:00Z" },
    { id: "ACT-08", incident_id: "INC-040", resource_id: "svc-app", contract: "restart_container", contract_version: 1, arguments_digest: "sample-app-digest", intent: "Restart the fixture web container", dispatch_status: "verified", result: "Independent HTTP probes passed", idempotency_key: "fixture-inc-040-act-08", created_at: "2026-12-11T12:25:00Z", updated_at: "2026-12-11T12:27:00Z" }
  ],
  approvals: [
    { id: "APR-09", action_attempt_id: "ACT-09", approver: null, decision: "pending", expires_at: "2026-12-11T14:00:00Z", created_at: "2026-12-11T13:46:00Z" },
    { id: "APR-08", action_attempt_id: "ACT-08", approver: "fixture-operator", decision: "approved", expires_at: "2026-12-11T12:30:00Z", created_at: "2026-12-11T12:25:00Z" }
  ],
  resource_locks: [
    { id: "LOCK-01", resource_id: "svc-app", action_attempt_id: "ACT-08", status: "released", acquired_at: "2026-12-11T12:25:01Z", released_at: "2026-12-11T12:27:00Z" }
  ],
  budget_ledger: [
    { id: "BUD-01", incident_id: "INC-042", type: "diagnostic_calls", used: 2, limit: 50, updated_at: "2026-12-11T13:43:01Z" },
    { id: "BUD-02", incident_id: "INC-040", resource_id: "svc-app", action_attempt_id: "ACT-08", type: "restart_attempts", used: 1, limit: 2, updated_at: "2026-12-11T12:25:01Z" }
  ],
  audit_events: [
    { id: "AUD-01", incident_id: "INC-042", type: "incident_opened", title: "Incident opened from alert", timestamp: "2026-12-11T13:40:01Z" },
    { id: "AUD-02", incident_id: "INC-042", action_attempt_id: "ACT-09", type: "approval_requested", title: "Approval requested for database restart", timestamp: "2026-12-11T13:46:00Z" },
    { id: "AUD-03", incident_id: "INC-040", action_attempt_id: "ACT-08", type: "recovery_verified", title: "Recovery verified by HTTP probes", timestamp: "2026-12-11T12:27:00Z" }
  ],
  resources: [
    { id: "host-fixture", name: "Compose fixture", type: "host", status: "online", last_seen_at: "2026-12-11T13:46:00Z" },
    { id: "svc-app", parent_resource_id: "host-fixture", name: "Web application", type: "service", status: "degraded", last_seen_at: "2026-12-11T13:46:00Z" },
    { id: "svc-db", parent_resource_id: "host-fixture", name: "Fixture database", type: "container", status: "offline", last_seen_at: "2026-12-11T13:46:00Z" },
    { id: "svc-dns", parent_resource_id: "host-fixture", name: "Local resolver", type: "service", status: "degraded", last_seen_at: "2026-12-11T13:41:00Z" }
  ],
  resource_edges: [
    { id: "EDGE-01", source_resource_id: "svc-app", target_resource_id: "svc-db", type: "DEPENDS_ON", provenance: "declared", last_seen_at: "2026-12-11T13:46:00Z" },
    { id: "EDGE-02", source_resource_id: "svc-app", target_resource_id: "host-fixture", type: "RUNS_ON", provenance: "declared", last_seen_at: "2026-12-11T13:46:00Z" },
    { id: "EDGE-03", source_resource_id: "svc-app", target_resource_id: "svc-dns", type: "DEPENDS_ON", provenance: "declared", last_seen_at: "2026-12-11T13:41:00Z" }
  ]
};
