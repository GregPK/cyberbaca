# Validated diagnostic runbooks

A runbook is created from a resolved service incident with a supported diagnosis and a recorded monitor configuration. The candidate records the source evidence, the resource, the classification, and an ordered set of typed read-only checks. It is validated by replaying the same plan on evidence from a different resolved incident. The operator must approve it before it can run.

On a recurrence, the worker executes the required checks and uses the existing conclusion validator. A matching runbook records the diagnosis and its evidence. A mismatch resumes ordinary investigation with the observations already collected. Independent monitoring still controls incident resolution.

## Reproduce the evaluation

```sh
npm run --silent sre -- eval-runbooks
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-runbooks --model pi
```

The [live trace](runbooks-live.json) uses OpenAI `gpt-6.1-sol`. Each stage opens a separate incident on an isolated HTTP fixture and waits for three successful monitored checks before resolution.

| Stage | Diagnosis | Investigator | Model calls | Diagnostic calls |
|---|---|---|---:|---:|
| Source incident | Direct endpoint healthy | Pi | 2 | 1 |
| Independent validation | Direct endpoint healthy | Pi | 2 | 1 |
| Recurrence | Direct endpoint healthy | Approved runbook | 0 | 1 |
| Changed symptom | Inconclusive | Pi after runbook mismatch | 1 | 1 |

All four stages passed with valid evidence and zero action attempts. The offline run showed the same call counts with scripted decisions. During a separate automated test, a replacement worker resumed the runbook from SQLite after its first diagnostic step. The test also rejected approval before validation, rejected reuse of the source incident for validation, and confirmed that disabling the runbook restored ordinary investigation.

## Dockge rollout and recurrence drill

The deployed SQLite database migrated from schema version 3 to 4 after a verified backup and a coordinated restart of the database writers. All 12 existing incidents remained available. The worker, monitor, dashboard, and alert receiver resumed operation, and the production runbook registry was empty.

The runbook lifecycle was then exercised on the deployed worker in a separate database derived from the earlier ntfy drill. Approval of the candidate before validation was rejected. A second incident was produced by monitoring an invalid read-only route, while the actual direct endpoint and shared reverse proxy remained healthy. Pi reached the same supported diagnosis using two model calls. The incident resolved after the drill monitor observed three healthy checks, and the candidate was validated and approved.

A third incident used the approved runbook and reached the same diagnosis with one direct HTTP check and zero model calls. Recovery still required three successful monitored HTTP checks before the incident resolved. The isolated database recorded zero action attempts. The production dashboard continued to show the original incident history and zero approved runbooks.

## Automatic discovery

The monitor now discovers a runbook when two independently investigated and resolved incidents have the same resource, configuration fingerprint, supported diagnosis and applicable dependency. It replays the typed plan against both incident histories and stores the result as validated for operator review. `runbook discover` applies the same checks to incidents recorded before discovery was enabled.

Automated tests cover differing diagnoses, recurring eligible diagnoses, historical discovery, deduplication, and disabled runbooks. A discovered runbook only becomes eligible for live use after an operator approves it. The expanded diagnostic checks can also serve as runbook steps.
