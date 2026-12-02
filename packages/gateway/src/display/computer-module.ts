import { createServer, type Server } from "node:http";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

type ChildComputer = { scope: string; client: CuaComputerClient; turn: string };

function childOwner(gate: ConsoleGate, tronHome: string) {
  const grants = new Map<string, { token: string; path: string }>();
  const scopes = new Map<string, string>();
  const children = new Map<string, ChildComputer>();
  const directory = tronHomePath(tronHome, "state/computer-children");
  let socketRoot: string | undefined;
  let server: Server | undefined;
  let opening: Promise<void> | undefined;
  const close = async (id: string) => {
    const child = children.get(id); if (!child) return;
    children.delete(id);
    try { await child.client.close(); } finally { await gate.endTurn(child.turn); }
  };
  const handle = async (scope: string, body: { op?: unknown; child?: unknown; tool?: unknown; arguments?: unknown }, signal: AbortSignal) => {
    if (typeof body.child !== "string" || !/^[0-9a-f-]{36}$/u.test(body.child)) throw new Error("Invalid child computer identity");
    const id = `${scope}/${body.child}`;
    if (body.op === "close") { await close(id); return undefined; }
    let child = children.get(id);
    if (body.op === "end") {
      if (child) { try { await child.client.endTurn(); } finally { await gate.endTurn(child.turn); child.turn = lockedUseTurn(scope, randomUUID()); } }
      return undefined;
    }
    if (body.op !== "invoke" || typeof body.tool !== "string" || !body.arguments || typeof body.arguments !== "object" || Array.isArray(body.arguments)) throw new Error("Invalid child computer request");
    if (!child) {
      if (children.size >= 64) throw new Error("Child computer bound exceeded");
      const created: ChildComputer = { scope, turn: lockedUseTurn(scope, randomUUID()), client: undefined as unknown as CuaComputerClient };
      created.client = new CuaComputerClient({ canonicalSessionID: scope, runtimeLoadID: randomUUID() }, unlock => gate.admit(scope, unlock ? created.turn : undefined));
      children.set(id, created); child = created;
    }
    return runComputer(gate, child.client, { tool: body.tool, arguments: body.arguments as Record<string, unknown> }, signal);
  };
  const open = () => opening ??= (async () => {
    socketRoot = await mkdtemp(join("/tmp", "tron-computer-")); await chmod(socketRoot, 0o700);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    server = createServer((request, response) => {
      const scope = scopes.get((request.headers.authorization ?? "").replace(/^Bearer /u, ""));
      if (!scope || request.method !== "POST" || request.url !== "/") { response.writeHead(403).end(); request.resume(); return; }
      const controller = new AbortController();
      response.on("close", () => { if (!response.writableFinished) controller.abort(); });
      const chunks: Buffer[] = []; let bytes = 0;
      request.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 80 * 1024) request.destroy(); else chunks.push(chunk); });
      request.on("end", () => {
        let body: Record<string, unknown>;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { response.writeHead(400).end(); return; }
        void handle(scope, body, controller.signal).then(result => ({ result }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
          .then(reply => { if (!response.destroyed) response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply)); });
      });
    });
    await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(join(socketRoot!, "s"), resolve); });
    await chmod(join(socketRoot, "s"), 0o600);
  })();
  const grant = async (scope: string) => {
    await open();
    let entry = grants.get(scope);
    if (!entry) {
      if (grants.size >= 4096) throw new Error("Child computer grant bound exceeded");
      const token = randomBytes(32).toString("hex");
      const path = join(directory, `${createHash("sha256").update(scope).digest("hex")}.ts`);
      await writeFile(path, `import { computerChild } from ${JSON.stringify(pathToFileURL(CHILD).href)};\nexport default computerChild(${JSON.stringify(join(socketRoot!, "s"))}, ${JSON.stringify(token)});\n`, { mode: 0o600 });
      entry = { token, path }; grants.set(scope, entry); scopes.set(token, scope);
    }
    return entry;
  };
  const retire = async (scope: string) => {
    const entry = grants.get(scope); if (!entry) return;
    grants.delete(scope); scopes.delete(entry.token);
    await Promise.allSettled([...children.entries()].filter(([, child]) => child.scope === scope).map(([id]) => close(id)));
    await rm(entry.path, { force: true });
  };
  const stop = async () => {
    await opening?.catch(() => {});
    await Promise.allSettled([...grants.keys()].map(retire));
    if (server) await new Promise<void>(resolve => { server!.close(() => resolve()); server!.closeAllConnections(); });
    if (socketRoot) await rm(socketRoot, { recursive: true, force: true });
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
      const children = childOwner(gate, host.tronHome);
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
