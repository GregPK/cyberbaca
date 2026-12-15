# What the harness preserves after a worker crash

The durable worker kept the first observation in all five offline crash trials and used it in the final diagnosis. It finished with the same number of diagnostic and model decisions as its uninterrupted trials. Both in-memory variants repeated the first diagnostic in every offline crash trial.

## Reproduce the comparison

```sh
npm ci
npm run --silent sre -- eval --interruption both > interruption-offline.json
SRE_PI_AUTH=chatgpt SRE_PI_MODEL=gpt-6.1-sol npm run --silent sre -- \
  eval --model pi --interruption both > interruption-live.json
```

Each run pairs an uninterrupted trial with a crash trial for each variant and fault. The faults are an unavailable database, a crash loop, bad credentials, DNS failure, and a bad health check. Every trial starts on a fresh isolated fixture. The evaluator sends `SIGKILL` after the first successful diagnostic and before another tool or model call. The replacement process sees the same fixture. Only the durable variant reopens its investigation state.

Diagnosis accuracy comes from the fixture's recorded fault. Evidence support means the observations satisfy the same fixture rules. For structured and durable diagnoses the evaluator checks the cited observations. For plain Pi it checks the observations from the final session because that variant returns only a cause. The durable worker carries its model and diagnostic budgets across the restart. The in-memory sessions begin with fresh budgets, and the evaluator counts calls from both processes. Wall time includes process startup and the restart. Each cell has one trial per fault, so timings and accuracy are descriptive.

## Offline results

| Variant | Run | Correct with supporting evidence | Diagnostics | Repeated after restart | Decision calls |
|---|---|---:|---:|---:|---:|
| Rule-based reference | Normal | 5/5 | 16 | — | 0 |
| Rule-based reference | Crash | 5/5 | 21 | 5 | 0 |
| Structured | Normal | 5/5 | 16 | — | 26 |
| Structured | Crash | 5/5 | 21 | 5 | 31 |
| Durable | Normal | 5/5 | 16 | — | 26 |
| Durable | Crash | 5/5 | 16 | 0 | 26 |

These trials used offline rules and scripted decisions. All 30 completed without a fixture mutation.

## Live Pi results

The [live traces](interruption-live.json) use OpenAI's `gpt-6.1-sol` through ChatGPT sign-in, with Pi Agent Core and Pi AI 1.3.0. All variants used the same fixture diagnostics and a 512-token response limit. The evaluator left sampling at the provider defaults.

| Variant | Run | Correct with supporting evidence | Diagnostics | Repeated after restart | Model calls | Median wall time |
|---|---|---:|---:|---:|---:|---:|
| Plain Pi | Normal | 5/5 | 25 | — | 10 | 4.7 s |
| Plain Pi | Crash | 5/5 | 30 | 5 | 15 | 8.0 s |
| Structured | Normal | 5/5 | 13 | — | 26 | 11.7 s |
| Structured | Crash | 5/5 | 18 | 5 | 36 | 14.3 s |
| Durable | Normal | 5/5 | 13 | — | 28 | 17.0 s |
| Durable | Crash | 4/5 | 12 | 0 | 25 | 15.9 s |

The durable worker retained the first observation in all five interrupted trials and cited it in four supported diagnoses. The bad-credentials trial resumed with the recorded authentication failure. Pi twice asserted a credentials problem without checking that the database was reachable. The runtime rejected both proposals and escalated. The incomplete trial contributes to the lower crash-run call count, so that count on its own does not show a model efficiency gain. None of the 30 trials changed the fixture.

## Dockge shadow replay

Pi agreed with the deterministic investigator on all three service fixtures, including an inconclusive result when the container state was stale. Then it replayed one recorded Homepage incident from Dockge. Both investigators concluded that the container had stopped. Pi cited the stored container state and passed citation validation in one model call.

The shadow replay used an existing incident. It made no new probes, exposed only typed observations to the model, and wrote no records back to Dockge. Dockge continues to use its deterministic investigator. The credentials result establishes a case to re-test before enabling ongoing shadow runs.

## Follow-up with rejection feedback

The worker now records specific feedback when it rejects a hypothesis. If a required diagnostic has yet to run, the retry identifies that diagnostic. The same evidence requirement still controls which hypotheses the worker can accept. An automated test forces the bad-credentials rejection, opens the database from a replacement worker, and verifies that the replacement gets the feedback, collects the database observation, and cites both observations.

In the targeted live credentials rerun, Pi used the saved authentication failure and checked database reachability before submitting a supported conclusion. It reached that conclusion without a rejected submission. The offline comparison still diagnosed all 30 cases with zero fixture mutations.

The [full live rerun](interruption-feedback-live.json) diagnosed all 30 cases with supporting evidence and no fixture mutations. Each row has five uninterrupted trials and five interrupted trials.

| Variant | Correct after restart | Repeated diagnostics | Model calls, normal / restart |
|---|---:|---:|---:|
| Plain Pi | 5/5 | 5 | 10 / 15 |
| Structured | 5/5 | 5 | 30 / 36 |
| Durable | 5/5 | 0 | 33 / 38 |

The durable worker retained and cited its first observation in every interrupted trial. The rerun demonstrates that outcome across the five fixtures and still shows higher model use for the durable variant. The automated test exercises the rejection path directly because the live reruns completed without hypothesis rejections.

The ongoing shadow timer has recorded two comparable Dockge diagnoses. Both investigators concluded that Homepage's container had stopped. For the ntfy drill, the monitored route failed while the direct health endpoint returned HTTP 200. Both investigators concluded that the upstream was healthy. Restoring the monitor's configured path closed the ntfy incident after three successful checks. The drill changed only Cyberbaca's monitor configuration.
