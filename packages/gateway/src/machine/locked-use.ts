import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";

export const LOCKED_USE_SOCKET = "/Library/Application Support/Tron/LockedUse/run/client.sock";
const GRANT_MS = 10_000;
const ANSWER_MS = 8_000;
const END_MS = 3_000;

export function lockedUseTurn(sessionId: string, turnId: string): string {
  return `${sessionId.replace(/[^A-Za-z0-9._:-]/gu, "-").slice(0, 64)}/${turnId}`;
}

export class LockedUse {
  private socket: Socket | undefined;
  private active = false;
  private readonly turns = new Set<string>();
  private busy = 0;
  private buffer = "";
  private waiters: Array<(line: string | undefined) => void> = [];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly path: string;

  constructor(path = LOCKED_USE_SOCKET) { this.path = path; }

  installed(): boolean { return existsSync(this.path); }

  holds(): boolean { return this.active; }

  unlock(turn: string, fresh = false): Promise<string | undefined> { return this.serial(() => this.acquire(turn, fresh)); }

  end(turn: string): Promise<void> { return this.serial(() => this.release(turn)); }

  activity(delta: 1 | -1): void {
    const before = this.busy;
    this.busy = Math.max(0, this.busy + delta);
    if (this.active && (before === 0) !== (this.busy === 0)) this.write(this.busy ? "BUSY" : "IDLE");
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  private async acquire(turn: string, fresh: boolean): Promise<string | undefined> {
    if (fresh) this.drop();
    if (this.active && this.turns.has(turn)) return undefined;
    const joining = this.active;
    if (!joining) {
      this.drop();
      try { await this.open(); } catch { return "broker-unreachable"; }
    }
    const issued = Date.now();
    const grant = { v: 1, turn, nonce: randomBytes(16).toString("hex"), issued, expires: issued + GRANT_MS };
    this.write(`GRANT ${JSON.stringify(grant)}`);
    const reply = await this.next(ANSWER_MS);
    if (reply === "UNLOCKED" || (joining && reply === "JOINED")) {
      this.active = true;
      this.turns.add(turn);
      return undefined;
    }
    if (reply === undefined || !joining) this.drop();
    return reply === undefined ? "no-answer" : reply.replace(/^(DENY|ENDED) /u, "");
  }

  private async release(turn: string): Promise<void> {
    if (!this.turns.delete(turn) || this.turns.size || !this.active) return;
    this.write("END");
    await this.next(END_MS);
    this.drop();
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.path);
      socket.setEncoding("utf8");
      socket.once("connect", () => { socket.off("error", reject); resolve(); });
      socket.once("error", reject);
      socket.on("error", () => {});
      socket.on("data", (chunk: string) => { if (this.socket === socket) this.receive(chunk); });
      socket.on("close", () => { if (this.socket === socket) this.closed(); });
      this.socket = socket;
    });
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.startsWith("ENDED ")) { this.active = false; this.turns.clear(); }
      const waiter = this.waiters.shift();
      waiter?.(line);
    }
  }

  private next(deadline: number): Promise<string | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiters = this.waiters.filter((waiter) => waiter !== answer); resolve(undefined); }, deadline);
      const answer = (line: string | undefined) => { clearTimeout(timer); resolve(line); };
      this.waiters.push(answer);
    });
  }

  private write(line: string): void { this.socket?.write(`${line}\n`); }

  private closed(): void {
    this.socket = undefined;
    this.active = false;
    this.turns.clear();
    this.buffer = "";
    for (const waiter of this.waiters.splice(0)) waiter(undefined);
  }

  private drop(): void {
    const socket = this.socket;
    this.closed();
    socket?.destroy();
  }
}
