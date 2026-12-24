import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;
let boot: string;

function exited(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

export function chromeReceipt(worker: string, id: string): string {
  return createHash("sha256").update(`${worker}:${id}`).digest("hex");
}

export class ComputerSettlement {
  private database?: DatabaseSync;

  constructor(private readonly root: string) {}

  private get db(): DatabaseSync {
    if (this.database) return this.database;
    boot ??= execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim();
    if (!UUID.test(boot)) throw new Error("Computer boot identity unavailable");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(this.root, "dispatch.sqlite"));
    try {
      db.exec(`PRAGMA synchronous=EXTRA;
        CREATE TABLE IF NOT EXISTS dispatch (slot INTEGER PRIMARY KEY CHECK(slot=1), boot TEXT NOT NULL,
          token TEXT NOT NULL, daemon INTEGER, cli INTEGER, retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1))) STRICT`);
    } catch (error) { db.close(); throw error; }
    return this.database = db;
  }

  check(observation: boolean, passive = false, refuseUnresolved = false): string | undefined {
    const row = this.db.prepare("SELECT * FROM dispatch").get();
    if (!row) return;
    if (typeof row.boot !== "string" || !UUID.test(row.boot) || typeof row.token !== "string") throw new Error("Invalid Computer dispatch identity");
    const backend = row.daemon === null ? "Chrome" : "Cua";
    if (!row.retired && row.boot.toLowerCase() === boot.toLowerCase() && !(exited(row.daemon) && exited(row.cli))) {
      if (passive && !refuseUnresolved) return;
      throw new Error(`${backend} execution is unresolved. Computer input is blocked. Do not replay the action.`);
    }
    if (!observation && !passive) throw new Error(`${backend} execution ended but its effect is unknown. Observe the window or list Chrome tabs first; do not replay.`);
    return observation ? row.token : undefined;
  }

  claim(token: string, daemon: number | null): void {
    if (!this.db.prepare("INSERT OR IGNORE INTO dispatch(slot, boot, token, daemon) VALUES(1, ?, ?, ?)").run(boot, token, daemon).changes) {
      throw new Error("Another Computer dispatch is outstanding. Nothing was queued.");
    }
  }

  beginInput(daemon: number): string {
    const token = randomUUID();
    if (!this.db.prepare("INSERT OR IGNORE INTO dispatch(slot, boot, token, daemon, cli) VALUES(1, ?, ?, ?, ?)").run(boot, token, daemon, daemon).changes) {
      throw new Error("Another Computer dispatch is outstanding. Nothing was queued.");
    }
    return token;
  }

  retireChrome(token: string): void {
    this.db.prepare("UPDATE dispatch SET retired=1 WHERE token=? AND daemon IS NULL").run(token);
  }

  finish(token: string): void {
    this.db.prepare("DELETE FROM dispatch WHERE token=?").run(token);
  }

  close(): void { this.database?.close(); }
}
