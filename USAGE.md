# Run Cyberbaca

Deploy the stack, configure monitored services, or run the evaluations. For a local walkthrough of a database outage and worker restart, see the [fixture demo](DEMO.md). [Project overview](README.md)

## Deploy with Docker Compose or Dockge

Put the checkout on your Docker host and run the following from the repository root. For Dockge, put the checkout in a `cyberbaca` directory under the configured stacks directory. On an existing installation, keep the current `.env` and follow the schema upgrade instructions below when migrating from an earlier schema. Subsequent updates can use `docker compose up --build -d`.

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

### Upgrade the runtime schema

The current release upgrades the shared SQLite database to schema version 6, which adds recovery authorization to service runbooks. Build the new images, then stop all currently enabled database writers (worker, monitor, and alert receiver) before starting the new versions. Make an integrity-checked SQLite backup before the migration. Start the updated worker to apply the migration, then bring the other enabled services and dashboard back up.

Verify the upgrade with `docker compose exec -T worker node src/cli.ts runbook list` and check that existing incidents remain visible in the dashboard.

### Monitor a service from configuration

Start with the [example monitor configuration](config/monitors.example.json). Edit the example URLs and container selectors for your own services, then save the resulting configuration as `config/monitors.json`. This active file initially contains the project's homelab pilot settings.

Set `COMPOSE_PROFILES=monitoring` in `.env` and run `docker compose up --build -d`. Keep each `id` stable so its samples and incident history stay linked. Give it a display `name` and a `probe.url`. Add an optional `upstream.url` for direct HTTP checks and an optional `container` with the exact Docker `name`, Compose `project`, and Compose `service`.

The same monitor process checks all configured services about every 30 seconds and picks up config edits on its next cycle. An optional HTTP `connectAddress` pins the connection to an IP while preserving the original hostname in the HTTP request. `hostHeader` can override that value for applications that require a specific host.

Three consecutive failed checks open an incident. Three successful checks close it. Open the incident to see the observations behind both transitions.

For container-state checks on a Linux host with systemd and `jq`, run `sudo ./deploy/install-container-collector.sh`. The timer publishes matching container state and timestamps. The collector scripts and service unit expect the stack at `/opt/stacks/cyberbaca`. Adjust their paths if your checkout is elsewhere. The worker reads the samples from a read-only mount. Old or missing state leaves the relevant hypotheses inconclusive. The runtime schedules a read-only investigation job when a check with diagnostic inputs opens an incident.

Replace `svc-app-one` with the ID of a configured service.

```sh
docker compose exec -T monitor node src/cli.ts monitor status svc-app-one
```

### Enable additional read-only diagnostics

Extend a service's monitor configuration with optional diagnostic tools.

```json
"diagnostics": {
  "containerLogs": true,
  "containerMetrics": { "cpuPercent": 100, "memoryPercent": 90 },
  "network": true
}
```

Container diagnostics require a configured container selector. Re-run the container collector installation script when updating an existing host to install the updated collector service. The collector requests the last 100 log lines over two minutes and caps the captured output at 64 KiB. It publishes only error and warning counts and fixed failure signature counts. Raw log messages stay on the host. Docker CPU and memory percentages are compared with the thresholds you choose for the service. Missing or stale telemetry is inconclusive.

The network diagnostic checks name resolution and TCP connectivity for the configured monitored endpoint, including its connection address override if present. It reports a failing lookup or connection as an observed symptom. The model can cite these observations and the harness checks the conclusion against the typed evidence.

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

Open a service incident and look for **Recorded dependency checks**. When both failures overlap and the dependency has its own open incident, select **Open related incident**. Each incident closes on its own recovery checks.

The service investigator receives up to eight recent dependency findings alongside its local diagnostic observations. Each overlap includes other affected services with failed checks in the same polling cycle. Pi can identify a dependency as a possible contributor by citing a recorded overlapping failure. The harness checks the citation, and changes in dependency status or affected services can reopen the investigation while the service incident is active. The overlap describes observed failures on declared dependencies. Establishing causation can require further checks.

Run the controlled dependency scenarios with or without Pi.

```sh
npm run --silent sre -- eval-service --scenario dependency_overlap
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi --scenario healthy_dependency
```

### Investigate disk pressure

Take a filesystem sample on the machine that can see the target filesystem. Use a stable resource ID starting with `disk-`, a path on that filesystem, and a threshold percentage. Run the sampler periodically to build a history. The sampler opens an incident when usage reaches the threshold and resolves it when a later sample is below the configured threshold.

```sh
export SRE_DB=.sre/disk-pilot.sqlite
npm run --silent sre -- disk sample disk-data --path /var --threshold 90
npm run --silent sre -- run --once
```

Set `SRE_DISK_CONFIG=/etc/cyberbaca/disk.json` in the Compose environment to sample alongside the HTTP checks. [The example configuration](config/disk.json) reads the filesystem containing the read-only config mount. Set the path to a mounted directory on the filesystem you want to monitor. The monitor reloads the resource, path, and threshold on each sample cycle.

### Choose the source of disk alerts

The operator chooses where to manage alert rules, routing, and notifications. Use the built-in disk sampler for a standalone deployment, or use Cyberbaca's alert receiver with an existing monitoring setup. Cyberbaca owns the investigation after intake and uses its own samples to confirm the diagnosis and recovery.

An operator or existing receiver can send an Alertmanager version 4 notification to the same worker database through the CLI. Set the firing alert's `alertname` label to `DiskPressure` and its `resource` label to the resource configured in `SRE_DISK_CONFIG`. The adapter uses the fingerprint and start time to deduplicate delivery. The worker takes a fresh filesystem reading and compares it with the oldest comparable sample in the previous hour.

```sh
docker compose exec -T monitor node src/cli.ts alert ingest alertmanager < notification.json
```

Set `alertOnly` to `true` in the disk config when an external alert source should open incidents. The sampler still collects history and closes incidents after a healthy reading. Recovery uses the local measurement.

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

The opt-in `prometheus` Compose profile provides a reference deployment of Prometheus and Alertmanager on the same Docker network. Operators with an existing Alertmanager can enable just the `alerts` profile and configure their existing sender. To try the reference deployment, create a separate `.alert-secrets/metrics` token for the scrape and set `SRE_DISK_METRICS_TOKEN_PATH=./.alert-secrets/metrics` and `SRE_METRICS_TOKEN_FILE=/run/secrets/metrics-token`. Prometheus reads the current filesystem usage and configurable threshold every 15 seconds. The disk rule waits one minute above the threshold before sending an alert.

## Reuse a diagnosis with a runbook

A runbook can reuse an evidence-supported service diagnosis on a later incident for the same resource and monitor configuration. Create it from a resolved incident, validate it against a different resolved incident with the same supported diagnosis, then approve it using the operator CLI.

When a second independently investigated incident resolves with the same supported diagnosis and configuration, the monitor can discover a runbook automatically. It replays the plan against both incidents and records a validated candidate for operator review. Existing candidates and disabled runbooks prevent repeated automatic proposals for the same pattern. Use `runbook list` to see discoveries and `runbook show RUNBOOK_ID` to inspect the source and validation evidence before approval.

Run `npm run --silent sre -- runbook discover` to scan earlier resolved incidents for eligible patterns.

```sh
npm run --silent sre -- runbook propose SOURCE_INCIDENT_ID
npm run --silent sre -- runbook validate RUNBOOK_ID VALIDATION_INCIDENT_ID
npm run --silent sre -- runbook show RUNBOOK_ID
npm run --silent sre -- runbook approve RUNBOOK_ID
```

Use the same runtime database throughout. The candidate records its source evidence and the typed checks required for the diagnosis. Validation replays the plan against the second incident and stores its supporting evidence. Choose incidents from the current monitor configuration with recorded diagnoses. A resource can have one approved runbook at a time.

On the next failed health-check incident, the worker executes the approved checks and validates the result. A match records the runbook ID and its evidence in the dashboard. If the observations or configuration differ, the normal investigator resumes with the checks already collected. The diagnostic runbook can close through three successful monitored HTTP checks. Automatic restart execution requires a separate recovery authorization.

```sh
npm run --silent sre -- runbook list
npm run --silent sre -- runbook disable RUNBOOK_ID
```

Evaluate the lifecycle and model call savings in a disposable fixture.

```sh
npm run --silent sre -- eval-runbooks
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-runbooks --model pi
```

## Use Pi for service investigation

To try model-led investigation on one configured service, pass its resource ID to the worker. Other services continue through the deterministic investigator. Repeat `--service-resource` to include additional services, or omit it to use the model for every configured service.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- run --service-model pi --service-resource svc-ntfy
```

If Pi cannot finish, check the incident for the recorded reason and the built-in investigator's fallback result.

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

### Ongoing shadow comparison

Run the controlled shadow comparison with a saved ChatGPT sign-in.

```sh
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-service --model pi --shadow --trials 3
```

Use `--scenario stale_container_state` to run a single case. See the [shadow trial report](evaluation/shadow-trial.md) for a recorded run.

Run the shadow timer on a machine that can reach the dashboard and already has Pi credentials.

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

## Offline evaluation

Use Node.js 24 or newer. These commands need no npm dependencies, model credentials, or Docker.

```sh
npm test
npm run --silent sre -- eval > records-evaluation.json
npm run --silent sre -- eval-recovery > matched-recovery.json
```

[Offline traces](evaluation/offline-results.json) · [MVP acceptance results](evaluation/mvp-closeout.md)

## Live evaluation

Install the pinned packages with `npm ci`. Sign in with an eligible ChatGPT plan and run the live fixture comparison.

```sh
npm run --silent sre -- auth login
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval --model pi --scenario dependency_down
SRE_PI_AUTH=chatgpt npm run --silent sre -- eval-recovery --model pi
```

Open the printed sign-in link in your browser. This mode defaults to `gpt-6.1-sol`. For OpenAI API key auth, set `OPENAI_API_KEY` and omit `SRE_PI_AUTH=chatgpt`. That mode defaults to `gpt-5.4-mini`. Use `SRE_PI_MODEL` to choose another supported model. To use Anthropic, set `SRE_PI_PROVIDER=anthropic`, `SRE_PI_MODEL`, and `ANTHROPIC_API_KEY`. Run `npm run --silent sre -- auth logout` to clear the saved ChatGPT sign-in.

[Interruption comparison and reproduction commands](evaluation/interruption-report.md) · [Matched recovery results and reproduction commands](evaluation/matched-recovery.md)

## Action policy and scope

The monitor and model diagnostics are read-only. The runtime supports the fixture database restart and approved restarts of configured Docker containers. Mutations start disabled. Restrict write access to the runtime SQLite file and its directory because CLI approvals use the local operating-system account.

### Enable approved container recovery

On a Docker host, select a noncritical service with an exact container selector and a direct upstream probe that differs from its monitored probe. Add the following to that service in `config/monitors.json`.

```json
"remediation": { "restartContainer": true }
```

Start the optional broker and worker with the remediation overlay. Continue using both Compose files for management commands while the overlay is enabled.

```sh
docker compose -f compose.yaml -f compose.remediation.yaml up --build -d worker remediation-broker
```

Only the broker has Docker socket access. It has no network interface and listens on a Unix socket shared with the worker. The broker reads the service allowlist independently and checks the exact container name, Compose project, service, full container ID and start time. Its receipt database is stored in a separate persistent volume. Treat that broker as a privileged Docker administration component.

After a monitored incident has a supported container outage diagnosis, request a restart from the CLI. Replace `INCIDENT_ID` and `ACTION_ID` with the recorded IDs. Both the monitored and direct probes must currently fail. The runtime also checks that the evidence is fresh and the declared dependencies have no recorded overlapping failure.

```sh
docker compose exec -T worker node src/cli.ts action propose INCIDENT_ID
docker compose exec -T worker node src/cli.ts action review ACTION_ID
docker compose exec -T worker node src/cli.ts mutations enable
docker compose exec -T worker node src/cli.ts action approve ACTION_ID
```

Review shows the bound container identity, evidence, current probes and dispatch blockers. The approval expires after five minutes. Approval and the mutation switch are rechecked before dispatch along with the container identity, configuration, evidence and resource lock. The hourly restart limit is two per resource. The broker also limits restarts per container ID and records the request before contacting Docker. If its result is uncertain, the runtime retains the quarantined lock for inspection and the broker will refuse another dispatch against that container ID while a receipt is pending.

After a confirmed restart, the worker verifies that the same container has restarted and that the monitored and direct HTTP probes remain healthy for 30 seconds. Recovery that fails to hold within two minutes escalates. The action and verification records are visible in the dashboard. Use `action reject ACTION_ID` to deny the proposal or `mutations disable` to disable new dispatches.

### Authorize recovery for a recurring incident pattern

Use the ordinary runbook discovery and approval process for a container outage diagnosis. The eligible diagnoses are a stopped container or a running container whose direct endpoint failed. At least one manually approved restart from the source, validation or matching runbook incident must have completed independent recovery verification under the current configuration.

Inspect the approved runbook and the verified action. Then authorize the recovery using their recorded IDs.

```sh
docker compose exec -T worker node src/cli.ts runbook show RUNBOOK_ID
docker compose exec -T worker node src/cli.ts action review PROOF_ACTION_ID
docker compose exec -T worker node src/cli.ts runbook authorize-recovery RUNBOOK_ID PROOF_ACTION_ID
```

The authorization records the approving operator, proof action, restart contract version, configuration fingerprint and proven Docker container ID. On a subsequent matching incident, the worker uses the runbook's current diagnostic evidence and checks both live probes again. It creates a new action and a time-limited approval bound to the exact current container ID and start time, citing the operator authorization. The global mutation switch, resource lock, existing action and hourly restart limits still apply. The normal dispatch and verification path records the outcome.

Each runbook defaults to one automatic dispatch per rolling hour and a five-minute cooldown. Set `--max-attempts 1` or `--max-attempts 2` and `--cooldown-seconds 300` when authorizing it. The cooldown accepts 0 to 86400 seconds. The resource and broker limits still count manual restarts. The worker reads prior dispatches from SQLite, including after a worker restart or a replacement authorization.

If an automatic restart fails verification or has an uncertain outcome, the next matching incident requires operator review even after the limits expire. Inspect **Automatic restart blocked** in the incident view. To restore automatic recovery, obtain a new verified manual restart for the same pattern, revoke the old grant and authorize with the new proof. A quarantined resource also requires reconciliation.

A changed configuration or replacement container requires a fresh manually approved recovery and authorization. A failed precondition leaves the investigation available for the operator. Revocation or disabling the diagnostic runbook invalidates queued autonomous actions until dispatch commits. A restart already sent to Docker is reconciled and verified through the normal continuation.

```sh
docker compose exec -T worker node src/cli.ts runbook revoke-recovery RUNBOOK_ID
docker compose exec -T worker node src/cli.ts mutations disable
```

The `runbook show` output and dashboard expose the current grant and proof action. Every automatic action has its own approval and execution journal.

### Notify an operator after a failed automatic restart

When a recurring incident matches a runbook whose last automatic restart failed verification or had an uncertain outcome, the incident links to the previous restart and incident. Open **Previous verification** to see how many samples passed and what the last probes returned.

To enable one ntfy notification per blocked incident, set the topic and the dashboard address that the operator can open in the stack's `.env` file.

```dotenv
SRE_NTFY_URL=https://ntfy.example.com/our-recovery-topic
SRE_DASHBOARD_URL=https://dashboard.example.com/
```

For an authenticated topic, mount a token file read-only into the worker and set `SRE_NTFY_TOKEN_FILE` to its container path. Recreate the worker after changing the environment. The message includes the service ID and a link that selects the incident when the dashboard loads its live records. [ntfy publishing options](https://docs.ntfy.sh/publish/)

The worker queues the handoff in SQLite with the blocked decision. A replacement worker can deliver a queued notification. The worker claims it before sending, so a lost response or interruption after the claim can leave delivery unconfirmed. The dashboard shows the recorded handoff status. A queued notification is cancelled if the incident has already closed. Leave the topic unset to disable notifications. [Operator handoff trial](evaluation/operator-handoff.md)

### Take ownership and record a fix

Use the incident ID from the dashboard or notification. You can acknowledge any active HTTP or disk incident, including an incident that has just opened. The CLI records the current operating system account and the time. Repeating the acknowledgement under the same account returns the original record. A different account cannot take over an acknowledged incident.

```sh
npm run --silent sre -- incident acknowledge INCIDENT_ID
npm run --silent sre -- incident fix INCIDENT_ID --change "Restored the original health route" --reason "The replacement route returned HTTP 503"
npm run --silent sre -- incident show INCIDENT_ID
```

Use the database that holds the incident. With Docker Compose, replace `npm run --silent sre --` with `docker compose exec -T worker node src/cli.ts`. A shared container account identifies the account running the commands. Use distinct accounts with database access when individual attribution matters.

The acknowledging operator can record multiple changes while the incident remains open. Each change and reason accepts up to 2000 characters. An identical consecutive submission returns the existing note. Acknowledgement cancels a notification that is still queued.

Record the fix while the incident is active. The HTTP monitor closes an incident after three consecutive healthy checks. For disk pressure, a reading below the configured threshold confirms recovery. The dashboard keeps the acknowledgement, timestamped changes and recovery evidence together after resolution.

To try the workflow without a live outage, run the disposable trial from the repository root.

```sh
node evaluation/operator-response.mjs > operator-trial.json
```

The trial uses a temporary database and a loopback HTTP service. It runs the operator commands during an ordinary HTTP outage and advances the monitor clock through three healthy samples. Select **Import JSON** in the dashboard and open `operator-trial.json`. Check the owner, change, reason and recovery evidence on **Operator trial**. Select **Use live records** to return to the deployed database.

### Review recurring fixes

#### Use the operator dashboard

The regular dashboard displays records. To record changes from a browser, start the optional operator dashboard on the Docker host. It binds to loopback on port 7643 and uses the same incident database. Set `SRE_OPERATOR_NAME` to the account that owns the incident. The default `node` matches the worker's Compose CLI account.

```sh
install -d -m 0700 .operator-secrets
if [ ! -e .operator-secrets/token ]; then
  (umask 077; openssl rand -hex 32 > .operator-secrets/token)
  chown 1000:1000 .operator-secrets/token
fi
docker compose --profile operator up -d --build operator
```

Forward the port from your workstation and open `http://127.0.0.1:7643/`. Read the token from `.operator-secrets/token` on the host. Enter it in the incident form. The dashboard keeps it in memory until you reload or switch to sample or imported records.

```sh
ssh -N -L 7643:127.0.0.1:7643 user@docker-host.example
```

Open an active monitored incident and select **Acknowledge incident**. Enter the change and reason under **Record fix**. After the monitor confirms recovery, select the effective change and choose **Confirm fix**. The incident view shows prior notes and matching suggestions. Shared credentials identify one operator account. Runbook approval and recovery authorization use the CLI.

#### Compare incidents and review suggestions

The incident view lists earlier incidents for the same resource and diagnosis. Open an incident or its recovery evidence to inspect the operator's notes and the checks that confirmed recovery.

Keep the `fix_id` returned by `incident fix`, or look up the change in `incident show`. After the incident resolves, the acknowledging operator can confirm one recorded change as the effective fix.

```sh
npm run --silent sre -- incident confirm-fix INCIDENT_ID FIX_ID
npm run --silent sre -- runbook suggestions
```

Two independent resolved service incidents must have matching supported diagnoses, monitor configurations, applicable dependencies and confirmed change text. The reasons may differ. The harness replays the diagnostic checks against both histories and links the suggested runbook to the two fixes. The dashboard shows **Runbooks to review** for the matching configuration. Different changes remain visible in incident history.

Under **Runbooks to review**, select **View both confirmed fixes**. Compare the changes, reasons and recovery checks. The panel also lists other changes for the same diagnosis. Enter a reason and select **Accept as manual step** or **Dismiss suggestion**. The journal stores the decision, reviewer and timestamp. Each suggestion has one decision.

An accepted change appears under **Operator fixes** on the runbook and under **Manual runbook steps** on a matching incident. The operator applies it and the monitor verifies recovery. Dismissed changes stay in the review history. A review grants no execution privileges. A confirmed disk fix remains available in incident history.

The CLI lists the suggestion ID and any review. Use the ID to record a decision.

```sh
npm run --silent sre -- runbook suggestions
npm run --silent sre -- runbook review-fix SUGGESTION_ID accepted --reason "Both recoveries followed the same route correction"
```

Use `dismissed` for a rejected suggestion. [Manual fix trial](evaluation/operator-handoff.md#manual-fix-review)

### Measure container recovery

Use the live database or an exported dashboard snapshot. Omit the resource ID to include all monitored services.

```sh
docker compose exec -T worker node src/cli.ts recovery report
npm run --silent sre -- recovery report svc-app-one --snapshot homelab-sre-records.json
```

The report includes incidents with a container restart action or a blocked automatic restart. It counts verified recoveries, failed dispatches or verification, uncertain outcomes, blocked attempts and escalations. A blocked attempt can precede a manual restart on the same incident. The report counts each blocked incident once and includes its recorded reasons.

Time to recovery runs from incident opening through verified resolution. The mean includes only verified recoveries with timestamps. The incident view shows the restart mode, outcome and recovery time. [Repeated failure trial](evaluation/recovery-limits.md)

[Runtime and safety design](HOMELAB_SRE_SPEC.md) · [Disposable recovery drills](evaluation/dockge-recovery.md)
