import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Store } from "../src/store.ts";
import { acknowledgeIncident, confirmOperatorFix, recordOperatorFix } from "../src/operator-response.ts";
import { reviewFixSuggestion } from "../src/runbooks.ts";

function respond(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export function operatorApi(database, name, tokenFile) {
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!/^[\w.@-]{1,80}$/.test(name) || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Set an operator account and a 32-byte hexadecimal operator token");
  }
  const expected = Buffer.from("Bearer " + token);
  const store = new Store(database);
  return async (request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return respond(response, 401, { error: "Invalid operator token" });
    }
    const match = /^\/api\/incidents\/([a-zA-Z0-9-]{1,128})\/(acknowledge|fix|confirm-fix)$/.exec(request.url)
      ?? /^\/api\/suggestions\/([a-zA-Z0-9-]{1,128})\/(review)$/.exec(request.url);
    if (!match) return respond(response, 404, { error: "Unknown operator command" });
    if (request.headers["content-type"] !== "application/json" || request.headers["sec-fetch-site"] === "cross-site") {
      return respond(response, 400, { error: "Expected a same-origin JSON request" });
    }
    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 16384) return respond(response, 413, { error: "Request too large" });
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    } catch {
      return respond(response, 400, { error: "Invalid JSON" });
    }
    const [, id, command] = match;
    try {
      if (command === "acknowledge") return respond(response, 200, acknowledgeIncident(store, id, name));
      if (command === "fix" && typeof body.change === "string" && typeof body.reason === "string") {
        return respond(response, 200, recordOperatorFix(store, id, name, body.change, body.reason));
      }
      if (command === "confirm-fix" && typeof body.fix_id === "string") {
        return respond(response, 200, confirmOperatorFix(store, id, body.fix_id, name));
      }
      if (command === "review" && typeof body.reason === "string") {
        return respond(response, 200, reviewFixSuggestion(store, id, body.decision, name, body.reason));
      }
      return respond(response, 400, { error: "Provide the required fix fields" });
    } catch (error) {
      if (error.code?.startsWith("ERR_SQLITE")) return respond(response, 503, { error: "Incident database unavailable" });
      return respond(response, 409, { error: error.message });
    }
  };
}
