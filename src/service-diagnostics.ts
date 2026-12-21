import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { request } from "node:http";
import { lookup } from "node:dns/promises";
import { createConnection, isIP } from "node:net";
import { join } from "node:path";
import type { HttpProbe, MonitorTarget } from "./monitor-config.ts";
import { logSignatures } from "./service-investigation.ts";
import type { LogSignature, ServiceObservation, ServiceTool } from "./service-investigation.ts";

export type HttpSample = {
  timestamp: number;
  endpoint: string;
  http_status: number | null;
  latency_ms: number;
  outcome: "healthy" | "http_error" | "timeout" | "connection_error";
};

function probeVirtualHost(probe: HttpProbe, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    // Node's Fetch implementation can replace Host with the IP from the URL.
    // Send an explicit HTTP request so the proxy receives the intended host.
    const outgoing = request(probe.target, {
      method: "GET", headers: { Host: probe.hostHeader!, "Cache-Control": "no-store" }, signal, agent: false
    }, response => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

export async function probeHttp(probe: HttpProbe, clock: () => number): Promise<HttpSample> {
  const began = performance.now();
  const timeout = AbortSignal.timeout(5000);
  let status: number | null = null;
  let outcome: HttpSample["outcome"];
  try {
    if (probe.hostHeader) {
      status = await probeVirtualHost(probe, timeout);
    } else {
      const response = await fetch(probe.target, { method: "GET", redirect: "manual", signal: timeout, cache: "no-store" });
      status = response.status;
      void response.body?.cancel().catch(() => undefined);
    }
    outcome = status >= 200 && status < 300 ? "healthy" : "http_error";
  } catch {
    outcome = timeout.aborted ? "timeout" : "connection_error";
  }
  return {
    timestamp: clock(), endpoint: probe.url.href, http_status: status,
    latency_ms: Math.round(performance.now() - began), outcome
  };
}

const containerStates = ["created", "running", "paused", "restarting", "removing", "exited", "dead"] as const;
type ContainerState = typeof containerStates[number];
type ContainerSample = {
  state: ContainerState;
  started_at: string;
  finished_at: string;
  observed_at: string;
};

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));
}

async function readContainerTelemetry(target: MonitorTarget, directory: string | undefined, suffix: string, limit: number) {
  if (!directory || !target.container) return null;
  try {
    const file = await open(join(directory, target.id + suffix), constants.O_RDONLY | constants.O_NONBLOCK);
    let value;
    try {
      if (!(await file.stat()).isFile()) return null;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(limit + 1), 0, limit + 1, 0);
      if (bytesRead > limit) return null;
      value = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally { await file.close(); }
    if (value.container_name !== target.container.name || value.project !== target.container.project ||
        value.service !== target.container.service) return null;
    return value;
  } catch {
    return null;
  }
}

function fresh(value: unknown, at: number): value is string {
  return isTimestamp(value) && Math.abs(Date.parse(value) - at) <= 45_000;
}

export async function readContainerState(target: MonitorTarget, directory: string | undefined, at: number): Promise<ContainerSample | null> {
  const value = await readContainerTelemetry(target, directory, ".json", 1024);
  if (!value || !containerStates.includes(value.state) || !isTimestamp(value.started_at) ||
      !isTimestamp(value.finished_at) || !fresh(value.observed_at, at)) return null;
  return { state: value.state, started_at: value.started_at, finished_at: value.finished_at, observed_at: value.observed_at };
}

type LogSample = { observed_at: string; line_count: number; error_lines: number; warning_lines: number;
  signatures?: Partial<Record<LogSignature, number>> };
type MetricSample = { observed_at: string; cpu_percent: number; memory_percent: number };

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 200;
}

function isPercentage(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100_000;
}

function logSample(value: unknown): LogSample | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (!isTimestamp(row.observed_at) || !isCount(row.line_count) || !isCount(row.error_lines) || !isCount(row.warning_lines) ||
      row.error_lines > row.line_count || row.warning_lines > row.line_count) return null;
  const signatures: Partial<Record<LogSignature, number>> = {};
  if (row.signatures !== undefined) {
    if (!row.signatures || typeof row.signatures !== "object") return null;
    for (const key of logSignatures) {
      const count = (row.signatures as Record<string, unknown>)[key];
      if (!isCount(count) || count > row.line_count) return null;
      signatures[key] = count;
    }
  }
  return { observed_at: row.observed_at, line_count: row.line_count, error_lines: row.error_lines, warning_lines: row.warning_lines,
    ...(Object.keys(signatures).length ? { signatures } : {}) };
}

function metricSample(value: unknown): MetricSample | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (!isTimestamp(row.observed_at) || !isPercentage(row.cpu_percent) || !isPercentage(row.memory_percent)) return null;
  return { observed_at: row.observed_at, cpu_percent: row.cpu_percent, memory_percent: row.memory_percent };
}

type NetworkFinding = { dns: "resolved" | "skipped" | "failed" | "unknown"; tcp: "reachable" | "unreachable" | "unknown" };

async function connectToPort(address: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: address, port });
    const finish = (reachable: boolean) => { socket.destroy(); resolve(reachable); };
    socket.setTimeout(2000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function inspectNetwork(probe: HttpProbe): Promise<NetworkFinding> {
  const hostname = probe.target.hostname.replace(/^\[|\]$/g, "");
  const port = Number(probe.target.port || (probe.target.protocol === "https:" ? 443 : 80));
  let addresses = [hostname];
  const dns: NetworkFinding["dns"] = isIP(hostname) ? "skipped" : "resolved";
  if (dns !== "skipped") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        lookup(hostname, { all: true }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("DNS lookup timed out")), 2000); })
      ]);
      addresses = result.map(row => row.address);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { dns: code === "ENOTFOUND" || code === "EAI_AGAIN" ? "failed" : "unknown", tcp: "unknown" };
    } finally { clearTimeout(timer); }
  }
  if (!addresses.length) return { dns: "unknown", tcp: "unknown" };
  const probes = await Promise.all(addresses.slice(0, 4).map(address => connectToPort(address, port)));
  return { dns, tcp: probes.some(Boolean) ? "reachable" : addresses.length <= 4 ? "unreachable" : "unknown" };
}

export function stateAtHttpCheck(container: ContainerSample | null, at: number): "stopped" | "running" | "unknown" {
  if (!container) return "unknown";
  const started = Date.parse(container.started_at);
  const finished = Date.parse(container.finished_at);
  if (["exited", "dead"].includes(container.state) && finished >= started && finished <= at) return "stopped";
  if (container.state !== "running") return "unknown";
  if (started <= at && finished <= started) return "running";
  if (finished > 0 && finished <= at && at < started) return "stopped";
  return "unknown";
}

export function toolsForService(target: MonitorTarget): ServiceTool[] {
  const tools: ServiceTool[] = [];
  if (target.container) tools.push("container_state");
  if (target.upstream) tools.push("upstream_http");
  if (target.diagnostics?.containerLogs) tools.push("container_logs");
  if (target.diagnostics?.containerMetrics) tools.push("container_metrics");
  if (target.diagnostics?.network) tools.push("network_reachability");
  return tools;
}

export async function inspectServiceTool(tool: ServiceTool, target: MonitorTarget, directory: string | undefined, at: number, clock: () => number) {
  const started = performance.now();
  if (tool === "container_state" && target.container) {
    const sample = await readContainerState(target, directory, at);
    return {
      tool, title: target.name + " container state",
      result: { selector: target.container, sample, state_at_http_check: stateAtHttpCheck(sample, at) },
      observed: sample ? Date.parse(sample.observed_at) : clock(), provenance: "Scoped container state",
      duration: Math.round(performance.now() - started)
    };
  }
  if (tool === "upstream_http" && target.upstream) {
    const sample = await probeHttp(target.upstream, clock);
    return {
      tool, title: "Direct " + target.name + " HTTP check",
      result: { ...sample, timestamp: new Date(sample.timestamp).toISOString() },
      observed: sample.timestamp, provenance: "Direct HTTP probe", duration: sample.latency_ms
    };
  }
  if (tool === "container_logs" && target.diagnostics?.containerLogs) {
    const value = await readContainerTelemetry(target, directory, ".diagnostics.json", 4096);
    const parsed = logSample(value?.logs);
    const sample = parsed && fresh(parsed.observed_at, at) ? parsed : null;
    return { tool, title: target.name + " container log summary", result: { sample },
      observed: sample ? Date.parse(sample.observed_at) : clock(), provenance: "Bounded container log classification",
      duration: Math.round(performance.now() - started) };
  }
  if (tool === "container_metrics" && target.diagnostics?.containerMetrics) {
    const value = await readContainerTelemetry(target, directory, ".diagnostics.json", 4096);
    const parsed = metricSample(value?.metrics);
    const sample = parsed && fresh(parsed.observed_at, at) ? parsed : null;
    return { tool, title: target.name + " container CPU and memory usage",
      result: { sample, thresholds: target.diagnostics.containerMetrics },
      observed: sample ? Date.parse(sample.observed_at) : clock(), provenance: "Scoped Docker statistics",
      duration: Math.round(performance.now() - started) };
  }
  if (tool === "network_reachability" && target.diagnostics?.network) {
    const result = await inspectNetwork(target.probe);
    return { tool, title: target.name + " DNS and TCP reachability",
      result, observed: clock(), provenance: "Configured probe target", duration: Math.round(performance.now() - started) };
  }
  throw new Error("Diagnostic is not configured for this service");
}

export type ServiceToolResult = Awaited<ReturnType<typeof inspectServiceTool>>;

export function serviceObservation(id: string, tool: ServiceTool, result: unknown): ServiceObservation | null {
  if (!result || typeof result !== "object") return null;
  const row = result as Record<string, unknown>;
  if (tool === "container_state" && (row.state_at_http_check === "stopped" || row.state_at_http_check === "running" || row.state_at_http_check === "unknown")) {
    return { id, tool, signal: row.state_at_http_check };
  }
  if (tool === "upstream_http" && (row.outcome === "healthy" || row.outcome === "http_error" || row.outcome === "timeout" || row.outcome === "connection_error")) {
    return { id, tool, signal: row.outcome,
      httpStatus: typeof row.http_status === "number" && Number.isInteger(row.http_status) && row.http_status >= 100 && row.http_status <= 599 ? row.http_status : null };
  }
  if (tool === "container_logs" && "sample" in row) {
    const sample = logSample(row.sample);
    if (!sample && row.sample !== null) return null;
    const signatures = Object.fromEntries(Object.entries(sample?.signatures ?? {}).filter(([, count]) => count > 0));
    const hasSignatures = Object.keys(signatures).length > 0;
    return { id, tool, signal: !sample ? "unknown" : sample.error_lines || hasSignatures ? "errors" : "clear",
      errorLines: sample?.error_lines ?? null, warningLines: sample?.warning_lines ?? null,
      ...(hasSignatures ? { signatures } : {}) };
  }
  if (tool === "container_metrics" && "sample" in row) {
    const sample = metricSample(row.sample);
    if (!sample && row.sample !== null) return null;
    const thresholds = row.thresholds as { cpuPercent?: unknown; memoryPercent?: unknown } | null;
    if (!thresholds || !isPercentage(thresholds.cpuPercent) || thresholds.cpuPercent <= 0 ||
        !isPercentage(thresholds.memoryPercent) || thresholds.memoryPercent <= 0 || thresholds.memoryPercent > 100) return null;
    const cpuHigh = sample && sample.cpu_percent >= thresholds.cpuPercent;
    const memoryHigh = sample && sample.memory_percent >= thresholds.memoryPercent;
    return { id, tool, signal: !sample ? "unknown" : cpuHigh && memoryHigh ? "both_high" :
      cpuHigh ? "cpu_high" : memoryHigh ? "memory_high" : "normal",
      cpuPercent: sample?.cpu_percent ?? null, memoryPercent: sample?.memory_percent ?? null };
  }
  if (tool === "network_reachability" && typeof row.dns === "string" && ["resolved", "skipped", "failed", "unknown"].includes(row.dns) &&
      typeof row.tcp === "string" && ["reachable", "unreachable", "unknown"].includes(row.tcp)) {
    if ((row.dns === "failed" || row.dns === "unknown") && row.tcp !== "unknown") return null;
    return { id, tool, signal: row.dns === "failed" ? "dns_failed" : row.tcp === "reachable" ? "reachable" :
      row.tcp === "unreachable" ? "tcp_failed" : "unknown" };
  }
  return null;
}
