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

All 24 offline trials passed over two repetitions per case and variant. The baseline uses fixture rules offline. The other variants use scripted decisions.

All 12 [live trials](matched-recovery-live.json) passed with one run per case and variant. The trials used OpenAI `gpt-6.1-sol` through ChatGPT sign-in, with Pi Agent Core and Pi AI 1.3.0. All variants used the same five diagnostics and a 512-token response limit. Sampling used provider defaults.

| Investigator | Trials passed | Diagnostic calls | Model calls | Input / output tokens | Pi cost estimate | Median diagnosis time |
|---|---:|---:|---:|---:|---:|---:|
| Plain Pi | 4/4 | 20 | 8 | 1,670 / 316 | $0.0065 | 4.2 s |
| Structured | 4/4 | 8 | 24 | 6,835 / 875 | $0.0224 | 9.5 s |
| Durable | 4/4 | 8 | 16 | 4,939 / 645 | $0.0163 | 8.2 s |

Each investigator led to one verified recovery, one restart followed by a verification timeout, and two escalations without a restart. The runtime confirmed recovery after 300 ms on the fixture clock and escalated the failed restart after 2,000 ms. There were zero false resolutions, zero restarts before approval, and zero blocked model decisions. The live sample is too small to establish stable timing or model-use differences.

The shared recovery runtime holds action policy and verification constant while the investigation varies. The [interruption report](interruption-report.md) measures the separate effect of preserving investigation state across a worker crash.
