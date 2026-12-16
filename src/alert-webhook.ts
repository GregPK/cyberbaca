import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { ingestAlertmanager, InvalidAlertNotification, readAlertNotification } from "./alertmanager.ts";
import { diskUsagePercent, readDiskConfig, readDiskSample } from "./disk-pressure.ts";
import type { Store } from "./store.ts";

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

function respond(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function createAlertWebhook(store: Store, diskConfig: string, token: string, metricsToken?: string) {
  if (!/^[\x21-\x7e]{32,128}$/.test(token)) throw new Error("Set a 32 to 128 character alert token");
  if (metricsToken !== undefined && (!/^[\x21-\x7e]{32,128}$/.test(metricsToken) || metricsToken === token)) {
    throw new Error("Set a distinct 32 to 128 character metrics token");
  }
  const expected = digest("Bearer " + token);
  const metrics = metricsToken && digest("Bearer " + metricsToken);
  function authorize(response: ServerResponse, authorization: string | undefined, credential: Buffer) {
    if (timingSafeEqual(credential, digest(authorization ?? ""))) return true;
    response.setHeader("WWW-Authenticate", "Bearer");
    respond(response, 401, { error: "Unauthorized" });
    return false;
  }
  return createServer({ headersTimeout: 5000, requestTimeout: 8000, connectionsCheckingInterval: 1000 }, async (request, response) => {
    if (request.url === "/ready" && request.method === "GET") {
      respond(response, 204);
      return;
    }
    if (metrics && request.url === "/metrics" && request.method === "GET") {
      if (!authorize(response, request.headers.authorization, metrics)) return;
      try {
        const config = await readDiskConfig(diskConfig);
        const sample = await readDiskSample(config.path, config.threshold);
        const label = '{resource="' + config.resource + '"}';
        response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
        response.end([
          "# TYPE cyberbaca_disk_used_percent gauge",
          "cyberbaca_disk_used_percent" + label + " " + diskUsagePercent(sample),
          "# TYPE cyberbaca_disk_threshold_percent gauge",
          "cyberbaca_disk_threshold_percent" + label + " " + config.threshold,
          ""
        ].join("\n"));
      } catch {
        respond(response, 503, { error: "Disk metrics are unavailable" });
      }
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
    if (!authorize(response, request.headers.authorization, expected)) return;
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
