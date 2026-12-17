# Demo a database outage and worker restart

Inject a database outage, approve a fixture restart, then stop the worker during verification. A replacement worker uses the same SQLite database to finish the checks and close the incident. [Project overview](README.md)

## Isolated HTTP fixture

Use Node.js 24 or newer and run these commands from the Cyberbaca checkout. The demo uses temporary fixture credentials and scripted decisions.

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
npm run --silent sre -- snapshot > demo-records.json
```

Select **Import JSON** and choose the exported file. On a Compose deployment, select **Use live records** to follow the running worker. The dashboard loads Vue from a CDN.
