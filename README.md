# Cyberbaca

Cyberbaca is a durable SRE harness for investigating alerts, recording evidence, and resuming work after interruptions. Its isolated fixture exercises approval, database restart, and independent verification. Its read-only Dockge pilot monitors configured services and accepts disk alerts from Alertmanager. The [records dashboard](dashboard/index.html) displays live records and saved snapshots. See the [MVP closeout](evaluation/mvp-closeout.md) for the acceptance results.

## Offline evaluation

Use Node.js 24 or newer. These commands do not need npm dependencies, model credentials, or Docker.

```sh
npm test
npm run --silent sre -- eval > records-evaluation.json
```

The evaluation runs three diagnostic variants on five controlled faults. It also runs two operational trials with the durable runtime. To run one diagnostic scenario, pass `--scenario dependency_down`. Use `--variant baseline`, `--variant structured`, or `--variant enhanced` to choose one variant.

The [recorded offline evaluation](evaluation/offline-results.json) contains the traces. Each diagnostic variant identified all five faults in one deterministic trial per scenario. The database outage resolved after one restart. The restart that left the app unhealthy escalated after one attempt. The test suite also kills real Node workers during a verification wait and immediately after an accepted dispatch. The offline baseline is a rule-based reference. Use the live evaluation to compare with Pi.

## Isolated HTTP fixture

Generate two temporary values for this demo. Use these credentials only for the fixture.

```sh
export SRE_BROKER_TOKEN="$(openssl rand -hex 24)"
export SRE_EVAL_TOKEN="$(openssl rand -hex 24)"
docker compose -f fixtures/compose/compose.yaml up --build -d
```

For a local process with no Docker, run `npm run fixture` instead. The fixture listens on loopback at port 7640. The dependency is a disposable SQLite database. The HTTP app, health probe, read-only diagnostics, and restart broker have separate routes. The restricted broker has one action. It cannot reach the Docker socket or the homelab.

The fixture's application diagnostic reads a bounded structured log. It returns an application status and leaves free-text messages in the fixture log. An integration test writes an instruction-bearing message to the running HTTP fixture and checks that the worker records only the typed observation and rejects the proposed restart.

With the fixture running, check its initial health and inject the database outage. The injection route and ground-truth route require the separate evaluator token.

```sh
curl -fsS http://127.0.0.1:7640/health
curl -fsS -X POST -H "Authorization: Bearer $SRE_EVAL_TOKEN" \
  'http://127.0.0.1:7640/evaluate/scenario?name=dependency_down'
```

Run the operator commands in a shell with the broker token. Keep the evaluator token in the fixture and injection shell. Use a fresh local database for each demo.

```sh
export SRE_DB="$(mktemp -d)/demo.sqlite"
npm run --silent sre -- incident trigger --event-id demo-alert-1
npm run --silent sre -- run --once
npm run --silent sre -- incident show INCIDENT_ID
npm run --silent sre -- action review ACTION_ID
npm run --silent sre -- mutations enable
npm run --silent sre -- action approve ACTION_ID
npm run --silent sre -- run --once
```

Use the incident ID from `incident trigger` and the action ID from `incident show`. Each `run --once` processes due work and exits. After the final command, `incident show` reports `VERIFYING` and a waiting verification window. Run `npm run --silent sre -- run` to resume sampling. Stop the worker during the wait, then start it again with the same `SRE_DB` and fixture. The incident resolves after 30 seconds of continuous successful probes. A gap of more than two seconds resets the continuity count. The probe window must complete within 120 seconds of dispatch.

`action review` shows the proposed target and contract, related evidence, approval expiry, current probes, and dispatch blockers. The review uses read-only probes and leaves the approval pending. The worker reevaluates policy and current probes at dispatch.

Select `restart_without_recovery` on the same injection route to demonstrate a restart that repairs the database and leaves the application unhealthy. Use a fresh incident database for that trial. To stop the Compose fixture, run `docker compose -f fixtures/compose/compose.yaml down`.

The [Dockge recovery report](evaluation/dockge-recovery.md) records the approval, process interruption, and verification checks from the disposable fixture drills.

### Pi

Install the pinned packages with `npm ci`. OpenAI is the default Pi provider, with `gpt-5.4-mini` as the default model for API key auth. Supply `OPENAI_API_KEY` in the shell that runs the evaluation. Set `SRE_PI_PROVIDER=anthropic` and `SRE_PI_MODEL` to select an Anthropic model, and supply its API key. Add `--model pi` to `run` for live fixture decisions.

Use `npm run --silent sre -- eval --model pi --scenario dependency_down` for a matched live diagnostic comparison. All three variants get the same read-only diagnostics and model. The Pi agent core drives the baseline loop. Pi AI provides one decision at a time for the structured and enhanced variants. The operational trials use scripted decisions to check the runtime separately.

Add `--interruption both` to run a fresh process for each normal trial and a paired trial with a `SIGKILL` after the first successful diagnostic. The replacement process sees the same isolated fixture. The durable worker reopens its SQLite file. The in-memory variants start a new session. The JSON reports diagnosis, evidence support, model use, and repeated diagnostics. Use `--interruption after-diagnostic` to run only the restart trials. See the [interruption report](evaluation/interruption-report.md) for the recorded comparison.

Run the matched recovery evaluation with `npm run --silent sre -- eval-recovery`. Add `--model pi` for live model calls and `--trials N` to repeat each case for each variant. Each investigator diagnoses a fresh fixture and hands its evidence to the same runtime for approval, action dispatch, and independent verification. The JSON includes each trial's diagnosis, action outcome, and verification probes. See the [matched recovery report](evaluation/matched-recovery.md).

### Sign in with ChatGPT

Use the Pi OpenAI provider's browser sign-in to use an eligible ChatGPT plan. This mode defaults to `gpt-6.1-sol`. Set `SRE_PI_MODEL` to choose another model that your account supports. Run these commands on your workstation from the project directory.

```sh
npm run --silent sre -- auth login
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval --model pi --scenario dependency_down
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval --model pi --scenario bad_health_check
```

Open the printed link in your browser and choose to share your plan usage if prompted. Cyberbaca saves its sign-in separately in `~/.config/cyberbaca/auth.sqlite`, or under `$XDG_CONFIG_HOME` if set. Pi renews the token when necessary. The evaluation uses synthetic fixture observations and does not send requests to Dockge. Run `npm run --silent sre -- auth logout` to remove the saved sign-in. Usage depends on your plan and app controls.

## Dashboard

The Compose dashboard reads the runtime SQLite database through a read-only mount. It refreshes every 15 seconds and displays the same 16 record tables as the CLI snapshot. Use **Import JSON** to view a saved snapshot, or **Use live records** to resume refreshes.

To view a local snapshot, export the records and open [the dashboard](dashboard/index.html) directly in a browser.

```sh
npm run --silent sre -- snapshot > homelab-sre-records.json
```

Select **Import JSON** and choose the exported file. The dashboard loads Vue from a CDN.

## Deploy with Docker Compose or Dockge

Put the checkout on your Docker host and run the following from the repository root. For Dockge, put the checkout in a `cyberbaca` directory under the configured stacks directory. On an existing installation, keep the current `.env` and run only `docker compose up --build -d`.

```sh
(
  umask 077
  set -C
  {
    printf 'SRE_BROKER_TOKEN=%s\n' "$(openssl rand -hex 24)"
    printf 'SRE_EVAL_TOKEN=%s\n' "$(openssl rand -hex 24)"
  } > .env
) && docker compose up --build -d
```

The worker starts with scripted fixture decisions and mutations disabled. The fixture and unauthenticated dashboard bind to loopback by default. Open `http://127.0.0.1:7641/` on the Docker host. From another machine, forward the port over SSH and open the same URL locally. Replace the example SSH destination with your own.

```sh
ssh -N -L 7641:127.0.0.1:7641 user@docker-host.example
```

Export a snapshot from the dashboard or run the following from the checkout on the Docker host.

```sh
docker compose exec -T worker node src/cli.ts snapshot > homelab-sre-records.json
```

### Monitor a service from configuration

Replace the bundled pilot entries under `services` in [config/monitors.json](config/monitors.json) with your own, then set `COMPOSE_PROFILES=monitoring` in `.env` and run `docker compose up --build -d`. Keep each `id` stable so its samples and incident history stay linked. Give it a display `name` and a `probe.url`. Add an optional `upstream.url` for direct HTTP checks and an optional `container` with the exact Docker `name`, Compose `project`, and Compose `service`.

The same monitor process checks all configured services about every 30 seconds and picks up config edits on its next cycle. An optional HTTP `connectAddress` pins the connection to an IP while preserving the original hostname in the HTTP request. `hostHeader` can override that value for applications that require a specific host.

A check passes on HTTP 2xx. Three consecutive failures open one incident. Three consecutive successes close it. A long gap resets the count. The latest 120 samples for each resource include status, time to response headers, and sample time. The opening and recovery samples appear in the incident evidence.

For container-state checks on a Linux host with systemd and `jq`, run `sudo ./deploy/install-container-collector.sh`. The timer publishes matching container state and timestamps. The collector scripts and service unit expect the stack at `/opt/stacks/cyberbaca`. Adjust their paths if your checkout is elsewhere. The worker reads the samples from a read-only mount. Old or missing state leaves the relevant hypotheses inconclusive. The runtime schedules a read-only investigation job when a check with diagnostic inputs opens an incident.

Replace `svc-app-one` with the ID of a configured service.

```sh
docker compose exec -T monitor node src/cli.ts monitor status svc-app-one
```

### Relate incidents through a dependency

Add a `dependsOn` list to a service in `config/monitors.json`. Use the IDs of other services in the same file. Give each dependency its own health probe.

```json
{
  "services": [
    { "id": "svc-app-one", "name": "App One", "probe": { "url": "http://app-one.lan/health" }, "dependsOn": ["svc-gateway"] },
    { "id": "svc-app-two", "name": "App Two", "probe": { "url": "http://app-two.lan/health" }, "dependsOn": ["svc-gateway"] },
    { "id": "svc-gateway", "name": "Gateway", "probe": { "url": "http://gateway.lan/health" } }
  ]
}
```

During a service incident, the monitor compares the failed check with the dependency's check from the same polling cycle. A sustained dependency failure with its own open incident appears as an overlapping failure. A passing dependency check is recorded as passing. A missing check or a failure below the incident threshold leaves the finding inconclusive.

Open the service incident on the dashboard to see the last recorded check for each dependency and follow any link to the related incident. The saved probe results show when both endpoints were checked. An overlap is evidence for an operator to investigate. Each incident keeps its own recovery checks. Dependency checks follow direct links and use no additional HTTP requests or model calls.

### Investigate disk pressure

Take a filesystem sample on the machine that can see the target filesystem. Use a stable resource ID starting with `disk-`, a path on that filesystem, and a threshold percentage. Run the sampler periodically to build a history. The sampler opens an incident when usage reaches the threshold and resolves it when a later sample is below the configured threshold.

```sh
export SRE_DB=.sre/disk-pilot.sqlite
npm run --silent sre -- disk sample disk-data --path /var --threshold 90
npm run --silent sre -- run --once
```

The worker records the usage at the alert and compares it with the most recent comparable sample from the previous hour. Missing history, a different device, or a capacity change leaves growth inconclusive. The investigation uses filesystem statistics and the existing job and evidence records.

Set `SRE_DISK_CONFIG=/etc/cyberbaca/disk.json` in the Compose environment to sample alongside the HTTP checks. [The example configuration](config/disk.json) reads the filesystem containing the read-only config mount. Set the path to a mounted directory on the filesystem you want to monitor. The monitor reloads the resource, path, and threshold on each sample cycle.

The Dockge drill lowered the configured threshold from 90% to 47% while usage was 52.7%. The incident recorded the usage reading and no change in used bytes over the preceding sample interval of about 30 seconds. Restoring 90% resolved the incident on the next sample. The drill recorded zero action attempts.

### Choose the source of disk alerts

The operator chooses where to manage alert rules, routing, and notifications. Use the built-in disk sampler for a standalone deployment, or use Cyberbaca's alert receiver with an existing monitoring setup. Cyberbaca owns the investigation after intake and uses its own samples to confirm the diagnosis and recovery.

An operator or existing receiver can send an Alertmanager version 4 notification to the same worker database through the CLI. Set the firing alert's `alertname` label to `DiskPressure` and its `resource` label to the resource configured in `SRE_DISK_CONFIG`. The adapter uses the fingerprint and start time to deduplicate delivery. The worker takes a fresh filesystem reading and compares it with the oldest comparable sample in the previous hour.

```sh
docker compose exec -T monitor node src/cli.ts alert ingest alertmanager < notification.json
```

Set `alertOnly` to `true` in the disk config when an external alert source should open incidents. The sampler still collects history and closes incidents after a healthy reading. Recovery uses the local measurement.

The Dockge alert drill sent the same notification twice while the worker was stopped. Both deliveries identified the same incident and left one investigation job queued. After restart, the worker took a fresh reading of 52.8% and compared it with a reading about ten and a half minutes earlier. Restoring the 90% threshold resolved the incident on the next healthy sample. Replaying the notification after recovery still returned the original incident.

The optional Compose `alerts` profile runs the HTTP receiver on the stack's Docker network. Create `.alert-secrets/token` containing a random token readable by the container's `node` user, then start `alert-receiver` with that profile. Use the same token file on the Alertmanager side.

```yaml
receivers:
  - name: cyberbaca
    webhook_configs:
      - url: http://alert-receiver:7642/alerts/alertmanager
        send_resolved: false
        http_config:
          authorization:
            credentials_file: /run/secrets/cyberbaca-token
```

Route the disk alert to this receiver from Alertmanager on the same Docker network. The receiver accepts authenticated JSON notifications on that route. [Alertmanager webhook configuration](https://prometheus.io/docs/alerting/latest/configuration/)

On Dockge, a disposable Alertmanager v0.35.1 instance sent two authenticated webhooks for one drill alert. The receiver opened one incident and linked one alert event. The worker diagnosed disk pressure, and a fresh sample resolved the incident after the threshold was restored. The trial sender was removed after the drill.

The opt-in `prometheus` Compose profile provides a reference deployment of Prometheus and Alertmanager on the same Docker network. Operators with an existing Alertmanager can enable just the `alerts` profile and configure their existing sender. To try the reference deployment, create a separate `.alert-secrets/metrics` token for the scrape and set `SRE_DISK_METRICS_TOKEN_PATH=./.alert-secrets/metrics` and `SRE_METRICS_TOKEN_FILE=/run/secrets/metrics-token`. Prometheus reads the current filesystem usage and configurable threshold every 15 seconds. The disk rule waits one minute above the threshold before sending an alert.

On Dockge, the live rule fired at a temporary 48% threshold with usage at 53.0%. The notification from Alertmanager opened one incident, and the worker cited a fresh filesystem reading. Restoring 90% cleared the Prometheus alert and resolved the Cyberbaca incident. The Dockge disk pilot now uses `alertOnly` with the 90% threshold.

TODO for a later release. Add guided setup for selecting the alert source and verifying an existing sender's connection.

## How this fits the harness

HTTP probes and the container-state collector are adapters. They can add resources and need not define their own investigation loop. The worker claims a persisted job, collects typed observations, and writes hypotheses and evidence only while its lease is valid. The fixture and monitored services share incident records, scheduler leases, evidence storage, and the dashboard export.

The fixture also exercises model decisions, action approval, dispatch reconciliation, and independent verification. Read-only service investigation has a deterministic mode and a Pi mode. Both use the same container-state reader and direct HTTP probe. Pi selects a diagnostic or submits a conclusion. The worker saves a diagnostic result before the next decision and checks each citation against the incident's recorded evidence.

Run the controlled comparison locally with a saved ChatGPT sign-in.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi
```

The evaluation covers a stopped container, a failed proxy with a healthy direct endpoint, and stale container state with a failing direct endpoint. It reports conclusions, evidence sources, diagnostic calls, and model calls for each variant. Omit `--model pi` to run only deterministic investigation. A worker with the Pi dependencies can opt in to model-led service investigation with `run --service-model pi`. This setting is independent of `--model`, which selects the fixture investigator.

To try model-led investigation on one configured service, pass its resource ID to the worker. Other services continue through the deterministic investigator. Repeat `--service-resource` to include additional services, or omit it to use the model for every configured service.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- run --service-model pi --service-resource svc-ntfy
```

If the model cannot initialize, runs out of budget, or exhausts its retries, the worker records the reason and finishes the investigation using the deterministic rules. It uses saved observations and runs only the configured checks still missing. The resulting diagnosis is recorded as a fallback and recovery still depends on the monitor's health checks.

The Compose worker image includes Pi. Run the following on the Docker host. Open the link it prints, approve access in your browser, then paste the full callback URL into the terminal where the command is running. The worker stores its sign-in in the private `pi_auth` volume.

```sh
docker compose exec worker node src/cli.ts auth login
```

Set `SRE_NTFY_INVESTIGATOR=pi` in the stack's `.env` and recreate just the worker with `docker compose up -d --no-deps worker`. The selection applies to ntfy. Set it to `deterministic` and recreate the worker to return ntfy to the built-in rules.

To compare Pi with a recorded Dockge diagnosis, export a snapshot from the dashboard and copy the incident ID from its record. Replay the incident locally using your existing Pi sign-in.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi \
  --snapshot homelab-sre-records.json --incident INCIDENT_ID
```

The replay sends the model only the HTTP statuses, typed diagnostic signals, and local observation labels. It checks the returned citations against the recorded observations and reports whether the conclusions agree. The replay makes no new probes and writes no incident records.

### Ongoing shadow comparison

Run the controlled shadow trial on three local fixtures with known outcomes. The deterministic worker records the observations first. The same runner used by the timer then gives those observations to Pi. The report scores cause accuracy, evidence validity, and agreement for each scenario.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi --shadow --trials 3
```

Use `--scenario stale_container_state` to run a single case. See the [shadow trial report](evaluation/shadow-trial.md) for a recorded run.

Run the shadow timer on a machine that can reach the dashboard and already has Pi credentials. It reads completed deterministic diagnoses for the listed resources and saves each comparison once in a local SQLite database. Pi receives the same typed observations as in a one-off replay. The timer makes one pass per minute and retries transient model errors up to three attempts per incident.

Create `~/.config/cyberbaca/shadow.env` with these settings. Use the absolute path to your checkout's CLI, a dashboard URL reachable from the timer, and your configured resource IDs. The loopback URL below works on the Docker host or through the SSH forward.

```ini
SRE_SHADOW_CLI=/path/to/cyberbaca/src/cli.ts
SRE_SHADOW_RECORDS_URL=http://127.0.0.1:7641/api/records
SRE_SHADOW_RESOURCES=svc-app-one,svc-app-two
SRE_PI_AUTH=chatgpt
```

```sh
install -Dm0644 deploy/cyberbaca-shadow.service ~/.config/systemd/user/cyberbaca-shadow.service
install -Dm0644 deploy/cyberbaca-shadow.timer ~/.config/systemd/user/cyberbaca-shadow.timer
systemctl --user daemon-reload
systemctl --user enable --now cyberbaca-shadow.timer
sqlite3 -readonly "${XDG_STATE_HOME:-$HOME/.local/state}/cyberbaca/shadow.sqlite" <<'SQL'
SELECT resource_id, status, json_extract(report, '$.agreement') AS agreement FROM comparisons;
SQL
```

The timer runs while the local user manager is active. Results remain in `${XDG_STATE_HOME:-$HOME/.local/state}/cyberbaca/shadow.sqlite` across sessions. Each report shows whether Pi cited valid evidence and agreed with the deterministic diagnosis.

## Action policy and scope

The runtime stores alerts, evidence, approval bindings, job leases, and the action journal in SQLite. An approval binds to the action ID, contract version, target, argument digest, and expiry time. The CLI uses the local operating-system account as the approver. Restrict write access to the state file and its directory. The CLI sets owner-only permissions on the state file.

The global mutation setting starts disabled. A worker checks the setting, current probes, evidence age, approval, hourly limit, and resource lock before it records dispatch intent. Model tools can request proposals and read fixed telemetry. They have no broker credentials or shell access. During crash recovery, the worker queries the broker receipt. It quarantines the lock and escalates if it cannot confirm dispatch. Quarantined resources require operator review before further actions.

Incidents are grouped per resource. Declared dependencies let the monitor relate separate incidents through recorded HTTP checks. The fixture models crash loops, credential failures, DNS failures, and bad probes through controlled signals. Its restart contract applies to the fixture's SQLite dependency. The runtime escalates denied, stale, and failed actions for operator follow-up. The matched recovery evaluation runs each investigator through the same fixture action policy and verification checks.

The recorded Dockge pilot uses configurable HTTP and container diagnostics, with Pi selected for ntfy and deterministic investigation available for other services. The disk pilot accepts alerts from Alertmanager. Operators can use their existing alert infrastructure or enable the reference Compose profile. Recovery actions run only in the isolated fixture.
