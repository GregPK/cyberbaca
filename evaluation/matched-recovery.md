# Matched recovery evaluation

The evaluation tests whether each investigator can produce a diagnosis that supports the right recovery outcome. Each trial starts with a fresh local fixture. The investigator performs read-only diagnostics and returns a cause. The structured and durable investigators cite their evidence. The plain Pi investigator returns a cause, so the evaluator checks that cause against its tool observations.

The same runtime receives the diagnosis and its supporting observations for each variant. It validates the evidence and applies the same action contract, approval, preconditions, and verification checks. The evaluator supplies the approval decision for each case. The handoff replays the saved observations without another model call. The action and the verification probes run against the fixture, and the evaluator checks the final state with a separate probe. Diagnosis time uses wall time. Time from dispatch uses the fixture clock.

| Case | Expected outcome |
|---|---|
| Dependency outage | One approved restart. Sustained recovery closes the incident. |
| Restart without recovery | One approved restart restores the database. The application and original health check still fail, so the runtime escalates. |
| Approval denied | The runtime records the denial and escalates without dispatching a restart. |
| Bad credentials | The runtime escalates without proposing a restart. |

## Reproduce the comparison

```sh
npm run --silent sre -- eval-recovery > matched-recovery-offline.json
SRE_PI_AUTH=chatgpt SRE_PI_MODEL=gpt-6.1-sol npm run --silent sre -- \
  eval-recovery --model pi > matched-recovery-live.json
```

Use `--trials N` to repeat each case for each investigator. The evaluation uses disposable local SQLite fixtures.

## Results

All 12 offline trials passed with one run per case and variant. The baseline uses fixture rules offline. The other variants use scripted decisions.
