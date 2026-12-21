import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, chmod, unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { parseMonitorConfig } from "./monitor-config.ts";
import type { MonitorTarget } from "./monitor-config.ts";
import { restartDigest, restartFingerprint, socketRequest, validIdentity, validRestartArguments } from "./remediation.ts";
import type { ContainerIdentity } from "./remediation.ts";

export interface DockerRestart {
  inspect(target: MonitorTarget): Promise<ContainerIdentity | null>;
  restart(id: string): Promise<void>;
}

export class DockerSocketRestart implements DockerRestart {
  readonly socket: string;
  constructor(socket = "/var/run/docker.sock") { this.socket = socket; }
  async inspect(target: MonitorTarget) {
    if (!target.container) return null;
    const result = await socketRequest(this.socket, "/containers/" + encodeURIComponent(target.container.name) + "/json",
      "GET", undefined, 5000, 1024 * 1024);
    if (result.status === 404) return null;
    if (result.status !== 200) throw new Error("Docker inspect unavailable");
    const data = JSON.parse(result.body);
    if (data.Name !== "/" + target.container.name || data.Config?.Labels?.["com.docker.compose.project"] !== target.container.project ||
        data.Config?.Labels?.["com.docker.compose.service"] !== target.container.service) return null;
    const identity = { id: data.Id, state: data.State?.Status, startedAt: data.State?.StartedAt };
    return validIdentity(identity) ? identity : null;
  }
  async restart(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid container ID");
    const result = await socketRequest(this.socket, "/containers/" + id + "/restart?t=10", "POST", undefined, 20_000);
    if (result.status !== 204) throw new Error("Docker restart outcome unavailable");
  }
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function createRemediationServer(db: DatabaseSync, targets: () => Promise<MonitorTarget[]>, docker: DockerRestart) {
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, digest TEXT NOT NULL, container TEXT NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  const respond = (res: ServerResponse, status: number, value: unknown = {}) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  };
  return createServer(async (req, res) => {
    try {
      const inspection = /^\/inspect\/([a-z][a-z0-9-]{0,62})$/.exec(req.url ?? "");
      if (req.method === "GET" && inspection) {
        const target = (await targets()).find(row => row.id === inspection[1] && row.remediation);
        const identity = target && await docker.inspect(target);
        return respond(res, identity ? 200 : 404, identity ?? {});
      }
      const restart = /^\/restart\/([a-f0-9-]{36})$/.exec(req.url ?? "");
      if (!restart || !["POST", "GET"].includes(req.method ?? "")) return respond(res, 404);
      const args = await body(req);
      if (!validRestartArguments(args)) return respond(res, 400);
      const key = restart[1];
      const digest = restartDigest(args);
      const existing = () => db.prepare("SELECT * FROM receipts WHERE key=?").get(key);
      const prior = existing();
      if (prior) return respond(res, prior.digest === digest && prior.status === "received" ? 200 : 503,
        { received: prior.digest === digest && prior.status === "received" });
      if (req.method === "GET") return respond(res, 503);
      const target = (await targets()).find(row => row.id === args.resource && row.remediation);
      if (!target || restartFingerprint(target) !== args.fingerprint) return respond(res, 409);
      const identity = await docker.inspect(target);
      if (!identity || JSON.stringify(identity) !== JSON.stringify(args.container)) return respond(res, 409);
      // Persist the intent before the Docker request. A pending receipt is never retried.
      db.exec("BEGIN IMMEDIATE");
      let claimed = false;
      try {
        if (!existing() && !db.prepare("SELECT key FROM receipts WHERE container=? AND status='pending'").get(identity.id) &&
            Number(db.prepare("SELECT count(*) AS count FROM receipts WHERE container=? AND created_at>?").get(identity.id, Date.now() - 3600000)?.count) < 2) {
          db.prepare("INSERT INTO receipts VALUES (?, ?, ?, 'pending', ?)").run(key, digest, identity.id, Date.now());
          claimed = true;
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      if (!claimed) return respond(res, 503);
      await docker.restart(identity.id);
      db.prepare("UPDATE receipts SET status='received' WHERE key=?").run(key);
      return respond(res, 200, { received: true });
    } catch { respond(res, 503); }
  });
}

if (import.meta.main) {
  const socket = process.env.SRE_REMEDIATION_SOCKET ?? "/remediation/broker.sock";
  const config = process.env.SRE_MONITOR_CONFIG ?? "/etc/cyberbaca/monitors.json";
  const db = new DatabaseSync("/broker-state/receipts.sqlite");
  const server = createRemediationServer(db, async () => parseMonitorConfig(await readFile(config, "utf8")), new DockerSocketRestart());
  await unlink(socket).catch(error => { if (error.code !== "ENOENT") throw error; });
  server.listen(socket, async () => { await chmod(socket, 0o660); });
}
