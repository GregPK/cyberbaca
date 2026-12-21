import { createHash } from "node:crypto";
import { request } from "node:http";
import type { MonitorTarget } from "./monitor-config.ts";

export const restartContract = "restart_container";
export type ContainerIdentity = { id: string; state: string; startedAt: string };
export type RestartArguments = { resource: string; fingerprint: string; container: ContainerIdentity };

export function restartFingerprint(target: MonitorTarget) {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

export function restartDigest(args: RestartArguments) {
  return createHash("sha256").update(JSON.stringify(args)).digest("hex");
}

export function validIdentity(value: unknown): value is ContainerIdentity {
  const identity = value as ContainerIdentity | null;
  return Boolean(identity && typeof identity.id === "string" && /^[a-f0-9]{64}$/.test(identity.id) &&
    ["running", "exited"].includes(identity.state) && typeof identity.startedAt === "string" &&
    Number.isFinite(Date.parse(identity.startedAt)));
}

export function validRestartArguments(value: unknown): value is RestartArguments {
  const args = value as RestartArguments | null;
  return Boolean(args && typeof args.resource === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(args.resource) &&
    typeof args.fingerprint === "string" && /^[a-f0-9]{64}$/.test(args.fingerprint) && validIdentity(args.container));
}

export interface RemediationBroker {
  inspect(resource: string): Promise<ContainerIdentity | null>;
  restart(key: string, args: RestartArguments): Promise<boolean>;
  receipt(key: string, args: RestartArguments): Promise<boolean>;
}

// Only a bounded JSON response from a local Unix socket is accepted.
export function socketRequest(socketPath: string, path: string, method: string, body?: unknown, timeout = 5000,
  maxBytes = 4096): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ socketPath, path, method, agent: false, signal: AbortSignal.timeout(timeout),
      ...(data && { headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }) }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) res.destroy(new Error("Broker response too large"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

export class SocketRemediationBroker implements RemediationBroker {
  readonly socket: string;
  constructor(socket: string) { this.socket = socket; }

  async inspect(resource: string) {
    const result = await socketRequest(this.socket, "/inspect/" + encodeURIComponent(resource), "GET");
    if (result.status === 404) return null;
    if (result.status !== 200) throw new Error("Container inspection unavailable");
    const identity = JSON.parse(result.body);
    if (!validIdentity(identity)) throw new Error("Invalid container identity");
    return identity;
  }

  private async invoke(key: string, args: RestartArguments, method: string) {
    const result = await socketRequest(this.socket, "/restart/" + encodeURIComponent(key), method, args, 25_000);
    if (result.status === 409) return false;
    if (result.status !== 200) throw new Error("Restart receipt unavailable");
    const receipt = JSON.parse(result.body);
    if (receipt.received !== true) throw new Error("Invalid restart receipt");
    return true;
  }

  restart(key: string, args: RestartArguments) { return this.invoke(key, args, "POST"); }
  receipt(key: string, args: RestartArguments) { return this.invoke(key, args, "GET"); }
}
