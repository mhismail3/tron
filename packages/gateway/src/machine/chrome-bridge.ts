import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { chromeReceipt, type ComputerSettlement } from "./computer-settlement.js";
import { CHROME_EXTENSION_ID, CHROME_HOST_NAME, chromeExtensionFiles } from "./chrome-extension.js";

const ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}/`;
const FRAME_LIMIT = 16 * 1024 * 1024;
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

  get disconnected(): AbortSignal { return this.connection.signal; }
  private readonly sockets = new Set<Socket>();
  private readonly pending = new Map<string, {
    resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout;
    token: string | undefined; signal: AbortSignal | undefined;
  }>();

  private readonly server: Server;

  private constructor(private readonly socketPath: string, private readonly settlement: ComputerSettlement, private readonly version: string, log: Log) {
    this.server = createServer((socket) => { this.admit(socket, log); });
  }

  static async start(root: string, settlement: ComputerSettlement, node: string, log: Log): Promise<ChromeBridge> {
    await materialize(root, node);
    const socketPath = join(root, "s");
    if (Buffer.byteLength(socketPath) >= 104) throw new Error(`Chrome bridge socket path is too long for macOS: ${socketPath}`);
    await rm(socketPath, { force: true });
    const bridge = new ChromeBridge(socketPath, settlement, (JSON.parse(chromeExtensionFiles()["manifest.json"]!) as { version: string }).version, log);
    await new Promise<void>((resolve, reject) => { bridge.server.once("error", reject); bridge.server.listen(socketPath, () => { bridge.server.off("error", reject); resolve(); }); });
    await chmod(socketPath, 0o600);
    return bridge;
  }

  request(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const peer = this.peer;
    if (!peer?.socket.writable || peer.socket.destroyed) return Promise.reject(new Error("Chrome is not connected: Chrome must be running with the Tron extension and its native host installed"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const observing = op === "tabs" || op === "read";
      const passive = observing || op === "wait" || op === "value";
      const recovery = this.settlement.check(observing, passive);
      const token = passive ? undefined : chromeReceipt(peer.worker, id);
      const data = framed({ id, op, args, ...(token ? { track: true } : {}) });
      if (token) this.settlement.claim(token, null);
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Chrome gave no answer within ${REQUEST_DEADLINE_MS / 1000} s; the effect is unknown`)); }, REQUEST_DEADLINE_MS);
      this.pending.set(id, { resolve, reject, timer, token: token ?? recovery, signal });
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
    let buffer = Buffer.alloc(0), admitted = false;
    const refuse = (reason: string) => { log("warning", `Chrome bridge refused a host connection: ${reason}`); socket.destroy(); };
    socket.on("data", (chunk: Buffer) => {
      if (socket.destroyed) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (!admitted) {
        const end = buffer.indexOf(10);
        if (end < 0) { if (buffer.length > 4096) refuse("oversized handshake"); return; }
        let hello: { origin?: unknown } | null;
        try { hello = JSON.parse(buffer.subarray(0, end).toString("utf8")) as typeof hello; } catch { refuse("malformed handshake"); return; }
        if (hello?.origin !== ORIGIN) { refuse(`unexpected origin ${JSON.stringify(hello?.origin)}`); return; }
        admitted = true; buffer = buffer.subarray(end + 1);
        socket.write(framed({ id: "version", op: "version", args: {} }));
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (size > FRAME_LIMIT) { refuse("oversized frame"); return; }
        if (buffer.length < 4 + size) return;
        const frame = buffer.subarray(4, 4 + size);
        buffer = buffer.subarray(4 + size);
        let reply: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown; worker?: unknown; retired?: unknown } | null;
        try { reply = JSON.parse(frame.toString("utf8")) as typeof reply; } catch { continue; }
        if (typeof reply !== "object" || reply === null) continue;
        if (reply.id === "version") {
          if (reply.ok !== true || reply.result !== this.version) {
            log("warning", `Chrome extension ${JSON.stringify(reply.result ?? null)} is not ${this.version}; asking it to reload (if it stays stale, press Reload on the Tron extension in chrome://extensions)`);
            socket.end(framed({ op: "reload" }));
            return;
          }
          if (this.peer?.socket === socket || typeof reply.worker !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(reply.worker)) {
            refuse("invalid worker"); return;
          }
          const previous = this.peer;
          this.peer = { socket, worker: reply.worker };
          if (previous) { this.failPending(); previous.socket.destroy(); }
          log("info", "Chrome bridge connected");
        }
        if (this.peer?.socket !== socket) continue;
        const id = reply.id;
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
      this.sockets.delete(socket);
      if (this.peer?.socket !== socket) return;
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
