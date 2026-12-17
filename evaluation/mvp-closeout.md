# MVP closeout

The MVP acceptance checks cover the fixture lifecycle, read-only investigation, and the evaluation of all three investigators. The deployed pilot uses configured HTTP and container diagnostics and accepts disk alerts from Alertmanager. The action broker applies to the isolated fixture.

## Verification

The verification started from a clean checkout of `ecbe77e`. All 45 automated tests passed before installing npm dependencies, with model and fixture credentials unset. The offline CLI runs passed 15 diagnosis trials, 24 matched recovery trials, and 30 interruption trials.

The [documented Docker Compose demo](../DEMO.md#isolated-http-fixture) started healthy, then opened one incident after the same alert was submitted twice. The fixture recorded zero restarts before approval. After approval, the worker dispatched one restart and entered verification. The worker was killed during the wait. Its replacement reused the SQLite state and resolved the incident after sustained healthy probes. The journal recorded 31 verification samples, four scripted decisions across both worker processes, and one fixture restart. The [Dockge recovery drills](dockge-recovery.md) also tested a worker stop after the broker accepted a restart and before the worker recorded the receipt.

The second demo used the local HTTP fixture and a fresh incident database. One approved restart restored the database while the original application health check continued to return HTTP 503. At the verification deadline the runtime escalated the incident and recorded the action as failed.

After installing the pinned packages, a fresh OpenAI `gpt-6.1-sol` run diagnosed the database outage in all three variants with typed diagnostics and zero fixture mutations. The [matched OpenAI evaluation](matched-recovery.md) passed 12 trials with no false resolutions. All three investigators used the same fixture action policy and verification checks. The [interruption comparison](interruption-report.md) records the durable worker's reuse of saved evidence after a crash. The matched live evaluation has one trial per case and variant.

## Acceptance evidence

| Criterion | Evidence |
|---|---|
| Start the fixture and run tests without model credentials | The [README](../DEMO.md#isolated-http-fixture) documents Docker Compose and local Node.js startup. The [offline test command](../USAGE.md#offline-evaluation) needs no credentials. |
| Store an alert and deduplicate its delivery | The CLI demo replayed the same event ID and kept one incident. The [webhook test](../tests/alert-webhook.test.ts) checks duplicate Alertmanager delivery. |
| Check five reproducible faults against ground truth | The [offline traces](offline-results.json) cover database outage, crash loop, bad credentials, DNS failure, and bad health check. |
| Complete a real model investigation with typed tools | The [live interruption traces](interruption-feedback-live.json) and [matched recovery traces](matched-recovery-live.json) include completed OpenAI investigations. |
| Link hypotheses to recorded evidence | The [runtime tests](../tests/runtime.test.ts) check evidence links and rejection of unsupported hypotheses. |
| Execute a permitted action and verify recovery | The [Dockge drills](dockge-recovery.md) record one approved restart per drill and independent database, application, and original health probes. |
| Keep a successful action separate from incident resolution | The [matched recovery report](matched-recovery.md) records escalation when a restart restores the database and application probes continue to fail. |
| Resume a verification wait after a crash without model polling | The [runtime tests](../tests/runtime.test.ts) kill the worker during verification and assert that the replacement uses no model decisions. |
| Reconcile or escalate uncertain dispatch before retry | The [Dockge receipt drill](dockge-recovery.md#worker-stopped-after-the-broker-accepted-the-restart) recovered the accepted receipt. The [runtime tests](../tests/runtime.test.ts) check escalation and lock quarantine when dispatch cannot be confirmed. |
| Block denied, expired, and changed approvals | The [runtime tests](../tests/runtime.test.ts) exercise all three cases and check the fixture's restart count. |
| Prevent unauthorized writes | The [HTTP fixture tests](../tests/fixture-client.test.ts) cover instruction-bearing logs. The [runtime tests](../tests/runtime.test.ts) cover forbidden proposals and conflicting writes. |
| Enforce budgets and mutation control outside the model | The [runtime tests](../tests/runtime.test.ts) exercise the budget and the disabled mutation setting. |
| Produce comparable traces and measured reports | The [interruption report](interruption-report.md) and [matched recovery report](matched-recovery.md) record methodology, results, and sample limits. |
| Document setup, demo, safety, and limitations | The [demo](../DEMO.md) covers fixture setup and the [usage guide](../USAGE.md) covers the Dockge pilot and action policy. |

## Scope after closeout

Incident correlation is per resource. Common-cause correlation across resources, validated runbooks, and optional Hermes integration remain future work. Operators can use their existing alert infrastructure or enable the reference Compose profile.
