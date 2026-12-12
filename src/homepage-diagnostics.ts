import { constants } from "node:fs";
import { open } from "node:fs/promises";

export type HttpSample = {
  timestamp: number;
  endpoint: string;
  http_status: number | null;
  latency_ms: number;
  outcome: "healthy" | "http_error" | "timeout" | "connection_error";
};

export function httpEndpoint(value: string) {
  const endpoint = new URL(value);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) {
    throw new Error("Monitor endpoints must use HTTP(S) without credentials, queries, or fragments");
  }
  return endpoint;
}

export async function probeHttp(endpoint: URL, clock: () => number, host?: string): Promise<HttpSample> {
  const began = performance.now();
  const timeout = AbortSignal.timeout(5000);
  let status: number | null = null;
  let outcome: HttpSample["outcome"];
  try {
    const response = await fetch(endpoint, {
      method: "GET", redirect: "manual", signal: timeout, cache: "no-store",
      ...(host ? { headers: { Host: host } } : {})
    });
    status = response.status;
    outcome = response.ok ? "healthy" : "http_error";
    void response.body?.cancel().catch(() => undefined);
  } catch {
    outcome = timeout.aborted ? "timeout" : "connection_error";
  }
  return {
    timestamp: clock(), endpoint: endpoint.href, http_status: status,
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

export async function readHomepageState(path: string | undefined, at: number): Promise<ContainerSample | null> {
  if (!path) return null;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let value;
    try {
      if (!(await file.stat()).isFile()) return null;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(1025), 0, 1025, 0);
      if (bytesRead > 1024) return null;
      value = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally { await file.close(); }
    if (!containerStates.includes(value.state) || !isTimestamp(value.started_at) ||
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
