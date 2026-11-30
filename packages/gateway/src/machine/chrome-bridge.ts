import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { CHROME_EXTENSION_ID, CHROME_HOST_NAME, chromeExtensionFiles } from "./chrome-extension.js";

export { CHROME_EXTENSION_ID, CHROME_HOST_NAME };
const ORIGIN = `chrome-extension://${CHROME_EXTENSION_ID}/`;
const FRAME_LIMIT = 16 * 1024 * 1024;
const REQUEST_DEADLINE_MS = 30_000;
type Log = (level: "info" | "warning", message: string) => void;

const HOST = `import { connect } from "node:net";
const socket = connect(new URL("./s", import.meta.url).pathname);
socket.once("connect", () => {
  socket.write(JSON.stringify({ origin: process.argv[2] ?? "" }) + "\\n");
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.once("error", () => process.exit(1));
socket.once("close", () => process.exit(0));
process.stdin.once("end", () => process.exit(0));
`;

export async function materializeChromeBridge(root: string, node: string): Promise<void> {
  await mkdir(join(root, "extension"), { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  for (const [name, content] of Object.entries(chromeExtensionFiles())) await writeFile(join(root, "extension", name), content, { mode: 0o644 });
  await writeFile(join(root, "host.mjs"), HOST, { mode: 0o600 });
  await writeFile(join(root, "host"), `#!/bin/sh\nexec ${JSON.stringify(node)} ${JSON.stringify(join(root, "host.mjs"))} "$@"\n`, { mode: 0o700 });
}

export function chromeHostManifest(root: string): string {
  return `${JSON.stringify({ name: CHROME_HOST_NAME, description: "Tron Chrome bridge", path: join(root, "host"), type: "stdio", allowed_origins: [ORIGIN] }, null, 2)}\n`;
}

export class ChromeBridge {
  private peer: Socket | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  private constructor(private readonly server: Server, private readonly socketPath: string) {}

  static async start(root: string, node: string, log: Log): Promise<ChromeBridge> {
    await materializeChromeBridge(root, node);
    const socketPath = join(root, "s");
    if (Buffer.byteLength(socketPath) >= 104) throw new Error(`Chrome bridge socket path is too long for macOS: ${socketPath}`);
    await rm(socketPath, { force: true });
    let bridge: ChromeBridge | undefined;
    const server = createServer((socket) => { bridge?.admit(socket, log); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => { server.off("error", reject); resolve(); }); });
    await chmod(socketPath, 0o600);
    bridge = new ChromeBridge(server, socketPath);
    return bridge;
  }

  connected(): boolean { return this.peer !== undefined; }

  request(op: string, args: Record<string, unknown>, deadline = REQUEST_DEADLINE_MS): Promise<unknown> {
    const peer = this.peer;
    if (!peer) return Promise.reject(new Error("Chrome is not connected: Chrome must be running with the Tron extension and its native host installed"));
    const id = randomUUID(), body = Buffer.from(JSON.stringify({ id, op, args })), header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Chrome gave no answer within ${deadline / 1000} s; the effect is unknown`)); }, deadline);
      this.pending.set(id, { resolve, reject, timer });
      peer.write(Buffer.concat([header, body]));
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
      buffer = Buffer.concat([buffer, chunk]);
      if (!admitted) {
        const end = buffer.indexOf(10);
        if (end < 0) { if (buffer.length > 4096) refuse("oversized handshake"); return; }
        let hello: { origin?: unknown };
        try { hello = JSON.parse(buffer.subarray(0, end).toString("utf8")) as typeof hello; } catch { refuse("malformed handshake"); return; }
        if (hello.origin !== ORIGIN) { refuse(`unexpected origin ${JSON.stringify(hello.origin)}`); return; }
        admitted = true; buffer = buffer.subarray(end + 1);
        const previous = this.peer;
        this.peer = socket;
        previous?.destroy();
        log("info", "Chrome bridge connected");
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (size > FRAME_LIMIT) { refuse("oversized frame"); return; }
        if (buffer.length < 4 + size) return;
        const frame = buffer.subarray(4, 4 + size);
        buffer = buffer.subarray(4 + size);
        let reply: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
        try { reply = JSON.parse(frame.toString("utf8")) as typeof reply; } catch { continue; }
        const waiter = typeof reply.id === "string" ? this.pending.get(reply.id) : undefined;
        if (!waiter) continue;
        this.pending.delete(reply.id as string); clearTimeout(waiter.timer);
        if (reply.ok === true) waiter.resolve(reply.result);
        else waiter.reject(new Error(typeof reply.error === "string" ? reply.error.slice(0, 2000) : "Chrome refused the operation"));
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (this.peer !== socket) return;
      this.peer = undefined;
      for (const [id, waiter] of this.pending) { this.pending.delete(id); clearTimeout(waiter.timer); waiter.reject(new Error("Chrome disconnected; the effect is unknown")); }
    });
  }
}
