import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAlertWebhook } from "../src/alert-webhook.ts";
import { Store } from "../src/store.ts";

test("the webhook authenticates, bounds payloads, and deduplicates accepted alerts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-webhook-"));
  const config = join(directory, "disk.json");
  writeFileSync(config, JSON.stringify({ resource: "disk-test", path: directory, threshold: 90 }));
  const store = new Store(":memory:");
  const token = "test-webhook-token-at-least-32-characters";
  const metricsToken = "test-metrics-token-at-least-32-characters";
  const server = createAlertWebhook(store, config, token, metricsToken);
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port + "/alerts/alertmanager";
    const metrics = "http://127.0.0.1:" + address.port + "/metrics";
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const body = JSON.stringify({ version: "4", alerts: [{ status: "firing",
      labels: { alertname: "DiskPressure", resource: "disk-test" },
      fingerprint: "ae11", startsAt: "2026-12-16T21:00:00Z" }] });
    const post = (body: string) => fetch(url, { method: "POST", headers, body });
    assert.equal((await fetch(url, { method: "POST", body })).status, 401);
    assert.equal((await fetch(metrics, { headers: { Authorization: "Bearer " + token } })).status, 401);
    assert.equal((await fetch(url, { method: "POST", body, headers: { ...headers, Authorization: "Bearer " + metricsToken } })).status, 401);
    const scrape = await fetch(metrics, { headers: { Authorization: "Bearer " + metricsToken } });
    assert.equal(scrape.status, 200);
    assert.match(await scrape.text(), /cyberbaca_disk_threshold_percent\{resource="disk-test"\} 90/);
    assert.equal((await post("{")).status, 400);
    assert.equal((await post(" ".repeat(256 * 1024 + 1))).status, 413);
    assert.equal(store.snapshot().incidents.length, 0);
    const first = await post(body);
    assert.equal(first.status, 200);
    const [opened] = (await first.json()).results;
    assert.equal(opened.duplicate, false);
    const duplicate = await post(body);
    assert.deepEqual((await duplicate.json()).results, [{ ...opened, duplicate: true }]);
    assert.equal(store.snapshot().incidents.length, 1);
    assert.equal(store.snapshot().jobs.length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
