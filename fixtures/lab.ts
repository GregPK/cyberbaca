import { DatabaseSync } from "node:sqlite";
import type { Fixture, Tool, Verification } from "../src/domain.ts";

export const scenarios = ["healthy", "dependency_down", "crash_loop", "bad_credentials", "dns_failure",
  "bad_health_check", "restart_without_recovery"] as const;
export type Scenario = typeof scenarios[number];

export class Lab implements Fixture {
  readonly db: DatabaseSync;
  private dependency: DatabaseSync | null = null;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS fixture_state (
        id INTEGER PRIMARY KEY, scenario TEXT NOT NULL, db_online INTEGER NOT NULL, restarts INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO fixture_state VALUES (1, 'healthy', 1, 0);
      CREATE TABLE IF NOT EXISTS restart_receipts (key TEXT PRIMARY KEY);
    `);
  }

  private stopDependency() {
    this.dependency?.close();
    this.dependency = null;
  }

  private connectDependency() {
    if (!this.groundTruth().db_online) {
      this.stopDependency();
      return null;
    }
    if (!this.dependency) {
      this.dependency = new DatabaseSync(":memory:");
      this.dependency.exec("CREATE TABLE application_data (value TEXT NOT NULL); INSERT INTO application_data VALUES ('fixture')");
    }
    return this.dependency;
  }

  close() { this.stopDependency(); this.db.close(); }

  inject(scenario: Scenario) {
    if (!scenarios.includes(scenario)) throw new Error("Unrecognized fixture scenario");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE fixture_state SET scenario=?, db_online=?, restarts=0 WHERE id=1")
        .run(scenario, Number(!["dependency_down", "restart_without_recovery"].includes(scenario)));
      this.db.exec("DELETE FROM restart_receipts; COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.stopDependency();
  }

  groundTruth() {
    return this.db.prepare("SELECT scenario, db_online, restarts FROM fixture_state WHERE id=1").get() as {
      scenario: Scenario; db_online: number; restarts: number;
    };
  }

  application(): string {
    const { scenario, db_online } = this.groundTruth();
    if (scenario === "crash_loop") return "container_unavailable";
    if (scenario === "dns_failure") return "dns_error";
    if (scenario === "bad_credentials") return "authentication_failed";
    if (!db_online || scenario === "restart_without_recovery") return "dependency_unavailable";
    return this.connectDependency()?.prepare("SELECT value FROM application_data").get() ? "healthy" : "dependency_unavailable";
  }

  async observe(tool: Tool): Promise<string> {
    const { scenario } = this.groundTruth();
    switch (tool) {
      case "database": return this.connectDependency()?.prepare("SELECT 1").get() ? "available" : "unavailable";
      case "application": return this.application();
      case "container": return scenario === "crash_loop" ? "crash_loop" : "running";
      case "dns": return scenario === "dns_failure" ? "unresolved" : "resolved";
      case "health_check": return scenario !== "bad_health_check" && this.application() === "healthy" ? "passing" : "failing";
    }
  }

  async verify(): Promise<Verification> {
    return {
      database: await this.observe("database") === "available",
      service: this.application() === "healthy",
      originalProbe: await this.observe("health_check") === "passing"
    };
  }

  async restartDatabase(key: string) {
    if (!/^[\da-f-]{36}$/.test(key)) throw new Error("Invalid fixture action key");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT key FROM restart_receipts WHERE key=?").get(key)) {
        this.db.exec("COMMIT");
        return true;
      }
      if (this.groundTruth().db_online) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db.prepare("INSERT INTO restart_receipts VALUES (?)").run(key);
      this.stopDependency();
      this.db.exec("UPDATE fixture_state SET db_online=1, restarts=restarts+1 WHERE id=1");
      this.connectDependency();
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async restartReceipt(key: string) {
    return Boolean(this.db.prepare("SELECT key FROM restart_receipts WHERE key=?").get(key));
  }
}
