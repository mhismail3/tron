import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromeReceipt, type ComputerSettlement } from "./computer-settlement.js";
import { CHROME_EXTENSION_ID, CHROME_HOST_NAME, CHROME_VERSION, CHROME_WORKER_BUILD, chromeExtensionFiles } from "./chrome-extension.js";

export const CHROME_APP = "/Applications/Google Chrome.app";
const run = promisify(execFile);
const ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}/`;
const FRAME_LIMIT = 16 * 1024 * 1024;
const HANDSHAKE_LIMIT = 4096;
const HANDSHAKE_DEADLINE_MS = 5_000;
const REQUEST_DEADLINE_MS = 30_000;
type Log = (level: "info" | "warning", message: string) => void;

const HOST = `import { connect } from "node:net";
import { fileURLToPath } from "node:url";
const socket = connect(fileURLToPath(new URL("./s", import.meta.url)));
socket.once("connect", () => {
  socket.write(JSON.stringify({ origin: process.argv[2] ?? "" }) + "\\n");
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.once("error", () => process.exit(1));
socket.once("close", () => process.exit(0));
process.stdin.once("end", () => process.exit(0));
`;

function framed(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function materialize(root: string, node: string): Promise<void> {
  await mkdir(join(root, "extension"), { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  for (const [name, content] of Object.entries(chromeExtensionFiles())) await writeFile(join(root, "extension", name), content, { mode: 0o644 });
  await writeFile(join(root, "host.mjs"), HOST, { mode: 0o600 });
  await writeFile(join(root, "host"), `#!/bin/sh\nexec ${quoted(node)} ${quoted(join(root, "host.mjs"))} "$@"\n`, { mode: 0o700 });
}

export function chromeHostManifest(root: string): string {
  return `${JSON.stringify({ name: CHROME_HOST_NAME, description: "Tron Chrome bridge", path: join(root, "host"), type: "stdio", allowed_origins: [ORIGIN] }, null, 2)}\n`;
}

export class ChromeBridge {
  private peer: { socket: Socket; worker: string } | undefined;
  private connection = new AbortController();
  private latest = { number: 0, reason: "no native host has contacted this Gateway" };
  private reloadRequested = false;

  get disconnected(): AbortSignal { return this.connection.signal; }
  private readonly sockets = new Set<Socket>();
  private readonly pending = new Map<string, {
    resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout;
    op: string; token: string | undefined; signal: AbortSignal | undefined;
  }>();

  private readonly server: Server;

  private constructor(private readonly socketPath: string, private readonly settlement: ComputerSettlement, log: Log) {
    this.server = createServer((socket) => { this.admit(socket, log); });
  }

  static async start(root: string, settlement: ComputerSettlement, node: string, log: Log): Promise<ChromeBridge> {
    await materialize(root, node);
    const socketPath = join(root, "s");
    if (Buffer.byteLength(socketPath) >= 104) throw new Error(`Chrome bridge socket path is too long for macOS: ${socketPath}`);
    await rm(socketPath, { force: true });
    const bridge = new ChromeBridge(socketPath, settlement, log);
    await new Promise<void>((resolve, reject) => { bridge.server.once("error", reject); bridge.server.listen(socketPath, () => { bridge.server.off("error", reject); resolve(); }); });
    await chmod(socketPath, 0o600);
    return bridge;
  }

  async requestStart(signal: AbortSignal): Promise<void> {
    this.settlement.check(false);
    const options = { env: {}, timeout: 10_000 };
    try {
      if (await realpath(CHROME_APP) !== CHROME_APP) throw new Error("Redirected Chrome app path");
      await run("/usr/bin/codesign", ["--verify", '-R=anchor apple generic and identifier "com.google.Chrome" and certificate leaf[subject.OU] = "EQHXZ8M8AV"', CHROME_APP], { ...options, signal });
    } catch { throw new Error("Could not verify the installed Google Chrome app. Nothing was launched."); }
    signal.throwIfAborted();
    if (this.peer) throw new Error("Chrome is already connected. List tabs instead.");
    const token = randomUUID();
    this.settlement.claim(token);
    try { await run("/usr/bin/open", ["-g", "-a", CHROME_APP], options); }
    catch {
      this.settlement.retireChrome(token);
      throw new Error("Chrome startup is uncertain. Check tabs; do not repeat the launch.");
    }
    this.settlement.finish(token);
  }

  request(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const peer = this.peer;
    if (!peer?.socket.writable || peer.socket.destroyed) {
      const { reason, number } = this.latest;
      return Promise.reject(new Error(`Chrome is not connected: ${reason}${number ? ` (last host attempt #${number})` : ""}. This bridge request was not sent.`));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const observing = op === "tabs" || op === "read";
      const binding = op === "binding" || op === "offer";
      const passive = observing || binding || op === "wait" || op === "selected" || op === "value" || op === "peek";
      const recovery = this.settlement.check(observing, passive, binding);
      const lookup = op === "snapshot" || op === "findText";
      const token = passive || lookup ? undefined : chromeReceipt(peer.worker, id);
      const data = framed({ id, op, args, ...(token ? { track: true } : {}) });
      if (token) this.settlement.claim(token);
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(lookup ? "Chrome lookup timed out. No input was sent; take a new observation." : `Chrome gave no answer within ${REQUEST_DEADLINE_MS / 1000} s; the effect is unknown`)); }, REQUEST_DEADLINE_MS);
      this.pending.set(id, { op, resolve, reject, timer, token: token ?? recovery, signal });
      peer.socket.write(data);
    });
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.socketPath, { force: true });
  }

  private admit(socket: Socket, log: Log): void {
    this.sockets.add(socket);
    const attempt = { number: this.latest.number + 1, reason: "awaiting native host origin" };
    this.latest = attempt;
    let buffer = Buffer.alloc(0);
    let phase: "origin" | "version" | "connected" | "refused" = "origin";
    const refuse = (reason: string, stale = false) => {
      phase = "refused";
      const reload = stale && !this.peer && !this.reloadRequested;
      if (reload) {
        this.reloadRequested = true;
        reason += "; Tron extension reload requested";
      } else if (stale && !this.peer) reason += "; reload already requested; check the Tron extension in Chrome";
      attempt.reason = reason;
      log("warning", `Chrome bridge refused host attempt #${attempt.number}: ${reason}`);
      if (reload) socket.end(framed({ op: "reload" }));
      else socket.destroy();
    };
    const deadline = setTimeout(() => {
      if (phase === "refused") socket.destroy();
      else refuse(`${phase} handshake timed out`);
    }, HANDSHAKE_DEADLINE_MS);
    socket.on("data", (chunk: Buffer) => {
      if (socket.destroyed || socket.writableEnded) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (phase === "origin") {
        const end = buffer.indexOf(10);
        if ((end < 0 ? buffer.length : end) > HANDSHAKE_LIMIT) return refuse("oversized handshake");
        if (end < 0) return;
        let hello: { origin?: unknown } | null;
        try { hello = JSON.parse(buffer.subarray(0, end).toString("utf8")) as typeof hello; } catch { return refuse("malformed handshake"); }
        if (hello?.origin !== ORIGIN) return refuse("unexpected origin");
        phase = "version";
        attempt.reason = "awaiting extension version";
        buffer = buffer.subarray(end + 1);
        socket.write(framed({ id: "version", op: "version", args: {} }));
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (size > (phase === "version" ? HANDSHAKE_LIMIT : FRAME_LIMIT)) return refuse("oversized frame");
        if (buffer.length < 4 + size) return;
        const frame = buffer.subarray(4, 4 + size);
        buffer = buffer.subarray(4 + size);
        let reply: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown; build?: unknown; worker?: unknown; retired?: unknown } | null;
        try { reply = JSON.parse(frame.toString("utf8")) as typeof reply; } catch { reply = null; }
        if (typeof reply !== "object" || reply === null) {
          if (phase === "version") return refuse("invalid version reply");
          continue;
        }
        if (phase === "version") {
          if (reply.id === undefined && typeof reply.retired === "string") continue;
          if (reply.id !== "version" || reply.ok !== true || typeof reply.result !== "string" || !/^\d+(?:\.\d+){0,3}$/u.test(reply.result)) {
            return refuse("invalid version reply");
          }
          if (reply.result !== CHROME_VERSION) return refuse("extension version mismatch", true);
          if (reply.build !== CHROME_WORKER_BUILD) return refuse("extension worker build mismatch", true);
          if (typeof reply.worker !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(reply.worker)) return refuse("invalid worker", true);
          clearTimeout(deadline);
          phase = "connected";
          for (const older of this.sockets) {
            if (older === socket) break;
            older.destroy();
          }
          const previous = this.peer;
          this.peer = { socket, worker: reply.worker };
          if (previous) this.failPending();
          log("info", "Chrome bridge connected");
        } else if (reply.id === "version") return refuse("duplicate version reply");
        if (this.peer?.socket !== socket) return;
        const id = reply.id;
        if (typeof id === "string" && reply.ok === true && this.pending.get(id)?.op === "tabs"
          && (!Array.isArray(reply.result) || !reply.result.every(tab => Number.isSafeInteger(tab?.tab) && tab.tab >= 0))) {
          reply = { id, ok: false, error: "Invalid Chrome tab list" };
        }
        const terminal = typeof id === "string" && id !== "version" &&
          ((reply.ok === true && reply.result !== null && typeof reply.result === "object") || (reply.ok === false && typeof reply.error === "string"));
        const key = terminal ? id : (id === undefined || id === "version") ? reply.retired : undefined;
        if (typeof key !== "string") continue;
        const waiter = this.pending.get(key);
        try {
          if (!waiter || waiter.signal?.aborted || reply.ok === false) this.settlement.retireChrome(chromeReceipt(this.peer.worker, key));
          else if (terminal && waiter.token) this.settlement.finish(waiter.token);
        } catch { refuse("could not record retirement"); return; }
        if (!terminal || !waiter) continue;
        this.pending.delete(key); clearTimeout(waiter.timer);
        if (reply.ok === true) waiter.resolve(reply.result);
        else waiter.reject(new Error(String(reply.error).slice(0, 2000)));
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(deadline);
      this.sockets.delete(socket);
      if (phase === "origin" || phase === "version") attempt.reason = `host disconnected during ${phase} handshake`;
      if (this.peer?.socket !== socket) return;
      if (phase === "connected") attempt.reason = "previous peer disconnected";
      this.peer = undefined;
      this.failPending();
    });
  }

  private failPending(): void {
    const previous = this.connection;
    this.connection = new AbortController();
    previous.abort(new Error("Chrome disconnected; the effect is unknown"));
    for (const [id, waiter] of this.pending) { this.pending.delete(id); clearTimeout(waiter.timer); waiter.reject(new Error("Chrome disconnected; the effect is unknown")); }
  }
}
