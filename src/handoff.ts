import { readFile } from "node:fs/promises";
import type { Store } from "./store.ts";

export type Handoff = { incident_id: string; resource_id: string; previous_action_id: string; previous_incident_id: string };
export type NotifyOperator = (handoff: Handoff) => Promise<void>;

export function ntfyNotifier(topic: string, dashboard: string, tokenFile?: string): NotifyOperator {
  const endpoint = new URL(topic);
  const base = new URL(dashboard);
  for (const url of [endpoint, base]) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Handoff URLs must use HTTP or HTTPS without credentials, queries or fragments");
    }
  }
  if (!/^\/[A-Za-z0-9_-]+$/.test(endpoint.pathname)) throw new Error("Set a single ntfy topic in SRE_NTFY_URL");
  return async handoff => {
    const link = new URL(base);
    link.searchParams.set("incident", handoff.incident_id);
    const headers: Record<string, string> = { Title: "Cyberbaca needs operator review", Click: link.href };
    if (tokenFile) {
      const token = (await readFile(tokenFile, "utf8")).trim();
      if (!token) throw new Error("Empty ntfy token");
      headers.Authorization = "Bearer " + token;
    }
    const response = await fetch(endpoint, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(5000),
      body: handoff.resource_id + " is still unhealthy after a restart. Automatic recovery stopped. Review the incident." });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Notification rejected");
  };
}

export function queueHandoff(store: Store, now: number, incident: string, previous: Pick<Handoff, "previous_action_id" | "previous_incident_id">) {
  if (store.get("SELECT id FROM audit_events WHERE incident_id=? AND type='handoff_queued'", incident)) return;
  store.audit(now, incident, "handoff_queued", "Operator notification queued", null, previous);
}

// Claim durably before sending. A lost response cannot distinguish a delivered
// message from a failed send, so an interrupted claim is never replayed.
export async function deliverHandoff(store: Store, clock: () => number, notify: NotifyOperator) {
  const handoff = store.transaction(() => {
    const row = store.get<{ incident_id: string; resource_id: string; details: string; state: string; acknowledged: number }>(`
      SELECT e.incident_id,i.resource_id,e.details,i.state,EXISTS (
        SELECT 1 FROM audit_events a WHERE a.incident_id=i.id AND a.type='operator_acknowledged'
      ) AS acknowledged FROM audit_events e JOIN incidents i ON i.id=e.incident_id
      WHERE e.type='handoff_queued' AND NOT EXISTS (SELECT 1 FROM audit_events a
        WHERE a.incident_id=e.incident_id AND a.type IN ('handoff_sending','handoff_cancelled'))
      ORDER BY e.rowid LIMIT 1`);
    if (!row) return;
    if (row.state !== "INVESTIGATING" || row.acknowledged) {
      store.audit(clock(), row.incident_id, "handoff_cancelled", "Incident no longer awaits review");
      return;
    }
    store.audit(clock(), row.incident_id, "handoff_sending", "Operator notification claimed");
    return { incident_id: row.incident_id, resource_id: row.resource_id, ...JSON.parse(row.details) } as Handoff;
  });
  if (!handoff) return false;
  let sent = false;
  try {
    await notify(handoff);
    sent = true;
  } catch { /* Delivery may already have reached the channel. Never replay a claimed send. */ }
  store.transaction(() => store.audit(clock(), handoff.incident_id, sent ? "handoff_sent" : "handoff_unconfirmed",
    sent ? "Operator notification accepted" : "Operator notification could not be confirmed"));
  return true;
}
