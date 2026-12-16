import { ingestDiskAlert } from "./disk-pressure.ts";
import type { Store } from "./store.ts";

export class InvalidAlertNotification extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function readAlertNotification(source: AsyncIterable<Buffer | string> = process.stdin) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of source) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 256 * 1024) throw new InvalidAlertNotification("Alert notification exceeds 256 KiB", 413);
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new InvalidAlertNotification("Alert notification must be JSON"); }
}

export function ingestAlertmanager(store: Store, payload: unknown, resource: string, now = Date.now()) {
  const notification = payload as { version?: unknown; alerts?: unknown[] } | null;
  if (notification?.version !== "4" || !Array.isArray(notification.alerts)) {
    throw new InvalidAlertNotification("Expected an Alertmanager version 4 notification");
  }
  const ids = notification.alerts.flatMap(raw => {
    const alert = raw as { status?: unknown; labels?: { alertname?: unknown; resource?: unknown };
      fingerprint?: unknown; startsAt?: unknown } | null;
    if (alert?.status !== "firing" || alert.labels?.alertname !== "DiskPressure" || alert.labels.resource !== resource) return [];
    const start = typeof alert.startsAt === "string" ? Date.parse(alert.startsAt) : NaN;
    if (!Number.isFinite(start) || typeof alert.fingerprint !== "string" || !/^[a-f0-9]{1,64}$/i.test(alert.fingerprint)) {
      throw new InvalidAlertNotification("DiskPressure alerts require a fingerprint and a valid startsAt");
    }
    return [resource + ":" + alert.fingerprint.toLowerCase() + ":" + new Date(start).toISOString()];
  });
  return ids.map(id => ingestDiskAlert(store, resource, id, now));
}
