import { toolSignals } from "./domain.ts";
import type { Fixture, Tool, Verification } from "./domain.ts";

async function boundedJSON(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty fixture response");
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 4096) throw new Error("Fixture response exceeds its limit");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class FixtureClient implements Fixture {
  readonly url: URL;
  readonly token: string | undefined;

  constructor(origin: string, token?: string) {
    this.url = new URL(origin);
    if (this.url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(this.url.hostname) ||
        this.url.username || this.url.password || this.url.pathname !== "/" || this.url.search || this.url.hash) {
      throw new Error("Fixture endpoint must be a loopback HTTP origin");
    }
    this.token = token;
  }

  private async request(path: string, init?: RequestInit, statuses = [200]) {
    const response = await fetch(new URL(path, this.url), { ...init, redirect: "error", signal: AbortSignal.timeout(2500) });
    if (!statuses.includes(response.status)) {
      await response.body?.cancel();
      throw new Error("Fixture request failed");
    }
    return boundedJSON(response);
  }

  async observe(tool: Tool): Promise<string> {
    const { signal } = await this.request("/diagnostics/" + tool);
    if (typeof signal !== "string" || !toolSignals[tool].includes(signal)) throw new Error("Unexpected diagnostic signal");
    return signal;
  }

  async verify(): Promise<Verification> {
    const identity = await this.request("/ready");
    if (identity.fixture !== "cyberbaca-v1") throw new Error("Wrong fixture identity");
    const [database, app, health] = await Promise.all([
      this.observe("database"), this.request("/app", undefined, [200, 503]), this.request("/health", undefined, [200, 503])
    ]);
    if (typeof app.signal !== "string" || !toolSignals.application.includes(app.signal) ||
        typeof health.signal !== "string" || !toolSignals.health_check.includes(health.signal)) {
      throw new Error("Unexpected verification signal");
    }
    return { database: database === "available", service: app.signal === "healthy", originalProbe: health.signal === "passing" };
  }

  private async broker(method: string, key: string) {
    if (!this.token) throw new Error("SRE_BROKER_TOKEN is required to contact the fixture broker");
    const identity = await this.request("/ready");
    if (identity.fixture !== "cyberbaca-v1") throw new Error("Wrong fixture identity");
    const result = await this.request("/broker/restart-database", {
      method, headers: { Authorization: "Bearer " + this.token, "Idempotency-Key": key }
    });
    if (typeof result.received !== "boolean") throw new Error("Invalid broker receipt");
    return result.received;
  }

  restartDatabase(key: string) { return this.broker("POST", key); }
  restartReceipt(key: string) { return this.broker("GET", key); }
}
