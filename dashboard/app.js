"use strict";

const groups = [
  { name: "Incidents", tables: ["incidents", "events", "incident_events", "hypotheses", "evidence", "hypothesis_evidence"] },
  { name: "Execution", tables: ["jobs", "wait_conditions", "tool_calls", "action_attempts", "approvals", "service_runbooks"] },
  { name: "Infrastructure", tables: ["resources", "resource_edges", "resource_locks", "budget_ledger", "audit_events"] }
];

const definitions = {
  incidents: { label: "Incidents", singular: "Incident" },
  events: { label: "Events", singular: "Event" },
  incident_events: { label: "Incident event links", singular: "Incident event link" },
  hypotheses: { label: "Hypotheses", singular: "Hypothesis" },
  evidence: { label: "Evidence", singular: "Evidence" },
  hypothesis_evidence: { label: "Hypothesis evidence links", singular: "Hypothesis evidence link" },
  jobs: { label: "Jobs", singular: "Job" },
  wait_conditions: { label: "Wait conditions", singular: "Wait condition" },
  tool_calls: { label: "Tool calls", singular: "Tool call" },
  action_attempts: { label: "Action attempts", singular: "Action attempt" },
  approvals: { label: "Approvals", singular: "Approval" },
  service_runbooks: { label: "Runbooks", singular: "Runbook" },
  resources: { label: "Resources", singular: "Resource" },
  resource_edges: { label: "Resource edges", singular: "Resource edge" },
  resource_locks: { label: "Resource locks", singular: "Resource lock" },
  budget_ledger: { label: "Budget entries", singular: "Budget entry" },
  audit_events: { label: "Audit events", singular: "Audit event" }
};

const states = ["OPEN", "INVESTIGATING", "WAITING_EVENT", "WAITING_APPROVAL", "EXECUTING", "VERIFYING", "RESOLVED", "ESCALATED"];
const terminalStates = new Set(["RESOLVED", "ESCALATED", "CANCELED", "CANCELLED"]);
const relationships = {
  incident_id: "incidents",
  parent_incident_id: "incidents",
  source_incident_id: "incidents",
  validation_incident_id: "incidents",
  event_id: "events",
  hypothesis_id: "hypotheses",
  evidence_id: "evidence",
  tool_call_id: "tool_calls",
  job_id: "jobs",
  action_attempt_id: "action_attempts",
  resource_id: "resources",
  dependency_resource_id: "resources",
  parent_resource_id: "resources",
  source_resource_id: "resources",
  target_resource_id: "resources"
};
const parentFields = {
  incidents: ["parent_incident_id"],
  events: ["resource_id"],
  incident_events: ["incident_id"],
  hypotheses: ["incident_id"],
  evidence: ["tool_call_id", "incident_id"],
  hypothesis_evidence: ["hypothesis_id"],
  jobs: ["action_attempt_id", "incident_id"],
  wait_conditions: ["job_id", "action_attempt_id", "incident_id"],
  tool_calls: ["action_attempt_id", "incident_id"],
  action_attempts: ["incident_id", "resource_id"],
  approvals: ["action_attempt_id"],
  service_runbooks: ["source_incident_id"],
  resources: ["parent_resource_id"],
  resource_edges: ["source_resource_id"],
  resource_locks: ["action_attempt_id", "resource_id"],
  budget_ledger: ["action_attempt_id", "incident_id", "resource_id"],
  audit_events: ["action_attempt_id", "incident_id", "resource_id"]
};

function humanize(value) {
  const text = String(value ?? "—").replaceAll("_", " ");
  return text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : "—";
}

function recordKey(table, id) {
  return JSON.stringify([table, String(id)]);
}

function validId(id) {
  return (typeof id === "string" && id.trim() !== "") || Number.isSafeInteger(id);
}

function normalize(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("The snapshot must be an object with record tables.");
  }
  if (!Object.keys(definitions).some(table => Object.hasOwn(snapshot, table))) {
    throw new Error("The snapshot does not contain any recognized record tables.");
  }
  return Object.fromEntries(Object.keys(definitions).map(table => {
    const rows = Object.hasOwn(snapshot, table) ? snapshot[table] : [];
    if (!Array.isArray(rows)) throw new Error(table + " must be an array.");
    const keys = new Set();
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== "object" || Array.isArray(row) || !validId(row.id)) {
        throw new Error(table + " record " + (index + 1) + " must have a string or integer id.");
      }
      const key = recordKey(table, row.id);
      if (keys.has(key)) throw new Error("Duplicate id " + row.id + " in " + table + ".");
      keys.add(key);
    }
    return [table, rows];
  }));
}

function formatDate(value) {
  if (value == null || value === "") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 16).replace("T", " ");
}

function makeEntry(table, record) {
  const title = record.summary ?? record.claim ?? record.title ?? record.name ?? record.intent ??
    record.continuation ?? record.contract ?? (table === "service_runbooks" ? humanize(record.cause) : record.type != null ? humanize(record.type) : definitions[table].singular);
  return {
    table,
    record,
    title,
    id: record.id,
    key: recordKey(table, record.id),
    status: record.state ?? record.status ?? record.dispatch_status ?? record.decision ?? record.type ?? "—",
    date: record.updated_at ?? record.timestamp ?? record.collected_at ?? record.created_at ??
      record.last_seen_at ?? record.released_at ?? record.acquired_at
  };
}

function buildIndex(snapshot) {
  const tables = Object.fromEntries(Object.entries(snapshot).map(([table, rows]) => [
    table, rows.map(record => makeEntry(table, record))
  ]));
  const entries = Object.values(tables).flat();
  const byKey = new Map(entries.map(entry => [entry.key, entry]));
  const children = new Map();

  function addChild(parent, child) {
    if (parent.key === child.key) return;
    if (!children.has(parent.key)) children.set(parent.key, []);
    children.get(parent.key).push(child);
  }

  for (const entry of entries) {
    const parent = parentFields[entry.table]
      .filter(field => validId(entry.record[field]))
      .map(field => byKey.get(recordKey(relationships[field], entry.record[field])))
      .find(candidate => candidate && candidate.key !== entry.key);
    if (parent) addChild(parent, entry);

    const linkedRecord = entry.table === "incident_events" ? byKey.get(recordKey("events", entry.record.event_id)) :
      entry.table === "hypothesis_evidence" ? byKey.get(recordKey("evidence", entry.record.evidence_id)) : null;
    if (linkedRecord) addChild(entry, linkedRecord);
  }
  const reviews = new Map(tables.audit_events.filter(row => row.record.type === "runbook_fix_reviewed")
    .map(row => [row.record.details?.suggestion_id, row.record.details]));
  return { entries, tables, byKey, children, reviews };
}

const diagnosisLabels = {
  container_stopped: "Container stopped",
  running_upstream_failed: "Container running, direct endpoint failed",
  upstream_healthy: "Direct endpoint healthy",
  dependency_overlap: "Possible shared dependency failure",
  container_log_errors: "Recent container log errors",
  container_cpu_high: "CPU usage above threshold",
  container_memory_high: "Memory usage above threshold",
  network_dns_failed: "DNS lookup failed",
  network_tcp_failed: "TCP connection failed",
  disk_pressure: "Filesystem usage reached the threshold",
  disk_below_threshold: "Filesystem usage below the threshold",
  inconclusive: "Inconclusive"
};
const checkLabels = {
  monitored_http: "Monitored HTTP check",
  upstream_http: "Direct HTTP check",
  container_state: "Container state",
  container_logs: "Container log summary",
  container_metrics: "Container CPU and memory",
  network_reachability: "DNS and TCP reachability",
  disk_usage: "Filesystem usage",
  disk_growth: "Recent filesystem usage change"
};

function observationLabel(record) {
  const result = record?.result;
  if (Number.isInteger(result?.http_status)) return "HTTP " + result.http_status;
  if (record?.source === "container_state" && result?.state_at_http_check) return humanize(result.state_at_http_check);
  if (record?.source === "container_logs") return result?.sample ? result.sample.error_lines + " error lines, " + result.sample.warning_lines + " warning lines" : "Unavailable";
  if (record?.source === "container_metrics") return result?.sample ? "CPU " + result.sample.cpu_percent + "%, memory " + result.sample.memory_percent + "%" : "Unavailable";
  if (record?.source === "network_reachability") return "DNS " + humanize(result?.dns) + " · TCP " + humanize(result?.tcp);
  if (Number.isFinite(result?.used_percent)) return result.used_percent.toFixed(1) + "% used";
  if (record?.source === "disk_growth") return Number.isFinite(result?.used_bytes_change) ?
    new Intl.NumberFormat().format(result.used_bytes_change) + " bytes change" : "Inconclusive";
  if (result?.signal || result?.outcome) return humanize(result.signal ?? result.outcome);
  return "";
}

function operatorNotes(audit) {
  const confirmed = audit.find(row => row.type === "operator_fix_confirmed")?.details?.fix_id;
  return audit.filter(row => row.type === "operator_fix_recorded").map(row => ({
    id: row.id, timestamp: row.timestamp, change: row.details?.change, reason: row.details?.reason,
    confirmed: row.id === confirmed
  }));
}

function recoveryRecord(evidence) {
  return evidence.findLast(row => row.record.source === "disk_recovery" ||
    (row.record.source === "http_monitor" && Array.isArray(row.record.result) &&
      row.record.result.length === 3 && row.record.result.every(check => check.outcome === "healthy")));
}

function incidentHistory(index, resource, cause, before = Infinity) {
  if (!cause || cause === "inconclusive" || !resource) return [];
  const prior = index.tables.incidents.filter(row => row.record.resource_id === resource &&
    (before === Infinity || Date.parse(row.record.opened_at) < before));
  const byIncident = new Map(prior.map(row => [row.id, { entry: row, audit: [], evidence: [] }]));
  for (const row of index.tables.audit_events) {
    const history = byIncident.get(row.record.incident_id);
    if (!history) continue;
    history.audit.push(row.record);
    if (row.record.type === "verification_sample" && history.entry.status === "RESOLVED") history.verification = row;
  }
  for (const row of index.tables.evidence) byIncident.get(row.record.incident_id)?.evidence.push(row);
  return [...byIncident.values()].filter(({ audit }) =>
    audit.findLast(row => ["service_diagnosed", "disk_diagnosed"].includes(row.type))?.details?.cause === cause)
    .sort((a, b) => Date.parse(b.entry.record.opened_at) - Date.parse(a.entry.record.opened_at))
    .map(({ entry, audit, evidence, verification }) => ({
      entry, fixes: operatorNotes(audit), recovery: recoveryRecord(evidence) ?? verification,
      verificationPassed: audit.filter(row => row.type === "verification_sample" && row.title === "Independent probes passed").length,
      owner: audit.find(row => row.type === "operator_acknowledged")?.details?.operator
    }));
}

function fixReview(index, entry) {
  if (entry?.record.type !== "runbook_fix_suggested") return;
  const details = entry.record.details;
  const book = index.byKey.get(recordKey("service_runbooks", details?.runbook_id));
  if (!book) return;
  const review = index.reviews.get(entry.id);
  const history = incidentHistory(index, book.record.resource_id, book.record.cause);
  const cases = ["source", "validation"].map(key => {
    const incident = history.find(row => row.entry.id === details[key + "_incident_id"]);
    const fix = incident?.fixes.find(note => note.id === details[key + "_fix_id"] && note.confirmed);
    if (!fix) return;
    const checks = incident.recovery?.record.result;
    return { ...incident, fix, checks: Array.isArray(checks) ? checks : [] };
  });
  if (cases.some(row => !row)) return;
  const alternatives = history.flatMap(row => row.fixes.filter(fix => fix.change !== details.change)
    .map(fix => ({ entry: row.entry, fix })));
  return { book, review, cases, alternatives };
}

function investigationSummary(index, entry) {
  if (entry?.table !== "incidents") return null;
  const incident = entry.record;
  const related = table => index.tables[table].filter(row => String(row.record.incident_id) === String(incident.id));
  const audit = related("audit_events").map(row => row.record);
  const diagnosis = audit.findLast(row => ["service_diagnosed", "disk_diagnosed"].includes(row.type));
  const fallback = audit.findLast(row => row.type === "service_model_fallback");
  const runbookMismatch = audit.findLast(row => row.type === "service_runbook_mismatch");
  const blocked = audit.findLast(row => row.type === "runbook_recovery_skipped");
  const recoveryBlockers = Array.isArray(blocked?.details?.blockers) ? blocked.details.blockers : [];
  const previous = index.byKey.get(recordKey("action_attempts", blocked?.details?.previous_action_id));
  const previousIncident = previous && index.byKey.get(recordKey("incidents", previous.record.incident_id));
  const verification = previous ? index.tables.audit_events.filter(row =>
    row.record.action_attempt_id === previous.id && row.record.type === "verification_sample") : [];
  const handoff = audit.findLast(row => row.type?.startsWith("handoff_"));
  const owner = audit.find(row => row.type === "operator_acknowledged")?.details;
  const fixes = operatorNotes(audit);
  const runbookId = diagnosis?.details?.runbook_id;
  const incomplete = audit.findLast(row => ["service_investigation_incomplete", "service_investigation_skipped",
    "disk_investigation_incomplete"].includes(row.type));
  const modelDecision = audit.some(row => ["service_model_decision", "service_model_error"].includes(row.type));
  const hypothesis = related("hypotheses").findLast(row => row.record.status === "supported");
  const cause = diagnosis?.details?.cause;
  const conclusion = Object.hasOwn(diagnosisLabels, cause) ? diagnosisLabels[cause] :
    hypothesis?.title ?? (diagnosis && "Inconclusive");
  let investigator;
  if (diagnosis?.title === "Recorded validated runbook conclusion") {
    investigator = "Validated runbook";
  } else if (fallback || diagnosis?.title === "Recorded read-only service hypotheses after model fallback") {
    investigator = "Built-in rules (fallback)";
  } else if (diagnosis?.title === "Recorded evidence-checked service conclusion" || modelDecision) {
    investigator = "Pi";
  } else if (diagnosis?.title === "Recorded read-only service hypotheses" || diagnosis?.type === "disk_diagnosed") {
    investigator = "Built-in rules";
  }

  const evidence = related("evidence");
  const recoveryEvidence = owner && incident.state === "RESOLVED" && recoveryRecord(evidence);
  const fingerprint = evidence.find(row => row.record.source === "monitored_http")?.record.result?.config_fingerprint;
  const suggestions = index.tables.audit_events.filter(row => row.record.type === "runbook_fix_suggested").flatMap(row => {
    const details = row.record.details;
    const book = index.byKey.get(recordKey("service_runbooks", details?.runbook_id));
    if (!book || book.status === "disabled" || book.record.resource_id !== incident.resource_id ||
        book.record.cause !== cause || !fingerprint || book.record.config_fingerprint !== fingerprint) return [];
    if (book.record.dependency_resource_id && !evidence.some(row => row.record.source === "dependency_health" &&
        diagnosis.details.evidence?.includes(row.id) && row.record.result?.dependency_resource_id === book.record.dependency_resource_id)) return [];
    const review = index.reviews.get(row.id);
    if (review?.decision === "dismissed") return [];
    return [{ entry: row, book, change: details.change, review }];
  });
  const evidenceById = new Map(evidence.map(row => [String(row.id), row]));
  const dependencies = new Map();
  for (const entry of evidence) {
    const result = entry.record.result;
    if (entry.record.source !== "dependency_health" || !validId(result?.dependency_resource_id)) continue;
    const finding = result.finding === "overlapping_failure" ? "Overlapping sustained failure" :
      result.finding === "healthy" ? "Passed its check" : "Inconclusive";
    const incident = validId(result.related_incident_id)
      ? index.byKey.get(recordKey("incidents", result.related_incident_id)) : null;
    dependencies.set(result.dependency_resource_id, {
      entry, name: result.dependency_name ?? result.dependency_resource_id, finding, incident
    });
  }
  const links = Array.isArray(diagnosis?.details?.evidence) ? diagnosis.details.evidence :
    (hypothesis ? (index.children.get(hypothesis.key) ?? []).filter(row =>
      row.table === "hypothesis_evidence" && row.record.type === "supports"
    ).map(row => row.record.evidence_id) : []);
  const citations = [...new Set(links.map(String))].map(id => evidenceById.get(id)).filter(Boolean);
  const observationsByCall = new Map(evidence.filter(row => validId(row.record.tool_call_id))
    .map(row => [String(row.record.tool_call_id), row]));
  const calls = related("tool_calls");
  const checks = calls.map(row => {
    const observation = observationsByCall.get(String(row.id));
    const name = row.record.name ?? row.record.tool;
    return { entry: observation ?? row, name: Object.hasOwn(checkLabels, name) ? checkLabels[name] : humanize(name ?? row.title),
      result: observationLabel(observation?.record) || humanize(row.status) };
  });
  for (const observation of evidence) {
    const { source, tool_call_id } = observation.record;
    if (!Object.hasOwn(checkLabels, source) || calls.some(call => String(call.id) === String(tool_call_id))) continue;
    checks.push({ entry: observation, name: checkLabels[source], result: observationLabel(observation.record) });
  }

  const opened = new Date(incident.opened_at ?? "").getTime();
  const diagnosed = new Date(diagnosis?.timestamp ?? hypothesis?.record.updated_at ?? "").getTime();
  const elapsed = diagnosed - opened;
  const restart = related("action_attempts").find(row => row.record.contract === "restart_container");
  const recoveryMs = new Date(incident.updated_at ?? "").getTime() - opened;
  const recoveryElapsed = restart?.record.dispatch_status === "verified" && incident.state === "RESOLVED" &&
    Number.isFinite(recoveryMs) && recoveryMs >= 0 ? (recoveryMs / 1000).toFixed(2) + " s" : null;
  const attempts = related("budget_ledger").find(row => row.record.type === "model_calls")?.record.used;
  return {
    investigator, conclusion, citations, checks, dependencies: [...dependencies.values()], recoveryBlockers, recoveryElapsed,
    restart, automatic: audit.some(row => row.type === "runbook_recovery_action"),
    previous, previousIncident, handoff: handoff?.title, owner, fixes, recoveryEvidence,
    history: incidentHistory(index, incident.resource_id, cause, Date.parse(incident.opened_at)),
    suggestions: suggestions.filter(row => !row.review),
    manualSteps: suggestions.filter(row => row.review?.decision === "accepted"),
    verificationCount: verification.length,
    verificationPassed: verification.filter(row => row.record.title === "Independent probes passed").length,
    lastVerification: verification.at(-1)?.record.details,
    fallback: fallback?.title, incomplete: incomplete?.title, runbookMismatch: runbookMismatch?.title,
    runbook: validId(runbookId) ? index.byKey.get(recordKey("service_runbooks", runbookId)) : null,
    elapsed: Number.isFinite(elapsed) && elapsed >= 0 ? (elapsed / 1000).toFixed(2) + " s" : null,
    modelAttempts: Number.isFinite(attempts) ? attempts : ["Built-in rules", "Validated runbook"].includes(investigator) ? 0 : null
  };
}

function tone(state) {
  const key = String(state).toLowerCase();
  if (["resolved", "verified", "supported", "approved", "completed", "online", "satisfied"].includes(key)) return "good";
  if (["waiting_approval", "awaiting_approval", "pending", "degraded", "waiting", "waiting_event"].includes(key)) return "attention";
  if (["escalated", "offline", "denied", "contradicted", "failed"].includes(key)) return "danger";
  if (["open", "investigating", "executing", "verifying", "scheduled"].includes(key)) return "progress";
  return "neutral";
}

function operatorCommand(entry, summary, operator) {
  if (!operator || entry?.table !== "incidents") return;
  const { correlation_key: key, resource_id: resource, state } = entry.record;
  if (key !== "monitor:" + resource && key !== "disk:" + resource) return;
  if (state === "RESOLVED") {
    if (summary.owner?.operator === operator && summary.fixes.length && !summary.fixes.some(fix => fix.confirmed)) return "confirm-fix";
    return;
  }
  if (terminalStates.has(state)) return;
  if (!summary.owner) return "acknowledge";
  if (summary.owner.operator === operator) return "fix";
}

function startDashboard() {
  const startup = document.getElementById("startup");
  if (typeof Vue === "undefined") {
    startup.textContent = "The dashboard could not load Vue. Connect to the internet and reload this page.";
    return;
  }

  const { computed, createApp, onMounted, onUnmounted, ref, shallowRef } = Vue;
  const RecordDetails = {
    template: "#record-details-template",
    props: { entry: Object, childrenOf: Function, referencesOf: Function, ancestors: { type: Array, default: () => [] } },
    emits: ["open"],
    setup(props) {
      const path = computed(() => [...props.ancestors, props.entry.key]);
      return {
        humanize, path,
        children: computed(() => props.childrenOf(props.entry, path.value)),
        references: computed(() => props.referencesOf(props.entry))
      };
    }
  };

  createApp({
    setup() {
      const snapshot = shallowRef(normalize(sampleSnapshot));
      const source = ref("Sample data");
      const liveAvailable = document.documentElement.dataset.records !== "sample" && /^https?:$/.test(location.protocol);
      const liveEnabled = ref(liveAvailable);
      const liveLoaded = ref(false);
      const operator = ref("");
      const operatorToken = ref("");
      const change = ref("");
      const reason = ref("");
      const fixId = ref("");
      const saving = ref(false);
      const operatorError = ref("");
      const liveStatus = ref(liveAvailable ? "Connecting to live records…" : "");
      const error = ref("");
      const activeTable = ref("incidents");
      const statusFilter = ref("");
      const query = ref("");
      const selection = ref(recordKey("incidents", snapshot.value.incidents[0].id));
      let importSequence = 0;
      let liveRequest;
      let refreshTimer;

      const index = computed(() => buildIndex(snapshot.value));
      const selected = computed(() => index.value.byKey.get(selection.value));
      const investigation = computed(() => investigationSummary(index.value, selected.value));
      const comparison = computed(() => fixReview(index.value, selected.value));
      const runbookFixes = computed(() => {
        if (selected.value?.table !== "service_runbooks") return [];
        return index.value.tables.audit_events.filter(row => row.record.type === "runbook_fix_suggested" &&
          row.record.details?.runbook_id === selected.value.id).map(row => ({
            entry: row, change: row.record.details.change,
            review: index.value.reviews.get(row.id)
          }));
      });
      const canReview = computed(() => liveEnabled.value && liveLoaded.value && !liveStatus.value && operator.value &&
        comparison.value && !comparison.value.review && comparison.value.book.status !== "disabled");
      const command = computed(() => liveEnabled.value && liveLoaded.value && !liveStatus.value &&
        operatorCommand(selected.value, investigation.value, operator.value));
      Vue.watch(selection, () => {
        change.value = reason.value = fixId.value = operatorError.value = "";
      });

      async function submitOperatorCommand(decision) {
        if (saving.value || (decision ? !canReview.value : !command.value)) return;
        const action = command.value;
        const id = selected.value.id;
        const path = decision ? "/api/suggestions/" + encodeURIComponent(id) + "/review" :
          "/api/incidents/" + encodeURIComponent(id) + "/" + action;
        const body = decision ? { decision, reason: reason.value } : action === "fix" ? { change: change.value, reason: reason.value } :
          action === "confirm-fix" ? { fix_id: fixId.value } : {};
        saving.value = true;
        operatorError.value = "";
        try {
          const response = await fetch(path, {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + operatorToken.value.trim() },
            body: JSON.stringify(body)
          });
          const result = await response.json();
          if (!response.ok) {
            if (response.status === 401) operatorToken.value = "";
            throw new Error(result.error || "Could not save the operator response");
          }
          if (selected.value?.id === id) change.value = reason.value = fixId.value = "";
          liveRequest?.abort();
          liveRequest = undefined;
          await refreshLive();
        } catch (problem) {
          if (selected.value?.id === id) operatorError.value = problem.message;
        } finally {
          saving.value = false;
        }
      }
      const searching = computed(() => query.value.trim() !== "");
      const totals = computed(() => ({
        active: snapshot.value.incidents.filter(row => !terminalStates.has(row.state)).length,
        waiting: snapshot.value.incidents.filter(row => row.state === "WAITING_APPROVAL").length,
        resolved: snapshot.value.incidents.filter(row => row.state === "RESOLVED").length
      }));
      const visibleRows = computed(() => {
        if (searching.value) {
          const terms = query.value.toLowerCase().trim().split(/\s+/);
          return index.value.entries.filter(entry => {
            const text = (definitions[entry.table].label + " " + JSON.stringify(entry.record)).toLowerCase();
            return terms.every(term => text.includes(term));
          });
        }
        const rows = index.value.tables[activeTable.value];
        if (activeTable.value !== "incidents" || !statusFilter.value) return rows;
        return rows.filter(entry => statusFilter.value === "active" ?
          !terminalStates.has(entry.status) : entry.status === statusFilter.value);
      });

      function childrenOf(entry, path) {
        const grouped = new Map();
        for (const child of index.value.children.get(entry.key) ?? []) {
          if (path.includes(child.key)) continue;
          if (!grouped.has(child.table)) {
            grouped.set(child.table, { table: child.table, label: definitions[child.table].label, entries: [] });
          }
          grouped.get(child.table).entries.push(child);
        }
        return [...grouped.values()];
      }

      function referencesOf(entry) {
        const links = Object.entries(relationships).map(([field, table]) => [table, entry.record[field]]);
        if (Array.isArray(entry.record.resource_ids)) {
          for (const id of entry.record.resource_ids) links.push(["resources", id]);
        }
        if (entry.table === "service_runbooks") {
          for (const field of ["source_evidence", "validation_evidence"]) {
            if (Array.isArray(entry.record[field])) for (const id of entry.record[field]) links.push(["evidence", id]);
          }
          links.push(["action_attempts", entry.record.recovery_authorization?.proofActionId]);
        }
        if (entry.table === "audit_events") {
          links.push(["service_runbooks", entry.record.details?.runbook_id]);
          links.push(["action_attempts", entry.record.details?.proof_action_id]);
          links.push(["audit_events", entry.record.details?.suggestion_id]);
          for (const field of ["source_fix_id", "validation_fix_id", "fix_id"]) links.push(["audit_events", entry.record.details?.[field]]);
          for (const field of ["source_incident_id", "validation_incident_id"]) links.push(["incidents", entry.record.details?.[field]]);
        }
        const targets = new Map();
        for (const [table, id] of links) {
          if (!validId(id)) continue;
          const linked = index.value.byKey.get(recordKey(table, id));
          if (linked && linked.key !== entry.key) targets.set(linked.key, linked);
        }
        return [...targets.values()];
      }

      function navigate(table, filter = "") {
        activeTable.value = table;
        statusFilter.value = filter;
        query.value = "";
        selection.value = visibleRows.value[0]?.key ?? null;
      }

      function open(entry) {
        selection.value = entry.key;
      }

      async function refreshLive() {
        if (!liveEnabled.value || liveRequest) return;
        const request = new AbortController();
        liveRequest = request;
        try {
          const response = await fetch("/api/records", {
            cache: "no-store",
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
          });
          if (!response.ok) throw new Error("Live records unavailable");
          const records = normalize(await response.json());
          if (liveRequest !== request) return;
          operator.value = response.headers.get("X-Cyberbaca-Operator") ?? "";
          const requested = !liveLoaded.value && new URLSearchParams(location.search).get("incident");
          snapshot.value = records;
          if (requested && index.value.byKey.has(recordKey("incidents", requested))) {
            selection.value = recordKey("incidents", requested);
          }
          source.value = "Live records";
          liveStatus.value = "";
          liveLoaded.value = true;
          if (!selected.value) selection.value = visibleRows.value[0]?.key ?? null;
        } catch {
          if (liveRequest === request) {
            liveStatus.value = liveLoaded.value ? "Refresh failed. Showing the last live snapshot." :
              "Live records are unavailable. Retrying…";
          }
        } finally {
          if (liveRequest === request) liveRequest = undefined;
        }
      }

      function stopLive() {
        operator.value = operatorToken.value = "";
        liveEnabled.value = false;
        liveLoaded.value = false;
        liveStatus.value = "";
        liveRequest?.abort();
        liveRequest = undefined;
      }

      function useLive() {
        importSequence += 1;
        error.value = "";
        liveEnabled.value = true;
        liveStatus.value = "Connecting to live records…";
        void refreshLive();
      }

      onMounted(() => {
        if (!liveAvailable) return;
        void refreshLive();
        refreshTimer = setInterval(refreshLive, 15000);
      });
      onUnmounted(() => {
        clearInterval(refreshTimer);
        stopLive();
      });

      async function importFile(event) {
        const file = event.target.files[0];
        if (!file) return;
        event.target.value = "";
        const sequence = ++importSequence;
        error.value = "";
        try {
          const imported = normalize(JSON.parse(await file.text()));
          if (sequence !== importSequence) return;
          stopLive();
          snapshot.value = imported;
          source.value = file.name;
          navigate(imported.incidents.length ? "incidents" :
            Object.keys(imported).find(table => imported[table].length) ?? "incidents");
        } catch (problem) {
          if (sequence === importSequence) error.value = "Could not import the snapshot. " + problem.message;
        }
      }

      function reset() {
        importSequence += 1;
        stopLive();
        snapshot.value = normalize(sampleSnapshot);
        source.value = "Sample data";
        error.value = "";
        navigate("incidents");
      }

      function download() {
        const data = new Blob([JSON.stringify(snapshot.value, null, 2) + "\n"], { type: "application/json" });
        const url = URL.createObjectURL(data);
        const link = document.createElement("a");
        link.href = url;
        link.download = "homelab-sre-records.json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      return {
        groups, definitions, states, snapshot, source, liveAvailable, liveEnabled, liveLoaded, liveStatus,
        error, activeTable, statusFilter, operator, operatorToken, change, reason, fixId, saving, operatorError,
        command, submitOperatorCommand, comparison, canReview, runbookFixes,
        query, selection, selected, investigation, searching, totals, visibleRows, childrenOf, referencesOf, observationLabel,
        navigate, open, importFile, reset, useLive, download, humanize, tone, formatDate
      };
    }
  }).component("record-details", RecordDetails).mount("#app");
  startup.remove();
}

if (typeof document !== "undefined") startDashboard();
