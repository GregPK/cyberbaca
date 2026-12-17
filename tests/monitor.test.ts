import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Lab } from "../fixtures/lab.ts";
import { ServiceMonitor, monitorIntervalMs, monitorStatus, pollMonitoredServices } from "../src/monitor.ts";
import { Store } from "../src/store.ts";
import { monitorConfigReader, parseMonitorConfig } from "../src/monitor-config.ts";
import { Runtime } from "../src/runtime.ts";
import { scripted } from "../src/domain.ts";

const start = 1_800_000_000_000;
const endpoint = "http://127.0.0.1:7640/health";
const service = { id: "svc-homepage", name: "Homepage", probe: { url: endpoint } };
const targets = (...services: unknown[]) => parseMonitorConfig(JSON.stringify({ services }));
const target = targets(service)[0];

test("declared dependencies relate only overlapping sustained failures and preserve independent incidents", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const gateway = { id: "svc-gateway", name: "Gateway", probe: { url: "http://local.test/gateway" } };
  const notifications = { id: "svc-notifications", name: "Notifications", probe: { url: "http://local.test/notifications" } };
  const unrelated = { id: "svc-unrelated", name: "Unrelated", probe: { url: "http://local.test/unrelated" } };
  const child = { ...service, dependsOn: [gateway.id] };
  const otherChild = { ...notifications, dependsOn: [gateway.id] };
  const configured = targets(child, otherChild, unrelated, gateway);
  let gatewayStatus = 200;
  let time = start;
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    new Response(null, { status: url.href === gateway.probe.url ? gatewayStatus : 503 }));

  async function poll(times: number, config = configured) {
    for (let count = 0; count < times; count++) {
      await pollMonitoredServices(store, config, () => time);
      time += monitorIntervalMs;
    }
    return store.snapshot();
  }
  const evidence = (records: ReturnType<Store["snapshot"]>) => records.evidence.filter(row => row.source === "dependency_health");
  let records = await poll(3);
  assert.equal(records.incidents.length, 3);
  assert.deepEqual(evidence(records).map(row => row.result.finding), ["healthy", "healthy"]);

  gatewayStatus = 503;
  records = await poll(2);
  assert.equal(records.incidents.length, 3);
  assert.deepEqual(evidence(records).slice(-2).map(row => row.result.finding), ["inconclusive", "inconclusive"]);
  records = await poll(2);
  const upstream = records.incidents.find(row => row.resource_id === gateway.id)!;
  const clients = records.incidents.filter(row => [child.id, otherChild.id].includes(String(row.resource_id)));
  const overlaps = evidence(records).filter(row => row.result.finding === "overlapping_failure");
  assert.equal(overlaps.length, 2);
  assert.deepEqual(overlaps.map(row => row.incident_id).sort(), clients.map(row => row.id).sort());
  assert.ok(overlaps.every(row => row.result.related_incident_id === upstream.id && row.result.dependency_check.http_status === 503));
  assert.ok(records.hypotheses.every(row => row.status === "supported"));
  assert.ok(clients.every(row => row.parent_incident_id === null));
  assert.equal(records.action_attempts.length, 0);

  gatewayStatus = 200;
  records = await poll(3);
  assert.equal(records.incidents.find(row => row.id === upstream.id)?.state, "RESOLVED");
  assert.ok(records.incidents.filter(row => clients.some(client => client.id === row.id)).every(row => row.state === "OPEN"));
  assert.ok(records.hypotheses.every(row => row.status === "contradicted"));
  assert.ok(records.hypothesis_evidence.every(row => row.type === "contradicts"));
  assert.deepEqual(evidence(records).slice(-2).map(row => row.result.related_incident_id), [null, null]);
  records = await poll(1, targets(service, notifications, unrelated, gateway));
  assert.deepEqual(records.resource_edges.map(row => row.id), ["edge-app-db"]);
  assert.equal(evidence(records).length, 8);
});

test("monitor configuration validates dependency identifiers after reading all services", () => {
  const gateway = { id: "svc-gateway", name: "Gateway", probe: { url: "http://local.test/gateway" } };
  assert.deepEqual(targets({ ...service, dependsOn: [gateway.id] }, gateway)[0].dependsOn, [gateway.id]);
  assert.throws(() => targets({ ...service, dependsOn: [gateway.id] }), /unconfigured service/);
  assert.throws(() => targets({ ...service, dependsOn: [service.id] }), /cannot reference itself/);
  assert.throws(() => targets({ ...service, dependsOn: [gateway.id, gateway.id] }, gateway), /unique service IDs/);
});

test("an open upstream incident alone cannot replace a missing check in the current cycle", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const gateway = { id: "svc-gateway", name: "Gateway", probe: { url: "http://local.test/gateway" } };
  const configured = targets({ ...service, dependsOn: [gateway.id] }, gateway);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await pollMonitoredServices(store, configured, () => start);
  await pollMonitoredServices(store, configured, () => start + monitorIntervalMs);
  const third = start + monitorIntervalMs * 2;
  await new ServiceMonitor(store, configured[1], () => third).poll();
  await pollMonitoredServices(store, configured, () => third);
  const records = store.snapshot();
  assert.equal(records.incidents.length, 2);
  const observation = records.evidence.find(row => row.source === "dependency_health")?.result;
  assert.equal(observation?.finding, "inconclusive");
  assert.equal(observation?.related_incident_id, null);
});

test("the Homepage monitor opens one incident and closes it after a sustained fixture recovery", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-monitor-"));
  const path = join(directory, "runtime.sqlite");
  let store = new Store(path);
  const lab = new Lab();
  let time = start;
  let probe = new ServiceMonitor(store, target, () => time);
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, endpoint);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers, undefined);
    const signal = await lab.observe("health_check");
    return Response.json({ signal, untrusted_body: "must never be saved" }, { status: signal === "passing" ? 200 : 503 });
  });
  async function sample() {
    await probe.poll();
    time += monitorIntervalMs;
  }

  try {
    lab.inject("dependency_down");
    await sample();
    await sample();
    assert.equal(store.snapshot().incidents.length, 0);
    // The failure streak survives a monitor process restart.
    store.close();
    store = new Store(path);
    probe = new ServiceMonitor(store, target, () => time);
    await sample();
    await sample();
    assert.equal(store.snapshot().incidents[0].state, "OPEN");
    assert.equal(store.snapshot().incidents.length, 1);
    assert.equal(store.snapshot().jobs.length, 0);
    assert.equal(store.snapshot().action_attempts.length, 0);

    lab.inject("healthy");
    await sample();
    await sample();
    assert.equal(store.snapshot().incidents[0].state, "OPEN");
    await sample();

    const records = store.snapshot();
    assert.equal(records.incidents.length, 1);
    assert.equal(records.incidents[0].state, "RESOLVED");
    assert.deepEqual(records.events.map(row => row.type), ["http_unhealthy", "http_recovered"]);
    assert.equal(records.incident_events.length, 2);
    assert.equal(records.evidence.length, 2);
    assert.deepEqual((records.evidence[0].result as { http_status: number }[]).map(sample => sample.http_status), [503, 503, 503]);
    assert.deepEqual((records.evidence[1].result as { http_status: number }[]).map(sample => sample.http_status), [200, 200, 200]);
    assert.ok(!JSON.stringify(records).includes("must never be saved"));
    assert.equal(lab.groundTruth().restarts, 0);
    assert.equal(monitorStatus(store, service.id).recent_samples[0].http_status, 200);
  } finally {
    store.close();
    lab.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("duplicate or stale observations cannot open an incident and redirects are not followed", async t => {
  const store = new Store(":memory:");
  let time = start;
  const monitor = new ServiceMonitor(store, target, () => time);
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    assert.equal(init.redirect, "manual");
    return new Response(null, { status: 302, headers: { Location: "http://untrusted.invalid/" } });
  });
  try {
    await Promise.all([monitor.poll(), monitor.poll()]);
    assert.equal(monitorStatus(store, service.id).recent_samples.length, 1);
    time += monitorIntervalMs;
    await monitor.poll();
    time += 3 * monitorIntervalMs;
    await monitor.poll();
    assert.equal(monitorStatus(store, service.id).consecutive_failures, 1);
    assert.equal(monitorStatus(store, service.id).recent_samples[0].http_status, 302);
    assert.equal(store.snapshot().incidents.length, 0);
  } finally { store.close(); }
});

test("the monitor migration preserves fixture records in a v1 database", () => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-v1-"));
  const path = join(directory, "runtime.sqlite");
  try {
    const old = new DatabaseSync(path);
    old.exec(readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8"));
    old.exec(`PRAGMA user_version=1;
      INSERT INTO events VALUES ('old-event','manual','existing','unhealthy','svc-app',1800000000000)`);
    old.close();
    const store = new Store(path);
    try {
      assert.equal(store.snapshot().events[0].id, "old-event");
      assert.equal(monitorStatus(store, service.id).recent_samples.length, 0);
      assert.equal(store.get<{ user_version: number }>("PRAGMA user_version")?.user_version, 3);
    } finally { store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

for (const scenario of ["stopped", "direct_healthy", "stale_state"] as const) {
  test("Homepage hypotheses distinguish " + scenario + " and link supporting evidence", async t => {
    const directory = mkdtempSync(join(tmpdir(), "cyberbaca-diagnosis-"));
    const stateFile = join(directory, service.id + ".json");
    const upstream = "http://127.0.0.1:3000/";
    const store = new Store(":memory:");
    let time = start;
    let directCalls = 0;
    const wasStopped = scenario !== "direct_healthy";
    const selector = { name: "homepage", project: "homepage", service: "homepage" };
    const configured = targets({ ...service, upstream: { url: upstream }, container: selector });
    const monitor = new ServiceMonitor(store, configured[0], () => time);
    const lab = new Lab();
    const runtime = new Runtime(store, lab, {
      async decide() { assert.fail("HTTP-service jobs must not invoke fixture model decisions"); }
    }, { clock: () => time, readMonitorTargets: async () => configured, monitorTelemetryDir: directory });
    const date = (timestamp: number) => new Date(timestamp).toISOString();
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      assert.equal(init.redirect, "manual");
      if (url.href === upstream) {
        directCalls++;
        assert.equal(init.headers, undefined);
        if (wasStopped) throw new Error("fixture refused connection");
        return new Response(null, { status: 200 });
      }
      assert.equal(url.href, endpoint);
      return new Response(null, { status: 502 });
    });
    try {
      writeFileSync(stateFile, JSON.stringify({
        state: wasStopped ? "exited" : "running",
        container_name: selector.name, project: selector.project, service: selector.service,
        started_at: date(start - 90_000),
        finished_at: date(wasStopped ? start - 1000 : 0),
        observed_at: date(scenario === "stale_state" ? start - 100_000 : start + 2 * monitorIntervalMs),
        ignored: "must never be saved"
      }));
      for (let count = 0; count < 4; count++) { await monitor.poll(); time += monitorIntervalMs; }

      assert.equal(store.snapshot().hypotheses.length, 0);
      assert.equal(store.snapshot().jobs[0].status, "queued");
      assert.equal(await runtime.tick(), true);
      assert.equal(await runtime.tick(), false);
      const records = store.snapshot();
      assert.equal(records.incidents.length, 1);
      assert.equal(records.hypotheses.length, 3);
      assert.equal(directCalls, 1);
      assert.equal(records.action_attempts.length, 0);
      assert.equal(records.jobs[0].status, "done");
      assert.equal(records.incidents[0].state, "INVESTIGATING");
      const supported = records.hypotheses.filter(row => row.status === "supported");
      if (scenario === "stale_state") {
        assert.equal(supported.length, 0);
      } else {
        assert.equal(supported.length, 1);
        assert.match(String(supported[0].claim), scenario === "stopped" ? /container was stopped/ : /responded directly/);
        const link = records.hypothesis_evidence.find(row => row.hypothesis_id === supported[0].id && row.type === "supports");
        const observation = records.evidence.find(row => row.id === link?.evidence_id);
        assert.equal(observation?.source, scenario === "stopped" ? "container_state" : "upstream_http");
      }
      assert.ok(!JSON.stringify(records).includes("must never be saved"));
    } finally { store.close(); lab.close(); rmSync(directory, { recursive: true, force: true }); }
  });
}

test("one config can add a second monitored service and keep its failure streak separate", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cyberbaca-monitor-config-"));
  const file = join(directory, "monitors.json");
  const read = monitorConfigReader(file);
  const store = new Store(":memory:");
  const lab = new Lab();
  let time = start;
  const hosts: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    hosts.push(request.headers.host);
    response.writeHead(request.url === "/upstream" ? 200 : 503).end();
  });
  t.after(() => {
    server.close();
    store.close();
    lab.close();
    rmSync(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  try { await once(server, "listening"); } catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      t.skip("Loopback sockets are unavailable");
      return;
    }
    throw error;
  }
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const second = {
    id: "svc-second", name: "Second service", probe: { url: "http://second.test:" + address.port + "/health", connectAddress: "127.0.0.1" },
    upstream: { url: "http://second.test:" + address.port + "/upstream", connectAddress: "127.0.0.1", hostHeader: "second.test" }
  };
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.href, endpoint);
    return new Response(null, { status: 200 });
  });
  async function poll() {
    await Promise.all((await read()).map(entry => new ServiceMonitor(store, entry, () => time).poll()));
    time += monitorIntervalMs;
  }
  writeFileSync(file, JSON.stringify({ services: [service] }));
  await poll();
  writeFileSync(file, JSON.stringify({ services: [service, second] }));
  for (let count = 0; count < 3; count++) await poll();
  assert.equal(monitorStatus(store, service.id).consecutive_successes, 4);
  assert.equal(monitorStatus(store, second.id).consecutive_failures, 3);
  const records = store.snapshot();
  assert.equal(records.incidents.length, 1);
  assert.equal(records.incidents[0].resource_id, second.id);
  assert.ok(records.resources.some(row => row.id === second.id && row.name === second.name));
  assert.equal(records.jobs[0].status, "queued");
  const runtime = new Runtime(store, lab, scripted, { clock: () => time, readMonitorTargets: read });
  assert.equal(await runtime.tick(), true);
  const diagnosed = store.snapshot();
  assert.equal(diagnosed.jobs[0].status, "done");
  assert.match(String(diagnosed.hypotheses[0].claim), /Second service responded directly/);
  assert.equal(diagnosed.hypotheses[0].status, "supported");
  t.mock.method(console, "error", () => {});
  writeFileSync(file, "{");
  await poll();
  assert.equal(monitorStatus(store, service.id).consecutive_successes, 5);
  assert.equal(monitorStatus(store, second.id).consecutive_failures, 4);
  assert.throws(() => targets(service, service), /duplicated/);
  assert.deepEqual(hosts, [
    "second.test:" + address.port, "second.test:" + address.port, "second.test:" + address.port,
    "second.test", "second.test:" + address.port
  ]);
});

test("recovery fences out service diagnostic writes after a worker loses its lease", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  let time = start;
  let proxyHealthy = false;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const direct = "http://127.0.0.1:3000/";
  const configured = targets({ ...service, upstream: { url: direct } });
  const monitor = new ServiceMonitor(store, configured[0], () => time);
  const runtime = new Runtime(store, lab, scripted, { clock: () => time, readMonitorTargets: async () => configured });
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.href === direct) {
      started.resolve();
      await release.promise;
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: proxyHealthy ? 200 : 502 });
  });
  async function poll() { await monitor.poll(); time += monitorIntervalMs; }
  try {
    for (let n = 0; n < 3; n++) await poll();
    const inFlight = runtime.tick();
    await started.promise;
    try {
      proxyHealthy = true;
      for (let n = 0; n < 3; n++) await poll();
    } finally { release.resolve(); await inFlight; }
    const records = store.snapshot();
    assert.equal(records.incidents[0].state, "RESOLVED");
    assert.equal(records.jobs[0].status, "done");
    assert.equal(records.hypotheses.length, 0);
  } finally { store.close(); lab.close(); }
});

test("the scheduler reclaims an interrupted service diagnosis and records its evidence once", async t => {
  const store = new Store(":memory:");
  const lab = new Lab();
  let time = start;
  let directCount = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const direct = "http://127.0.0.1:3000/";
  const configured = targets({ ...service, upstream: { url: direct } });
  const monitor = new ServiceMonitor(store, configured[0], () => time);
  const options = { clock: () => time, readMonitorTargets: async () => configured };
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.href !== direct) return new Response(null, { status: 502 });
    directCount++;
    if (directCount === 1) {
      started.resolve();
      await release.promise;
    }
    return new Response(null, { status: 200 });
  });
  try {
    for (let n = 0; n < 3; n++) { await monitor.poll(); time += monitorIntervalMs; }
    const interrupted = new Runtime(store, lab, scripted, options).tick();
    await started.promise;
    try {
      time += 45_001;
      assert.equal(await new Runtime(store, lab, scripted, options).tick(), true);
    } finally { release.resolve(); await interrupted; }
    const records = store.snapshot();
    assert.equal(directCount, 2);
    assert.equal(records.jobs[0].attempt_count, 2);
    assert.equal(records.jobs[0].status, "done");
    assert.equal(records.evidence.filter(row => row.source === "upstream_http").length, 1);
    assert.equal(records.hypotheses.length, 1);
  } finally { store.close(); lab.close(); }
});
