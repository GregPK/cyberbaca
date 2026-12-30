#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { ingestAlertmanager, readAlertNotification } from "./alertmanager.ts";
import { ModelRequestFailure, scripted } from "./domain.ts";
import { readDiskConfig, sampleConfiguredDisk, sampleDisk } from "./disk-pressure.ts";
import { FixtureClient } from "./fixture-client.ts";
import { monitorIntervalMs, monitorStatus, pollMonitoredServices } from "./monitor.ts";
import { monitorConfigReader, parseMonitorConfig } from "./monitor-config.ts";
import { SocketRemediationBroker } from "./remediation.ts";
import { makePiReasoner, makePiServiceReasoner, piModelSettings } from "./pi.ts";
import { Runtime } from "./runtime.ts";
import { Store } from "./store.ts";
import { discoverExistingRunbooks, getRunbook, proposeRunbook, reviewFixSuggestion, reviewRunbook, validateRunbook } from "./runbooks.ts";
import { authorizeRunbookRecovery, revokeRunbookRecovery } from "./runbook-recovery.ts";
import { recoveryReport } from "./recovery-report.ts";
import { ntfyNotifier } from "./handoff.ts";
import { acknowledgeIncident, confirmOperatorFix, recordOperatorFix } from "./operator-response.ts";
import type { ServiceReasoner } from "./service-investigation.ts";

const help = `Usage: npm run --silent sre -- <command> [options]
  run [--once] [--model scripted|pi] [--service-model deterministic|pi]
      [--service-resource ID ...]
  monitor run [--once] | status [RESOURCE_ID]
  disk sample RESOURCE_ID --path DIRECTORY [--threshold PERCENT]
  alert ingest alertmanager (reads a notification from standard input)
  alert serve (serves authenticated notifications on port 7642)
  incident trigger [--resource svc-app|svc-db] [--source manual] [--event-id ID] [--type unhealthy|unavailable]
  incident list | show ID | cancel ID
  incident acknowledge ID
  incident fix ID --change TEXT --reason TEXT
  incident confirm-fix INCIDENT_ID FIX_ID
  action propose INCIDENT_ID | review ID | approve ID | reject ID
  recovery report [RESOURCE_ID] [--snapshot FILE]
  mutations enable | disable
  runbook propose INCIDENT_ID | validate RUNBOOK_ID VALIDATION_INCIDENT_ID
  runbook discover | list | show RUNBOOK_ID | approve RUNBOOK_ID | disable RUNBOOK_ID
  runbook suggestions
  runbook review-fix SUGGESTION_ID accepted|dismissed --reason TEXT
  runbook authorize-recovery RUNBOOK_ID PROOF_ACTION_ID | revoke-recovery RUNBOOK_ID
      [--cooldown-seconds 300] [--max-attempts 1]
  snapshot
  auth login | logout
  eval [--model scripted|pi] [--scenario NAME] [--variant all|baseline|structured|enhanced]
       [--interruption none|after-diagnostic|both]
  eval-recovery [--model scripted|pi] [--trials N]
  eval-runbooks [--model scripted|pi]
  eval-service [--model scripted|pi] [--scenario NAME]
  eval-service --model pi --shadow [--trials N] [--scenario NAME]
  eval-service --model pi --snapshot FILE --incident ID
  shadow-service (reads SRE_SHADOW_RECORDS_URL and SRE_SHADOW_RESOURCES)
Options: --db PATH, --fixture-url HTTP_ORIGIN
Environment: SRE_DB, SRE_FIXTURE_URL, SRE_BROKER_TOKEN, SRE_MONITOR_CONFIG, SRE_MONITOR_TELEMETRY_DIR, SRE_PI_PROVIDER, SRE_PI_MODEL, SRE_PI_AUTH, OPENAI_API_KEY
`;

function print(value: unknown) { console.log(JSON.stringify(value, null, 2)); }

async function runLoop(work: () => Promise<boolean>, interval: number, once: boolean) {
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    while (!stopping.signal.aborted) {
      if (await work()) continue;
      if (once) break;
      await sleep(interval, undefined, { signal: stopping.signal }).catch(error => {
        if (error.name !== "AbortError") throw error;
      });
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    options: {
      db: { type: "string" }, "fixture-url": { type: "string" }, once: { type: "boolean" },
      model: { type: "string", default: "scripted" }, resource: { type: "string", default: "svc-app" },
      "service-model": { type: "string" },
      "service-resource": { type: "string", multiple: true },
      source: { type: "string", default: "manual" }, "event-id": { type: "string" },
      type: { type: "string", default: "unhealthy" }, help: { type: "boolean", short: "h" },
      variant: { type: "string", default: "all" }, scenario: { type: "string" },
      interruption: { type: "string", default: "none" }, snapshot: { type: "string" },
      "cooldown-seconds": { type: "string" }, "max-attempts": { type: "string" },
      change: { type: "string" }, reason: { type: "string" },
      incident: { type: "string" }, shadow: { type: "boolean" }, trials: { type: "string" },
      path: { type: "string" }, threshold: { type: "string", default: "90" }
    },
    allowPositionals: true
  });
  const [command, subcommand, id] = positionals;
  if (values.help || !command) { console.log(help); return; }
  if (!["scripted", "pi"].includes(values.model)) throw new Error("Unknown model mode");
  const serviceModelMode = values["service-model"] ?? (command === "run" ? process.env.SRE_SERVICE_MODEL : undefined) ?? "deterministic";
  if (!["deterministic", "pi"].includes(serviceModelMode)) throw new Error("Unknown service model mode");
  if (values["service-resource"] && (command !== "run" || serviceModelMode !== "pi")) {
    throw new Error("Use --service-resource with run --service-model pi");
  }
  const serviceIds = values["service-resource"] ??
    (command === "run" && serviceModelMode === "pi" ? process.env.SRE_SERVICE_MODEL_RESOURCES?.split(",").map(id => id.trim()) : undefined);
  if (command === "auth") {
    const { chatgptAuth } = await import("./pi-auth.ts");
    await chatgptAuth(subcommand);
    return;
  }
  if (command === "eval") {
    const { evaluate } = await import("../evaluation/evaluate.ts");
    print(await evaluate(values.model === "pi", values.variant, values.scenario, values.interruption));
    return;
  }
  if (command === "eval-recovery") {
    const { evaluateRecovery } = await import("../evaluation/evaluate.ts");
    print(await evaluateRecovery(values.model === "pi", Number(values.trials ?? "1")));
    return;
  }
  if (command === "eval-runbooks") {
    const { evaluateRunbooks } = await import("../evaluation/runbooks.ts");
    print(await evaluateRunbooks(values.model === "pi"));
    return;
  }
  if (command === "eval-service") {
    if (values.shadow || values.trials !== undefined) {
      const trials = Number(values.trials ?? "1");
      if (!values.shadow || values.model !== "pi" || values.snapshot || values.incident ||
          !Number.isSafeInteger(trials) || trials < 1) {
        throw new Error("Use --model pi --shadow with a positive integer --trials and an optional fixture --scenario");
      }
      const { evaluateShadowTrials } = await import("../evaluation/services.ts");
      const result = await evaluateShadowTrials(await makePiServiceReasoner(), trials, values.scenario);
      print({ model: piModelSettings(), ...result });
      return;
    }
    if (values.snapshot || values.incident) {
      if (!values.snapshot || !values.incident || values.scenario || values.model !== "pi") {
        throw new Error("Service replay requires --model pi, --snapshot FILE, and --incident ID");
      }
      const { readFile } = await import("node:fs/promises");
      const { replayService } = await import("../evaluation/service-replay.ts");
      const snapshot = JSON.parse(await readFile(values.snapshot, "utf8"));
      print(await replayService(snapshot, values.incident, await makePiServiceReasoner()));
      return;
    }
    const { evaluateServices } = await import("../evaluation/services.ts");
    print(await evaluateServices(values.model === "pi", values.scenario));
    return;
  }
  if (command === "shadow-service") {
    const { compareServiceIncidents, readServiceRecords } = await import("../evaluation/service-shadow.ts");
    const source = process.env.SRE_SHADOW_RECORDS_URL;
    const resources = (process.env.SRE_SHADOW_RESOURCES ?? "").split(",").map(value => value.trim());
    if (!source || resources.some(value => !/^[a-z][a-z0-9-]{0,62}$/.test(value))) {
      throw new Error("Set SRE_SHADOW_RECORDS_URL and comma-separated SRE_SHADOW_RESOURCES");
    }
    const url = new URL(source);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("The shadow records URL must be an HTTP(S) URL without credentials");
    }
    const path = resolve(values.db ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
      "cyberbaca", "shadow.sqlite"));
    process.umask(0o077);
    const snapshot = await readServiceRecords(url);
    const reasoner: ServiceReasoner = { async decide(context) {
      const model = await makePiServiceReasoner();
      return model.decide(context);
    } };
    for (const report of await compareServiceIncidents(snapshot, new Set(resources), path, reasoner)) {
      console.log(JSON.stringify(report));
    }
    return;
  }
  if (command === "recovery" && subcommand === "report" && values.snapshot) {
    print(recoveryReport(JSON.parse(await readFile(values.snapshot, "utf8")), id));
    return;
  }
  const database = resolve(values.db ?? process.env.SRE_DB ?? ".sre/runtime.sqlite");
  mkdirSync(dirname(database), { mode: 0o700, recursive: true });
  process.umask(0o077);
  const fixture = new FixtureClient(values["fixture-url"] ?? process.env.SRE_FIXTURE_URL ?? "http://127.0.0.1:7640",
    process.env.SRE_BROKER_TOKEN);
  const store = new Store(database);
  try {
    chmodSync(database, 0o600);
    if (command === "recovery" && subcommand === "report") {
      print(recoveryReport(store.snapshot(), id));
      return;
    }
    if (command === "runbook") {
      if (subcommand === "list") print(store.snapshot().service_runbooks);
      else if (subcommand === "suggestions") {
        const records = store.snapshot();
        const active = new Set(records.service_runbooks.filter(row => row.status !== "disabled").map(row => row.id));
        const reviews = new Map(records.audit_events.filter(row => row.type === "runbook_fix_reviewed")
          .map(row => [row.details.suggestion_id, row.details]));
        print(records.audit_events.filter(row => row.type === "runbook_fix_suggested" && active.has(row.details.runbook_id))
          .map(row => ({ suggestion_id: row.id, ...row.details, review: reviews.get(row.id) ?? null })));
      } else if (subcommand === "review-fix" && id && (positionals[3] === "accepted" || positionals[3] === "dismissed")) {
        print(reviewFixSuggestion(store, id, positionals[3], userInfo().username, values.reason ?? ""));
      } else if (subcommand === "discover") print(discoverExistingRunbooks(store));
      else if (subcommand === "show" && id) {
        getRunbook(store, id);
        print(store.snapshot().service_runbooks.find(row => row.id === id));
      } else if (subcommand === "propose" && id) print(proposeRunbook(store, id));
      else if (subcommand === "validate" && id && positionals[3]) print(validateRunbook(store, id, positionals[3]));
      else if (subcommand === "authorize-recovery" && id && positionals[3]) {
        const book = getRunbook(store, id);
        const path = resolve(process.env.SRE_MONITOR_CONFIG ?? "config/monitors.json");
        const target = parseMonitorConfig(await readFile(path, "utf8")).find(row => row.id === book.resource_id);
        if (!target) throw new Error("Runbook resource is not configured");
        print(authorizeRunbookRecovery(store, id, positionals[3], target, userInfo().username, Date.now(), {
          cooldownSeconds: Number(values["cooldown-seconds"] ?? 300), maxAttempts: Number(values["max-attempts"] ?? 1)
        }));
      } else if (subcommand === "revoke-recovery" && id) print(revokeRunbookRecovery(store, id, userInfo().username));
      else if (id && (subcommand === "approve" || subcommand === "disable")) {
        print(reviewRunbook(store, id, subcommand === "approve" ? "approved" : "disabled", userInfo().username));
      } else throw new Error("Use runbook discover, propose, validate, list, show, suggestions, review-fix, approve, disable, authorize-recovery, or revoke-recovery");
      return;
    }
    if (command === "alert" && subcommand === "serve") {
      const diskConfig = process.env.SRE_DISK_CONFIG;
      const tokenFile = process.env.SRE_ALERT_TOKEN_FILE;
      if (!diskConfig || !tokenFile) throw new Error("Set SRE_DISK_CONFIG and SRE_ALERT_TOKEN_FILE");
      await readDiskConfig(diskConfig);
      const { createAlertWebhook } = await import("./alert-webhook.ts");
      const metricsFile = process.env.SRE_METRICS_TOKEN_FILE;
      const metricsToken = metricsFile ? (await readFile(metricsFile, "utf8")).trim() : undefined;
      const server = createAlertWebhook(store, diskConfig, (await readFile(tokenFile, "utf8")).trim(), metricsToken);
      const stop = () => server.close();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try { await once(server.listen(7642, "0.0.0.0"), "close"); }
      finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
      }
      return;
    }
    if (command === "alert") {
      if (subcommand !== "ingest" || id !== "alertmanager" || !process.env.SRE_DISK_CONFIG) {
        throw new Error("Use alert ingest alertmanager with SRE_DISK_CONFIG and a notification on standard input");
      }
      const config = await readDiskConfig(process.env.SRE_DISK_CONFIG);
      print(ingestAlertmanager(store, await readAlertNotification(), config.resource));
      return;
    }
    if (command === "disk") {
      if (subcommand !== "sample" || !id || !values.path) throw new Error("Use disk sample RESOURCE_ID --path DIRECTORY");
      print(await sampleDisk(store, id, values.path, Number(values.threshold)));
      return;
    }
    const monitorConfigPath = resolve(process.env.SRE_MONITOR_CONFIG ?? "config/monitors.json");
    const readMonitorTargets = monitorConfigReader(monitorConfigPath);
    if (command === "monitor") {
      if (subcommand === "status") {
        const targets = await readMonitorTargets();
        if (id && !targets.some(target => target.id === id)) throw new Error("Monitor resource is not configured");
        print(id ? monitorStatus(store, id) : targets.map(target => monitorStatus(store, target.id)));
      } else if (subcommand === "run") {
        const diskConfig = process.env.SRE_DISK_CONFIG;
        let lastDiskError: string | undefined;
        await runLoop(async () => {
          const targets = await readMonitorTargets();
          const samples = await pollMonitoredServices(store, targets);
          let diskSample: Awaited<ReturnType<typeof sampleConfiguredDisk>> | undefined;
          if (diskConfig) {
            try {
              diskSample = await sampleConfiguredDisk(store, diskConfig);
              lastDiskError = undefined;
            } catch (error) {
              const message = error instanceof Error ? error.message : "Could not read disk usage";
              if (message !== lastDiskError) console.error("Disk monitor: " + message);
              lastDiskError = message;
            }
          }
          if (values.once) print(diskSample ? [...samples, { resource: diskSample.resource, sample: diskSample }] : samples);
          return false;
        }, monitorIntervalMs, values.once ?? false);
      } else {
        throw new Error("Use monitor run or monitor status");
      }
      return;
    }
    const reasoner = command === "run" && values.model === "pi" ? await makePiReasoner() : scripted;
    if (serviceIds) {
      const targets = await readMonitorTargets();
      const unknown = serviceIds.find(id => !targets.some(target => target.id === id));
      if (unknown !== undefined) throw new Error("Model-led service is not configured: " + unknown);
    }
    let serviceModel: ServiceReasoner | undefined;
    const serviceReasoner: ServiceReasoner = {
      async decide(context) {
        if (!serviceModel) {
          try { serviceModel = await makePiServiceReasoner(); }
          catch { throw new ModelRequestFailure("Could not initialize the service model", false); }
        }
        return serviceModel.decide(context);
      }
    };
    const runtime = new Runtime(store, fixture, reasoner, {
      readMonitorTargets,
      monitorTelemetryDir: resolve(process.env.SRE_MONITOR_TELEMETRY_DIR ?? ".monitor-telemetry"),
      serviceReasoner: command === "run" && serviceModelMode === "pi" ? serviceReasoner : undefined,
      modelServiceIds: serviceIds && new Set(serviceIds),
      diskConfigPath: process.env.SRE_DISK_CONFIG,
      notifyOperator: command === "run" && process.env.SRE_NTFY_URL ?
        ntfyNotifier(process.env.SRE_NTFY_URL, process.env.SRE_DASHBOARD_URL ?? "", process.env.SRE_NTFY_TOKEN_FILE) : undefined,
      remediationBroker: process.env.SRE_REMEDIATION_SOCKET ? new SocketRemediationBroker(process.env.SRE_REMEDIATION_SOCKET) : undefined,
      readRemediationTargets: async () => parseMonitorConfig(await readFile(monitorConfigPath, "utf8"))
    });
    if (command === "run") {
      await runLoop(() => runtime.tick(), 250, values.once ?? false);
    } else if (command === "incident" && subcommand === "trigger") {
      print(runtime.ingest({
        source: values.source, sourceId: values["event-id"] ?? randomUUID(),
        resource: values.resource, type: values.type
      }));
    } else if (command === "incident" && subcommand === "list") {
      print(store.snapshot().incidents);
    } else if (command === "incident" && subcommand === "show" && id) {
      const records = store.snapshot();
      if (!records.incidents.some(row => row.id === id)) throw new Error("Incident not found");
      const actionIds = new Set(records.action_attempts.filter(row => row.incident_id === id).map(row => row.id));
      const hypothesisIds = new Set(records.hypotheses.filter(row => row.incident_id === id).map(row => row.id));
      const eventIds = new Set(records.incident_events.filter(row => row.incident_id === id).map(row => row.event_id));
      print(Object.fromEntries(Object.entries(records).map(([table, rows]) => [table,
        rows.filter(row => row.incident_id === id || (table === "incidents" && row.id === id) ||
          actionIds.has(row.action_attempt_id) || hypothesisIds.has(row.hypothesis_id) ||
          (table === "events" && eventIds.has(row.id)) ||
          (table === "service_runbooks" && (row.source_incident_id === id || row.validation_incident_id === id)))
      ])));
    } else if (command === "incident" && subcommand === "acknowledge" && id) {
      print(acknowledgeIncident(store, id, userInfo().username));
    } else if (command === "incident" && subcommand === "fix" && id) {
      print(recordOperatorFix(store, id, userInfo().username, values.change ?? "", values.reason ?? ""));
    } else if (command === "incident" && subcommand === "confirm-fix" && id && positionals[3]) {
      print(confirmOperatorFix(store, id, positionals[3], userInfo().username));
    } else if (command === "incident" && subcommand === "cancel" && id) {
      runtime.cancel(id);
    } else if (command === "action" && subcommand === "propose" && id) {
      print(await runtime.proposeServiceRestart(id));
    } else if (command === "action" && subcommand === "review" && id) {
      print(await runtime.reviewAction(id));
    } else if (command === "action" && (subcommand === "approve" || subcommand === "reject") && id) {
      runtime.approve(id, subcommand === "approve" ? "approved" : "denied", userInfo().username);
    } else if (command === "mutations" && (subcommand === "enable" || subcommand === "disable")) {
      runtime.setMutations(subcommand === "enable");
    } else if (command === "snapshot") {
      print(store.snapshot());
    } else {
      throw new Error("Unknown or incomplete command. Run with --help.");
    }
  } finally {
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Unexpected CLI error");
  process.exitCode = 1;
});
