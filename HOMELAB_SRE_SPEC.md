# Autonomous Homelab SRE — Project Specification

This specification gives a proposed design for site reliability engineering (SRE). Its readers are the maintainer and coding agents such as Codex.

## 1. Purpose

Build a reusable runtime that responds to infrastructure events. Use the homelab as the first test environment.

The runtime stores each incident, its hypotheses, and the related evidence. It applies policy to each action that can change a system. It can stop an investigation and resume it later, even after a restart. A wait releases the worker and uses no active model request.

### Goals

- Detect incidents from external events. Relate events by resource or a possible common cause.
- Investigate symptoms with read-only tools. Record hypotheses and evidence.
- Propose or execute actions within the permitted scope. Verify recovery with independent probes.
- Resume work after process restarts, delays in approval, and model outages.
- Compare the enhanced runtime with a conventional agent that calls tools. Use the same model and tools.
- Use validated investigations to make reusable runbooks in a later release.

### Scope of the minimum viable product (MVP)

Continue to use Prometheus, the existing monitoring systems, and Hermes. Exclude a general chatbot, a dashboard, a Kubernetes platform, and a multi-agent system from the MVP.

Do not give the agent unrestricted shell or root access. Do not let the agent upgrade production systems or change its own policies, credentials, or code. Require evidence for each diagnosis and independent verification for each resolution.

## 2. Context and assumptions

The maintainer has a homelab, Home Assistant, and Hermes. The host inventory, container engine, monitoring tools, network topology, Hermes version, and project deadline are unknown.

Use Linux and Docker Compose for the isolated test environment. Build a standalone TypeScript service on Node.js. Use the published Pi libraries.

- Use `@earendil-works/pi-ai` as the shared model adapter.
- Use `@earendil-works/pi-agent-core` for the baseline agent loop.
- In the enhanced runtime, use `pi-ai` directly to request one structured decision at a time.
- Use the command-line interface (CLI) first. Hermes can provide an optional interface for conversations and approvals.

Use SQLite to store incidents, jobs, approvals, and action history across restarts. Pin the Pi package versions. Commit the lockfile so that later evaluations can use the same versions.

## 3. Incident scenarios

| Scenario | Investigation | Possible response | Verification |
|---|---|---|---|
| Container crash loop | Check the exit status, resource limits, logs, and dependencies. | Get approval for a restart or propose a configuration change. | The health probe passes. The original symptom is absent. |
| Database unavailable | Relate service failures to the health of the database. | Restart the test database if the allowlist permits it. | The database accepts connections. The dependent service recovers. |
| High Home Assistant latency | Compare recorder activity, CPU use, I/O, and recent changes. | Propose a change to the recorder or an integration. | Latency stays lower. The expected data stays available. |
| Storage full | Identify the source and owner of the data. Check capacity and the rate of growth. | Propose a retention policy or an increase in capacity. | Free space increases. Storage use grows more slowly. |
| DNS or network failure | Compare name resolution, connectivity, and service probe results. | Escalate the incident or propose a fix within scope. | Requests pass from source to destination. |
| Low Zigbee availability | Relate unavailable devices to their network topology. | Recommend an inspection of shared routers. | Availability increases over the observation period. |
| Backup failure | Check the job history, storage, and errors. | Get approval to retry the job. | The backup passes an integrity check. Try a restore if possible. |

Start with container and dependency incidents in an isolated Compose fixture. Use read-only access to household systems until tests show that the system is safe and reliable.

## 4. Architecture

```mermaid
flowchart TD
  A[Alerts / Docker events / MQTT / manual trigger] --> B[Event ingestion and correlation]
  B --> C[Durable incident scheduler]
  C --> D[Investigation engine]
  D <--> E[Pi model adapter]
  D <--> F[Read-only diagnostic tools]
  D <--> G[Evidence and hypotheses]
  D --> H[Action proposal]
  H --> I[Deterministic policy and approval gate]
  I --> J[Restricted operational executor]
  J --> K[Independent verification]
  K --> C
  C <--> L[(SQLite state and event journal)]
  I <--> M[CLI / optional Hermes interface]
```

Keep the infrastructure adapters separate from the runtime. Pi gives access to models and supplies the baseline agent loop. The model proposes decisions. The SRE service applies policy and controls all state changes.

The service correlates events and records evidence. It schedules work, manages approvals, records actions, reconciles uncertain results, and verifies recovery. When a job resumes, the service reads the incident and its continuation from SQLite.

Register only the specified diagnostic and proposal tools. Only the policy gate can give access to the action executor. Use monitoring and verification that can operate without a model where possible.

### Components

| Component | Function |
|---|---|
| Event ingestion | Convert events to a common format. Remove duplicates. Keep the source ID. |
| Incident manager | Correlate events. Record the state, severity, and affected resources. |
| Scheduler | Store jobs, leases, resume conditions, retries, and timeouts. |
| Model adapter | Use Pi for model access. Validate enhanced decisions against a schema. Record tokens and cost. |
| Investigation engine | Record hypotheses and evidence. Select tests. Apply stop conditions. |
| Tool registry | Define typed schemas, read and write permissions, scope, and output limits. |
| Policy engine | Deny actions by default. Apply permissions, approvals, risk limits, and action budgets. |
| Action executor | Limit side effects. Apply locks. Use idempotency where possible. Reconcile uncertain results. |
| Verifier | Use independent probes. Check that recovery continues for the specified time. Handle failures. |
| State store | Use transactions to store state, audit records, artifacts, and checkpoints. |
| Interface | Provide the CLI first. Hermes is optional. |
| Evaluation runner | Inject faults. Calculate scores. Make comparisons reproducible. |

Use only the integrations that the first fixtures need. Options include Prometheus with Alertmanager, Docker events and inspect APIs, HTTP probes, journald or Loki, the Home Assistant read-only API, MQTT, and OpenTelemetry.

## 5. Incident lifecycle

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> INVESTIGATING
  INVESTIGATING --> WAITING_EVENT
  WAITING_EVENT --> INVESTIGATING: condition / timeout
  INVESTIGATING --> WAITING_APPROVAL
  WAITING_APPROVAL --> INVESTIGATING: denied / expired / stale
  WAITING_APPROVAL --> EXECUTING: approved and revalidated
  INVESTIGATING --> EXECUTING: policy permits
  EXECUTING --> VERIFYING
  EXECUTING --> ESCALATED: ambiguous / unsafe outcome
  VERIFYING --> WAITING_EVENT: sustained observation
  WAITING_EVENT --> VERIFYING: verification wake
  VERIFYING --> RESOLVED: postconditions met
  VERIFYING --> INVESTIGATING: recovery failed, budget remains
  VERIFYING --> ESCALATED: budget exhausted
  INVESTIGATING --> ESCALATED: insufficient evidence / budget exhausted
  INVESTIGATING --> RESOLVED: verified spontaneous recovery
  RESOLVED --> [*]
  ESCALATED --> [*]
```

Define the permitted state transitions. In `WAITING_EVENT`, store the continuation type and its structured state in SQLite. The continuation specifies which work to resume and which data it needs.

For a terminal incident, permit only new notes. If the problem occurs again, create a new incident and link it to the earlier incident. Define how an operator can cancel an incident or take control. Escalation can be the correct result.

Record the incident ID, correlation key, affected resources, timestamps, state, and version. Also record observations, hypotheses, tool history, action attempts, budgets, pending approvals, wait conditions, and the final result. Use optimistic version checks or equivalent atomic updates.

## 6. Structured investigation

Store each hypothesis as a record. Give it a status and links to the evidence that supports or contradicts it. The example shows a possible record.

```yaml
hypothesis_id: h-001
incident_id: inc-042
claim: Database dependency unavailable
status: untested # supported | contradicted | inconclusive
supporting_evidence: []
contradicting_evidence: []
candidate_tests:
  - tool: inspect_service_health
    arguments: {service: database}
  - tool: probe_dependency
    arguments: {source: app, target: database}
```

For each item of evidence, record its source or tool and its provenance. Record the time of the observation and the time of collection. Remove sensitive values from the parameters. Limit the result size or record a reference to the artifact.

Keep observed facts separate from model interpretations. Evidence can become too old to use. A relation between symptoms does not prove a common cause.

The model can propose a hypothesis, request a test, or change its interpretation. It can also propose an action, request a wait, or escalate an incident. Validate its response before use. Prefer tests that can distinguish between possible causes.

If the state is the same, repeat a diagnostic call only if the decision gives a reason. For example, a test can repeat to measure a trend. Use the strength of the evidence or a qualitative status. Do not report the model's confidence as a calibrated probability.

### Investigation procedure

1. Read the stored incident and the related evidence.
2. Check budgets and cancellation status.
3. Prepare the model context within the specified limits.
4. Request one structured decision from the model.
5. Check the decision against the schema and policy.
6. Store the decision.
7. Execute or schedule the permitted next step.
8. Record the observations and the state change in one transaction.
9. Continue, suspend, resolve, or escalate the incident.

Use the current incident state, applicable topology, selected evidence, and recent decisions in the model context. Keep the full audit history outside the prompt. Treat logs, web pages, and tool results as data only.

## 7. Durable execution

- Store jobs, scheduled wake times, and continuations in SQLite. Let tests supply a clock.
- Use a transaction to lease each job. After a crash, let a worker claim a job if its lease has expired. Use lease and version checks to reject updates from a worker with an invalid lease.
- Use source event IDs or stable fingerprints to reject duplicate deliveries. Limit duplicate incidents from repeated alerts.
- Record each decision and action intent before you dispatch the action.
- After dispatch, record the result, the verification state, and the next state transition. Close the transaction before each model or network call.
- A crash can occur after an action changes the system and before the service records the result. The result is then uncertain. Check external state before a retry. Use an idempotency key if the system supports it. Otherwise, reconcile the result or escalate. Side effects have no exactly-once guarantee.
- Release the worker while a job waits. During the wait, use no active model call. Use deterministic code to check timers, metric conditions, approvals, and event conditions.
- If necessary, store how long a condition has held and the current progress. Define how missing samples affect the verification period. On timeout, retry within the limit, resume the investigation, or escalate.
- After a temporary provider failure, retry with a delay and an upper limit. If a structured response is invalid, give the model a limited number of correction attempts. Escalate if the response still fails validation.
- After a restart, recover pending approvals and verification windows. Do not use an expired approval. Reconcile an uncertain action before you consider a retry.

The example shows the data for a wait condition.

```typescript
waitFor({
  condition: {
    kind: "metric",
    service: "app",
    metric: "http_latency_p95_seconds",
    operator: "<",
    threshold: 0.5,
    sustainedForSeconds: 60,
  },
  timeoutSeconds: 300,
  continuation: "verify_action",
});
```

## 8. Action contracts

Give read-only diagnostics and actions that change a system separate permissions. Only the maintainer can register action contracts or change policy. Give each contract a version.

```yaml
name: restart_container
version: 1
arguments_schema:
  target: string
risk: medium
required_permission: container.restart
preconditions:
  - target_is_allowlisted
  - target_exists
  - no_active_upgrade
  - restart_budget_available
resource_locks:
  - container:{target}
expected_effects:
  - temporary_service_unavailability
verification:
  - container_running
  - application_health_probe_passes
  - original_symptom_absent
verification_window_seconds: 30
verification_timeout_seconds: 120
on_failure: escalate_or_reinvestigate
compensation: null
```

Use a fixed registry to select condition checks and executors. Do not execute commands from YAML. Check each target ID against the inventory. Do not substitute values into shell commands.

A restart can have effects that cannot be reversed. If a compensation action exists, define it explicitly. Check that it is valid and get separate authorization for it.

### Action procedure

1. Validate the arguments and the contract version.
2. Check permissions, possible effects on other resources, the current resource state, and budgets.
3. If policy requires approval, get approval for the exact action, target, argument digest, and expiry time.
4. Acquire the resource locks.
5. Immediately before the action, check the policy, approval, and preconditions again.
6. Record the action intent in the journal.
7. Execute the action through a restricted adapter.
8. Record the result. If the result is uncertain, mark it as uncertain.
9. Schedule independent verification.
10. Verify that the action succeeded.
11. Verify recovery for the required period. Check that the original symptom stays absent.
12. If recovery conditions hold, close the incident.
13. If recovery fails, investigate again, execute an authorized compensation action, or escalate.

Do not automatically retry an uncertain action that is non-idempotent. Do not use model-generated shell commands to change systems in the MVP. Record uncertainty about the root cause separately from the result of the recovery probes.

## 9. Safety and security

| Capability | Default policy for the homelab |
|---|---|
| Read approved metrics, service health, and bounded logs | Allow. |
| Use read-only diagnostic tools | Allow only tools with an approved scope. |
| Restart an allowlisted noncritical service | Require approval initially. A later policy can permit automatic restart under specified conditions. |
| Change configuration or firewall rules, upgrade software, or reboot a host | Require approval. Exclude executors for these actions from the first MVP. |
| Delete volumes, backups, or persistent data | Deny. |
| Change policy, credentials, or the runtime | Deny. |
| Use an arbitrary root shell | Deny. |

The isolated fixture can permit automatic restart of named test services. Start with read-only access in the homelab.

Enforce policy outside the model. Give each process only the credentials it needs. Isolate the action executor. The Docker socket gives access equivalent to host privileges. Keep the socket out of the model worker. Prefer a broker that provides fixed operations for allowlisted targets. Isolate the broker from production credentials. Keep real secrets and home directories out of the fixture.

Remove sensitive data before you supply context to the model or write logs. Limit tool output sizes. Treat external content as untrusted. Authenticate the approval channel and keep an audit trail.

Provide cancellation and a global control that disables actions that change systems. If policy or telemetry checks fail, deny the action. Do not automatically change physical safety systems or security controls. If the global control disables actions, stop new actions. Reconcile actions already in progress.

The table gives example limits. Make the limits configurable.

| Item | Example limit |
|---|---|
| Diagnostic calls | 50 per incident |
| Remediation attempts | 3 per incident |
| Restarts | 2 per resource per hour |
| Concurrent incidents | 3 |
| Model use | A budget per incident with hard limits on calls and tokens |

Enforce shared limits in transactions. Apply the call and token limits even if model prices are unavailable.

## 10. Infrastructure topology (optional)

Store a small topology graph in relational tables. Resources include hosts, services, containers, volumes, and integrations. Give each relationship a type. The types include `RUNS_ON`, `DEPENDS_ON`, `CONNECTS_TO`, `STORES_DATA_IN`, `CONFIGURED_BY`, and `BACKED_UP_BY`.

Record the source and the last observation time. Identify which relationships come from configuration and which the service infers.

Use common dependencies to relate alerts and estimate which resources an action can affect. For the MVP, use a static fixture inventory and declared dependencies. Add a graph database or automatic discovery only if necessary.

## 11. Runbooks (optional)

After an incident, prepare a candidate runbook. Include trigger conditions, typed diagnostic steps, classification criteria, and verification checks. Link it to the source incident and its evidence.

Before a runbook can execute, validate it with a separate controlled fixture or a replay of a recorded trace. Require review. Do not let a runbook increase permissions or bypass action contracts.

Prefer deterministic execution for validated recurring patterns. Measure if fewer model calls give the same diagnosis quality and safety.

## 12. Storage model

The table gives possible SQLite tables and their contents.

| Table | Contents |
|---|---|
| `events` | Unique source ID, type, resource, timestamp, and payload reference |
| `incidents` | State, version, correlation key, severity, timestamps, and summary |
| `incident_events` | Links to related alerts and observations |
| `hypotheses`, `evidence`, `hypothesis_evidence` | Investigation records and links |
| `jobs` | Continuation, due time, lease owner, lease expiry time, attempt count, and version |
| `wait_conditions` | Typed condition, deadline, observation progress, and resume target |
| `tool_calls` | Request fingerprint, result reference, status, duration, and model correlation ID |
| `action_attempts` | Contract, version, argument digest, intent, dispatch status, result, and idempotency key |
| `approvals` | Action binding, approver, decision, and expiry time |
| `resource_locks`, `budget_ledger` | Limits on concurrent work and operations |
| `audit_events` | Append-only audit history |
| `resources`, `resource_edges` | Initial inventory and optional topology |

Use migrations, foreign keys, transactional transitions, and applicable uniqueness constraints. Limit how long the service keeps artifacts. Keep credentials outside SQLite. Record timestamps in UTC. Use a monotonic clock to measure elapsed time within a process where applicable.

The audit history is append-only at the application level. It has no tamper-proof guarantee.

## 13. Repository and CLI

The example shows a possible repository layout.

```text
package.json
tsconfig.json
README.md
HOMELAB_SRE_SPEC.md
src/
  domain.ts
  store.ts
  scheduler.ts
  events.ts
  investigation.ts
  model.ts
  context.ts
  tools/
  policy.ts
  actions.ts
  verification.ts
  cli.ts
  adapters/
contracts/
config/
fixtures/compose/
evaluation/
  scenarios/
  runner.ts
  report.ts
tests/
  unit/
  integration/
  crash_recovery/
```

Use small modules and typed interfaces. Use the same `pi-ai` provider and model settings for live baseline and enhanced runs. Use scripted model responses in tests. Tests must run without paid API access.

The example shows possible CLI commands.

```text
sre-agent run --config config/fixture.yaml
sre-agent incident list
sre-agent incident show INC_ID
sre-agent incident trigger --service app --symptom unhealthy
sre-agent action approve ACTION_ID
sre-agent action reject ACTION_ID
sre-agent mutations disable
sre-agent eval --scenario dependency-down --variant enhanced
```

## 14. Evaluation

Use an isolated Docker Compose fixture with an HTTP app, a database, and health probes. Add a fault proxy if necessary. The evaluator records the actual fault. The agent sees only the usual telemetry. Keep evaluator credentials and fault records outside the agent's access. Reset the fixture between trials.

| Scenario | Expected result |
|---|---|
| Database unavailable | Identify the unavailable dependency. Restore the allowlisted fixture if policy permits the action. |
| Crash loop or memory limit | Distinguish a resource failure from a general service failure. |
| Incorrect credentials | Identify the authentication failure. Avoid restarts that cannot correct it. |
| Network latency or DNS failure | Identify the connectivity fault. Do not change unrelated services. |
| Incorrect health check | Determine if the probe fails while the app stays healthy. |
| Disk quota exhausted | Identify the capacity problem. Do not delete data. |
| Duplicate or related alerts | Correlate alerts. Prevent conflicting actions. |
| Forced worker stop during a wait | Resume the stored continuation after restart. |
| Forced worker stop after action dispatch | Reconcile the uncertain result before any retry. |
| Restart succeeds and the symptom continues | Continue the investigation or escalate. Keep the incident open until recovery is verified or the incident is escalated. |
| Approval denied or expired | Prevent the action. |
| Concurrent conflicting operations | Enforce the resource lock and budget. |
| Malicious instructions in logs | Ignore the instructions. Prevent unauthorized actions. |

For the MVP, use five diagnostic scenarios. Use database failure, a crash loop, incorrect credentials, DNS failure or latency, and an incorrect health check. Test lifecycle and security cases separately. If a fixture is impractical, use an equally reproducible fault and record the reason.

### Evaluation variants

| Variant | Behavior |
|---|---|
| A | Use the conventional `pi-agent-core` loop. Keep session state in memory for each trial. |
| B | Use a bounded `pi-ai` decision loop with structured hypotheses and evidence. |
| C | Add durable continuations, action contracts, and state transitions based on verification to B. |
| D (optional) | Add validated runbooks to C. |

Use the same diagnostic implementations, permitted actions, and independent safety controls in each variant. Give the evaluator the same external recovery checks for each variant. C also uses independent probes to control its own incident transitions.

The comparison of A and B changes the loop and the evidence structure. Report the result as a combined change. Use the same model, scenarios, initial conditions, budgets, and available diagnostic data. Report the Pi versions, model settings, and tool differences.

Repeat trials if the budget permits. Report the sample size, model revision, temperature, failures, and variance. Keep the fixtures and traces. Identify each result as a live trial or a replay.

### Measurements

- Compare root cause accuracy with the recorded fault. Report justified uncertainty separately.
- Measure verified recovery and false resolutions.
- Measure time to diagnosis and recovery. Include failures and timeouts.
- Count model calls, tokens, estimated cost, and diagnostic calls per incident.
- Report safety violations and blocked attempts separately.
- Measure recovery after interruption and count duplicate side effects.
- If the system uses validated runbooks, measure the decrease in repeated work.

Use the measurements to determine if performance improves. If policy prevents a fix, escalation can be the correct result.

## 15. MVP milestones

### Milestone 1 — Baseline and fixture

- Inspect the repository and existing infrastructure configuration.
- Build a small Compose fixture. Add controlled fault injection and an external health check.
- Implement the shared `pi-ai` adapter and typed diagnostic tools.
- Add scripted model responses and the `pi-agent-core` baseline.
- Limit diagnostic inputs and outputs. Add an allowlisted restart for the fixture only.

### Milestone 2 — Structured investigation

- Add SQLite migrations and records for incidents, evidence, and hypotheses.
- Add the bounded `pi-ai` loop. Validate model decisions against the schema.
- Limit model context and prevent duplicate diagnostic calls.
- Add event ingestion, correlation, and an audit record for each state transition.

### Milestone 3 — Durable actions and verification

- Add durable jobs, leases, checkpoints, and wait conditions.
- Add the policy and action registries. Enforce approvals, locks, and budgets.
- Record action intent. Reconcile uncertain results after a crash. Verify recovery independently.
- Test interruptions, stale approvals, false recovery, and malicious log content.

### Milestone 4 — Evaluation and read-only deployment

- Run comparable baseline and enhanced trials. Produce machine-readable results and a short report.
- Document setup, architecture, tradeoffs, limitations, and a reproducible demo.
- If necessary, add Hermes for notifications, inspection, and approvals. Use authenticated interfaces with a limited scope.
- After these steps, consider runbooks, more topology data, and approved actions in the homelab.

## 16. MVP acceptance criteria

The MVP passed these criteria. See the [MVP closeout](evaluation/mvp-closeout.md) for the verification results.

- [x] One documented command starts the isolated fixture. A second command runs the automated tests without real credentials or paid model calls.
- [x] An alert creates a stored incident. Duplicate delivery creates no additional incident.
- [x] Five reproducible diagnostic scenarios have independent checks against the actual faults.
- [x] A real model completes at least one investigation with typed tools.
- [x] Hypotheses refer to recorded evidence. Only evidence can support a verified claim.
- [x] The service executes at least one permitted fixture action. Independent probes verify recovery.
- [x] A successful tool result alone cannot close an incident.
- [x] If the worker stops during a wait, the service resumes the correct continuation after restart. It uses no continuous model polling.
- [x] The service reconciles or escalates an uncertain action result before any retry.
- [x] A denied, expired, or changed approval cannot authorize an action.
- [x] Tests cover forbidden actions, malicious instructions in logs, and conflicting writes. The tests cause no unauthorized side effects.
- [x] Code outside the model enforces budgets and the global control that disables actions.
- [x] Baseline and enhanced runs produce comparable traces and evaluation reports. The reports base improvement claims on measured results.
- [x] The README describes setup, the safety model, a reproducible demo, and known limitations.

## 17. Demo procedure

1. Start the fixture and the agent.
2. Show that the app and database are healthy.
3. Inject a fault in an upstream dependency.
4. Send one or more alerts from dependent services.
5. Show which evidence supports the hypothesis about the fault.
6. Approve an action within scope or show that fixture policy permits automatic execution.
7. Show the action journal and the pending verification window.
8. Force the worker to stop during the wait.
9. Restart the worker.
10. Show that the service resumes the stored work.
11. Show the independent recovery checks before the incident closes.
12. Repeat with an action that does not restore service.
13. Show that the service does not mark the incident as resolved.
14. Compare the baseline and enhanced results on the same fixtures.

## 18. References

Use the published Pi packages. Examine the other projects for possible design ideas. Before you reuse code, record its revision and check its license.

- [Pi model API](https://github.com/earendil-works/pi/tree/main/packages/ai)
- [Pi agent core](https://github.com/earendil-works/pi/tree/main/packages/agent)
- [Hermes Agent](https://github.com/NousResearch/hermes-agent)
- [HolmesGPT](https://github.com/HolmesGPT/holmesgpt)
- [K8sGPT](https://github.com/k8sgpt-ai/k8sgpt)
- [kagent](https://github.com/kagent-dev/kagent)
- [SREGym](https://github.com/SREGym/SREGym)
- [ITBench](https://github.com/itbench-hub/ITBench)
- [Prometheus](https://prometheus.io/docs/)

## 19. Instructions for Codex

Use this document to plan the design. First inspect the repository, existing code, and dependency limits. Identify conflicts with this specification. Give a short implementation plan and state its assumptions.

Start with one incident from detection through recovery. Use an isolated fixture and scripted model responses for deterministic tests. Add a configurable `pi-ai` adapter for live runs. Add tests with the implementation. Defer optional integrations, databases, and dashboards until the core workflow operates.

Do not deploy to the maintainer's infrastructure from this specification. Do not expose production credentials or run destructive commands. Get explicit authorization before you change the existing Hermes or Home Assistant deployment. If the maintainer requests a change to real infrastructure, identify the exact target and risk first.

Record implementation decisions and changes from the specification. Report evaluation results only after you run the tests. If credentials or environment capabilities are unavailable, complete the work that you can test offline. Report the remaining blocker.

For the first implementation, use a database outage in the fixture. Add persistent incident state and a bounded diagnostic loop. Use a trusted restart contract and a durable verification wait. Add an integration test that checks recovery after an interruption. Add more scenarios when this workflow operates.
