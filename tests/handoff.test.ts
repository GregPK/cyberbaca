import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { deliverHandoff, ntfyNotifier, queueHandoff } from "../src/handoff.ts";
import { Store } from "../src/store.ts";
import { acknowledgeIncident } from "../src/operator-response.ts";

const previous = { previous_action_id: "prior-action", previous_incident_id: "prior-incident" };

test("a monitor can be acknowledged before investigation, while a fixture alert stays outside operator handoff", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  for (const source of ["monitor", "fixture"]) {
    store.run(`INSERT INTO incidents (id,correlation_key,resource_id,summary,severity,state,opened_at,updated_at)
      VALUES (?,?,'svc-app','App','medium','OPEN',0,0)`, source, source + ":svc-app");
  }
  assert.equal(acknowledgeIncident(store, "monitor", "operator").operator, "operator");
  assert.throws(() => acknowledgeIncident(store, "fixture", "operator"), /service or disk monitor/);
  assert.equal(store.snapshot().incidents[0].state, "OPEN");
});

test("operator CLI preserves ownership and notes and suppresses a pending notification", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-operator-"));
  const database = join(directory, "runtime.sqlite");
  const store = new Store(database);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.run(`INSERT INTO incidents (id,correlation_key,resource_id,summary,severity,state,opened_at,updated_at)
    VALUES ('blocked','monitor:svc-app','svc-app','App','medium','INVESTIGATING',0,0)`);
  store.audit(0, "blocked", "runbook_recovery_skipped", "Automatic recovery blocked");
  queueHandoff(store, 0, "blocked", previous);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ["src/cli.ts", "--db", database, "incident", ...args],
    { encoding: "utf8" }));
  const owner = cli("acknowledge", "blocked");
  assert.equal(owner.operator, userInfo().username);
  const fix = cli("fix", "blocked", "--change", "Restored the route", "--reason", "The old route returned 503");
  assert.equal(fix.operator, owner.operator);
  const snapshot = cli("show", "blocked");
  assert.equal(snapshot.incidents[0].state, "INVESTIGATING");
  assert.equal(snapshot.audit_events.find(row => row.type === "operator_fix_recorded").details.change, fix.change);
  assert.equal(await deliverHandoff(store, Date.now, async () => assert.fail("Unexpected notification")), false);
  assert.equal(store.snapshot().audit_events.at(-1)?.type, "handoff_cancelled");
});

test("ntfy sends one operator handoff with a dashboard link and no raw evidence", async t => {
  const requests: { body: string; click: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ body, click: String(req.headers.click) });
    res.writeHead(200).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const notify = ntfyNotifier("http://127.0.0.1:" + address.port + "/alerts", "https://dashboard.example/");
  const store = new Store(":memory:");
  t.after(() => { server.close(); store.close(); });
  store.run(`INSERT INTO incidents (id,correlation_key,resource_id,summary,severity,state,opened_at,updated_at)
    VALUES ('incident-a','monitor:svc-app','svc-app','private details','medium','INVESTIGATING',0,0)`);
  store.transaction(() => {
    queueHandoff(store, 1, "incident-a", previous);
    queueHandoff(store, 2, "incident-a", previous);
  });
  await Promise.all([deliverHandoff(store, Date.now, notify), deliverHandoff(store, Date.now, notify)]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].click, "https://dashboard.example/?incident=incident-a");
  assert.match(requests[0].body, /svc-app/);
  assert.doesNotMatch(requests[0].body, /private details/);
  assert.equal(store.snapshot().audit_events.at(-1)?.type, "handoff_sent");
});

test("an ambiguous delivery is recorded once and a resolved incident cancels its queued handoff", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  for (const state of ["INVESTIGATING", "RESOLVED"]) {
    store.run(`INSERT INTO incidents (id,correlation_key,resource_id,summary,severity,state,opened_at,updated_at)
      VALUES (?,?,'svc-app','app','medium',?,0,0)`, state, state, state);
    queueHandoff(store, 0, state, previous);
  }
  let calls = 0;
  const notify = async () => { calls++; throw Error("Lost response"); };
  await deliverHandoff(store, Date.now, notify);
  await deliverHandoff(store, Date.now, notify);
  assert.equal(await deliverHandoff(store, Date.now, notify), false);
  assert.equal(calls, 1);
  assert.deepEqual(store.snapshot().audit_events.map(row => row.type),
    ["handoff_queued", "handoff_queued", "handoff_sending", "handoff_unconfirmed", "handoff_cancelled"]);
});
