import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import type { HttpProbe, MonitorTarget } from "./monitor-config.ts";
import type { ServiceObservation, ServiceTool } from "./service-investigation.ts";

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

export async function readContainerState(target: MonitorTarget, directory: string | undefined, at: number): Promise<ContainerSample | null> {
  if (!directory || !target.container) return null;
  try {
    const file = await open(join(directory, target.id + ".json"), constants.O_RDONLY | constants.O_NONBLOCK);
    let value;
    try {
      if (!(await file.stat()).isFile()) return null;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(1025), 0, 1025, 0);
      if (bytesRead > 1024) return null;
      value = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally { await file.close(); }
    if (value.container_name !== target.container.name || value.project !== target.container.project ||
        value.service !== target.container.service || !containerStates.includes(value.state) || !isTimestamp(value.started_at) ||
        !isTimestamp(value.finished_at) || !isTimestamp(value.observed_at) ||
        Math.abs(Date.parse(value.observed_at) - at) > 45_000) return null;
    return {
      state: value.state, started_at: value.started_at, finished_at: value.finished_at, observed_at: value.observed_at
    };
  } catch {
    return null;
  }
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
  throw new Error("Diagnostic is not configured for this service");
}

export type ServiceToolResult = Awaited<ReturnType<typeof inspectServiceTool>>;

export function serviceObservation(id: string, tool: ServiceTool, result: ServiceToolResult["result"]): ServiceObservation | null {
  if (tool === "container_state" && "state_at_http_check" in result) {
    return { id, tool, signal: result.state_at_http_check };
  }
  if (tool === "upstream_http" && "outcome" in result) {
    return { id, tool, signal: result.outcome, httpStatus: result.http_status };
  }
  return null;
}
