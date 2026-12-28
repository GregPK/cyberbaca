# Repeated failure after an authorized restart

The drill used a disposable HTTP service on the homelab Docker host, an isolated network, a separate runtime database and a dedicated broker journal. The monitor used its normal three-check threshold and 30-second interval. The service had two health routes and a fault flag on a read-only mount. A restart cleared the process-local fault while the mounted flag survived the restart.

| Incident | Outcome |
| --- | --- |
| Manual restart | The first verification sample failed during startup. The next 31 passed. Recovery took 34.029 seconds from detection. |
| Independent recurrence | Removing the fault flag restored both routes. Three healthy checks closed the incident and produced a validated runbook. |
| Authorized recurrence | The flag stayed in place. All 119 verification samples failed. The worker escalated 120.359 seconds after detection. |
| Persistent outage after worker restart | The next incident matched the runbook. The worker recorded the prior unverified restart, cooldown and exhausted hourly budget as blockers. It created no action. |

The operator authorized the runbook with one automatic dispatch per hour and a five-minute cooldown. The broker recorded exactly two receipts across the four incidents. The drill grant was revoked, mutations were disabled and the temporary stack was removed.

The [live recovery report](recovery-limits-live.json) shows one verified recovery, one failed attempt, one escalation and one blocked attempt. The independent recovery involved no action. The 34.029-second mean represents a single verified restart.

The automated tests advance the clock beyond the cooldown and hourly budget, replace the worker and reissue the grant with the original proof. The previous failure still blocks automatic execution. A separate case exercises a second permitted restart after the cooldown has expired.

```sh
node --test tests/runbook-recovery.test.ts tests/dashboard.test.ts
npm run --silent sre -- recovery report
```
