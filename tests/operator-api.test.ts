import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { operatorApi } from "../deploy/operator-api.mjs";
import { Store } from "../src/store.ts";

test("the operator API authenticates writes and uses the configured account and incident state", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-operator-api-"));
  const path = join(directory, "runtime.sqlite");
  const tokenFile = join(directory, "token");
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenFile, token);
  const store = new Store(path);
  store.run(`INSERT INTO incidents (id,correlation_key,resource_id,summary,severity,state,opened_at,updated_at)
    VALUES ('outage','monitor:svc-app','svc-app','App','medium','INVESTIGATING',0,0)`);
  const server = createServer(operatorApi(path, "alex", tokenFile));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const post = (command: string, value: unknown, key = token) => fetch("http://127.0.0.1:" + address.port + "/api/incidents/outage/" + command,
    { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify(value) });
  assert.equal((await post("acknowledge", {}, "invalid")).status, 401);
  assert.equal((await post("acknowledge", { operator: "sam" }).then(r => r.json())).operator, "alex");
  assert.equal((await post("fix", { change: "Route restored" })).status, 400);
  const fix = await post("fix", { change: "Route restored", reason: "The proxy returned HTTP 503" }).then(r => r.json());
  assert.equal((await post("confirm-fix", { fix_id: fix.fix_id })).status, 409);
  assert.equal((await post("cancel", {})).status, 404);
  assert.equal(store.snapshot().incidents[0].state, "INVESTIGATING");
  store.run("UPDATE incidents SET state='RESOLVED' WHERE id='outage'");
  assert.equal((await post("confirm-fix", { fix_id: fix.fix_id })).status, 200);
  assert.equal(store.snapshot().audit_events.filter(row => row.type === "operator_fix_confirmed").length, 1);
  assert.equal(store.snapshot().action_attempts.length, 0);
});
