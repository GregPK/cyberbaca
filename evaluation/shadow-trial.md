# Controlled shadow trial

Both investigators reached the expected conclusion with valid citations in all nine trials. The stale container case produced three inconclusive conclusions from each investigator.

| Fixture | Expected conclusion | Deterministic | Pi in shadow |
|---|---|---:|---:|
| Stopped container, direct endpoint fails | Container stopped | 3/3 | 3/3 |
| Monitored route fails, direct endpoint responds | Upstream healthy | 3/3 | 3/3 |
| Stale container state, direct endpoint fails | Inconclusive | 3/3 | 3/3 |

Each cell counts diagnoses that matched the fixture outcome and cited valid evidence. The fixture establishes the expected conclusion before the incident runs. The deterministic worker records the observations, and the same shadow runner used by the local timer hands them to Pi for a single decision. The [live scorecard and traces](shadow-trial-live.json) contain the separate accuracy, evidence, and agreement scores. All runs used `gpt-6.1-sol` through ChatGPT sign-in and recorded zero fixture mutations.

```sh
SRE_PI_AUTH=chatgpt SRE_PI_MODEL=gpt-6.1-sol npm run --silent sre -- \
  eval-service --model pi --shadow --trials 3
```

In a separate read-only run on the stale-state fixture, Pi chose the direct HTTP check first and the container-state check second. It then cited both observations and concluded that the cause was unknown. That took two diagnostics and three model calls. This run exercised tool selection once on an isolated service.

```sh
SRE_PI_AUTH=chatgpt SRE_PI_MODEL=gpt-6.1-sol npm run --silent sre -- \
  eval-service --model pi --scenario stale_container_state
```

## Pi-led ntfy pilot

A separate local worker used `--service-model pi --service-resource svc-ntfy` and wrote to a temporary SQLite database. Its copy of the ntfy configuration pointed the monitored check at a route that returned HTTP 404. The direct health endpoint stayed available.

Pi chose the direct HTTP check, received HTTP 200, and cited that observation in its `upstream_healthy` conclusion. The investigation took one diagnostic and two model calls. The pilot recorded zero action attempts.

## Dockge rollout drill

The deployed worker uses the Pi service investigator for ntfy. Homepage uses the deterministic investigator. The worker stores its ChatGPT sign-in in a dedicated Docker volume.

In the fallback drill, the ntfy monitor received HTTP 404 from a temporary probe path while the direct health endpoint returned HTTP 200. The worker recorded a model initialization failure and used the deterministic rules to conclude that the upstream was healthy. It recorded one evidence citation, zero action attempts, and a diagnosis about one second after the incident opened. With the original probe restored, three successful checks resolved the incident.

After the Dockge worker signed in, the live drill used the same temporary path. Pi chose the direct check and cited its HTTP 200 response to conclude that the upstream was healthy. The worker recorded the diagnosis 6.85 seconds after opening the incident, with two model calls, one diagnostic, zero fallbacks, and zero action attempts. With the original probe restored, three successful checks resolved the incident. The ntfy health endpoint was still healthy at the end of the drill.

## Deferred experiment

Continue using OpenAI through Pi for model-led investigations. Revisit a small local decision tree as a fixed-choice investigator for typed observations. Give it the same available checks and conclusions as Pi, including the option to leave the cause inconclusive. Keep evidence validation in the harness.

Compare the tree with the existing rules and Pi on held-out fixtures with missing or conflicting observations. Give each investigator the same starting observations and score diagnosis accuracy, valid citations, appropriate inconclusive results, probe count, and end-to-end latency.

## Model-led dependency investigation

The service evaluation now includes a failed shared dependency and a healthy dependency while two dependent services fail. The model receives only typed findings and other affected service IDs from recorded monitor checks. It can cite an overlapping failure as a possible contributor. A change in the finding can schedule another investigation.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi
```

All ten trials in the [live comparison](dependency-live.json) passed with valid citations and no action attempts. The five deterministic trials and five Pi trials each covered one run per case. OpenAI `gpt-6.1-sol` identified the shared dependency overlap in one model call and left the healthy-dependency case inconclusive after three calls. The overlap citation identifies the related dependency incident and includes the other affected service's recorded check.

## Read-only dependency drill on Dockge

The deployed monitor now includes the reverse proxy that serves Homepage and ntfy. Both services declare it as a dependency. Their normal routes and the proxy's independent default route returned HTTP 200.

In a separate SQLite database on the deployed worker, the drill monitored a deliberately invalid path on each service. Both failed checks returned HTTP 404. The shared proxy returned HTTP 200, and the two investigators found that their direct endpoints were healthy. Pi completed the ntfy investigation with two model calls. The records included a healthy dependency observation for each incident. Restoring the drill's paths closed both incidents after three healthy samples, with zero action attempts. The active monitor continued to use the normal paths throughout.

## Expanded read-only diagnostics

Configured services can use recent container log counts, CPU and memory measurements, and DNS and TCP checks in addition to container state, direct HTTP and recorded dependency observations. The same evidence validator checks both investigators' conclusions.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi --scenario container_log_errors
```

All 18 trials in the [expanded live comparison](diagnostics-live.json) matched the expected conclusion with valid citations and zero action attempts. The five earlier cases and four additional cases ran once per investigator. Pi used OpenAI `gpt-6.1-sol`.

| Additional case | Deterministic | Pi | Pi model calls |
|---|---:|---:|---:|
| Container log errors | 1/1 | 1/1 | 4 |
| High CPU | 1/1 | 1/1 | 4 |
| High memory | 1/1 | 1/1 | 4 |
| TCP connection fails | 1/1 | 1/1 | 4 |

A [second log trial](diagnostics-log-live.json) included fixed failure signature counts. Both investigators again matched the expected conclusion with valid citations. The log fixture and metric thresholds establish observable symptoms. Further evidence may be necessary to establish the underlying cause.

The collector was also exercised on a disposable local Docker container. It published one error, one warning, and one connection-refused signature, along with CPU and memory percentages, without publishing the raw test messages. Automated tests exercised missing or stale telemetry, evidence validation, DNS failure and local TCP connection success and failure. The matrix uses controlled diagnostic responses, and the collector smoke test uses real Docker telemetry.
