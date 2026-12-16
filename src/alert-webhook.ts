import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { ingestAlertmanager, InvalidAlertNotification, readAlertNotification } from "./alertmanager.ts";
import { readDiskConfig } from "./disk-pressure.ts";
import type { Store } from "./store.ts";

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

function respond(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function createAlertWebhook(store: Store, diskConfig: string, token: string) {
  if (!/^[\x21-\x7e]{32,128}$/.test(token)) throw new Error("Set a 32 to 128 character alert token");
  const expected = digest("Bearer " + token);
  return createServer({ headersTimeout: 5000, requestTimeout: 8000, connectionsCheckingInterval: 1000 }, async (request, response) => {
    if (request.url === "/ready" && request.method === "GET") {
      respond(response, 204);
      return;
    }
    if (request.url !== "/alerts/alertmanager") {
      respond(response, 404);
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      respond(response, 405);
      return;
    }
    if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ""))) {
      response.setHeader("WWW-Authenticate", "Bearer");
      respond(response, 401, { error: "Unauthorized" });
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
      respond(response, 415, { error: "Use application/json" });
      return;
    }
    try {
      const payload = await readAlertNotification(request.iterator({ destroyOnReturn: false }));
      const config = await readDiskConfig(diskConfig);
      respond(response, 200, { results: ingestAlertmanager(store, payload, config.resource) });
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof InvalidAlertNotification) {
        response.setHeader("Connection", "close");
        respond(response, error.status, { error: error.message });
      } else {
        respond(response, 503, { error: "Alert intake is unavailable" });
      }
    }
  });
}
