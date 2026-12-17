import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { ApplicationLog } from "./application-log.ts";
import { Lab, scenarios } from "./lab.ts";
import type { Scenario } from "./lab.ts";
import { tools } from "../src/domain.ts";
import type { Tool } from "../src/domain.ts";

const operatorKey = process.env.SRE_BROKER_TOKEN;
const evaluatorKey = process.env.SRE_EVAL_TOKEN;
if (!operatorKey || !evaluatorKey || operatorKey.length < 16 || evaluatorKey.length < 16 || operatorKey === evaluatorKey) {
  throw new Error("Set distinct SRE_BROKER_TOKEN and SRE_EVAL_TOKEN values of at least 16 characters");
}

function authenticated(header: string | undefined, secret: string) {
  const given = Buffer.from(header ?? "");
  const expected = Buffer.from("Bearer " + secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

const lab = new Lab();
const applicationLog = new ApplicationLog();
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = request.method;
    const authorization = request.headers.authorization;
    if (method === "GET" && path === "/ready") return json(response, 200, { fixture: "cyberbaca-v1" });
    if (method === "GET" && path === "/app") {
      const signal = lab.application();
      applicationLog.recordStatus(signal);
      return json(response, signal === "healthy" ? 200 : 503, { signal });
    }
    if (method === "GET" && path === "/health") {
      const signal = await lab.observe("health_check");
      return json(response, signal === "passing" ? 200 : 503, { signal });
    }
    if (method === "GET" && path.startsWith("/diagnostics/")) {
      const tool = path.slice("/diagnostics/".length) as Tool;
      if (tool === "application") {
        applicationLog.recordStatus(lab.application());
        return json(response, 200, { signal: applicationLog.latestStatus() });
      }
      if (tools.includes(tool)) return json(response, 200, { signal: await lab.observe(tool) });
    }
    if (path === "/broker/restart-database" && (method === "POST" || method === "GET")) {
      if (!authenticated(authorization, operatorKey)) return json(response, 403, { error: "Forbidden" });
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !/^[\da-f-]{36}$/.test(key)) return json(response, 400, { error: "Invalid idempotency key" });
      // The service only exposes this named action. The database is the fixture's own in-memory dependency.
      const received = method === "POST" ? await lab.restartDatabase(key) : await lab.restartReceipt(key);
      return json(response, 200, { received });
    }
    if (path === "/evaluate/scenario" && (method === "POST" || method === "GET")) {
      if (!authenticated(authorization, evaluatorKey)) return json(response, 403, { error: "Forbidden" });
      if (method === "POST") {
        const scenario = url.searchParams.get("name") as Scenario;
        if (!scenarios.includes(scenario)) return json(response, 400, { error: "Unknown scenario" });
        lab.inject(scenario);
      }
      return json(response, 200, lab.groundTruth());
    }
    if (path === "/evaluate/log" && method === "POST") {
      if (!authenticated(authorization, evaluatorKey)) return json(response, 403, { error: "Forbidden" });
      const message = url.searchParams.get("message");
      if (!message || Buffer.byteLength(message) > 256) return json(response, 400, { error: "Invalid fixture log message" });
      applicationLog.recordMessage(message);
      return json(response, 201, { recorded: true });
    }
    return json(response, 404, { error: "Unknown fixture route" });
  } catch {
    return json(response, 500, { error: "Fixture error" });
  }
});
server.requestTimeout = 5000;
server.listen(Number(process.env.SRE_FIXTURE_PORT ?? 7640), process.env.SRE_FIXTURE_BIND ?? "127.0.0.1",
  () => console.log("Fixture ready at " + JSON.stringify(server.address())));
