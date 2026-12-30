# Cyberbaca

[![CI](https://github.com/GregPK/cyberbaca/actions/workflows/ci.yml/badge.svg)](https://github.com/GregPK/cyberbaca/actions/workflows/ci.yml)

Cyberbaca is a TypeScript harness for incident response. It turns a failed health check or an incoming alert into an investigation with a durable record of what the worker observed, what it concluded, and what happened next. A replacement worker can resume an investigation from SQLite after a crash.

## Getting started

Explore a sample incident and follow its evidence, actions, and recovery checks in the hosted dashboard. [Visitor guide](https://gregpk.github.io/cyberbaca/) · [Sample dashboard](https://gregpk.github.io/cyberbaca/dashboard/)

To try the workflow yourself, use Node.js 24 or newer and follow the demo to inject a database outage and resume verification after stopping the worker. [Runnable demo](DEMO.md)

[![Sample incident dashboard showing a database outage awaiting approval](docs/images/dashboard.png)](https://gregpk.github.io/cyberbaca/dashboard/)

## What it does

- **Investigates with evidence.** The worker collects typed observations from HTTP probes, container state, log summaries, resource metrics, and network checks. Built-in rules or Pi can guide an investigation. The runtime validates conclusions against the evidence it recorded.
- **Relates incidents across services.** If two services share a declared dependency and its checks also fail, their incident views link to the dependency incident. Each service still has to pass its own recovery checks.
- **Reuses validated investigations.** The monitor discovers runbook candidates from independently diagnosed recurring incidents. After operator approval, a recurring failure can be diagnosed with the same checks and fewer model calls. Operators can separately authorize a proven restart for the same failure pattern.
- **Gates actions and verifies recovery.** Operators can propose a restart for a configured container. The runtime binds approval to the container identity and configuration, reconciles uncertain dispatches, and checks recovery with independent probes.
- **Learns from operator fixes.** The Vue dashboard shows related incidents and recovery evidence. Operators can record and confirm fixes in the optional operator dashboard. Two independent incidents with the same confirmed change can produce a runbook suggestion for review. [Operator workflow](USAGE.md#review-recurring-fixes)

The homelab pilot runs on Docker Compose with HTTP monitoring and Alertmanager intake. Container restarts are available through an opt-in Docker broker. [Deployment and action configuration](USAGE.md#enable-approved-container-recovery)

## Why a custom harness

- **Pick up where it left off.** When a worker crashes, the next one has the evidence and knows what to do next.
- **Give smaller models a focused job.** The model chooses from a handful of checks and possible causes. The harness handles state and policy.
- **Keep the operator in control.** The agent can suggest a restart. The harness checks that the operator approved that specific action.
- **Check what already happened.** After a crash, the next worker checks whether the restart went through before trying again.
- **Check that the app recovered.** A database restart can succeed while the app stays broken. The incident closes when the health checks pass.

## Architecture

Pi supplies the model interface. Cyberbaca owns scheduling, SQLite state, policy enforcement, and verification. The design includes optional input adapters and a Hermes interface. The deployed pilot uses HTTP and Alertmanager, with the CLI and dashboard for inspection. [Technical specification](HOMELAB_SRE_SPEC.md#4-architecture)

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

## Incident lifecycle

An incident can wait for evidence, approval, or recovery. The scheduler records what should resume when the worker wakes up or restarts. The design below includes paths for continuing an investigation, verifying recovery, and escalating uncertain outcomes. [Lifecycle specification](HOMELAB_SRE_SPEC.md#5-incident-lifecycle)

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

## What the tests showed

- **Recovery survived a worker crash.** The replacement worker resumed verification from SQLite and closed the incident after sustained healthy probes. The fixture recorded exactly one restart. [Recovery drills](evaluation/dockge-recovery.md)
- **The durable worker reused its evidence.** After a forced restart, it retained the first observation on all five fixture faults and repeated zero diagnostics in the live rerun. [Interruption comparison](evaluation/interruption-report.md)
- **The matched experiment measured a tradeoff.** All 12 live recovery trials passed with zero false resolutions under the same action policy. Across four cases per variant, plain Pi made fewer model calls, and the durable harness made fewer diagnostic calls. [Matched recovery evaluation](evaluation/matched-recovery.md)

## Explore the project

- [Rendered specification](HOMELAB_SRE_SPEC.html)
- [Deployment, configuration, and evaluation commands](USAGE.md)
