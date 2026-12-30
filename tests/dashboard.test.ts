import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");

test("operator controls follow the incident state and account", () => {
  const command = runInNewContext(script + "\noperatorCommand");
  const entry = { table: "incidents", record: { correlation_key: "monitor:svc-web", resource_id: "svc-web", state: "OPEN" } };
  const summary = { owner: undefined, fixes: [] };
  assert.equal(command(entry, summary, ""), undefined);
  assert.equal(command(entry, summary, "alex"), "acknowledge");
  summary.owner = { operator: "alex" };
  assert.equal(command(entry, summary, "sam"), undefined);
  assert.equal(command(entry, summary, "alex"), "fix");
  entry.record.state = "RESOLVED";
  assert.equal(command(entry, summary, "alex"), undefined);
  summary.fixes.push({ confirmed: false });
  assert.equal(command(entry, summary, "alex"), "confirm-fix");
  summary.fixes[0].confirmed = true;
  assert.equal(command(entry, summary, "alex"), undefined);
});

test("the incident view explains why the automatic restart was blocked", () => {
  const summary = runInNewContext(script + `\nconst index = buildIndex(normalize(snapshot));
    investigationSummary(index, index.tables.incidents[0])`, { snapshot: {
    incidents: [{ id: "recurrence" }, { id: "prior" }],
    action_attempts: [{ id: "restart", incident_id: "prior", dispatch_status: "failed" }],
    audit_events: [
      { id: "check", incident_id: "prior", action_attempt_id: "restart", type: "verification_sample",
        details: { monitored: { http_status: 503 }, upstream: { http_status: 503 } } },
      { id: "skip", incident_id: "recurrence", type: "runbook_recovery_skipped",
        details: { previous_action_id: "restart", previous_incident_id: "prior", blockers: ["Operator review required", "Hourly budget exhausted"] } },
      { id: "sent", incident_id: "recurrence", type: "handoff_sent", title: "Operator notification accepted" }
    ]
  } });
  assert.equal(summary.recoveryBlockers.join(", "), "Operator review required, Hourly budget exhausted");
  assert.equal(summary.previous.id, "restart");
  assert.equal(summary.previousIncident.id, "prior");
  assert.equal(summary.verificationCount, 1);
  assert.equal(summary.verificationPassed, 0);
  assert.equal(summary.lastVerification.monitored.http_status, 503);
  assert.equal(summary.handoff, "Operator notification accepted");
});

test("the dashboard links an acknowledged disk incident to its recovery reading", () => {
  const summary = runInNewContext(script + `\nconst index = buildIndex(normalize(snapshot));
    investigationSummary(index, index.tables.incidents[0])`, { snapshot: {
    incidents: [{ id: "disk", state: "RESOLVED" }],
    audit_events: [{ id: "owner", incident_id: "disk", type: "operator_acknowledged", details: { operator: "alex" } }],
    evidence: [
      { id: "alert", incident_id: "disk", source: "disk_alert" },
      { id: "recovery", incident_id: "disk", source: "disk_recovery" }
    ]
  } });
  assert.equal(summary.owner.operator, "alex");
  assert.equal(summary.recoveryEvidence.id, "recovery");
});

test("the dashboard times verified recovery from detection and excludes failed restarts", () => {
  const summaries = runInNewContext(script + `\nconst index = buildIndex(normalize(snapshot));
    index.tables.incidents.map(entry => investigationSummary(index, entry))`, { snapshot: {
    incidents: ["RESOLVED", "ESCALATED"].map(state => ({ id: state, state, opened_at: "2026-12-28T09:00:00Z",
      updated_at: "2026-12-28T09:00:34Z" })),
    action_attempts: ["RESOLVED", "ESCALATED"].map(incident_id => ({ id: "action-" + incident_id, incident_id,
      contract: "restart_container", dispatch_status: incident_id === "RESOLVED" ? "verified" : "failed" })),
    audit_events: [{ id: "grant", incident_id: "ESCALATED", type: "runbook_recovery_action" }]
  } });
  assert.equal(summaries[0].recoveryElapsed, "34.00 s");
  assert.equal(summaries[0].automatic, false);
  assert.equal(summaries[1].recoveryElapsed, null);
  assert.equal(summaries[1].automatic, true);
});

test("the dashboard displays the latest dependency check and opens a recorded related incident", () => {
  const summary = runInNewContext(script + `\nconst index = buildIndex(normalize(snapshot));
    investigationSummary(index, index.byKey.get(recordKey("incidents", "client")))`, { snapshot: {
    incidents: [{ id: "client" }, { id: "gateway" }],
    evidence: [
      { id: "earlier", incident_id: "client", source: "dependency_health",
        result: { dependency_resource_id: "svc-gateway", finding: "healthy" } },
      { id: "current", incident_id: "client", source: "dependency_health", result: {
        dependency_resource_id: "svc-gateway", dependency_name: "Gateway", finding: "overlapping_failure",
        related_incident_id: "gateway"
      } }
    ]
  } });
  assert.equal(summary.dependencies.length, 1);
  assert.equal(summary.dependencies[0].entry.id, "current");
  assert.equal(summary.dependencies[0].incident.id, "gateway");
  assert.equal(summary.dependencies[0].finding, "Overlapping sustained failure");
});

test("the dashboard summarizes current fallback diagnoses and reads legacy citations", () => {
  const index = runInNewContext(script + "\nbuildIndex(normalize(snapshot))", { snapshot: {
    incidents: [
      { id: "fallback", opened_at: "2026-12-16T12:00:00Z", state: "RESOLVED" },
      { id: "legacy", opened_at: "2026-12-16T12:00:00Z", state: "RESOLVED" }
    ],
    audit_events: [
      { id: "reason", incident_id: "fallback", type: "service_model_fallback", title: "Model budget exhausted" },
      { id: "diagnosis", incident_id: "fallback", type: "service_diagnosed", timestamp: "2026-12-16T12:00:02Z",
        details: { cause: "upstream_healthy", evidence: ["direct", "legacy-direct"] } },
      { id: "legacy-diagnosis", incident_id: "legacy", type: "service_diagnosed",
        title: "Recorded read-only service hypotheses", details: null }
    ],
    evidence: [
      { id: "direct", incident_id: "fallback", tool_call_id: "check", source: "upstream_http", result: { http_status: 200 } },
      { id: "legacy-direct", incident_id: "legacy", source: "upstream_http", result: { http_status: 200 } }
    ],
    tool_calls: [{ id: "check", incident_id: "fallback", name: "upstream_http", status: "completed" }],
    hypotheses: [{ id: "legacy-claim", incident_id: "legacy", claim: "Direct endpoint responded", status: "supported" }],
    hypothesis_evidence: [{ id: "link", hypothesis_id: "legacy-claim", evidence_id: "legacy-direct", type: "supports" }]
  } });
  const summarize = (indexNumber: number) => runInNewContext(
    script + "\ninvestigationSummary(index, index.tables.incidents[indexNumber])", { index, indexNumber }
  );
  const current = summarize(0);
  assert.equal(current.investigator, "Built-in rules (fallback)");
  assert.equal(current.fallback, "Model budget exhausted");
  assert.equal(current.elapsed, "2.00 s");
  assert.equal(JSON.stringify(current.citations.map(row => row.id)), '["direct"]');
  assert.equal(current.checks.length, 1);
  assert.equal(current.checks[0].result, "HTTP 200");
  const legacy = summarize(1);
  assert.equal(legacy.investigator, "Built-in rules");
  assert.equal(legacy.conclusion, "Direct endpoint responded");
  assert.equal(legacy.citations[0].id, "legacy-direct");
  assert.equal(legacy.checks[0].name, "Direct HTTP check");
});
