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

## Operator response

The repeated failure test now acknowledges the blocked incident, replaces the worker and reopens the SQLite database. It rejects a competing operator, records a change and its reason once across duplicate submissions, and confirms that the incident remains open through the first two healthy checks. The third resolves it. The dashboard summary retains ownership, the note and the three HTTP 200 observations.

A separate CLI trial used a loopback HTTP service and controlled monitor timestamps. It seeded the blocked decision on an investigated incident, acknowledged it, restarted the worker and recorded a fix. The exported snapshot showed the same sequence of two investigating states followed by resolution. The dashboard linked the three recovery samples.

## Routine incident trial

The deployed worker image ran a disposable HTTP service on the homelab host with its own SQLite database. The test used the normal 30-second monitoring interval. Three HTTP 503 responses opened the incident. After acknowledgement, a replacement worker opened the database and the operator recorded the change and reason. The first two HTTP 200 responses left the incident under investigation. The third closed it.

The dashboard summary preserved the acknowledgement, the reason and the three healthy readings. The trial recorded zero actions and no blocked recovery decision. The production dashboard retained its 14 incidents. The disk pressure test also exercises acknowledgement before investigation and preserves the recovery reading.

## Recurring fix review

A loopback service returned HTTP 503 on its monitored route while the direct endpoint continued to return HTTP 200. The trial used three independent outages with controlled monitor timestamps and the actual operator CLI. Each incident resolved after three healthy samples. The operator confirmed one recorded change after each resolution.

| Incident | Confirmed change | Earlier incidents visible | Fix suggestions |
| --- | --- | ---: | ---: |
| First | Restore the original route | 0 | 0 |
| Second | Clear the proxy cache | 1 | 0 |
| Third | Restore the original route | 2 | 1 |

The dashboard retained both earlier histories, including each note and its recovery evidence. The review suggestion linked the first and third confirmations. The second incident remained available for comparison. The trial recorded zero actions. The test also checks that a different operator, a change from another incident and a confirmation before resolution are rejected.

```sh
node --test tests/runbooks.test.ts
npm run --silent sre -- runbook suggestions
```

## Manual fix review

The browser trial used a disposable HTTP service, a temporary SQLite database and a controlled monitor clock. The monitored route returned HTTP 503 when it pointed to a broken target. The direct endpoint returned HTTP 200.

The operator corrected the proxy target on two separate incidents, recorded the change and confirmed it after recovery. The review showed both notes and all six successful HTTP checks. The operator accepted the change as a manual step, with a reason. The runbook retained its validated diagnostic status and had no recovery authorization.

On the third outage the operator read the step from the incident and pointed the proxy to the direct endpoint. The first two successful samples left the incident under investigation. The third resolved it. The journal recorded zero action attempts.

A separate browser trial dismissed the suggestion. The next incident showed no manual step or pending suggestion. The automated test also checks that a different fix stays visible for comparison and that a second reviewer cannot overwrite a recorded decision.
