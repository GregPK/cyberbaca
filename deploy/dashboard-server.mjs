import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { readLiveSnapshot } from "../src/records.ts";
import { operatorApi } from "./operator-api.mjs";

const database = process.env.SRE_DB ?? "/state/runtime.sqlite";
const operator = process.env.SRE_OPERATOR_TOKEN_FILE &&
  operatorApi(database, process.env.SRE_OPERATOR_NAME, process.env.SRE_OPERATOR_TOKEN_FILE);

const files = [
  ["index.html", "text/html; charset=utf-8"],
  ["styles.css", "text/css; charset=utf-8"],
  ["sample-data.js", "text/javascript; charset=utf-8"],
  ["app.js", "text/javascript; charset=utf-8"]
];

const pages = new Map(await Promise.all(files.map(async ([name, type]) => [
  "/" + name, { type, body: await readFile(new URL("../dashboard/" + name, import.meta.url)) }
])));

const spec = await readFile(new URL("../HOMELAB_SRE_SPEC.html", import.meta.url));
pages.set("/", pages.get("/index.html"));
pages.set("/HOMELAB_SRE_SPEC.html", { type: "text/html; charset=utf-8", body: spec });

function serveRecords(request, response) {
  if (operator) response.setHeader("X-Cyberbaca-Operator", process.env.SRE_OPERATOR_NAME);
  let status = 200;
  let body;
  try {
    body = JSON.stringify(readLiveSnapshot(database));
  } catch {
    status = 503;
    body = JSON.stringify({ error: "Live records are unavailable" });
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  }).end(request.method === "HEAD" ? undefined : body);
}

createServer((request, response) => {
  if (operator && request.method === "POST" && (request.url.startsWith("/api/incidents/") || request.url.startsWith("/api/suggestions/"))) {
    void operator(request, response);
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const path = request.url?.split("?")[0];
  if (path === "/api/records") {
    serveRecords(request, response);
    return;
  }
  const page = pages.get(path);
  if (!page) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    "Content-Type": page.type,
    "Content-Length": page.body.length,
    "X-Content-Type-Options": "nosniff"
  }).end(request.method === "HEAD" ? undefined : page.body);
}).listen(7641, "0.0.0.0");
