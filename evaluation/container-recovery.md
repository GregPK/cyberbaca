# Configured container recovery

## Homelab diagnostic rollout

The Dockge stack was upgraded from SQLite schema version 4 to version 5 after making an integrity-checked backup. All 12 incidents remained available. The monitor, worker, dashboard and Alertmanager receiver resumed operation. The collector published log counts and CPU and memory measurements for Homepage, ntfy and the shared reverse proxy. All three monitored endpoints were healthy.

The historical runbook scan discovered one validated ntfy runbook for the healthy-direct-upstream diagnosis. It awaits operator review. It applies to the earlier monitor configuration, and the new diagnostic configuration has a different fingerprint. Future matching incidents can produce a candidate scoped to that configuration.

## Controlled recovery

The operator can propose a restart after a supported container outage diagnosis. The action binds the current container ID, start time, resource and configuration fingerprint to the approval. The runtime checks the rejection, expiry, mutation switch, resource lock, fresh evidence, live probes and hourly restart budget before dispatch.

The optional Docker broker uses an independently read allowlist, a local Unix socket and a persistent SQLite receipt journal. It records dispatch intent before requesting the restart. A pending receipt is an uncertain outcome and prevents another request for the same container. After a successful receipt, the worker verifies the container start time and sustained direct and monitored HTTP health.

Run the automated scenarios with:

```sh
node --test tests/remediation.test.ts
npm test
```

The automated scenarios cover configuration validation, broker idempotency, changed identity, approval denial, successful recovery, unsuccessful recovery, interrupted dispatch, ambiguous dispatch and spontaneous recovery before approval. In the interrupted scenario, a replacement worker reconciled the saved receipt and verified recovery after exactly one restart.

Two local Docker smoke tests used disposable containers with unique names, matching Compose labels and no network access. The first tested the Docker API adapter, rejected mismatched labels and stale identity, and confirmed one actual restart with the same container ID and changed start time. The second exercised the broker in a container and the client as UID 1000 with a read-only mount of the shared socket volume. An identical request returned the existing receipt and the container start time remained unchanged. Both tests removed their temporary containers and data.

The homelab rollout exercised diagnostics and historical discovery. Recovery execution was exercised on disposable local containers.
