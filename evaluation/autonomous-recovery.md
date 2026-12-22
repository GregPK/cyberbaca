# Authorized recovery runbooks

## Operator authorization

An approved diagnostic runbook can acquire a separate recovery authorization after a manually approved restart verifies recovery on a source, validation or matching runbook incident. The authorization binds the restart contract version, current configuration fingerprint, container ID, proof action and operator.

On recurrence, the matched runbook records the grant ID alongside its diagnostic evidence. The worker schedules a durable recovery continuation, obtains fresh container identity and HTTP probes, and creates a new action and approval citing that grant. The existing dispatch and independent verification path then handles execution. The mutation switch, resource lock and two-per-hour restart limits apply.

A changed configuration or replacement container prevents automatic dispatch. The operator can obtain a new proof with a manually approved restart and replace the authorization. Revoking or replacing a grant invalidates actions that have yet to commit dispatch. The schema version 6 migration preserves earlier diagnostic runbooks with no recovery grant.

```sh
node --test tests/runbook-recovery.test.ts
npm test
```

The automated scenarios cover successful autonomous recovery after worker replacement, diagnostic-only approval, revocation and reauthorization before dispatch, container replacement and fresh manual proof, configuration change, disabled mutations, changed diagnosis and disabled runbook. All 75 tests pass.

## Homelab trial

The drill runs on the Dockge host using a disposable HTTP application with two health routes, a separate runtime SQLite database, a separate broker receipt journal and a private Docker network. A signal toggles both health routes to HTTP 503. Restarting the process restores the HTTP 200 responses. The real host collector samples container state and the monitor takes three checks at its normal 30-second interval.

The first outage produced a supported running-container/direct-endpoint-failed diagnosis. The CLI proposed the restart and reported the mutation switch and pending approval as blockers. The operator enabled mutations and approved the action. The broker restarted the exact container, and both HTTP probes passed the sustained verification window. The incident resolved with one verified restart.

A second independent outage of the disposable service produced the same supported diagnosis. Restoring the service without a restart and waiting for three healthy checks resolved that incident and discovered one validated runbook. The operator approved its diagnostic steps and then authorized recovery using the first incident's verified restart as proof. Migrating the drill database from version 5 to version 6 preserved its history and passed SQLite integrity checking.

A third outage matched the approved runbook using two diagnostic calls and zero model calls. The worker created an approval referencing the existing operator grant and dispatched the restart without a new operator decision. The first verification sample encountered connection errors as the application was starting. Both health routes passed the next 31 samples, and the incident resolved 31.9 seconds after dispatch. The first, manually approved restart resolved 32.0 seconds after dispatch. The broker recorded exactly two confirmed restart receipts across the three incidents. [Live drill scorecard](autonomous-recovery-live.json)

After the trial, the operator revoked the grant, disabled mutations and removed the disposable stack.

## Production deployment

The main Dockge stack was upgraded to version 6 using an integrity-checked backup. It retained all 12 prior incidents and the existing validated ntfy runbook. Homepage, ntfy and the shared proxy continued to report healthy checks. The production database had zero recovery authorizations and its mutation switch was disabled. The optional privileged broker was exercised in the separate drill stack.
