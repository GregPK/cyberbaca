import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

export function createOAuthStore(directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cyberbaca")) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || (process.getuid && dir.uid !== process.getuid())) {
    throw new Error("Cyberbaca's OAuth directory must be owned by you and have mode 0700");
  }
  const path = join(directory, "auth.sqlite");
  const file = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Cyberbaca's OAuth database must be a private file owned by you");
    }
  } finally { closeSync(file); }

  function withDatabase<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path, { timeout: 1000 });
    try { return fn(db); } finally { db.close(); }
  }

  withDatabase(db => db.exec(
    "CREATE TABLE IF NOT EXISTS credentials (provider TEXT PRIMARY KEY, credential TEXT NOT NULL, type TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY, device_id TEXT NOT NULL);"
  ));

  async function transaction<T>(fn: (db: DatabaseSync) => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    const signal = options?.signal;
    const db = new DatabaseSync(path);
    const deadline = performance.now() + 30_000;
    try {
      // Pi refreshes inside this transaction. Retry lock acquisition asynchronously so
      // another caller in this process can finish its refresh and commit.
      while (true) {
        signal?.throwIfAborted();
        try { db.exec("BEGIN IMMEDIATE"); break; } catch (error) {
          if ((error as { errcode?: number }).errcode !== 5 || performance.now() >= deadline) throw error;
          await sleep(100, undefined, { signal });
        }
      }
      try {
        const result = await fn(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally { db.close(); }
  }

  function read(db: DatabaseSync, providerId: string): Credential | undefined {
    const row = db.prepare("SELECT credential FROM credentials WHERE provider=?").get(providerId);
    return row ? JSON.parse(String(row.credential)) as Credential : undefined;
  }

  const credentials: CredentialStore = {
    async read(providerId, options) {
      options?.signal?.throwIfAborted();
      return withDatabase(db => read(db, providerId));
    },
    async list(options) {
      options?.signal?.throwIfAborted();
      return withDatabase(db => db.prepare("SELECT provider AS providerId, type FROM credentials").all() as CredentialInfo[]);
    },
    async modify(providerId, fn, options) {
      return transaction(async db => {
        const current = read(db, providerId);
        const replacement = await fn(current);
        if (!replacement) return current;
        db.prepare("INSERT OR REPLACE INTO credentials VALUES (?, ?, ?)")
          .run(providerId, JSON.stringify(replacement), replacement.type);
        return replacement;
      }, options);
    },
    async delete(providerId, options) {
      await transaction(async db => { db.prepare("DELETE FROM credentials WHERE provider=?").run(providerId); }, options);
    }
  };

  function installationId() {
    return withDatabase(db => {
      db.prepare("INSERT OR IGNORE INTO installation VALUES (1, ?)").run(randomUUID());
      return String(db.prepare("SELECT device_id FROM installation WHERE id=1").get()?.device_id);
    });
  }

  return { credentials, installationId };
}

export async function chatgptModels() {
  const { createModels } = await import("@earendil-works/pi-ai");
  const { openaiProvider } = await import("@earendil-works/pi-ai/providers/openai");
  const provider = openaiProvider();
  const { credentials, installationId } = createOAuthStore();
  const models = createModels({ credentials });
  models.setProvider({ ...provider, auth: { oauth: provider.auth.oauth } });
  return { models, credentials, installationId };
}

export async function chatgptAuth(command: string | undefined) {
  if (command !== "login" && command !== "logout") throw new Error("Use auth login or auth logout");
  if (command === "login" && !process.stdin.isTTY) throw new Error("Run auth login in an interactive terminal");
  const { models, installationId } = await chatgptModels();
  if (command === "logout") {
    await models.logout("openai");
    console.log("Removed Cyberbaca's saved ChatGPT sign-in");
    return;
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const timeout = AbortSignal.timeout(300_000);
  try {
    await models.login("openai", "oauth", {
      signal: timeout,
      async prompt(prompt) {
        const options = { signal: prompt.signal ?? timeout };
        if (prompt.type !== "select") return terminal.question(prompt.message + " ", options);
        const choices = prompt.options.map(choice => choice.id + " (" + choice.label + ")").join(", ");
        const answer = await terminal.question(prompt.message + "\n" + choices + "\n> ", options);
        return answer.trim() || prompt.options[0]?.id || "";
      },
      notify(event) {
        if (event.type === "auth_url") {
          console.log("Open this link to sign in with ChatGPT\n" + event.url);
          if (event.instructions) console.log(event.instructions);
        } else if (event.type === "device_code") {
          console.log("Open " + event.verificationUri + " and enter " + event.userCode);
        } else {
          console.log(event.message);
        }
      }
    }, { getDeviceId: installationId });
    console.log("Cyberbaca's ChatGPT sign-in is ready");
  } finally { terminal.close(); }
}
