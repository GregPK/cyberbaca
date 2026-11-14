import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { FixtureClient } from "../src/fixture-client.ts";
import { Lab } from "../fixtures/lab.ts";

test("the broker refuses an unnecessary restart and preserves the first accepted receipt", async () => {
  const lab = new Lab();
  try {
    assert.equal(await lab.restartDatabase(randomUUID()), false);
    lab.inject("dependency_down");
    const key = randomUUID();
    assert.equal(await lab.restartDatabase(key), true);
    assert.equal(await lab.restartDatabase(key), true);
    assert.equal(await lab.restartReceipt(key), true);
    assert.equal(lab.groundTruth().restarts, 1);
    assert.deepEqual(await lab.verify(), { database: true, service: true, originalProbe: true });
  } finally { lab.close(); }
});

test("fixture reads are bounded, omit broker authorization, and reject redirect handling", async t => {
  assert.throws(() => new FixtureClient("http://example.test:7640"), /loopback/);
  const observations = [
    { signal: "available", log: "ignored" }, { signal: "unavailable", log: "x".repeat(4096) }
  ];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "http://127.0.0.1:7640/diagnostics/database");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers, undefined);
    return Response.json(observations.shift());
  });
  const fixture = new FixtureClient("http://127.0.0.1:7640", "test-token");
  assert.equal(await fixture.observe("database"), "available");
  await assert.rejects(fixture.observe("database"), /exceeds its limit/);
});
