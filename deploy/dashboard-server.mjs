import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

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

createServer((request, response) => {
  const page = pages.get(request.url?.split("?")[0]);
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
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
