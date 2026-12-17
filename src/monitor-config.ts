import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

export type HttpProbe = {
  url: URL;
  target: URL;
  hostHeader?: string;
};

export type ContainerSelector = { name: string; project: string; service: string };
export type MonitorTarget = {
  id: string;
  name: string;
  probe: HttpProbe;
  upstream?: HttpProbe;
  container?: ContainerSelector;
  dependsOn?: string[];
};

const validId = /^[a-z][a-z0-9-]{0,62}$/;
const validDockerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const validHostHeader = /^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::\d{1,5})?$/;

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " must be an object");
  return value as Record<string, unknown>;
}

function parseProbe(raw: unknown, label: string): HttpProbe {
  const value = object(raw, label);
  const url = typeof value.url === "string" ? URL.parse(value.url) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(label + ".url must be an HTTP(S) URL without credentials, a query, or a fragment");
  }
  const target = new URL(url.href);
  let hostHeader: string | undefined;
  if (value.connectAddress !== undefined) {
    const version = typeof value.connectAddress === "string" ? isIP(value.connectAddress) : 0;
    if (!version || url.protocol !== "http:") throw new Error(label + ".connectAddress must be an IP and can only override HTTP");
    target.hostname = version === 6 ? "[" + value.connectAddress + "]" : String(value.connectAddress);
    hostHeader = url.host;
  }
  if (value.hostHeader !== undefined) {
    if (url.protocol !== "http:" || typeof value.hostHeader !== "string" || !validHostHeader.test(value.hostHeader)) {
      throw new Error(label + ".hostHeader must be an HTTP host name or IP, optionally with a port");
    }
    hostHeader = value.hostHeader;
  }
  return { url, target, hostHeader };
}

export function parseMonitorConfig(raw: string): MonitorTarget[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Monitor configuration is not valid JSON"); }
  const { services } = object(parsed, "Monitor configuration");
  if (!Array.isArray(services)) throw new Error("Monitor configuration requires a services array");
  const ids = new Set(["svc-app", "svc-db"]);
  const targets = services.map((entry, index): MonitorTarget => {
    const label = "services[" + index + "]";
    const value = object(entry, label);
    if (typeof value.id !== "string" || !validId.test(value.id) || ids.has(value.id)) {
      throw new Error(label + ".id is invalid, reserved, or duplicated");
    }
    ids.add(value.id);
    if (typeof value.name !== "string" || !value.name.trim() || /[\x00-\x1f]/.test(value.name)) {
      throw new Error(label + ".name must be a display name");
    }
    const probe = parseProbe(value.probe, label + ".probe");
    const upstream = value.upstream === undefined ? undefined : parseProbe(value.upstream, label + ".upstream");
    let container: ContainerSelector | undefined;
    if (value.container !== undefined) {
      const selector = object(value.container, label + ".container");
      const { name, project, service } = selector;
      if (typeof name !== "string" || typeof project !== "string" || typeof service !== "string" ||
          ![name, project, service].every(part => validDockerName.test(part))) {
        throw new Error(label + ".container requires valid name, project, and service values");
      }
      container = { name, project, service };
    }
    const dependsOn = value.dependsOn;
    if (dependsOn !== undefined && (!Array.isArray(dependsOn) ||
        !dependsOn.every(id => typeof id === "string" && validId.test(id) && id !== value.id) ||
        new Set(dependsOn).size !== dependsOn.length)) {
      throw new Error(label + ".dependsOn must contain unique service IDs and cannot reference itself");
    }
    return { id: value.id, name: value.name.trim(), probe, upstream, container, ...(dependsOn && { dependsOn }) };
  });
  const configured = new Set(targets.map(target => target.id));
  for (const target of targets) {
    for (const dependency of target.dependsOn ?? []) {
      if (!configured.has(dependency)) throw new Error(target.id + " depends on an unconfigured service: " + dependency);
    }
  }
  return targets;
}

// Keep a last known good configuration so a half-written edit cannot stop active checks.
export function monitorConfigReader(path: string) {
  let previous: string | undefined;
  let targets: MonitorTarget[] = [];
  let lastError: string | undefined;
  return async () => {
    try {
      const next = await readFile(path, "utf8");
      if (next !== previous) {
        targets = parseMonitorConfig(next);
        previous = next;
      }
      lastError = undefined;
    } catch (error) {
      if (previous === undefined) throw error;
      const message = error instanceof Error ? error.message : "Could not read monitor configuration";
      if (message !== lastError) console.error("Keeping the last monitor configuration: " + message);
      lastError = message;
    }
    return targets;
  };
}
