import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { LockedUse } from "./locked-use.js";

const OSASCRIPT = "/usr/bin/osascript";
const PROBE = `ObjC.import("CoreGraphics"); ObjC.import("Foundation");
const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput;
for (;;) {
  const data = input.availableData;
  if (Number(data.length) === 0) break;
  for (let i = 0; i < Number(data.length); i++) {
    const s = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary()));
    const display = $.CGMainDisplayID();
    output.writeData($(JSON.stringify(s && display && s.kCGSSessionOnConsoleKey === true && s.kCGSessionLoginDoneKey === true
      ? { locked: s.CGSSessionScreenIsLocked === undefined ? false : s.CGSSessionScreenIsLocked, asleep: $.CGDisplayIsAsleep(display) !== 0 }
      : {}) + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  }
}`;
const HOLDER = `function run(argv) {
  ObjC.import("CoreGraphics"); ObjC.import("IOKit"); ObjC.import("Foundation");
  if (argv[0] === "PreventUserIdleDisplaySleep" && $.CGDisplayIsAsleep($.CGMainDisplayID()) !== 0) return;
  const id = Ref();
  if ($.IOPMAssertionCreateWithName($(argv[0]), 255, $("Tron active computer turn"), id) !== 0) return;
  $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  $.IOPMAssertionRelease(id[0]);
}`;

type ConsoleCause = "mac_locked" | "display_asleep";
const MESSAGES: Record<ConsoleCause, string> = {
  mac_locked: "the Mac screen is locked",
  display_asleep: "the Mac display is asleep",
};

export class ConsoleUnavailableError extends Error {
  readonly console: ConsoleCause;

  constructor(console: ConsoleCause, lockedUse?: string) {
    super(`${console}: ${MESSAGES[console]}${lockedUse ? ` and Locked use could not unlock it (${lockedUse})` : ""}. Desktop observation, capture and input are refused until the user unlocks or wakes it; nothing was captured or sent. Browser work over CDP is unaffected.`);
    this.console = console;
  }
}

class ConsoleProbe {
  private child: ChildProcess | undefined;
  private buffer = "";
  private waiter: ((line: string | undefined) => void) | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  read(): Promise<string | undefined> {
    const read = this.queue.then(() => this.ask());
    this.queue = read.catch(() => {});
    return read;
  }

  private ask(): Promise<string | undefined> {
    const child = this.child ?? this.start();
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.stop(child); resolve(undefined); }, 900);
      this.waiter = line => { clearTimeout(timer); this.waiter = undefined; resolve(line); };
      child.stdin!.write("\n");
    });
  }

  private start(): ChildProcess {
    const child = spawn(OSASCRIPT, ["-l", "JavaScript", "-e", PROBE], { stdio: ["pipe", "pipe", "ignore"], env: {} });
    this.child = child; this.buffer = "";
    child.on("error", () => this.stop(child));
    child.once("exit", () => this.stop(child));
    child.stdin!.on("error", () => this.stop(child));
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      if (this.buffer.length > 4096) return this.stop(child);
      for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1);
        if (this.waiter) this.waiter(line); else this.stop(child);
      }
    });
    child.unref();
    for (const stream of [child.stdin, child.stdout] as const) (stream as unknown as { unref?: () => void } | null)?.unref?.();
    return child;
  }

  private stop(child: ChildProcess): void {
    if (this.child !== child) return;
    this.child = undefined; this.buffer = "";
    child.kill("SIGKILL");
    this.waiter?.(undefined);
  }
}

const probe = new ConsoleProbe();

async function consoleCause(): Promise<ConsoleCause | undefined> {
  try {
    const line = await probe.read();
    const state = JSON.parse(line ?? "") as { locked?: unknown; asleep?: unknown };
    if (typeof state.locked === "boolean" && typeof state.asleep === "boolean") {
      return state.locked ? "mac_locked" : state.asleep ? "display_asleep" : undefined;
    }
  } catch {}
  throw new Error("console_unknown: cannot verify the active Mac login and display. Check the console before retrying.");
}

export class ConsoleGate {
  private episode = false;
  private privateControl = 0;
  private privateEpoch = 0;
  private privateEnded = Number.NEGATIVE_INFINITY;
  private readonly notify: (sessionId: string, cause: ConsoleCause) => Promise<unknown>;
  private readonly lockedUse: LockedUse;

  constructor(notify: (sessionId: string, cause: ConsoleCause) => Promise<unknown>, lockedUse: LockedUse) {
    this.notify = notify; this.lockedUse = lockedUse;
  }

  async admit(sessionId: string, turn?: string): Promise<void> {
    let refusal: string | undefined;
    if (turn && this.lockedUse.holds()) refusal = await this.lockedUse.unlock(turn);
    let cause = await consoleCause();
    if (cause === "mac_locked" && turn && !refusal && this.lockedUse.installed()) {
      refusal = await this.lockedUse.unlock(turn, true);
      cause = await consoleCause();
    }
    if (!cause) { this.episode = false; return; }
    if (!this.episode) {
      this.episode = true;
      void this.notify(sessionId, cause).catch(() => {});
    }
    throw new ConsoleUnavailableError(cause, cause === "mac_locked" && turn && this.lockedUse.installed() ? refusal ?? "relocked" : undefined);
  }

  holdPrivate(): () => void {
    this.privateControl += 1;
    this.privateEpoch += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.privateControl -= 1;
      this.privateEpoch += 1;
      this.privateEnded = performance.now();
    };
  }

  privateSeen(): boolean { return this.privateEpoch > 0; }

  observable(): () => void {
    const epoch = this.privateEpoch;
    const check = () => {
      if (this.privateControl || this.privateEpoch !== epoch || performance.now() - this.privateEnded < 3_000) {
        throw new Error("The user is controlling the Mac privately from their iPhone; capture is paused until shortly after they hand back.");
      }
    };
    check();
    return check;
  }

  async busy<T>(work: () => Promise<T>): Promise<T> {
    this.lockedUse.activity(1);
    try { return await work(); } finally { this.lockedUse.activity(-1); }
  }

  endTurn(turn: string): Promise<void> { return this.lockedUse.end(turn); }
}

export class DisplayActivity {
  private child: ChildProcess | undefined;

  hold(): void {
    if (this.child) return;
    const child = spawn(OSASCRIPT, ["-l", "JavaScript", "-e", HOLDER, "PreventUserIdleDisplaySleep"], { stdio: ["pipe", "ignore", "ignore"], env: {} });
    child.on("error", () => {});
    if (!child.pid) return;
    this.child = child;
    child.once("exit", () => { if (this.child === child) this.child = undefined; });
  }

  async release(): Promise<void> {
    const child = this.child; this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
}
