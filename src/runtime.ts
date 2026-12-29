import { createHash, randomUUID } from "node:crypto";
import { diagnoseDiskPressure, readDiskConfig, readDiskSample } from "./disk-pressure.ts";
import { hypothesisFeedback, ModelRequestFailure, parseDecision, supports, toolSignals } from "./domain.ts";
import type { Cause, Decision, Fixture, Observation, Reasoner, Tool, Verification } from "./domain.ts";
import { Store } from "./store.ts";
import type { Action, EvidenceLink, Incident, Job } from "./store.ts";
import type { MonitorTarget } from "./monitor-config.ts";
import { dependencyEvidenceMaxAgeMs } from "./monitor.ts";
import { inspectServiceTool, serviceObservation, toolsForService } from "./service-diagnostics.ts";
import type { HttpSample, ServiceToolResult } from "./service-diagnostics.ts";
import { dependencyObservation, maxDependencyObservations, parseServiceDecision, serviceHypotheses, serviceTools, supportedServiceHypothesis, validateServiceConclusion } from "./service-investigation.ts";
import type { ServiceContext, ServiceObservation, ServiceReasoner, ServiceTool } from "./service-investigation.ts";
import { discoverRunbook, matchRunbook } from "./runbooks.ts";
import type { ServiceRunbook } from "./runbooks.ts";
import { restartContract, restartDigest } from "./remediation.ts";
import type { RemediationBroker, RestartArguments } from "./remediation.ts";
import { currentFailure, diagnosticFingerprint, readRestartArguments, recoveredService, restartEvidence, serviceActionProbes } from "./service-remediation.ts";
import type { ServiceActionProbes } from "./service-remediation.ts";
import { actionRecovery, matchedRecovery, recoveryApprovalValid, recoveryAuthorization, recoveryLimits, recoveryMatches } from "./runbook-recovery.ts";
import type { AuthorizedRecovery } from "./runbook-recovery.ts";
import { deliverHandoff, queueHandoff } from "./handoff.ts";
import type { NotifyOperator } from "./handoff.ts";

const contract = Object.freeze({ name: "restart_database", version: 1, target: "svc-db" });
const digest = createHash("sha256").update(JSON.stringify({ target: contract.target })).digest("hex");
const approvalBinding = (action: Action) => JSON.stringify([action.id, action.contract, action.contract_version, action.resource_id, action.arguments_digest]);
const terminal = new Set(["RESOLVED", "ESCALATED", "CANCELLED"]);
const transitions: Record<string, string[]> = {
  OPEN: ["INVESTIGATING", "CANCELLED", "ESCALATED"],
  INVESTIGATING: ["WAITING_EVENT", "WAITING_APPROVAL", "ESCALATED", "CANCELLED"],
  WAITING_EVENT: ["INVESTIGATING", "ESCALATED", "CANCELLED"],
  WAITING_APPROVAL: ["EXECUTING", "ESCALATED", "CANCELLED"],
  EXECUTING: ["VERIFYING", "ESCALATED", "CANCELLED"],
  VERIFYING: ["RESOLVED", "ESCALATED", "CANCELLED"]
};
const limits = { model_calls: 12, diagnostic_calls: 5, action_attempts: 3, input_tokens: 48_000, output_tokens: 6_144 };
const leaseMs = 45_000;
const evidenceLifetime = 5 * 60_000;
const hourlyRestartLimit = 2;
type Options = {
  clock?: () => number; approvalMs?: number; sustainedMs?: number; timeoutMs?: number; sampleMs?: number;
  readMonitorTargets?: () => Promise<MonitorTarget[]>; monitorTelemetryDir?: string; serviceReasoner?: ServiceReasoner;
  modelServiceIds?: ReadonlySet<string>;
  diskConfigPath?: string;
  notifyOperator?: NotifyOperator;
  remediationBroker?: RemediationBroker;
  readRemediationTargets?: () => Promise<MonitorTarget[]>;
};
type Wait = { id: string; first_good_at: number | null; last_good_at: number | null; deadline: number; required_ms: number };

export class Runtime {
  readonly store: Store;
  readonly fixture: Fixture;
  readonly reasoner: Reasoner;
  readonly clock: () => number;
  readonly approvalMs: number;
  readonly sustainedMs: number;
  readonly timeoutMs: number;
  readonly sampleMs: number;
  readonly readMonitorTargets: Options["readMonitorTargets"];
  readonly monitorTelemetryDir: string | undefined;
  readonly serviceReasoner: ServiceReasoner | undefined;
  readonly modelServiceIds: Options["modelServiceIds"];
  readonly diskConfigPath: Options["diskConfigPath"];
  readonly notifyOperator: Options["notifyOperator"];
  readonly remediationBroker: Options["remediationBroker"];
  readonly readRemediationTargets: Options["readRemediationTargets"];

  constructor(store: Store, fixture: Fixture, reasoner: Reasoner, options: Options = {}) {
    this.store = store;
    this.fixture = fixture;
    this.reasoner = reasoner;
    this.clock = options.clock ?? Date.now;
    this.approvalMs = options.approvalMs ?? 300_000;
    this.sustainedMs = options.sustainedMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.sampleMs = options.sampleMs ?? 1000;
    this.readMonitorTargets = options.readMonitorTargets;
    this.monitorTelemetryDir = options.monitorTelemetryDir;
    this.serviceReasoner = options.serviceReasoner;
    this.modelServiceIds = options.modelServiceIds;
    this.diskConfigPath = options.diskConfigPath;
    this.notifyOperator = options.notifyOperator;
    this.remediationBroker = options.remediationBroker;
    this.readRemediationTargets = options.readRemediationTargets ?? options.readMonitorTargets;
  }

  ingest(event: { source: string; sourceId: string; resource: string; type: string }): { id: string; duplicate: boolean } {
    if (!/^[\w.:-]{1,128}$/.test(event.source) || !/^[\w.:-]{1,128}$/.test(event.sourceId) ||
        !["svc-db", "svc-app"].includes(event.resource) || !["unhealthy", "unavailable"].includes(event.type)) {
      throw new Error("Invalid source, source event ID, resource, or alert type");
    }
    const now = this.clock();
    return this.store.transaction(() => {
      const duplicate = this.store.get<{ incident_id: string }>(
        "SELECT incident_id FROM incident_events JOIN events ON event_id=events.id WHERE source=? AND source_id=?",
        event.source, event.sourceId);
      if (duplicate) return { id: duplicate.incident_id, duplicate: true };

      const correlation = "fixture:" + event.resource;
      const previous = this.store.get<Incident>(
        "SELECT * FROM incidents WHERE correlation_key=? ORDER BY rowid DESC LIMIT 1", correlation);
      const id = previous && !terminal.has(previous.state) ? previous.id : randomUUID();
      if (id !== previous?.id) {
        this.store.run(`INSERT INTO incidents (id, correlation_key, resource_id, summary, severity, state, parent_incident_id, opened_at, updated_at)
          VALUES (?, ?, ?, ?, 'medium', 'OPEN', ?, ?, ?)`, id, correlation, event.resource, "Fixture " + event.type, previous?.id ?? null, now, now);
        this.store.run("INSERT INTO jobs (id, incident_id, continuation, due_at, status) VALUES (?, ?, 'investigate', ?, 'queued')", randomUUID(), id, now);
        this.store.audit(now, id, "incident_opened", "Incident opened from alert");
      }
      const eventId = randomUUID();
      this.store.run("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)", eventId, event.source, event.sourceId, event.type, event.resource, now);
      this.store.run("INSERT INTO incident_events VALUES (?, ?, ?)", randomUUID(), id, eventId);
      this.store.audit(now, id, "event_linked", "Event linked to incident");
      return { id, duplicate: false };
    });
  }

  setMutations(enabled: boolean) {
    this.store.transaction(() => {
      this.store.run("UPDATE settings SET value=? WHERE key='mutations_enabled'", String(enabled));
      this.store.audit(this.clock(), null, "mutation_control", enabled ? "Recovery actions enabled" : "Recovery actions disabled");
    });
  }

  approve(actionId: string, decision: "approved" | "denied", operator: string) {
    if (!/^[\w.@-]{1,80}$/.test(operator) || !["approved", "denied"].includes(decision)) throw new Error("Invalid operator decision");
    this.store.transaction(() => {
      const now = this.clock();
      const action = this.actionById(actionId);
      if (!action || action.dispatch_status !== "awaiting_approval") throw new Error("Action is not awaiting approval");
      const changed = this.store.run(`UPDATE approvals SET decision=?, approver=?, decided_at=?
        WHERE action_attempt_id=? AND decision='pending' AND expires_at>? AND action_binding=?`,
        decision, operator, now, actionId, now, approvalBinding(action));
      if (changed.changes !== 1) throw new Error("Approval is expired or has changed");
      this.store.audit(now, action.incident_id, "approval_" + decision, "Operator recorded the approval decision", actionId);
      this.store.run("UPDATE jobs SET due_at=? WHERE incident_id=? AND status='queued'", now, action.incident_id);
    });
  }

  async reviewAction(actionId: string) {
    const initial = this.actionById(actionId);
    if (!initial) throw new Error("Action not found");
    const probes = await this.dispatchProbes(initial);
    return this.store.transaction(() => {
      const action = this.actionById(actionId);
      if (!action) throw new Error("Action not found");
      const now = this.clock();
      const policy = this.dispatchPolicy(action, now, probes);
      const approval = this.store.get<{ expires_at: number }>(
        "SELECT expires_at FROM approvals WHERE action_attempt_id=?", action.id);
      const lock = this.store.get<{ status: string }>("SELECT status FROM resource_locks WHERE resource_id=?", action.resource_id);
      const blockers = this.dispatchBlockers(policy);
      if (lock) blockers.push("Resource already locked");
      return {
        action: {
          id: action.id, incident_id: action.incident_id, resource_id: action.resource_id, intent: action.intent,
          contract: action.contract, version: action.contract_version, arguments_digest: action.arguments_digest,
          status: action.dispatch_status,
          ...(action.contract === restartContract && { arguments: readRestartArguments(this.store, action) })
        },
        reviewed_at: new Date(now).toISOString(),
        approval: { state: policy.approval, expires_at: approval ? new Date(approval.expires_at).toISOString() : null,
          ...(actionRecovery(this.store, action.id) && { authorization: actionRecovery(this.store, action.id) }) },
        dispatch_eligible: blockers.length === 0,
        blockers,
        probes,
        hourly_restart_limit: { used: policy.restarts, limit: hourlyRestartLimit },
        evidence: policy.evidence.map(row => ({
          id: row.id, title: row.title, source: row.source,
          observation: JSON.parse(row.result),
          observed_at: new Date(row.observed_at).toISOString(),
          fresh: row.observed_at >= now - evidenceLifetime
        }))
      };
    });
  }

  cancel(incidentId: string) {
    this.store.transaction(() => {
      const incident = this.incident(incidentId);
      if (terminal.has(incident.state)) throw new Error("Incident is already terminal");
      const action = this.latestAction(incidentId);
      if (action?.dispatch_status === "dispatching") throw new Error("A dispatched action needs reconciliation before cancellation");
      const now = this.clock();
      if (action) this.finalizeAction(action, "cancelled", "Operator cancelled", now);
      this.store.run("UPDATE wait_conditions SET status='cancelled' WHERE incident_id=? AND status='waiting'", incidentId);
      this.store.run("UPDATE tool_calls SET status='interrupted' WHERE incident_id=? AND status='running'", incidentId);
      this.transition(incidentId, "CANCELLED", "Operator took control", now);
      this.store.run(`UPDATE jobs SET status='done', lease_owner=NULL, lease_expires_at=NULL, version=version+1 WHERE incident_id=?`, incidentId);
    });
  }

  async tick(): Promise<boolean> {
    if (this.notifyOperator && await deliverHandoff(this.store, this.clock, this.notifyOperator)) return true;
    const job = this.claim();
    if (!job) return false;
    switch (job.continuation) {
      case "investigate": await this.investigate(job); break;
      case "inspect_http_service": await this.investigateService(job); break;
      case "runbook_recovery": await this.executeRunbookRecovery(job); break;
      case "inspect_disk_pressure": await this.investigateDisk(job); break;
      case "approval": this.checkApproval(job); break;
      case "dispatch": await this.dispatch(job); break;
      case "verify": await this.verify(job); break;
      default: this.owned(job, now => this.finish(job, now, "ESCALATED", "Unknown job continuation"));
    }
    return true;
  }

  private claim(): Job | undefined {
    return this.store.transaction(() => {
      const now = this.clock();
      const { count } = this.store.get<{ count: number }>(
        "SELECT count(*) AS count FROM jobs WHERE status='running' AND lease_expires_at>?", now)!;
      if (count >= 3) return;
      const found = this.store.get<Job>(`SELECT * FROM jobs WHERE
        (status='queued' AND due_at<=?) OR (status='running' AND lease_expires_at<=?)
        ORDER BY due_at, rowid LIMIT 1`, now, now);
      if (!found) return;
      const owner = randomUUID();
      this.store.run(`UPDATE jobs SET status='running', lease_owner=?, lease_expires_at=?,
        version=version+1, attempt_count=attempt_count+1 WHERE id=?`, owner, now + leaseMs, found.id);
      return { ...found, lease_owner: owner, version: found.version + 1 };
    });
  }

  private owned<T>(job: Job, work: (now: number) => T): T | undefined {
    return this.store.transaction(() => {
      const now = this.clock();
      if (!this.store.get(`SELECT id FROM jobs WHERE id=? AND version=? AND lease_owner=? AND lease_expires_at>?`,
        job.id, job.version, job.lease_owner, now)) return;
      return work(now);
    });
  }

  private schedule(job: Job, next: string, due: number) {
    this.store.run(`UPDATE jobs SET status='queued', continuation=?, due_at=?, lease_owner=NULL, lease_expires_at=NULL WHERE id=?`,
      next, due, job.id);
  }

  private finish(job: Job, now: number, state: "RESOLVED" | "ESCALATED", outcome: string) {
    this.transition(job.incident_id, state, outcome, now);
    this.complete(job);
  }

  private complete(job: Job) {
    this.store.run("UPDATE jobs SET status='done', lease_owner=NULL, lease_expires_at=NULL WHERE id=?", job.id);
  }

  private incident(id: string): Incident {
    const row = this.store.get<Incident>("SELECT * FROM incidents WHERE id=?", id);
    if (!row) throw new Error("Incident not found");
    return row;
  }

  private transition(id: string, state: string, outcome: string | null, now: number) {
    const prior = this.incident(id);
    if (!transitions[prior.state]?.includes(state)) throw new Error("Illegal transition " + prior.state + " to " + state);
    this.store.run("UPDATE incidents SET state=?, outcome=?, updated_at=?, version=version+1 WHERE id=?", state, outcome, now, id);
    this.store.audit(now, id, "state_transition", prior.state + " → " + state, null, outcome);
  }

  private spend(incident: string, type: keyof typeof limits, quantity: number, now: number): boolean {
    const row = this.store.get<{ used: number }>("SELECT used FROM budget_ledger WHERE incident_id=? AND type=?", incident, type);
    if ((row?.used ?? 0) + quantity > limits[type]) return false;
    this.store.run(`INSERT INTO budget_ledger VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(incident_id,type) DO UPDATE SET used=used+excluded.used, updated_at=excluded.updated_at`,
      randomUUID(), incident, type, quantity, limits[type], now);
    return true;
  }

  private async investigateDisk(job: Job) {
    const starting = this.owned(job, now => {
      const incident = this.incident(job.incident_id);
      if (incident.state === "OPEN") this.transition(incident.id, "INVESTIGATING", null, now);
      const external = this.store.get("SELECT id FROM audit_events WHERE incident_id=? AND type='disk_alert_opened_externally'", incident.id);
      if (external) return incident;
      diagnoseDiskPressure(this.store, incident.id, incident.resource_id, now);
      this.complete(job);
    });
    if (!starting) return;

    let reading: Awaited<ReturnType<typeof readDiskSample>> | undefined;
    try {
      const config = this.diskConfigPath && await readDiskConfig(this.diskConfigPath);
      if (config && config.resource === starting.resource_id) reading = await readDiskSample(config.path, config.threshold);
    } catch { /* Missing or inaccessible local statistics cannot confirm an external alert. */ }
    this.owned(job, now => {
      if (reading) diagnoseDiskPressure(this.store, starting.id, starting.resource_id, now, reading);
      else this.store.audit(now, starting.id, "disk_investigation_incomplete", "Fresh filesystem usage is unavailable");
      this.complete(job);
    });
  }

  private async investigateService(job: Job) {
    const incident = this.owned(job, now => {
      const row = this.incident(job.incident_id);
      if (row.state === "OPEN") this.transition(row.id, "INVESTIGATING", null, now);
      return row;
    });
    if (!incident) return;

    let target: MonitorTarget | undefined;
    try {
      target = (await this.readMonitorTargets?.())?.find(entry => entry.id === incident.resource_id);
    } catch { /* The configuration could not be loaded. */ }
    const sample = this.store.get<HttpSample>(
      "SELECT * FROM monitor_samples WHERE resource_id=? ORDER BY timestamp DESC LIMIT 1", incident.resource_id);
    if (!target || !sample || sample.outcome === "healthy" || sample.endpoint !== target.probe.url.href) {
      this.owned(job, now => {
        this.store.audit(now, incident.id, "service_investigation_skipped",
          "No configured target or matching failed check for the service investigation");
        this.complete(job);
      });
      return;
    }

    if (await this.tryServiceRunbook(job, target, sample)) return;
    const fallback = this.store.get(`SELECT id FROM audit_events
      WHERE incident_id=? AND type='service_model_fallback' LIMIT 1`, incident.id);
    if (!fallback && this.serviceReasoner && (this.modelServiceIds?.has(target.id) ?? true)) {
      await this.investigateServiceWithModel(job, target, sample, this.serviceReasoner);
      return;
    }
    const progress = this.owned(job, now => this.loadServiceProgress(job, target, sample, now));
    if (!progress) return;
    const { proxy, available, observations } = progress;
    const remaining = available.filter(tool => !observations.some(observation => observation.tool === tool));
    const results = await Promise.all(remaining.map(tool =>
      inspectServiceTool(tool, target, this.monitorTelemetryDir, proxy.timestamp, this.clock)));
    this.owned(job, now => {
      for (const result of results) {
        const call = randomUUID();
        this.store.run("INSERT INTO tool_calls VALUES (?, ?, ?, ?, 'completed', ?, ?)",
          call, incident.id, result.tool, result.tool, result.duration, now);
        const evidence = this.saveServiceEvidence(incident.id, call, result, now);
        const observation = serviceObservation(evidence, result.tool, result.result);
        if (observation) observations.push(observation);
      }
      const dependencies = this.readServiceDependencies(incident.id, target, now);
      if (!observations.length && !dependencies.length) {
        this.endServiceInvestigation(job, now, "No current dependency observations are available");
        return;
      }
      const hypotheses = serviceHypotheses(target.name, observations, available, dependencies);
      for (const hypothesis of hypotheses) {
        this.store.saveHypothesis(incident.id, hypothesis.claim, hypothesis.status, now, [[proxy.id, "context"], ...hypothesis.links]);
      }
      const priority = ["container_stopped", "dependency_overlap", "network_dns_failed", "network_tcp_failed", "upstream_healthy",
        "container_memory_high", "container_cpu_high", "running_upstream_failed", "container_log_errors"];
      const supported = priority.map(cause => hypotheses.find(row => row.cause === cause && row.status === "supported")).find(Boolean);
      const evidence = supported ? supported.links.filter(([id, relation]) => id && relation === "supports").map(([id]) => id) :
        [...observations, ...dependencies].map(entry => entry.id);
      const title = fallback ? "Recorded read-only service hypotheses after model fallback" : "Recorded read-only service hypotheses";
      this.store.audit(now, incident.id, "service_diagnosed", title, null,
        { cause: supported?.cause ?? "inconclusive", evidence,
          ...(dependencies.length ? { dependency_evidence: dependencies.map(entry => entry.id) } : {}) });
      this.complete(job);
    });
  }

  private saveMonitoredCheck(incident: string, sample: HttpSample, now: number, configFingerprint?: string) {
    const prior = this.store.get<{ id: string; observed_at: number; result: string }>(
      "SELECT id, observed_at, result FROM evidence WHERE incident_id=? AND source='monitored_http'", incident);
    if (prior) {
      const saved = JSON.parse(prior.result);
      return { id: prior.id, timestamp: prior.observed_at, httpStatus: saved.http_status as number | null,
        configFingerprint: saved.config_fingerprint as string | undefined };
    }
    const id = this.store.saveEvidence(incident, "Monitored HTTP check at diagnosis", "monitored_http",
      { ...sample, timestamp: new Date(sample.timestamp).toISOString(), config_fingerprint: configFingerprint },
      sample.timestamp, now, "HTTP monitor");
    return { id, timestamp: sample.timestamp, httpStatus: sample.http_status, configFingerprint };
  }

  private saveServiceEvidence(id: string, call: string, result: ServiceToolResult, now: number) {
    return this.store.saveEvidence(id, result.title, result.tool, result.result, result.observed, now, result.provenance, call);
  }

  private readServiceDependencies(incident: string, target: MonitorTarget, now: number) {
    const observations = (target.dependsOn ?? []).flatMap(resourceId => {
      const row = this.store.get<{ id: string; observed_at: number; result: string }>(`SELECT id, observed_at, result FROM evidence
        WHERE incident_id=? AND source='dependency_health' AND json_extract(result,'$.dependency_resource_id')=?
        AND EXISTS (SELECT 1 FROM resource_edges WHERE source_resource_id=? AND target_resource_id=? AND type='DEPENDS_ON')
        ORDER BY rowid DESC LIMIT 1`, incident, resourceId, target.id, resourceId);
      if (!row || row.observed_at > now || now - row.observed_at > dependencyEvidenceMaxAgeMs) return [];
      const observation = dependencyObservation(row.id, JSON.parse(row.result));
      return observation ? [observation] : [];
    });
    return observations.sort((left, right) =>
      Number(right.finding === "overlapping_failure") - Number(left.finding === "overlapping_failure"))
      .slice(0, maxDependencyObservations);
  }

  private loadServiceProgress(job: Job, target: MonitorTarget, sample: HttpSample, now: number) {
    const id = job.incident_id;
    this.store.run("UPDATE tool_calls SET status='interrupted', fingerprint=id WHERE incident_id=? AND status='running'", id);
    const fingerprint = diagnosticFingerprint(target);
    const proxy = this.saveMonitoredCheck(id, sample, now, fingerprint);
    if (proxy.configFingerprint !== fingerprint) {
      this.endServiceInvestigation(job, now, "Service configuration changed during the investigation");
      return;
    }
    const available = toolsForService(target);
    const observations = this.store.all<{ id: string; source: ServiceTool; result: string }>(
      `SELECT id, source, result FROM evidence WHERE incident_id=? AND source IN (${serviceTools.map(() => "?").join(",")}) ORDER BY rowid`, id, ...serviceTools)
      .filter(row => available.includes(row.source))
      .flatMap(row => {
        const observation = serviceObservation(row.id, row.source, JSON.parse(row.result));
        return observation ? [observation] : [];
      });
    return { proxy, available, observations };
  }

  private async tryServiceRunbook(job: Job, target: MonitorTarget, sample: HttpSample): Promise<boolean> {
    const id = job.incident_id;
    const step = this.owned(job, now => {
      const book = this.store.get<ServiceRunbook>(`SELECT * FROM service_runbooks WHERE resource_id=? AND status='approved'
        AND NOT EXISTS (SELECT 1 FROM audit_events WHERE incident_id=? AND
          (type='service_diagnosed' OR (type='service_runbook_mismatch' AND json_extract(details,'$.runbook_id')=service_runbooks.id)))`,
        target.id, id);
      if (!book) return { handled: false } as const;
      const progress = this.loadServiceProgress(job, target, sample, now);
      if (!progress) return { handled: true } as const;
      const { proxy, available, observations } = progress;
      const mismatch = (reason: string) => {
        this.store.audit(now, id, "service_runbook_mismatch", reason, null, { runbook_id: book.id });
        return { handled: false } as const;
      };
      const tools = JSON.parse(book.tools) as ServiceTool[];
      if (book.config_fingerprint !== proxy.configFingerprint || !tools.every(tool => available.includes(tool))) {
        return mismatch("Runbook monitor configuration no longer matches");
      }
      if (now - proxy.timestamp > dependencyEvidenceMaxAgeMs || proxy.timestamp > now ||
          observations.some(observation => {
            const row = this.store.get<{ observed_at: number }>("SELECT observed_at FROM evidence WHERE id=?", observation.id);
            return !row || row.observed_at > now || now - row.observed_at > dependencyEvidenceMaxAgeMs;
          })) {
        return mismatch("Recorded checks are too old for runbook reuse");
      }
      const next = tools.find(tool => !observations.some(observation => observation.tool === tool));
      if (next) {
        if (!this.spend(id, "diagnostic_calls", 1, now)) return mismatch("Diagnostic budget exhausted");
        const call = randomUUID();
        this.store.run("INSERT INTO tool_calls VALUES (?, ?, ?, ?, 'running', NULL, ?)", call, id, next, next, now);
        return { handled: true, call, tool: next, at: proxy.timestamp } as const;
      }
      const dependencies = this.readServiceDependencies(id, target, now);
      const context: ServiceContext = { monitoredHttpStatus: proxy.httpStatus, available, observations, dependencies };
      const match = matchRunbook(book, target.name, context);
      if (!match) return mismatch("Current observations do not support the runbook diagnosis");
      this.store.saveHypothesis(id, match.proposal.claim, "supported", now, [[proxy.id, "context"], ...match.proposal.links]);
      this.store.audit(now, id, "service_runbook_matched", "Runbook matched current diagnostic evidence", null, { runbook_id: book.id });
      const grant = recoveryAuthorization(book);
      this.store.audit(now, id, "service_diagnosed", "Recorded validated runbook conclusion", null,
        { cause: book.cause, evidence: match.evidence, runbook_id: book.id,
          ...(grant && { recovery_authorization_id: grant.id }),
          ...(dependencies.length ? { dependency_evidence: dependencies.map(entry => entry.id) } : {}) });
      if (grant) this.schedule(job, "runbook_recovery", now);
      else this.complete(job);
      return { handled: true } as const;
    });
    if (!step) return true;
    if ("call" in step) {
      const result = await inspectServiceTool(step.tool, target, this.monitorTelemetryDir, step.at, this.clock);
      this.owned(job, now => {
        this.store.run("UPDATE tool_calls SET status='completed', duration_ms=? WHERE id=?", result.duration, step.call);
        this.saveServiceEvidence(id, step.call, result, now);
        this.schedule(job, job.continuation, now);
      });
    }
    return step.handled;
  }

  private async investigateServiceWithModel(job: Job, target: MonitorTarget, sample: HttpSample, reasoner: ServiceReasoner) {
    const id = job.incident_id;
    const step = this.owned(job, now => {
      const progress = this.loadServiceProgress(job, target, sample, now);
      if (!progress) return;
      const { proxy, available, observations } = progress;
      const dependencies = this.readServiceDependencies(id, target, now);
      if (!available.length && !dependencies.length) {
        this.endServiceInvestigation(job, now, "No current dependency observations are available");
        return;
      }
      if (!this.spend(id, "model_calls", 1, now) || !this.spend(id, "input_tokens", 4000, now) || !this.spend(id, "output_tokens", 512, now)) {
        this.fallbackServiceInvestigation(job, now, "Model budget exhausted");
        return;
      }
      const previous = this.store.get<{ type: string; title: string }>(`SELECT type, title FROM audit_events
        WHERE incident_id=? AND type IN ('service_decision_rejected','service_model_decision') ORDER BY rowid DESC LIMIT 1`, id);
      const feedback = previous?.type === "service_decision_rejected" ? previous.title : undefined;
      const context: ServiceContext = { monitoredHttpStatus: proxy.httpStatus, available, observations, feedback,
        ...(dependencies.length ? { dependencies } : {}) };
      return { context, proxy };
    });
    if (!step) return;
    const { context, proxy } = step;
    let response: Awaited<ReturnType<ServiceReasoner["decide"]>>;
    try {
      response = await reasoner.decide(structuredClone(context));
    } catch (error) {
      const failure = error instanceof ModelRequestFailure ? error : null;
      this.owned(job, now => this.retryServiceDecision(job, now, "service_model_error",
        failure?.message ?? "Model request failed", failure?.retryable === false ? 0 : 2));
      return;
    }

    const decision = parseServiceDecision(response?.decision);
    const call = this.owned(job, now => {
      this.store.audit(now, id, "service_model_decision", decision?.kind ?? "Invalid service decision", null, { usage: response?.usage });
      const dependencies = this.readServiceDependencies(id, target, now);
      if (JSON.stringify(dependencies) !== JSON.stringify(context.dependencies ?? [])) {
        this.store.audit(now, id, "service_dependency_changed", "Dependency evidence changed while the model was deciding");
        this.schedule(job, job.continuation, now);
        return;
      }
      if (!decision) {
        this.retryServiceDecision(job, now, "service_decision_rejected", "Invalid diagnostic decision", 1);
      } else if (decision.kind === "conclude_service") {
        if (!validateServiceConclusion(decision, context)) {
          this.retryServiceDecision(job, now, "service_decision_rejected", "Conclusion lacks matching evidence from this investigation", 1);
          return;
        }
        const hypothesis = supportedServiceHypothesis(target.name, decision, context);
        this.store.saveHypothesis(id, hypothesis?.claim ?? "Available evidence does not establish a cause",
          hypothesis ? "supported" : "inconclusive", now, [[proxy.id, "context"], ...decision.evidence.map((reference): EvidenceLink => {
            const relation = hypothesis?.links.find(([evidence]) => evidence === reference)?.[1];
            return [reference, relation === "supports" ? "supports" : "examined"];
          })]);
        this.store.audit(now, id, "service_diagnosed", "Recorded evidence-checked service conclusion", null,
          { cause: decision.cause, evidence: decision.evidence,
            ...(dependencies.length ? { dependency_evidence: dependencies.map(entry => entry.id) } : {}) });
        this.complete(job);
      } else if (!context.available.includes(decision.tool) || context.observations.some(row => row.tool === decision.tool)) {
        this.retryServiceDecision(job, now, "service_decision_rejected", "Diagnostic is unavailable or already recorded", 1);
      } else if (!this.spend(id, "diagnostic_calls", 1, now)) {
        this.endServiceInvestigation(job, now, "Diagnostic budget exhausted");
      } else {
        const callId = randomUUID();
        this.store.run("INSERT INTO tool_calls VALUES (?, ?, ?, ?, 'running', NULL, ?)",
          callId, id, decision.tool, decision.tool, now);
        return { id: callId, tool: decision.tool };
      }
    });
    if (!call) return;
    const result = await inspectServiceTool(call.tool, target, this.monitorTelemetryDir, proxy.timestamp, this.clock);
    this.owned(job, now => {
      this.store.run("UPDATE tool_calls SET status='completed', duration_ms=? WHERE id=?", result.duration, call.id);
      this.saveServiceEvidence(id, call.id, result, now);
      this.schedule(job, job.continuation, now);
    });
  }

  private retryServiceDecision(job: Job, now: number, type: string, reason: string, retries: number) {
    this.store.audit(now, job.incident_id, type, reason);
    const attempts = this.store.get<{ count: number }>(
      "SELECT count(*) AS count FROM audit_events WHERE incident_id=? AND type=?", job.incident_id, type)!.count;
    if (attempts > retries) this.fallbackServiceInvestigation(job, now, reason);
    else this.schedule(job, job.continuation, now + (type === "service_model_error" ? 1000 * 2 ** (attempts - 1) : 0));
  }

  private fallbackServiceInvestigation(job: Job, now: number, reason: string) {
    this.store.audit(now, job.incident_id, "service_model_fallback", reason);
    this.schedule(job, job.continuation, now);
  }

  private endServiceInvestigation(job: Job, now: number, reason: string) {
    this.store.audit(now, job.incident_id, "service_investigation_incomplete", reason);
    this.complete(job);
  }

  private async investigate(job: Job) {
    const context = this.owned(job, now => {
      const state = this.incident(job.incident_id).state;
      if (state === "OPEN" || state === "WAITING_EVENT") this.transition(job.incident_id, "INVESTIGATING", null, now);
      if (state === "WAITING_EVENT") {
        this.store.run("UPDATE wait_conditions SET status='satisfied' WHERE job_id=? AND type='timer' AND status='waiting'", job.id);
      }
      // A diagnostic interrupted before its result had no side effect. Keep its audit record and allow one bounded retry.
      this.store.run("UPDATE tool_calls SET status='interrupted', fingerprint=id WHERE incident_id=? AND status='running'", job.incident_id);
      if (!this.spend(job.incident_id, "model_calls", 1, now) || !this.spend(job.incident_id, "input_tokens", 4000, now) ||
          !this.spend(job.incident_id, "output_tokens", 512, now)) {
        this.finish(job, now, "ESCALATED", "Model budget exhausted");
        return;
      }
      const observations = this.store.all<{ id: string; source: Tool; result: string }>(
        "SELECT id, source, result FROM evidence WHERE incident_id=? AND observed_at>=? ORDER BY rowid",
        job.incident_id, now - evidenceLifetime)
        .map(row => ({ id: row.id, tool: row.source, signal: JSON.parse(row.result).signal as string }));
      const hypothesis = this.store.get<{ claim: Cause }>("SELECT claim FROM hypotheses WHERE incident_id=? AND status='supported' ORDER BY rowid DESC LIMIT 1", job.incident_id);
      const previous = this.store.get<{ type: string; details: string | null }>(`SELECT type, details FROM audit_events
        WHERE incident_id=? AND type IN ('unsupported_hypothesis','model_decision') ORDER BY rowid DESC LIMIT 1`, job.incident_id);
      const feedback: string | undefined = previous?.type === "unsupported_hypothesis" && previous.details ?
        JSON.parse(previous.details).message : undefined;
      return { observations, hypothesis: hypothesis?.claim ?? null, allowProposal: true, feedback };
    });
    if (!context) return;

    let response: Awaited<ReturnType<Reasoner["decide"]>>;
    try {
      response = await this.reasoner.decide(context);
    } catch (error) {
      const failure = error instanceof ModelRequestFailure ? error : null;
      this.owned(job, now => this.retryDecision(job, now, "model_error", failure?.retryable === false ? 0 : 2, failure?.message));
      return;
    }
    let decision: Decision;
    try {
      decision = parseDecision(response.decision);
    } catch {
      this.owned(job, now => this.retryDecision(job, now, "blocked_decision", 1));
      return;
    }
    if (decision.kind === "diagnose") {
      await this.diagnose(job, decision.tool, response.usage);
      return;
    }
    this.owned(job, now => {
      this.store.audit(now, job.incident_id, "model_decision", decision.kind, null, { usage: response.usage });
      if (decision.kind === "escalate") {
        this.finish(job, now, "ESCALATED", "Model requested operator review");
      } else if (decision.kind === "wait") {
        const deadline = now + decision.seconds * 1000;
        this.store.run(`INSERT INTO wait_conditions (id, incident_id, job_id, type, status, deadline, resume_target, required_ms)
          VALUES (?, ?, ?, 'timer', 'waiting', ?, 'investigate', ?)`, randomUUID(), job.incident_id, job.id, deadline, decision.seconds * 1000);
        this.transition(job.incident_id, "WAITING_EVENT", null, now);
        this.schedule(job, "investigate", deadline);
      } else if (decision.kind === "hypothesis") {
        const feedback = hypothesisFeedback(decision, context.observations);
        if (feedback) {
          this.retryDecision(job, now, "unsupported_hypothesis", 1, feedback);
          return;
        }
        this.store.saveHypothesis(job.incident_id, decision.cause, "supported", now, decision.evidence.map(id => [id, "supports"]));
        this.schedule(job, "investigate", now);
      } else if (context.hypothesis === "dependency_down" && supports("dependency_down", context.observations)) {
        this.propose(job, now);
      } else {
        this.retryDecision(job, now, "blocked_proposal", 1);
      }
    });
  }

  private retryDecision(job: Job, now: number, type: string, maxRetries: number, message?: string) {
    this.store.audit(now, job.incident_id, type, "Decision rejected or unavailable", null, message ? { message } : null);
    const { count } = this.store.get<{ count: number }>(
      "SELECT count(*) AS count FROM audit_events WHERE incident_id=? AND type=?", job.incident_id, type)!;
    if (count > maxRetries) this.finish(job, now, "ESCALATED", "Decision failed: " + type);
    else this.schedule(job, "investigate", now + (type === "model_error" ? 1000 * 2 ** (count - 1) : 0));
  }

  private async diagnose(job: Job, tool: Tool, usage?: object) {
    const id = this.owned(job, now => {
      const call = randomUUID();
      this.store.audit(now, job.incident_id, "model_decision", "diagnose", null, { tool, usage });
      if (this.store.get("SELECT id FROM tool_calls WHERE incident_id=? AND fingerprint=?", job.incident_id, tool)) {
        this.retryDecision(job, now, "duplicate_tool", 1);
        return;
      }
      if (!this.spend(job.incident_id, "diagnostic_calls", 1, now)) {
        this.finish(job, now, "ESCALATED", "Diagnostic budget exhausted");
        return;
      }
      this.store.run("INSERT INTO tool_calls VALUES (?, ?, ?, ?, 'running', NULL, ?)", call, job.incident_id, tool, tool, now);
      return call;
    });
    if (!id) return;
    const began = performance.now();
    let signal: string | null = null;
    try {
      const value = await this.fixture.observe(tool);
      if (toolSignals[tool].includes(value)) signal = value;
    } catch {
      // An absent or invalid observation is not evidence.
    }
    this.owned(job, now => {
      this.store.run("UPDATE tool_calls SET status=?, duration_ms=? WHERE id=?", signal ? "completed" : "failed", Math.round(performance.now() - began), id);
      if (!signal) {
        this.finish(job, now, "ESCALATED", "Fixture telemetry unavailable or invalid");
        return;
      }
      this.store.saveEvidence(job.incident_id, tool, tool, { signal }, now, now, "fixture diagnostic", id);
      this.schedule(job, "investigate", now);
    });
  }

  async proposeServiceRestart(incidentId: string) {
    const incident = this.incident(incidentId);
    if (incident.state !== "INVESTIGATING" || this.latestAction(incidentId)) throw new Error("Choose an investigated incident without an existing action");
    const probes = await this.serviceProbes(incident.resource_id);
    if (!probes?.container) throw new Error("Configured restart broker or container unavailable");
    const args: RestartArguments = { resource: incident.resource_id, fingerprint: probes.fingerprint, container: probes.container };
    if (!currentFailure(probes, args)) throw new Error("Current monitored and direct probes must both fail");
    return this.store.transaction(() => {
      const now = this.clock();
      const job = this.store.get<Job>("SELECT * FROM jobs WHERE incident_id=? AND status='done' AND continuation='inspect_http_service'", incidentId);
      if (!job || this.incident(incidentId).state !== "INVESTIGATING" || this.latestAction(incidentId)) {
        throw new Error("Investigation must be complete before proposing a restart");
      }
      if (!this.serviceRestartEvidence(incidentId, probes, now).length) throw new Error("Fresh supported container outage evidence is required");
      const action = this.propose(job, now, args);
      if (!action) throw new Error("Action budget exhausted");
      return action;
    });
  }

  private async executeRunbookRecovery(job: Job) {
    const incident = this.incident(job.incident_id);
    const probes = await this.serviceProbes(incident.resource_id);
    this.owned(job, now => {
      const recovery = matchedRecovery(this.store, incident.id);
      const args: RestartArguments | undefined = probes?.container ?
        { resource: incident.resource_id, fingerprint: probes.fingerprint, container: probes.container } : undefined;
      const enabled = this.store.get<{ value: string }>("SELECT value FROM settings WHERE key='mutations_enabled'")?.value === "true";
      const blockers = [];
      if (!recovery) blockers.push("Runbook recovery authorization is missing or revoked");
      if (!args || !recoveryMatches(args, recovery)) blockers.push("Authorized container identity or configuration does not match");
      if (!currentFailure(probes, args)) blockers.push("Current monitored and direct probes do not confirm the outage");
      if (!enabled) blockers.push("Recovery actions are disabled");
      if (!probes || !this.serviceRestartEvidence(incident.id, probes, now).length) blockers.push("Fresh supported container outage evidence is unavailable");
      if (this.latestAction(incident.id)) blockers.push("An action already exists for the incident");
      const limits = recovery && recoveryLimits(this.store, recovery, now);
      if (limits) blockers.push(...limits.blockers);
      if (blockers.length || !recovery || !args) {
        this.store.audit(now, incident.id, "runbook_recovery_skipped", "Autonomous recovery was skipped", null,
          { runbook_id: recovery?.runbookId, blockers, ...limits?.previous });
        if (limits?.previous && this.notifyOperator) queueHandoff(this.store, now, incident.id, limits.previous);
        this.store.run("UPDATE jobs SET continuation='inspect_http_service' WHERE id=?", job.id);
        this.complete(job);
        return;
      }
      this.propose(job, now, args, recovery);
    });
  }

  private propose(job: Job, now: number, args?: RestartArguments, recovery?: AuthorizedRecovery) {
    if (!this.spend(job.incident_id, "action_attempts", 1, now)) {
      this.finish(job, now, "ESCALATED", "Action budget exhausted");
      return;
    }
    const id = randomUUID();
    this.store.run(`INSERT INTO action_attempts (id, incident_id, resource_id, contract, contract_version, arguments_digest,
      intent, dispatch_status, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting_approval', ?, ?, ?)`,
      id, job.incident_id, args?.resource ?? contract.target, args ? restartContract : contract.name, contract.version,
      args ? restartDigest(args) : digest, args ? "Restart the configured container" : "Restart the allowlisted fixture database", id, now, now);
    if (args) this.store.audit(now, job.incident_id, "restart_arguments", "Bound restart target and configuration", id, args);
    const action = this.actionById(id)!;
    const deadline = now + this.approvalMs;
    this.store.run("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?)", randomUUID(), id, approvalBinding(action),
      recovery?.authorization.operator ?? null, recovery ? "approved" : "pending", deadline, now, recovery ? now : null);
    if (recovery) this.store.audit(now, job.incident_id, "runbook_recovery_action", "Restart authorized by reviewed recovery runbook", id,
      { runbook_id: recovery.runbookId, authorization_id: recovery.authorization.id, proof_action_id: recovery.authorization.proofActionId });
    this.store.audit(now, job.incident_id, "action_proposed", recovery ? "Restart covered by runbook authorization" : "Restart awaits approval", id);
    this.transition(job.incident_id, "WAITING_APPROVAL", null, now);
    this.schedule(job, "approval", recovery ? now : deadline);
    return action;
  }

  private actionById(id: string) {
    return this.store.get<Action>("SELECT * FROM action_attempts WHERE id=?", id);
  }

  private latestAction(incidentId: string) {
    return this.store.get<Action>("SELECT * FROM action_attempts WHERE incident_id=? ORDER BY rowid DESC LIMIT 1", incidentId);
  }

  private approvalState(action: Action, now: number): string {
    const row = this.store.get<{ action_binding: string; decision: string; expires_at: number }>(
      "SELECT * FROM approvals WHERE action_attempt_id=?", action.id);
    if (!row || row.action_binding !== approvalBinding(action)) return "stale";
    if (row.expires_at <= now) return "expired";
    if (!recoveryApprovalValid(this.store, action)) return "revoked";
    return row.decision;
  }

  private checkApproval(job: Job) {
    this.owned(job, now => {
      const action = this.latestAction(job.incident_id)!;
      const approval = this.approvalState(action, now);
      if (approval !== "approved") {
        this.store.run("UPDATE approvals SET decision=? WHERE action_attempt_id=? AND decision='pending'", approval, action.id);
        this.failAction(job, action, now, "Approval " + approval);
        return;
      }
      this.transition(job.incident_id, "EXECUTING", null, now);
      this.schedule(job, "dispatch", now);
    });
  }

  private async serviceProbes(resource: string) {
    try {
      const target = (await this.readRemediationTargets?.())?.find(row => row.id === resource);
      return await serviceActionProbes(target, this.remediationBroker, this.clock);
    } catch { return null; }
  }

  private async dispatchProbes(action: Action) {
    if (action.contract === restartContract) return this.serviceProbes(action.resource_id);
    try { return await this.fixture.verify(); } catch { return null; }
  }

  private serviceRestartEvidence(incident: string, probes: ServiceActionProbes, now: number) {
    const evidence = restartEvidence(this.store, incident, probes.diagnosticFingerprint, now, evidenceLifetime);
    const container = evidence.find(row => row.source === "container_state");
    const signal = container && serviceObservation(container.id, "container_state", JSON.parse(container.result))?.signal;
    return signal === (probes.container?.state === "exited" ? "stopped" : probes.container?.state) ? evidence : [];
  }

  private dispatchPolicy(action: Action, now: number, probes: Verification | ServiceActionProbes | null) {
    const service = action.contract === restartContract;
    const serviceProbes = probes && "container" in probes ? probes : null;
    const fixtureProbes = probes && "database" in probes ? probes : null;
    const args = service ? readRestartArguments(this.store, action) : undefined;
    const validContract = action.dispatch_status === "awaiting_approval" && action.contract_version === contract.version &&
      (service ? Boolean(args && serviceProbes && args.fingerprint === serviceProbes.fingerprint) :
        action.contract === contract.name && action.resource_id === contract.target && action.arguments_digest === digest);
    const enabled = this.store.get<{ value: string }>("SELECT value FROM settings WHERE key='mutations_enabled'")?.value === "true";
    const { count: restarts } = this.store.get<{ count: number }>(
      "SELECT count(*) AS count FROM action_attempts WHERE resource_id=? AND dispatched_at>?", action.resource_id, now - 3_600_000)!;
    const evidence = service ? (serviceProbes ? this.serviceRestartEvidence(action.incident_id, serviceProbes, now) : []) : this.store.all<{ id: string; title: string; source: string; observed_at: number; result: string }>(`
      SELECT DISTINCT e.id,e.title,e.source,e.observed_at,e.result FROM evidence e JOIN hypothesis_evidence he ON he.evidence_id=e.id
      JOIN hypotheses h ON h.id=he.hypothesis_id WHERE h.incident_id=? AND h.claim='dependency_down'
      AND h.status='supported' ORDER BY e.observed_at,e.id`, action.incident_id);
    const recovery = service && actionRecovery(this.store, action.id) && matchedRecovery(this.store, action.incident_id);
    return {
      service, validContract, enabled, restarts, evidence, approval: this.approvalState(action, now),
      recoveryBlockers: recovery ? recoveryLimits(this.store, recovery, now).blockers : [],
      evidenceFresh: service ? evidence.length > 0 : evidence.some(row => row.source === "database" && row.observed_at >= now - evidenceLifetime),
      failedProbes: service ? currentFailure(serviceProbes, args) : fixtureProbes?.database === false && fixtureProbes.service === false && fixtureProbes.originalProbe === false,
      probesAvailable: probes !== null
    };
  }

  private dispatchBlockers(policy: ReturnType<Runtime["dispatchPolicy"]>) {
    const blockers = [];
    if (!policy.validContract) blockers.push("Action is no longer available for this contract");
    if (!policy.enabled) blockers.push(policy.service ? "Recovery actions are disabled" : "Fixture actions are disabled");
    if (policy.approval !== "approved") blockers.push("Approval is " + policy.approval);
    if (!policy.evidenceFresh) blockers.push(policy.service ? "Fresh supported container outage evidence is unavailable" : "Fresh database outage evidence is unavailable");
    if (!policy.failedProbes) blockers.push(policy.probesAvailable ?
      (policy.service ? "Current container identity and probes do not confirm the planned outage" : "Current probes do not confirm the database outage") : "Current probes are unavailable");
    if (policy.restarts >= hourlyRestartLimit) blockers.push("Hourly restart limit reached");
    blockers.push(...policy.recoveryBlockers);
    return blockers;
  }

  private async dispatch(job: Job) {
    const action = this.latestAction(job.incident_id)!;
    if (action.dispatch_status === "dispatching") {
      const received = await this.receipt(action);
      this.owned(job, now => {
        if (received) this.beginVerification(job, action, now, true);
        else this.failAction(job, action, now, "Uncertain dispatch. Resource lock retained for operator review", true);
      });
      return;
    }

    const precondition = await this.dispatchProbes(action);
    const recorded = this.owned(job, now => {
      const current = this.actionById(action.id)!;
      const blockers = this.dispatchBlockers(this.dispatchPolicy(current, now, precondition));
      if (blockers.length) {
        if (actionRecovery(this.store, current.id)) {
          this.store.audit(now, job.incident_id, "runbook_recovery_skipped", "Autonomous dispatch was blocked", current.id, { blockers });
        }
        this.failAction(job, current, now, "Dispatch blocked by policy, approval, budget, or current telemetry");
        return false;
      }
      const lock = this.store.run("INSERT OR IGNORE INTO resource_locks VALUES (?, ?, ?, ?, 'held')", randomUUID(), current.resource_id, current.id, now);
      if (lock.changes !== 1) {
        this.failAction(job, current, now, "Resource already locked");
        return false;
      }
      this.store.run(`UPDATE action_attempts SET dispatch_status='dispatching', dispatched_at=?, updated_at=? WHERE id=?`,
        now, now, current.id);
      this.store.audit(now, job.incident_id, "dispatch_intent", "Committed intent before calling the recovery broker", current.id);
      return true;
    });
    if (!recorded) return;

    let received: boolean | undefined;
    try {
      if (action.contract === restartContract) {
        const args = readRestartArguments(this.store, action);
        if (!args || !this.remediationBroker) throw new Error("Restart contract unavailable");
        received = await this.remediationBroker.restart(action.idempotency_key, args);
      } else received = await this.fixture.restartDatabase(action.idempotency_key);
    } catch {
      if (await this.receipt(action)) received = true;
    }
    this.owned(job, now => {
      if (received) this.beginVerification(job, this.actionById(action.id)!, now, false);
      else if (received === false) this.failAction(job, action, now, action.contract === restartContract ? "Container broker refused the restart because the target or configuration changed" : "Fixture broker refused the restart because the dependency was already available");
      else this.failAction(job, action, now, "Uncertain dispatch. Resource lock retained for operator review", true);
    });
  }

  private async receipt(action: Action): Promise<boolean> {
    try {
      if (action.contract === restartContract) {
        const args = readRestartArguments(this.store, action);
        return Boolean(args && await this.remediationBroker?.receipt(action.idempotency_key, args));
      }
      return await this.fixture.restartReceipt(action.idempotency_key);
    } catch { return false; }
  }

  private beginVerification(job: Job, action: Action, now: number, recovered: boolean) {
    this.store.run("UPDATE action_attempts SET dispatch_status='verifying', result=?, updated_at=? WHERE id=?",
      recovered ? "Broker receipt recovered after interruption" : action.contract === restartContract ? "Container broker accepted restart" : "Fixture broker accepted restart", now, action.id);
    this.store.audit(now, job.incident_id, recovered ? "dispatch_reconciled" : "dispatch_recorded", "Restart receipt recorded", action.id);
    this.transition(job.incident_id, "VERIFYING", null, now);
    this.store.run(`INSERT INTO wait_conditions (id, incident_id, action_attempt_id, job_id, type, status, deadline, resume_target, required_ms)
      VALUES (?, ?, ?, ?, 'health', 'waiting', ?, 'verify', ?)`, randomUUID(), job.incident_id, action.id, job.id,
      (action.dispatched_at ?? now) + this.timeoutMs, this.sustainedMs);
    this.schedule(job, "verify", now);
  }

  private async verify(job: Job) {
    const action = this.latestAction(job.incident_id)!;
    const sample = await this.dispatchProbes(action);
    this.owned(job, now => {
      const wait = this.store.get<Wait>("SELECT * FROM wait_conditions WHERE action_attempt_id=? AND status='waiting'", action.id)!;
      const healthy = action.contract === restartContract ?
        recoveredService(sample && "container" in sample ? sample : null, readRestartArguments(this.store, action)) :
        sample && "database" in sample && sample.database === true && sample.service === true && sample.originalProbe === true;
      const continuous = wait.last_good_at !== null && now - wait.last_good_at <= this.sampleMs * 2;
      const firstGood = healthy ? continuous ? wait.first_good_at ?? now : now : null;
      this.store.audit(now, job.incident_id, "verification_sample", healthy ? "Independent probes passed" : "Independent probes failed or were unavailable", action.id, sample ?? null);
      if (now > wait.deadline || (now === wait.deadline && (firstGood === null || now - firstGood < wait.required_ms))) {
        this.failAction(job, action, now, "Recovery did not hold before the verification deadline");
      } else if (firstGood !== null && now - firstGood >= wait.required_ms) {
        this.finalizeAction(action, "verified", "Independent probes confirmed sustained recovery", now);
        this.finish(job, now, "RESOLVED", "Independent probes confirmed sustained recovery");
        if (action.contract === restartContract) discoverRunbook(this.store, job.incident_id, now);
      } else {
        this.store.run("UPDATE wait_conditions SET first_good_at=?, last_good_at=? WHERE id=?", firstGood, healthy ? now : null, wait.id);
        this.schedule(job, "verify", Math.min(now + this.sampleMs, wait.deadline));
      }
    });
  }

  private failAction(job: Job, action: Action, now: number, outcome: string, ambiguous = false) {
    this.finalizeAction(action, ambiguous ? "ambiguous" : "failed", outcome, now);
    this.finish(job, now, "ESCALATED", outcome);
  }

  private finalizeAction(action: Action, status: string, result: string, now: number) {
    this.store.run("UPDATE action_attempts SET dispatch_status=?, result=?, updated_at=? WHERE id=?", status, result, now, action.id);
    this.store.run("UPDATE wait_conditions SET status=? WHERE action_attempt_id=? AND status='waiting'",
      status === "verified" ? "satisfied" : status, action.id);
    if (status === "cancelled") {
      this.store.run("UPDATE approvals SET decision='cancelled' WHERE action_attempt_id=? AND decision='pending'", action.id);
    }
    if (status === "ambiguous") {
      this.store.run("UPDATE resource_locks SET status='quarantined' WHERE action_attempt_id=?", action.id);
    } else {
      this.store.run("DELETE FROM resource_locks WHERE action_attempt_id=?", action.id);
    }
    this.store.audit(now, action.incident_id, "action_" + status, result, action.id);
  }
}
