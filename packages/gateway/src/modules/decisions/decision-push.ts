import type { Decision } from "../../protocol/types.js";
import type { DecisionStore } from "./decision-store.js";

const HOUR_MS = 60 * 60 * 1000;

export interface DecisionPushPorts {
  quietHours(): Promise<string>;
  push(sourceId: string, title: string, message: string, decisions: { id?: string }): Promise<void>;
  log(message: string, metadata: Record<string, unknown>): void;
}

export function inQuietHours(window: string, at: Date): boolean {
  const match = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/u.exec(window);
  if (!match) return false;
  const minute = at.getHours() * 60 + at.getMinutes();
  const start = Number(match[1]) * 60 + Number(match[2]), end = Number(match[3]) * 60 + Number(match[4]);
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function digestText(open: readonly Decision[]): string {
  const blocking = open.filter(item => item.blocks.taskId).length;
  return `${open.length} decision${open.length === 1 ? "" : "s"}${blocking ? ` · ${blocking} block${blocking === 1 ? "s" : ""} a worker` : ""}`;
}

export class DecisionPush {
  private lastOpen = 0;
  private lastPushAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly store: DecisionStore, private readonly ports: DecisionPushPorts) {
    this.lastOpen = this.open().length;
    store.onChange(() => void this.evaluate(false));
  }

  start(): void { this.schedule(); }
  dispose(): void { this.stopped = true; clearTimeout(this.timer); }

  private open(): Decision[] { return this.store.all().filter(item => item.state === "open"); }

  private async evaluate(hourly: boolean): Promise<void> {
    const open = this.open();
    const rose = this.lastOpen === 0 && open.length > 0;
    this.lastOpen = open.length;
    const now = Date.now();
    if (this.stopped || !(rose || (hourly && open.length && now - this.lastPushAt >= HOUR_MS))) return;
    this.lastPushAt = now;
    try {
      if (inQuietHours(await this.ports.quietHours(), new Date(now))) return;
      if (rose) {
        const first = open.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!;
        await this.ports.push(`decision:${first.id}`, "Decision Needed", first.title, { id: first.id });
      } else {
        await this.ports.push(`decisions-digest:${Math.floor(now / HOUR_MS)}`, "Decisions Needed", digestText(open), {});
      }
    } catch (error) {
      this.ports.log("Decision push failed", { event: "decision.push-failed", error: error instanceof Error ? error.message : String(error) });
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.evaluate(true).finally(() => this.schedule()); }, HOUR_MS);
    this.timer.unref();
  }
}
