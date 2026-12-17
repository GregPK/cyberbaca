# Cyberbaca

Cyberbaca is a durable SRE harness for investigating alerts, recording evidence, and resuming work after interruptions.

Open [dashboard/index.html](dashboard/index.html) in a browser from your checkout to explore a sample incident. In the demo below, a database outage opens an incident, an operator approves a restart, and a replacement worker picks up verification after you stop the first one. The dashboard shows the evidence, approval, action, and recovery checks.

## Isolated HTTP fixture

Use Node.js 24 or newer and run these commands from the checkout. The demo uses temporary fixture credentials and scripted decisions.

```sh
export SRE_BROKER_TOKEN="$(openssl rand -hex 24)"
export SRE_EVAL_TOKEN="$(openssl rand -hex 24)"
docker compose -f fixtures/compose/compose.yaml up --build -d
```

For a local process without Docker, run `npm run fixture` instead and leave it running in its own terminal. The fixture listens on loopback at port 7640.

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

Use the incident ID from `incident trigger` and the action ID from `incident show`. After the final command, `incident show` reports `VERIFYING`. Run `npm run --silent sre -- run`, stop it during verification, then run it again with the same `SRE_DB` and fixture. After 30 seconds of continuous successful probes, `incident show` reports `RESOLVED` and one verified restart. [Open the records in the dashboard](#dashboard).

`action review` shows the target, cited evidence, approval expiry, current probes, and any dispatch blockers.

Select `restart_without_recovery` on the same injection route to demonstrate a restart that repairs the database and leaves the application unhealthy. Use a fresh incident database for that trial. To stop the Compose fixture, run `docker compose -f fixtures/compose/compose.yaml down`.

## Dashboard

Open the dashboard to inspect a sample incident. To inspect your own demo, export a snapshot using the same `SRE_DB`. [Dashboard](dashboard/index.html)

```sh
npm run --silent sre -- snapshot > homelab-sre-records.json
```

Select **Import JSON** and choose the exported file. On a Compose deployment, select **Use live records** to follow the running worker. The dashboard loads Vue from a CDN.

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

Three consecutive failed checks open an incident. Three successful checks close it. Open the incident to see the observations behind both transitions.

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

Open a service incident and look for **Recorded dependency checks**. When both failures overlap and the dependency has its own open incident, select **Open related incident**. Each incident closes on its own recovery checks.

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

The homelab monitor and model diagnostics are read-only. The only write action is a restart of the isolated fixture database, subject to approval and policy. Mutations start disabled. Restrict write access to the runtime SQLite file and its directory because CLI approvals use the local operating-system account.

[Runtime and safety design](HOMELAB_SRE_SPEC.md) · [Disposable recovery drills](evaluation/dockge-recovery.md)
