# Operator handoff after a failed restart

The drill ran on the homelab Docker host with a disposable HTTP service, a private ntfy instance, the Docker restart broker and a separate SQLite database. The test advanced the worker and monitor clock between samples. Docker restarts, HTTP checks and ntfy delivery used real services.

- A manually approved restart restored the service. A second independent outage recovered after the fault was removed, producing a validated diagnostic runbook.
- The operator approved the runbook and authorized recovery with the verified restart as proof. During the third outage, a fault flag on a read-only mount kept the service unhealthy through the automatic restart. All 121 verification samples failed and the incident escalated.
- The next incident matched the runbook. The worker recorded the failed restart, cooldown and exhausted hourly budget as blockers. It queued one notification and created no restart action.
- The worker restarted before sending the queued notification and again after delivery. The ntfy topic contained exactly one message. Its link selected the recurring incident ID. The dashboard summary linked the previous action and incident, showed zero passing samples out of 121 and reported HTTP 503 on both routes.
- Removing the fault restored both routes. Three healthy checks closed the recurring incident. The broker recorded two receipts across the four incidents. The drill revoked its grant, disabled mutations and removed the disposable services.

The automated tests cover duplicate claims, uncertain delivery, cancellation after resolution and recovery after a worker replacement.

```sh
node --test tests/handoff.test.ts tests/runbook-recovery.test.ts tests/dashboard.test.ts
```
