import { createServer, type Server, type Socket } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import type { ConsoleGate } from "../machine/console-probe.js";
import { ChromeBridge } from "../machine/chrome-bridge.js";
import { CuaComputerClient } from "../machine/cua-client.js";
import { lockedUseTurn } from "../machine/locked-use.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { createTronComputerExtension, runComputer } from "./tron-computer-extension.js";

const CHILD = fileURLToPath(new URL(`./computer-child${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

function childOwner(gate: ConsoleGate) {
  const grants = new Map<string, { token: string; path: string }>();
  const scopes = new Map<string, string>();
  const leases = new Map<Socket, string>();
  const sockets = new Set<Socket>();
  const closings = new Set<Promise<void>>();
  let root: string | undefined;
  let server: Server | undefined;
  let opening: Promise<void> | undefined;
  const serve = (socket: Socket) => {
    let scope: string | undefined, client: CuaComputerClient | undefined, turn = "", buffer = "", closing: Promise<void> | undefined;
    const controllers = new Map<number, AbortController>();
    const handshake = setTimeout(() => socket.destroy(), 5_000);
    sockets.add(socket);
    const reply = (message: Record<string, unknown>) => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); };
    const end = async () => { if (client) { try { await client.endTurn(); } finally { await gate.endTurn(turn); turn = lockedUseTurn(scope!, randomUUID()); } } };
    const invoke = (id: number, message: Record<string, unknown>) => {
      if (message.op === "end") return end().then(() => undefined);
      if (message.op !== "invoke" || typeof message.tool !== "string" || !message.arguments || typeof message.arguments !== "object" || Array.isArray(message.arguments)) throw new Error("Invalid child computer request");
      const owner = scope!;
      client ??= new CuaComputerClient({ canonicalSessionID: owner, runtimeLoadID: randomUUID() }, unlock => gate.admit(owner, unlock ? turn : undefined));
      const controller = new AbortController(); controllers.set(id, controller);
      return runComputer(gate, client, { tool: message.tool, arguments: message.arguments as Record<string, unknown> }, controller.signal).finally(() => controllers.delete(id));
    };
    const close = () => closing ??= (() => {
      const done = (async () => {
        clearTimeout(handshake); sockets.delete(socket); leases.delete(socket);
        for (const controller of controllers.values()) controller.abort();
        if (client) { try { await client.close(); } finally { await gate.endTurn(turn); } }
      })().catch(() => {}).finally(() => closings.delete(done));
      closings.add(done);
      return done;
    })();
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("close", () => { void close(); });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 80 * 1024) { socket.destroy(); return; }
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        let message: unknown;
        try { message = JSON.parse(buffer.slice(0, index)); } catch { socket.destroy(); return; }
        buffer = buffer.slice(index + 1);
        if (!message || typeof message !== "object" || Array.isArray(message)) { socket.destroy(); return; }
        const fields = message as Record<string, unknown>;
        if (!scope) {
          scope = typeof fields.token === "string" ? scopes.get(fields.token) : undefined;
          if (!scope || leases.size >= 64) { socket.destroy(); return; }
          clearTimeout(handshake); leases.set(socket, scope); turn = lockedUseTurn(scope, randomUUID()); reply({ ready: true });
          continue;
        }
        const id = fields.id;
        if (typeof id !== "number" || !Number.isSafeInteger(id)) { socket.destroy(); return; }
        if (fields.op === "abort") { controllers.get(id)?.abort(); continue; }
        void Promise.resolve().then(() => invoke(id, fields)).then(result => reply({ id, result }), (error: unknown) => reply({ id, error: error instanceof Error ? error.message : String(error) }));
      }
    });
  };
  const open = () => opening ??= (async () => {
    root = await mkdtemp(join("/tmp", "tron-computer-")); await chmod(root, 0o700);
    server = createServer(serve);
    await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(join(root!, "s"), resolve); });
    await chmod(join(root, "s"), 0o600);
  })().catch(async error => {
    opening = undefined;
    if (server) { const failed = server; server = undefined; await new Promise<void>(resolve => failed.close(() => resolve())); }
    if (root) await rm(root, { recursive: true, force: true });
    throw error;
  });
  const grant = async (scope: string) => {
    await open();
    let entry = grants.get(scope);
    if (!entry) {
      if (grants.size >= 4096) throw new Error("Child computer grant bound exceeded");
      const token = randomBytes(32).toString("hex");
      const path = join(root!, `${createHash("sha256").update(scope).digest("hex")}.ts`);
      await writeFile(path, `import { computerChild } from ${JSON.stringify(pathToFileURL(CHILD).href)};\nexport default computerChild(${JSON.stringify(join(root!, "s"))}, ${JSON.stringify(token)});\n`, { mode: 0o600 });
      entry = { token, path }; grants.set(scope, entry); scopes.set(token, scope);
    }
    return entry;
  };
  const retire = async (scope: string) => {
    const entry = grants.get(scope); if (!entry) return;
    grants.delete(scope); scopes.delete(entry.token);
    for (const [socket, owner] of leases) if (owner === scope) socket.destroy();
    await rm(entry.path, { force: true });
  };
  const stop = async () => {
    await opening?.catch(() => {});
    await Promise.allSettled([...grants.keys()].map(retire));
    for (const socket of sockets) socket.destroy();
    await Promise.allSettled([...closings]);
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  };
  return { grant, retire, stop };
}

export function createComputerModule(gate: ConsoleGate): ModuleDescriptor {
  const module: ModuleDescriptor = {
    name: "tron-computer",
    purpose: "Lets the agent and the native children that request it inspect and operate the Mac desktop, and the agent the user's own Chrome.",
    tools: ["computer", "chrome"],
    commands: [],
    start: async (host) => {
      let chrome: ChromeBridge | undefined;
      if (process.platform === "darwin") {
        try { chrome = await ChromeBridge.start(tronHomePath(host.tronHome, "state/chrome-bridge"), process.execPath, (level, message) => host.log.log(level, message)); }
        catch (error) { host.log.log("warning", "Chrome bridge unavailable; the chrome tool is disabled", { error: error instanceof Error ? error.message : String(error) }); }
      }
      module.tools = chrome ? ["computer", "chrome"] : ["computer"];
      const children = childOwner(gate);
      return {
        extension: (session) => {
          if (process.platform !== "darwin") return undefined;
          const parent = createTronComputerExtension({ sessionId: () => session.sessionId(), gate, chrome, requestChange: session.requestChange });
          return async pi => {
            await parent(pi);
            if (!session.requireChildExtensions) return;
            let registration: { dispose(): void } | undefined;
            pi.on("session_start", async (_event, ctx) => {
              registration?.dispose();
              const entry = await children.grant(session.sessionId());
              registration = await session.requireChildExtensions!(ctx.sessionManager.getSessionId(), [{ id: "tron-computer", path: entry.path, toolNames: ["computer"] }]);
            });
            pi.on("session_shutdown", async () => { registration?.dispose(); registration = undefined; await children.retire(session.sessionId()); });
          };
        },
        stop: async () => { await children.stop(); await chrome?.close(); },
      };
    },
  };
  return module;
}
