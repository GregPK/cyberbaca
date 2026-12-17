import { toolSignals } from "../src/domain.ts";

type Entry = { kind: "application_status"; signal: string } | { kind: "message"; message: string };

export class ApplicationLog {
  private readonly entries: Entry[] = [];

  private append(entry: Entry) {
    this.entries.push(entry);
    if (this.entries.length > 32) this.entries.shift();
    console.log(JSON.stringify(entry));
  }

  recordStatus(signal: string) {
    if (!toolSignals.application.includes(signal)) throw new Error("Unrecognized fixture application status");
    this.append({ kind: "application_status", signal });
  }

  recordMessage(message: string) {
    this.append({ kind: "message", message });
  }

  latestStatus() {
    const entry = this.entries.findLast(row => row.kind === "application_status");
    return entry?.signal;
  }
}
