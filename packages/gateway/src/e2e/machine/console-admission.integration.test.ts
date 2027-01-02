import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { promisify } from "node:util";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createTestRegistry } from "../../../test-support/gateway-registry.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { closeFakeCuaDaemons, runCliShapedDriver, serveFakeCuaDaemon } from "../../../test-support/fake-cua-daemon.mjs";
import { CUA_DAEMON } from "../../machine/cua-daemon.js";
import { TrustService } from "../../kernel/resources/trust-service.js";
import { BrowserLiveViewRegistry } from "../../display/browser-live-view.js";
import type { NotificationService } from "../../notifications/notification-service.js";

const DRIVER = "/Applications/Tron.app/Contents/Library/Native/cua-driver";
const boundary = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs"), path = process.getBuiltinModule("node:path"), os = process.getBuiltinModule("node:os");
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tron-console-probe-")), "state.json");
  const write = () => fs.writeFileSync(stateFile, JSON.stringify(shared));
  const tracked = (value: { locked: boolean; asleep: boolean }) => new Proxy({ ...value }, { set(target, key, next) { (target as Record<string | symbol, unknown>)[key] = next; write(); return true; } });
  const shared = { console: tracked({ locked: false, asleep: false }), lockFile: "", probe: "state" as "state" | "stall" | "garbage" | "exit" | "surplus" | "oversized" | "nospawn" };
  write();
  return { stateFile, probeSpawns: 0,
  get console() { return shared.console; }, set console(value: { locked: boolean; asleep: boolean }) { shared.console = tracked(value); write(); },
  get lockFile() { return shared.lockFile; }, set lockFile(value: string) { shared.lockFile = value; write(); },
  get probe() { return shared.probe; }, set probe(value: typeof shared.probe) { shared.probe = value; write(); },
  driver: "", daemon: process.pid, deadlineScale: 1, serve: async (_socket: string) => {}, daemonState: { open: 0 }, metadata: {} as Record<string, unknown>, metadataAfter: 0, answer: "" as "" | "garbage" | "invalidBody" | "drop" | "oversized" | "badutf8" | "badfield" | "badexit" | "surplus", holdMetadataAfter: -1, heldMetadata: 0, generation: crypto.randomUUID(), states: [] as ("permissionUnavailable" | "consoleUnknown" | "consoleLocked" | "restart" | "ready" | "drop")[], host: [] as string[], links: [] as string[][], lockedUseSocket: "" };
});
vi.mock("../../machine/locked-use.js", async original => {
  const actual = await original<typeof import("../../machine/locked-use.js")>();
  return { ...actual, LockedUse: class extends actual.LockedUse { constructor() { super(boundary.lockedUseSocket || "/nonexistent/locked-use.sock"); } } };
});
vi.mock("../../machine/native-capture-transport.js", () => ({ openNativeCaptureTransport: () => {
  const identity = { bootID: crypto.randomUUID(), connectionID: crypto.randomUUID(), sessionID: crypto.randomUUID() };
  const link: string[] = [];
  boundary.links.push(link);
  return {
    request: async (control: Buffer) => {
      const request = JSON.parse(control.toString());
      boundary.host.push(request.operation);
      link.push(request.operation);
      const reply: Record<string, unknown> = { version: 1, status: request.operation, loadID: request.loadID, ...identity, commandID: request.commandID };
      if (request.operation === "hello") reply.status = "ready";
      if (request.operation === "automationEndpoint") {
        const status = boundary.states.shift();
        if (status === "drop") throw new Error("native capture client failed or closed locally; remote retirement unconfirmed (transport lost)");
        if (status === "restart") boundary.generation = crypto.randomUUID();
        if (status === "consoleUnknown" || status === "consoleLocked" || (status === "permissionUnavailable" && request.screenshot === true)) {
          return { control: Buffer.from(JSON.stringify({ version: 1, status })), jpeg: null };
        }
        const generation = boundary.generation;
        Object.assign(reply, { socket: `/tmp/tron-cua-${generation}/s`, generation, pid: boundary.daemon });
        await boundary.serve(`/tmp/tron-cua-${generation}/s`);
      }
      if (request.operation === "stop") reply.status = "joined";
      return { control: Buffer.from(JSON.stringify(reply)), jpeg: null };
    },
    closeLocal: async () => {},
  };
} }));
vi.mock("../../machine/cua-daemon.js", async original => {
  const actual = await original<typeof import("../../machine/cua-daemon.js")>();
  return { ...actual, cuaDaemonCall: (endpoint: { socket: string; pid: number }, tool: string, args: Record<string, unknown>, deadline: number, signal?: AbortSignal) =>
    actual.cuaDaemonCall(endpoint, tool, args, deadline / boundary.deadlineScale, signal) };
});
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const run = promisify(actual.execFile);
  const execFile = Object.assign((...args: any[]) => (actual.execFile as any)(...args), {
    [promisify.custom]: (file: string, args: string[], options: any) => {
      return file === DRIVER ? run(process.execPath, [boundary.driver, ...args], { ...options, timeout: options.timeout && options.timeout / boundary.deadlineScale }) : run(file, args, options);
    },
  });
  const { fileURLToPath } = await import("node:url");
  const fixture = fileURLToPath(new URL("../../../test-support/console-probe-fixture.mjs", import.meta.url));
  const spawn = (file: string, args: string[], options: any) => file === "/usr/bin/osascript" && args.some(arg => arg.includes("CGSSessionScreenIsLocked"))
    ? (() => { if (boundary.probe === "nospawn") throw new Error("spawn failed"); boundary.probeSpawns++; return actual.spawn(process.execPath, [fixture, boundary.stateFile], options); })()
    : actual.spawn(file,
    file === "/usr/bin/osascript" ? args.map(arg => arg === "PreventUserIdleDisplaySleep" ? "PreventUserIdleSystemSleep" : arg) : args, options);
  return { ...actual, execFile, spawn };
});

const execute = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
const AFFIRMATIVE = { effect: "confirmed", status: "completed" };
boundary.serve = async socket => {
  const daemon = serveFakeCuaDaemon(socket, { metadata: () => boundary.metadataAfter-- > 0 ? CUA_DAEMON : { ...CUA_DAEMON, ...boundary.metadata }, pid: () => boundary.daemon,
    run: (tool: string, input: string) => runCliShapedDriver(boundary.driver, tool, input),
    deliver: (request: { method: string; name?: string }, connection: Socket) => {
      if (request.method === "metadata" && boundary.holdMetadataAfter >= 0 && boundary.holdMetadataAfter-- === 0) { boundary.heldMetadata += 1; return true; }
      if (request.method !== "call" || request.name !== "click" || !boundary.answer) return false;
      const answer = boundary.answer;
      if (answer === "drop") connection.destroy();
      else if (answer === "garbage") connection.write("{not json\n");
      else if (answer === "invalidBody") connection.write(`${JSON.stringify({ ok: true, result: { structuredContent: null } })}\n`);
      else if (answer === "oversized") connection.write(`${JSON.stringify({ ok: true, result: { content: [{ type: "text", text: "x".repeat(9 * 1024 * 1024) }], structuredContent: AFFIRMATIVE } })}\n`);
      else if (answer === "badutf8") connection.write(Buffer.concat([Buffer.from(`{"ok":true,"result":{"structuredContent":{"effect":"confirmed","status":"completed","note":"`), Buffer.from([0xff]), Buffer.from(`"}}}\n`)]));
      else if (answer === "badfield" || answer === "badexit") connection.write(`${JSON.stringify({ ok: true, exit_code: answer === "badfield" ? "zero" : 2147483648, result: { structuredContent: AFFIRMATIVE } })}\n`);
      else connection.write(`${JSON.stringify({ ok: true, result: { structuredContent: AFFIRMATIVE } })}\n{}\n`);
      return true;
    } });
  boundary.daemonState = daemon.state;
  await daemon.ready;
};
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeFakeCuaDaemons();
  boundary.daemon = process.pid; boundary.console = { locked: false, asleep: false }; boundary.deadlineScale = 1; boundary.probe = "state"; boundary.host = []; boundary.links = []; boundary.states = []; boundary.lockFile = ""; boundary.lockedUseSocket = ""; boundary.metadata = {}; boundary.metadataAfter = 0; boundary.answer = ""; boundary.holdMetadataAfter = -1; boundary.heldMetadata = 0;
});

async function assertionHolders(owner: number): Promise<string[]> {
  const { stdout: processes } = await execute("/bin/ps", ["-axo", "pid=,ppid=,comm="]);
  return processes.split("\n").flatMap(line => {
    const [pid, parent, command] = line.trim().split(/\s+/u);
    return Number(parent) === owner && command === "/usr/bin/osascript" ? [pid!] : [];
  });
}

async function heldAssertions(owner = process.pid, known?: string[]): Promise<number> {
  const holders = known ?? await assertionHolders(owner);
  const { stdout } = await execute("/usr/bin/pmset", ["-g", "assertions"]);
  return stdout.split("\n").filter(line => holders.some(pid => line.includes(`pid ${pid}(osascript)`)) && line.includes("Tron active computer turn")).length;
}

function backendProcess() {
  const backend = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const exit = once(backend, "exit");
  const retire = async () => { backend.stdin.end(); await exit; };
  cleanups.push(retire);
  boundary.daemon = backend.pid!;
  return retire;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tron-console-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dispatched = join(root, "dispatched"), release = join(root, "release");
  boundary.lockFile = join(root, "locked-during-dispatch");
  boundary.driver = join(root, "driver.cjs");
  await execute("/usr/bin/mkfifo", [release]);
  await writeFile(boundary.driver, `const fs = require('node:fs/promises');
(async () => {
  if (process.argv[2] === 'describe') return console.log('name: click\\n\\ninput_schema:\\n' + JSON.stringify({ properties: { session: {}, element_token: {}, capture_id: { type: 'string', description: 'Optional' } }, required: ['session'] }));
  const tool = process.argv[3], args = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const mode = await fs.readFile(${JSON.stringify(join(root, "mode"))}, 'utf8').catch(() => '');
  const sessionsFile = ${JSON.stringify(join(root, "sessions.json"))};
  const sessions = JSON.parse(await fs.readFile(sessionsFile, 'utf8').catch(() => '{}'));
  const session = sessions[args.session] ??= { gen: 1, swept: false, context: false };
  await fs.appendFile(${JSON.stringify(join(root, "calls.jsonl"))}, JSON.stringify({ tool, session: args.session }) + '\\n');
  const modeled = mode.endsWith(':sessions');
  const revived = session.swept;
  session.swept = false;
  if (tool === 'get_window_state' && args.screenshot_out_file) session.context = true;
  await fs.writeFile(sessionsFile, JSON.stringify(sessions));
  if (tool === 'start_session') return console.log(JSON.stringify({ active: true, revived: modeled && revived }));
  if (modeled && tool === 'click' && args.capture_id && !String(args.capture_id).startsWith('g' + session.gen + '-')) { console.log(JSON.stringify({ code: 'capture_not_found', effect: 'refused', hint: 'captures belong to one session' })); process.exit(1); }
  if (modeled && tool === 'scroll' && !session.context) { console.log(JSON.stringify({ code: 'screenshot_context_missing', reason: 'window_never_read', pid: args.pid, window_id: args.window_id, hint: 'screenshots are session scoped' })); process.exit(1); }
  if (modeled && (tool === 'click' || tool === 'scroll')) return console.log(JSON.stringify(mode.endsWith(':unknown:sessions')
    ? { path: 'cgevent', verified: false, effect: 'unverifiable' } : { effect: 'confirmed', verified: true }));
  if (tool === 'end_session') return console.log(JSON.stringify({ active: false }));
  await fs.writeFile(${JSON.stringify(dispatched)}, JSON.stringify({ tool, args, argv: process.argv.slice(2) }));
  if (mode === 'hold' || (mode === 'holdClick' && tool === 'click')) await fs.readFile(${JSON.stringify(release)});
  if (mode === 'lock') await fs.writeFile(${JSON.stringify(boundary.lockFile)}, 'locked');
  if (tool === 'launch_app' && mode.startsWith('launch:')) { console.log(mode.slice(8)); process.exit(Number(mode[7])); }
  if (mode === 'permissions' && tool === 'set_value') {
    const reason = 'PRIVATE_TARGET';
    if (args.value === 'approved') { console.log(JSON.stringify({ path: 'apple_events', effect: 'confirmed', verified: true })); return; }
    if (args.value === 'unknown') { console.error(reason); console.log('failed: automation_denied: ' + reason); process.exit(1); }
    if (args.value === 'plain') { console.error(reason); console.log('set_value failed: automation_consent_required: ' + reason); process.exit(1); }
    const cause = args.value;
    console.log(JSON.stringify({ code: 'file_name_needs_rename', path: 'apple_events', cause, reason,
      effect: cause === 'automation_timeout' ? 'indeterminate' : 'refused', pid: 123, screenshot_png_b64: reason }));
    process.exit(1);
  }
  if (mode === 'permissions' && tool === 'get_desktop_state') {
    await fs.writeFile(args.screenshot_out_file, 'PRIVATE_TARGET');
    console.log(JSON.stringify({ status: 'refused', refusal: { code: 'permission_denied', message: 'PRIVATE_TARGET' }, screenshot_file_path: args.screenshot_out_file }));
    process.exit(1);
  }
  if (mode === 'stale' && tool === 'click') { console.log(JSON.stringify(args.capture_id ? { code: 'capture_target_mismatch', effect: 'refused' } : { status: 'refused', refusal: { code: 'stale_element_token', message: 'element_token is stale' } })); process.exit(1); }
  if (mode === 'missing' && tool === 'get_desktop_state') return console.log(JSON.stringify({ status: 'completed' }));
  if (mode === 'missing' && tool === 'get_window_state') return console.log(JSON.stringify({ pid: 1, window_id: 2, snapshot_id: 's00000001', tree_markdown: '',
    ...(args.query ? { element_count: 3, filtered_element_count: 0 } : { element_count: 0, degraded_reason: 'ax_tree_empty' }) }));
  if (mode === 'partial' && tool === 'get_window_state') return console.log(JSON.stringify({ pid: 1, window_id: 2, snapshot_id: 's00000001', tree_markdown: '- [0] AXButton', screenshot_frame_valid: false, capture_id: 'stale', degraded_reason: 'px_capture_unavailable' }));
  const app = mode.startsWith('app:') ? Number(mode.split(':')[1]) : 1;
  if (tool === 'list_windows') return console.log(JSON.stringify({ status: 'completed', windows: [{ app_name: 'Fixture Notes', title: 'Untitled', pid: app, window_id: 2, is_on_screen: true, bounds: { x: 0, y: 0, width: 4, height: 4 }, z_index: 3, layer: 0 }] }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGNwaDgARwzEcQBoUhgBbi01fQAAAABJRU5ErkJggg==', 'base64');
  if (args.screenshot_out_file) await fs.writeFile(args.screenshot_out_file, png);
  const window = tool === 'get_window_state' ? { pid: app, window_id: 2, snapshot_id: 's00000001', tree_markdown: args.screenshot_out_file ? "a".repeat(50000) : '- [0] AXButton "Approve"' } : {};
  console.log(JSON.stringify({ status: 'completed', ...window, ...(args.screenshot_out_file ? { screenshot_file_path: args.screenshot_out_file, screenshot_frame_valid: true, screenshot_width: 4, screenshot_height: 4, capture_id: tool === 'get_window_state' ? (modeled ? 'g' + session.gen + '-' : '') + 'window-' + args.max_elements : 'desktop' } : {}) }));
})().catch(error => { console.error(error); process.exit(1); });
`);
  const home = join(root, "home"), agentDir = join(home, "agent");
  await mkdir(agentDir, { recursive: true });
  const views = new BrowserLiveViewRegistry();
  cleanups.push(async () => views.dispose());
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+computer", "+native_capture"] }));
  const faux = fauxProvider({ provider: "tron-console-fixture", tokensPerSecond: 10_000 });
  const trust = new TrustService(agentDir);
  await trust.set(root, true);
  const alerts: Array<{ title?: string; message: string }> = [];
  const notifications = { enqueue: vi.fn(async (input: { title?: string; message: string }) => { alerts.push(input); return "queued" as const; }),
    suppressAutomatic: vi.fn(async () => "suppressed" as const), markSessionInboxRead: vi.fn(async () => {}) } as unknown as NotificationService;
  const registry = await createTestRegistry({ tronHome: home, agentDir, trust, browserLiveViews: views, machineId: "machine-console-test", notifications,
    modelRuntimeFactory: async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      return runtime;
    }, broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {} });
  cleanups.push(() => registry.dispose());
  await registry.initialize();
  await registry.initializeBlobStorage();
  const slot = await registry.create(root);
  const model = faux.getModel();
  await slot.setModel(model.provider, model.id);
  const result = (id: string) => slot.snapshot().transcript.find((item: any) => item.kind === "message" && item.role === "toolResult" && item.toolCallId === id) as any;
  return {
    slot, result, registry, faux, model,
    lockAlerts: () => alerts.filter(alert => /locked|asleep/u.test(`${alert.title} ${alert.message}`)).length,
    root,
    mode: (value: "" | "hold" | "holdClick" | "lock" | "stale" | "permissions" | "missing" | "partial") => writeFile(join(root, "mode"), value),
    dispatched: async () => !!await readFile(dispatched).catch(() => false),
    lastCall: async () => JSON.parse(await readFile(dispatched, "utf8")) as { tool: string; args: Record<string, unknown>; argv: string[] },
    release: () => writeFile(release, "released"),
    calls: async () => (await readFile(join(root, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { tool: string; session: string }),
    sweep: async () => {
      const sessions = JSON.parse(await readFile(join(root, "sessions.json"), "utf8")) as Record<string, { gen: number; swept: boolean; context: boolean }>;
      for (const session of Object.values(sessions)) Object.assign(session, { gen: session.gen + 1, swept: true, context: false });
      await writeFile(join(root, "sessions.json"), JSON.stringify(sessions));
    },
    turn: async (calls: Array<[string, string, Record<string, unknown>]>) => {
      faux.setResponses([
        toolMessage(...calls),
        fauxAssistantMessage("complete"),
      ]);
      const started = performance.now();
      await slot.prompt("Use the fixture desktop");
      await waitFor(() => !slot.isBusy && calls.every(([id]) => !!result(id)), "the fixture turn");
      return performance.now() - started;
    },
  };
}

const toolMessage = (...calls: Array<[string, string, Record<string, unknown>]>) =>
  fauxAssistantMessage(calls.map(([id, name, args]) => fauxToolCall(name, args, { id })), { stopReason: "toolUse" });
const window = (id: string): [string, string, Record<string, unknown>] => [id, "computer", { tool: "get_window_state", arguments: { pid: 1, window_id: 2, include_screenshot: false } }];
const click = (id: string, element_token: string): [string, string, Record<string, unknown>] => [id, "computer", { tool: "click", arguments: { element_token, pid: 1, window_id: 2 } }];
const seenAt = (id: string, pid: number): [string, string, Record<string, unknown>] => [id, "computer", { tool: "get_window_state", arguments: { pid, window_id: 2, include_screenshot: false } }];
const guide = { task: "Review test window", action: "Tap", target: "the blue sample", landmark: "left column", until: "the sample opens.", resume: "check the sample and finish the review." };
const handTo = (id: string, pid: number, window_id = 2): [string, string, Record<string, unknown>] => [id, "computer", { tool: "handoff", guide, arguments: { pid, window_id } }];
const runningFinder = async () => Number((await execute("/usr/bin/pgrep", ["-x", "Finder"]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n")[0]);
const desktop = (id: string): [string, string, Record<string, unknown>] => [id, "computer", { tool: "get_desktop_state", arguments: {} }];

async function lockedUseBroker(answer: (grant: { v: number; turn: string; nonce: string; issued: number; expires: number }) => string = () => "UNLOCKED") {
  const root = await mkdtemp("/tmp/tron-lu-");
  const lines: string[] = [], grants: Array<{ v: number; turn: string; nonce: string; issued: number; expires: number }> = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("close", () => { sockets.delete(socket); if (!boundary.console.locked) { lines.push("<closed>"); boundary.console.locked = true; } });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); lines.push(line.split(" ")[0]!);
        if (line.startsWith("GRANT ")) {
          const grant = JSON.parse(line.slice(6)); grants.push(grant);
          const reply = boundary.console.locked ? answer(grant) : "JOINED";
          if (reply === "UNLOCKED") boundary.console.locked = false;
          socket.write(`${reply}\n`);
        }
        if (line === "END") { boundary.console.locked = true; socket.write("ENDED task-end\n"); }
      }
    });
  });
  const path = join(root, "client.sock");
  await new Promise<void>(resolve => server.listen(path, resolve));
  boundary.lockedUseSocket = path;
  cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  return { lines, grants, relock: (reason: string) => { boundary.console.locked = true; for (const socket of sockets) socket.write(`ENDED ${reason}\n`); } };
}

describe.skipIf(process.platform !== "darwin")("console admission for computer and native capture through the real Gateway/Pi turn", () => {
  it.each([["mac_locked", { locked: true, asleep: false }], ["display_asleep", { locked: false, asleep: true }]] as const)(
    "refuses computer and native_capture within 1 s with %s, dispatches nothing and notifies once per episode", async (cause, state) => {
    const f = await fixture();
    boundary.console = { ...state };
    const elapsed = await f.turn([desktop("desktop"), ["capture", "native_capture", { action: "catalog" }]]);
    expect(elapsed).toBeLessThan(1000);
    for (const id of ["desktop", "capture"]) {
      expect(f.result(id).isError).toBe(true);
      expect(JSON.stringify(f.result(id).content)).toContain(cause);
      expect(JSON.stringify(f.result(id).content)).not.toContain("image/png");
    }
    expect(await f.dispatched()).toBe(false);
    expect(boundary.host).toEqual([]);
    expect(await heldAssertions()).toBe(0);
    await f.turn([desktop("again")]);
    expect(f.result("again").isError).toBe(true);
    expect(f.lockAlerts()).toBe(1);
    boundary.console = { locked: false, asleep: false };
    await f.turn([desktop("unlocked")]);
    expect(f.result("unlocked").isError).not.toBe(true);
    expect(JSON.stringify(f.result("unlocked").content)).toContain("image/png");
    boundary.console = { ...state };
    await f.turn([desktop("relocked")]);
    expect(f.result("relocked").isError).toBe(true);
    expect(f.lockAlerts()).toBe(2);
  });

  it("rechecks host readiness before cached input and checks screen permission only for images", async () => {
    const f = await fixture();
    await f.turn([["no-image", "computer", { tool: "get_desktop_state", arguments: { include_screenshot: false } }]]);
    expect(JSON.stringify(f.result("no-image").content)).toContain("always captures");
    expect(await f.dispatched()).toBe(false);
    boundary.states = ["permissionUnavailable", "consoleUnknown", "permissionUnavailable", "ready", "restart"];
    await f.turn([window("ax"), click("input", "s00000001:0"), desktop("image")]);
    expect(f.result("ax").isError).not.toBe(true);
    expect(JSON.stringify(f.result("input").content)).toContain("console_unknown");
    expect(JSON.stringify(f.result("image").content)).toContain("Screen Recording");
    expect((await f.lastCall()).tool).toBe("get_window_state");
    await f.turn([window("fresh"), click("stale", "s00000001:0")]);
    expect(JSON.stringify(f.result("stale").content)).toContain("endpoint changed");
    expect((await f.lastCall()).tool).toBe("get_window_state");
    boundary.states = ["ready", "consoleLocked"];
    await f.turn([window("before-lock"), click("locked", "s00000001:0")]);
    expect(f.result("before-lock").isError).not.toBe(true);
    expect(JSON.stringify(f.result("locked").content)).toContain("mac_locked: the Mac screen is locked");
    expect(JSON.stringify(f.result("locked").content)).toContain("nothing was captured or sent");
    expect(JSON.stringify(f.result("locked").content)).not.toContain("uncertain");
    expect((await f.lastCall()).tool).toBe("get_window_state");
  });

  it("pins unreferenced window input to the last observed window, including PID-only keys", async () => {
    const f = await fixture();
    const key = (id: string, args: Record<string, unknown>): ReturnType<typeof window> =>
      [id, "computer", { tool: "press_key", arguments: { key: "escape", ...args } }];
    await f.turn([window("a"), key("other", { pid: 3, window_id: 4 }),
      window("b"), ["sibling", "computer", { tool: "hotkey", arguments: { keys: ["cmd", "a"], pid: 1, window_id: 3 } }],
      window("c"), ["foreign", "computer", { tool: "type_text", arguments: { text: "fixture", pid: 3 } }],
      window("d"), ["wheel", "computer", { tool: "scroll", arguments: { direction: "down", target: { kind: "window", pid: 1, window_id: 3 } } }],
      desktop("screen"), key("mixed", { scope: "desktop", pid: 3 }),
      window("e"), key("index", { pid: 1, snapshot_id: "s00000001", element_index: 0 }),
      window("f"), key("shadow", { pid: 1, window_id: 2, target: { kind: "window", pid: 3, window_id: 4 }, element_token: "s00000001:0" }),
      desktop("full-screen"), window("g"), key("conflict", { scope: "desktop", element_token: "s00000001:0" })]);
    expect((await f.calls()).filter(call => !["start_session", "get_window_state", "get_desktop_state"].includes(call.tool))).toEqual([]);
    for (const id of ["other", "sibling", "foreign", "wheel", "mixed", "index", "shadow", "conflict"]) expect(f.result(id).isError).toBe(true);
    await f.turn([window("same"), key("pinned", { pid: 1 })]);
    expect(await f.lastCall()).toMatchObject({ tool: "press_key", args: { pid: 1, window_id: 2 } });
    await f.turn([desktop("full"), key("front", { scope: "desktop" })]);
    expect((await f.lastCall()).args).toMatchObject({ scope: "desktop" });
    await writeFile(join(f.root, "mode"), "app:3");
    await f.turn([seenAt("fresh", 3), key("new", { pid: 3, window_id: 2 })]);
    expect(await f.lastCall()).toMatchObject({ tool: "press_key", args: { pid: 3, window_id: 2 } });
  });

  it("requires pixels or window content before input but preserves usable AX when capture fails", async () => {
    const f = await fixture();
    await f.mode("missing");
    await f.turn([desktop("blank"), ["key", "computer", { tool: "press_key", arguments: { key: "Escape" } }],
      window("empty"), click("unseen", "s00000001:0"),
      ["filtered", "computer", { tool: "get_window_state", arguments: { pid: 1, window_id: 2, include_screenshot: false, query: "absent" } }], click("no-match", "s00000001:0")]);
    expect((await f.calls()).map(call => call.tool).filter(tool => tool !== "start_session")).toEqual(["get_desktop_state", "get_window_state", "get_window_state"]);
    expect(JSON.stringify(f.result("filtered").content)).toContain("filtered_element_count");
    for (const id of ["blank", "empty"]) {
      expect(f.result(id).isError).toBe(true);
      expect(JSON.stringify(f.result(id).content)).toContain("No usable");
    }
    await f.mode("partial");
    await f.turn([["partial", "computer", { tool: "get_window_state", arguments: { pid: 1, window_id: 2 } }], click("ax-input", "s00000001:0")]);
    expect(JSON.stringify(f.result("partial").content)).toContain("AXButton");
    expect(JSON.stringify(f.result("partial").content)).not.toContain("capture_id");
    expect(f.result("ax-input").isError).not.toBe(true);
    expect((await f.lastCall()).tool).toBe("click");
  });

  it("redacts computer failures without treating unknown Automation consent or driver policy as an OS denial", async () => {
    const f = await fixture();
    const retire = backendProcess();
    await f.mode("permissions");
    const set = (value: string): [string, string, Record<string, unknown>] =>
      [value, "computer", { tool: "set_value", arguments: { pid: 1, window_id: 2, element_token: "s00000001:0", value } }];
    await f.turn([window("first"), set("automation_denied"), window("second"), set("plain"),
      window("third"), set("automation_timeout"), desktop("policy"),
      window("fourth"), set("unknown"), window("unconfirmed")]);
    expect(JSON.stringify(f.result("unconfirmed").content)).toContain("Cua execution is unresolved");
    await retire();
    boundary.daemon = process.pid;
    boundary.states.push("restart");
    await f.turn([window("fifth"), set("approved")]);
    expect(f.result("approved").isError).not.toBe(true);
    expect(JSON.stringify(f.result("approved").content)).toContain("confirmed");
    for (const [id, detail] of [["automation_denied", "automation_denied"], ["plain", "automation_consent_required"],
      ["automation_timeout", "Effect is not verified"], ["policy", "driver authorization"], ["unknown", "cause and effect unknown"]] as const) {
      const result = f.result(id);
      expect(result.isError === true).toBe(id !== "automation_timeout");
      const text = JSON.stringify(result.content);
      expect(text).toContain(detail);
      expect(text).not.toMatch(/PRIVATE_TARGET|image\/png|screenshot_|file_name_needs_rename/);
    }
  });

  it("fails closed as console_unknown when the console probe stalls, dies or answers garbage, and reads fresh state from a new probe after", async () => {
    const f = await fixture();
    await f.turn([desktop("warm")]);
    for (const mode of ["stall", "garbage", "surplus", "oversized", "exit"] as const) {
      const spawned = boundary.probeSpawns;
      boundary.probe = mode;
      await f.turn([desktop(mode)]);
      expect(f.result(mode).isError).toBe(true);
      expect(JSON.stringify(f.result(mode).content)).toContain("console_unknown");
      expect(JSON.stringify(f.result(mode).content)).not.toContain("image/png");
      boundary.probe = "state";
      boundary.console = { locked: true, asleep: false };
      await f.turn([desktop(`${mode}-locked`)]);
      expect(JSON.stringify(f.result(`${mode}-locked`).content)).toContain("mac_locked");
      expect(boundary.probeSpawns).toBe(spawned + 1);
      boundary.console = { locked: false, asleep: false };
      await f.turn([desktop(`${mode}-after`)]);
      expect(f.result(`${mode}-after`).isError).not.toBe(true);
    }
    boundary.probe = "exit";
    await f.turn([desktop("dead")]);
    boundary.probe = "nospawn";
    await f.turn([desktop("unstartable")]);
    expect(JSON.stringify(f.result("unstartable").content)).toContain("console_unknown");
    boundary.probe = "state";
    await f.turn([desktop("restarted")]);
    expect(f.result("restarted").isError).not.toBe(true);
  });

  it("unlocks a locked Mac for a turn with one fresh single-use grant per unlock and relocks at turn end", async () => {
    const broker = await lockedUseBroker();
    const f = await fixture();
    boundary.console = { locked: true, asleep: false };
    await f.turn([desktop("first"), ["refused", "computer", { tool: "not_a_tool", arguments: {} }], desktop("second")]);
    for (const id of ["first", "second"]) {
      expect(f.result(id).isError).not.toBe(true);
      expect(JSON.stringify(f.result(id).content)).toContain("image/png");
    }
    expect(f.result("refused").isError).toBe(true);
    expect(broker.lines.filter(line => line === "GRANT")).toHaveLength(1);
    expect(broker.lines[0]).toBe("GRANT");
    expect(broker.lines.at(-1)).toBe("END");
    expect(broker.lines.at(-2)).toBe("IDLE");
    expect(broker.lines.filter(line => line === "BUSY").length + 1).toBe(broker.lines.filter(line => line === "IDLE").length);
    expect(boundary.console.locked).toBe(true);
    await f.turn([desktop("next")]);
    expect(f.result("next").isError).not.toBe(true);
    const [one, two] = broker.grants;
    expect(broker.grants).toHaveLength(2);
    const now = Date.now();
    for (const grant of [one!, two!]) {
      expect(grant).toEqual({ v: 1, turn: expect.stringMatching(/^[A-Za-z0-9._:/-]{1,128}$/u), nonce: expect.stringMatching(/^[0-9a-f]{32}$/u), issued: expect.any(Number), expires: grant.issued + 10_000 });
      expect(Math.abs(grant.issued - now)).toBeLessThan(30_000);
    }
    expect(two!.nonce).not.toBe(one!.nonce);
    expect(two!.turn).not.toBe(one!.turn);
    expect(two!.turn.startsWith(f.slot.id.slice(0, 16))).toBe(true);
    expect(f.lockAlerts()).toBe(0);
  });

  it("ends the unlock on Stop and refuses truthfully through mac_locked when Locked use declines or yields to the user", async () => {
    const broker = await lockedUseBroker(() => "DENY user-present");
    const f = await fixture();
    boundary.console = { locked: true, asleep: false };
    await f.turn([desktop("declined")]);
    expect(f.result("declined").isError).toBe(true);
    expect(JSON.stringify(f.result("declined").content)).toContain("mac_locked: the Mac screen is locked and Locked use could not unlock it (user-present)");
    expect(JSON.stringify(f.result("declined").content)).not.toContain("image/png");
    expect(await f.dispatched()).toBe(false);
    expect(broker.lines).toEqual(["GRANT"]);
    expect(f.lockAlerts()).toBe(1);

    const held = await lockedUseBroker();
    const stopping = await fixture();
    boundary.console = { locked: true, asleep: false };
    await stopping.mode("hold");
    boundary.deadlineScale = 0.001;
    const prompting = stopping.turn([desktop("stopped")]);
    await waitFor(() => stopping.dispatched(), "the unlocked driver call");
    expect(boundary.console.locked).toBe(false);
    await stopping.slot.abort("agent");
    await prompting;
    await waitFor(() => boundary.console.locked, "the relock after Stop");
    expect(held.lines.slice(0, 1)).toEqual(["GRANT"]);
    expect(held.lines.at(-1)).toBe("END");
  });

  it("asks again after the broker relocks mid-turn and reports the user-present refusal instead of a lock-screen image", async () => {
    let declines = false;
    const broker = await lockedUseBroker(() => declines ? "DENY user-present" : "UNLOCKED");
    const f = await fixture();
    boundary.console = { locked: true, asleep: false };
    await f.turn([desktop("before")]);
    expect(f.result("before").isError).not.toBe(true);
    await f.turn([desktop("unlocked")]);
    broker.relock("physical-input type=5");
    declines = true;
    await f.turn([desktop("after")]);
    expect(f.result("after").isError).toBe(true);
    expect(JSON.stringify(f.result("after").content)).toContain("could not unlock it (user-present)");
    expect(broker.grants).toHaveLength(3);
    expect(new Set(broker.grants.map(grant => grant.nonce)).size).toBe(3);
  });

  it("returns no lock-screen picture when the Mac locks while a capture is being taken", async () => {
    const f = await fixture();
    await f.mode("lock");
    await f.turn([desktop("desktop")]);
    expect(await f.dispatched()).toBe(true);
    expect(f.result("desktop").isError).toBe(true);
    expect(JSON.stringify(f.result("desktop").content)).toContain("mac_locked");
    expect(JSON.stringify(f.result("desktop").content)).not.toContain("image/png");
    expect(f.lockAlerts()).toBe(1);
    expect(await heldAssertions()).toBe(0);
  });

  it.each([false, true])("holds the OS idle assertion only while a computer turn runs and releases it at turn end (Stop=%s)", async stop => {
    const f = await fixture();
    expect(await heldAssertions()).toBe(0);
    await f.mode("hold");
    if (stop) boundary.deadlineScale = 0.001;
    const prompting = f.turn([desktop("desktop")]);
    await waitFor(() => f.dispatched(), "accepted driver observation");
    await waitFor(async () => await heldAssertions() === 1, "the scoped OS assertion while the computer turn runs");
    if (stop) {
      await f.slot.abort("agent");
      await waitFor(() => boundary.daemonState.open === 0, "Stop closed the driver connection");
      await f.release();
      await waitFor(async () => !(await execute("/bin/ps", ["-axo", "command="])).stdout.includes(f.root), "no driver process left");
    } else await f.release();
    await prompting;
    if (stop) {
      expect(JSON.stringify(f.result("desktop").content)).toContain("interrupted; it may have completed");
      expect(JSON.stringify(f.result("desktop").content)).not.toContain("gave no answer");
    }
    await waitFor(async () => await heldAssertions() === 0, "assertion release at turn end");
    if (!stop) expect(f.result("desktop").isError).not.toBe(true);
  });

  it("does not treat an aborted input CLI or a replacement endpoint as Cua retirement", async () => {
    const f = await fixture();
    const retire = backendProcess();
    await f.mode("holdClick");
    const turn = f.turn([window("observe"), click("sent", "s00000001:0")]);
    await waitFor(async () => (await f.lastCall().catch(() => undefined))?.tool === "click", "driver accepted click");
    await f.slot.abort("agent");
    await turn;
    boundary.daemon = process.pid;
    boundary.states.push("restart");
    await f.turn([window("replacement")]);
    expect(JSON.stringify(f.result("replacement").content)).toContain("Cua execution is unresolved");
    expect((await f.lastCall()).tool).toBe("click");
    await retire();
    await f.turn([click("replay", "s00000001:0"), window("fresh")]);
    expect(JSON.stringify(f.result("replay").content)).toContain("effect is unknown");
    expect(f.result("fresh").isError).not.toBe(true);
    expect((await f.lastCall()).tool).toBe("get_window_state");
  });

  it("sends a driver call only after the daemon proves its pid and pinned versions, and leaves a garbled, dropped or oversized answer unresolved", async () => {
    const pin = JSON.parse(await readFile(new URL("../../../../mac-app/cua-driver-release.json", import.meta.url), "utf8")) as { version: string };
    expect(CUA_DAEMON.driver_version).toBe(pin.version);
    const f = await fixture();
    let retire = backendProcess();
    for (const metadata of [{ pid: 1 }, { embedded: false }, { driver_version: "0.76.8" }, { contract_version: "0.10.0" }, { tools_list_schema_version: "2" }, { capability_version: "2" }, { mcp_protocol_version: "2026-01-01" }]) {
      boundary.metadata = metadata;
      await f.turn([window(`refused-${Object.keys(metadata)[0]}`)]);
      expect(JSON.stringify(f.result(`refused-${Object.keys(metadata)[0]}`).content)).toContain("nothing was sent");
    }
    expect(await f.calls()).toEqual([]);
    boundary.metadata = { capability_version: "2" };
    boundary.metadataAfter = 2;
    await f.turn([window("observed"), click("input-refused", "s00000001:0")]);
    expect(f.result("observed").isError).not.toBe(true);
    expect(JSON.stringify(f.result("input-refused").content)).toContain("nothing was sent");
    boundary.metadata = {};
    await f.turn([window("released")]);
    expect(f.result("released").isError).not.toBe(true);
    expect((await f.calls()).map(call => call.tool).filter(tool => tool !== "start_session")).toEqual(["get_window_state", "get_window_state"]);
    for (const answer of ["garbage", "invalidBody", "drop", "oversized", "badutf8", "badfield", "badexit", "surplus"] as const) {
      boundary.answer = answer;
      const clicks = (await f.calls()).filter(call => call.tool === "click").length;
      await f.turn([window(`before-${answer}`), click(`sent-${answer}`, "s00000001:0"), window(`after-${answer}`)]);
      const sent = JSON.stringify(f.result(`sent-${answer}`).content);
      expect(sent, answer).toContain(answer === "oversized" ? "Cua output exceeds bounds" : answer === "invalidBody" ? "Invalid Cua result" : "cause and effect unknown");
      expect(sent, answer).not.toMatch(/tron-cua-|not json|0xff|zero|observe before acting again/u);
      expect(sent, answer).toContain("Cua execution is unresolved");
      expect(JSON.stringify(f.result(`after-${answer}`).content), answer).toContain("Cua execution is unresolved");
      expect((await f.calls()).filter(call => call.tool === "click").length, answer).toBe(clicks + 1);
      boundary.answer = "";
      await retire();
      boundary.daemon = process.pid;
      boundary.states.push("restart");
      await f.turn([window(`recovered-${answer}`)]);
      expect(f.result(`recovered-${answer}`).isError, answer).not.toBe(true);
      retire = backendProcess();
    }
  });

  it("releases an input that was stopped or timed out before its call line and never sends it", async () => {
    const f = await fixture();
    const retire = backendProcess();
    for (const ending of ["stop", "deadline"] as const) {
      const clicks = (await f.calls()).filter(call => call.tool === "click").length;
      boundary.holdMetadataAfter = 2;
      if (ending === "deadline") boundary.deadlineScale = 20;
      const turn = f.turn([window(`seen-${ending}`), click(`held-${ending}`, "s00000001:0")]);
      await waitFor(() => boundary.heldMetadata === (ending === "stop" ? 1 : 2), "the input's metadata exchange is held");
      if (ending === "stop") await f.slot.abort("agent");
      await turn;
      boundary.deadlineScale = 1;
      expect(JSON.stringify(f.result(`held-${ending}`).content)).toContain(ending === "stop" ? "interrupted" : "gave no answer within 10 s; nothing was sent");
      await f.turn([window(`after-${ending}`)]);
      expect(f.result(`after-${ending}`).isError, ending).not.toBe(true);
      expect((await f.calls()).filter(call => call.tool === "click").length).toBe(clicks);
    }
    await retire();
  });

  it("settles launch_app only on the pinned driver's launched or not-launched replies and keeps the fence on any other", async () => {
    const launch = (id: string): [string, string, Record<string, unknown>] => [id, "computer", { tool: "launch_app", arguments: { bundle_id: "com.apple.calculator" } }];
    const replies = [
      { exit: 0, body: { pid: 4242, bundle_id: "com.apple.calculator", name: "Calculator", windows: [], launch_state: { requested: true, process_running: true, window_ready: false } }, settles: true, shows: "process_running" },
      { exit: 1, body: { error: "APP_NOT_INSTALLED", name: "Calculator", suggestions: [] }, settles: true, shows: "Computer action refused" },
      { exit: 1, body: { error: "PROTECTED_HOST_ENTRYPOINT" }, settles: true, shows: "Computer action refused" },
      { exit: 1, body: { error: "LAUNCH_HELPER_FAILED", launch_state: { requested: false, process_running: false, window_ready: false } }, settles: false, shows: "Effect is not verified" },
      { exit: 1, body: { code: "typed_output_mismatch", execution_state: "unknown", tool: "launch_app", detail: "fixture" }, settles: false, shows: "Effect is not verified" },
      { exit: 1, body: { pid: 4242, bundle_id: "com.apple.calculator", launch_state: { requested: true, process_running: true, window_ready: false } }, settles: false, shows: "Effect is not verified" },
      { exit: 1, body: { error: "LAUNCH_CALLBACK_TIMEOUT", launch_state: { requested: true, process_running: false, window_ready: false } }, settles: false, shows: "Effect is not verified" },
      { exit: 0, body: { status: "completed" }, settles: false, shows: "Effect is not verified" },
      { exit: 0, body: { code: "unexpected_driver_failure" }, settles: false, shows: "Effect is not verified" },
      { exit: 0, body: { pid: 4242, launch_state: { requested: true, process_running: true }, execution_state: "unknown" }, settles: false, shows: "Effect is not verified" },
      { exit: 0, body: { pid: 4242, bundle_id: "com.apple.calculator" }, settles: false, shows: "Effect is not verified" },
      { exit: 0, body: { pid: 4242, bundle_id: "com.apple.calculator", launch_state: { requested: true, process_running: false, window_ready: false } }, settles: false, shows: "Effect is not verified" },
    ];
    for (const [index, reply] of replies.entries()) {
      const f = await fixture();
      await f.mode(`launch:${reply.exit}${JSON.stringify(reply.body)}`);
      await f.turn([window(`before-${index}`), launch(`launch-${index}`), window(`after-${index}`)]);
      const after = JSON.stringify(f.result(`after-${index}`).content);
      if (reply.settles) {
        expect(f.result(`after-${index}`).isError, after).not.toBe(true);
        expect((await f.lastCall()).tool).toBe("get_window_state");
      } else {
        expect(after, JSON.stringify(reply.body)).toContain("Cua execution is unresolved");
        expect((await f.lastCall()).tool).toBe("launch_app");
      }
      expect(JSON.stringify(f.result(`launch-${index}`).content)).toContain(reply.shows);
    }
  });

  it("ends a driver call that never answers at its deadline as an uncertain effect and leaves no driver process", async () => {
    const f = await fixture();
    await f.mode("hold");
    boundary.deadlineScale = 20;
    await f.turn([desktop("desktop")]);
    expect(f.result("desktop").isError).toBe(true);
    expect(JSON.stringify(f.result("desktop").content)).toContain("gave no answer within 10 s");
    await waitFor(() => boundary.daemonState.open === 0, "the Gateway closed its driver connection at the deadline");
    await f.release();
    await waitFor(async () => !(await execute("/bin/ps", ["-axo", "command="])).stdout.includes(f.root), "no driver process left");
    await waitFor(async () => await heldAssertions() === 0, "assertion release after the deadline");
  });

  it("binds pixel clicks to the exact published capture, not the next image, and consumes it once", async () => {
    const f = await fixture();
    const observe = (id: string, max_elements: number): [string, string, Record<string, unknown>] =>
      [id, "computer", { tool: "get_window_state", arguments: { pid: 1, window_id: 2, max_elements } }];
    const pixel = (id: string, args: Record<string, unknown>): [string, string, Record<string, unknown>] =>
      [id, "computer", { tool: "click", arguments: { x: 3, y: 1, ...args } }];
    const target = { pid: 1, window_id: 2 };
    await f.turn([observe("first", 1), observe("second", 2), pixel("stale", { ...target, capture_id: "window-1" })]);
    expect(JSON.stringify(f.result("first").content)).toContain("window-1");
    expect(f.result("stale").isError).toBe(true);
    expect((await f.lastCall()).tool).toBe("get_window_state");
    await f.turn([desktop("d"), pixel("missing", { scope: "desktop" })]);
    expect(f.result("missing").isError).toBe(true);
    expect((await f.lastCall()).tool).toBe("get_desktop_state");
    await f.turn([observe("w", 3), pixel("wrong", { pid: 1, window_id: 3, capture_id: "window-3" })]);
    expect(f.result("wrong").isError).toBe(true);
    expect((await f.lastCall()).tool).toBe("get_window_state");
    await f.turn([desktop("old"), observe("other", 5), pixel("switched", { scope: "desktop", capture_id: "desktop" })]);
    expect(f.result("switched").isError).toBe(true);
    expect((await f.lastCall()).tool).toBe("get_window_state");
    await f.turn([observe("ambiguous", 7), pixel("mixed", { ...target, capture_id: "window-7", element_token: "s00000001:0" })]);
    expect(f.result("mixed").isError).toBe(true);
    expect((await f.lastCall()).tool).toBe("get_window_state");
    const fresh = { ...target, capture_id: "window-4" };
    await f.turn([desktop("screen"), observe("latest", 4), pixel("bound", fresh), pixel("replay", fresh)]);
    expect(f.result("bound").isError).not.toBe(true);
    expect(f.result("replay").isError).toBe(true);
    expect(await f.lastCall()).toMatchObject({ tool: "click", args: { ...fresh, x: 3, y: 1 } });
    await f.turn([desktop("again"), pixel("screenClick", { scope: "desktop", capture_id: "desktop" })]);
    expect(f.result("screenClick").isError).not.toBe(true);
    expect(await f.lastCall()).toMatchObject({ tool: "click", args: { scope: "desktop", capture_id: "desktop", x: 3, y: 1 } });
    await f.mode("stale");
    await f.turn([observe("resized", 6), pixel("refused", { ...target, capture_id: "window-6" })]);
    expect(JSON.stringify(f.result("refused").content)).toContain("capture_target_mismatch");
    expect(await f.lastCall()).toMatchObject({ tool: "click", args: { capture_id: "window-6" } });
  });

  it("projects help without reserved fields, admits a fresh markdown-row token and types adapter- and driver-side stale refusals", async () => {
    const f = await fixture();
    await f.turn([["help", "computer", { tool: "help", arguments: { tool: "click" } }]]);
    const help = JSON.stringify(f.result("help").content);
    expect(help).toContain("element_token");
    expect(help).toContain("Required for pixel clicks");
    expect(help).not.toContain("session");
    await f.turn([window("w1"), click("other", "s00000002:0"), window("w2"), click("row", "s00000001:0:1"), window("w3"), click("fresh", "s00000001:0")]);
    for (const id of ["other", "row"]) expect(JSON.stringify(f.result(id).content)).toContain("stale_element_token");
    expect(f.result("fresh").isError).not.toBe(true);
    expect(await f.lastCall()).toMatchObject({ tool: "click", args: { post_action_wait: "none" } });
    await f.turn([window("w4"), ["typed", "computer", { tool: "type_text", arguments: { pid: 1, text: "CANARY-argv-9c1" } }]]);
    const typed = await f.lastCall();
    expect(typed).toMatchObject({ tool: "type_text", args: { text: "CANARY-argv-9c1" } });
    expect(typed.argv.join(" ")).not.toContain("CANARY");
    await f.mode("stale");
    await f.turn([["window", "computer", { tool: "get_window_state", arguments: { pid: 1, window_id: 2, include_screenshot: false } }],
      ["click", "computer", { tool: "click", arguments: { element_token: "s00000001:0", pid: 1, window_id: 2 } }]]);
    expect(f.result("window").isError).not.toBe(true);
    expect(f.result("click").isError).toBe(true);
    expect(JSON.stringify(f.result("click").content)).toContain("stale_element_token");
  });

  it("hands off only the window this load just observed, under its tool call, and continues once after Hand Back", async () => {
    const f = await fixture();
    const finder = await runningFinder();
    expect(finder, "this test needs a logged-in GUI session: it hands off a window of the running Finder").toBeGreaterThan(1);
    await f.turn([["unguided", "computer", { tool: "handoff", arguments: { pid: finder, window_id: 2 } }],
      ["private", "computer", { tool: "handoff", guide: { ...guide, target: "https://example.org/private" }, arguments: { pid: finder, window_id: 2 } }]]);
    for (const id of ["unguided", "private"]) {
      expect(f.result(id).isError).toBe(true);
      expect(JSON.stringify(f.result(id).content)).toContain("non-private guide");
      expect(JSON.stringify(f.result(id).content)).not.toContain("example.org");
    }
    await f.turn([window("seen"), ["other", "computer", { tool: "handoff", guide, arguments: { pid: 1, window_id: 3 } }]]);
    expect(JSON.stringify(f.result("other").content)).toContain("latest get_window_state");
    await f.turn([window("launchd"), handTo("unsigned", 1)]);
    expect(JSON.stringify(f.result("unsigned").content)).toContain("no verifiable bundle identity");
    await f.mode(`app:${finder}`);
    const peer = await f.registry.create(f.root);
    await peer.setModel(f.model.provider, f.model.id);
    const before = (await f.calls()).length;
    f.faux.setResponses([toolMessage(seenAt("prior", finder)), async () => {
      await peer.prompt("Inspect the fixture window");
      await waitFor(() => !peer.isBusy, "the intervening load");
      return toolMessage(handTo("superseded", finder));
    }, toolMessage(seenAt("peer", finder)), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await f.slot.prompt("Offer the fixture window");
    await waitFor(() => !f.slot.isBusy || f.slot.toolExecutions.get("superseded")?.partialResult, "refusal or offer");
    const calls = (await f.calls()).slice(before);
    expect(new Set(calls.filter(call => call.tool === "get_window_state").map(call => call.session)).size).toBe(2);
    expect(calls.some(call => call.tool === "list_windows")).toBe(false);
    expect(JSON.stringify(f.result("superseded").content)).toContain("latest get_window_state");
    const rpc = (method: string) => f.registry.moduleHost!.rpc(method)!;
    const phone = { client: "phone-connection", identity: "phone", isLocal: false };
    const sessionId = f.slot.id;
    const turn = f.turn([seenAt("again", finder), handTo("hand", finder), handTo("unobserved", finder),
      ["stale", "computer", { tool: "click", arguments: { element_token: "s00000001:0", pid: finder, window_id: 2 } }], seenAt("fresh", finder),
      ["after", "computer", { tool: "click", arguments: { element_token: "s00000001:0", pid: finder, window_id: 2 } }]]);
    const started = await waitFor(async () => {
      const offer = (f.slot.toolExecutions.get("hand")?.partialResult as { details?: { offer?: string } } | undefined)?.details?.offer;
      if (!offer) return undefined;
      await expect(rpc("computer.handoff.view").handle({ sessionId, toolCallId: "hand", offer: "stale" }, phone)).rejects.toThrow("read-only");
      try { return await rpc("computer.handoff.start").handle({ commandId: "hand-start-1", sessionId, toolCallId: "hand", offer }, phone) as { controlId: string }; }
      catch { return undefined; }
    }, "the native offer");
    await expect(rpc("computer.handoff.start").handle({ commandId: "hand-start-2", sessionId, toolCallId: "seen", offer: "none" }, { ...phone, identity: "other" })).rejects.toThrow();
    expect(await rpc("computer.handoff.end").handle({ commandId: "hand-end", controlId: started.controlId, reason: "handBack" }, phone)).toEqual({ ended: true });
    await turn;
    expect(JSON.stringify(f.result("hand").content)).toContain("handed the task back");
    expect(JSON.stringify(f.result("unobserved").content)).toContain("latest get_window_state");
    expect(f.result("stale").isError).toBe(true);
    expect(f.result("after").isError).not.toBe(true);
  });

  it("reuses one authenticated native connection per client, asks the host for every endpoint, rolls over before its receipt budget and stops every connection", async () => {
    const f = await fixture();
    const observations = Array.from({ length: 62 }, (_, index) => window(`seen-${index}`));
    await f.turn(observations);
    for (const [id] of observations) expect(f.result(id).isError).not.toBe(true);
    expect(boundary.links).toHaveLength(2);
    for (const link of boundary.links) {
      expect(link[0]).toBe("hello");
      expect(link.at(-1)).toBe("stop");
      expect(link.filter(operation => operation === "hello")).toHaveLength(1);
      expect(link.length).toBeLessThan(63);
    }
    expect(boundary.links.flat().filter(operation => operation === "automationEndpoint")).toHaveLength(62);
    boundary.links = [];
    boundary.states = ["ready", "drop"];
    await f.turn([window("first"), window("lost"), window("after")]);
    for (const id of ["first", "lost", "after"]) expect(f.result(id).isError).not.toBe(true);
    expect(boundary.links).toHaveLength(2);
    expect(boundary.links[0]).toEqual(["hello", "automationEndpoint", "automationEndpoint"]);
    expect(boundary.links[1]).toEqual(["hello", "automationEndpoint", "automationEndpoint", "stop"]);
  });

  it.each(["unknown", "confirmed"])("checks hand-off windows without session activation: %s input after takeover", async effect => {
    const f = await fixture();
    const finder = await runningFinder();
    expect(finder, "this test needs a logged-in GUI session: it hands off a window of the running Finder").toBeGreaterThan(1);
    await (f.mode as (value: string) => Promise<void>)(`app:${finder}:${effect}:sessions`);
    const rpc = (method: string) => f.registry.moduleHost!.rpc(method)!;
    const phone = { client: "phone-connection", identity: "phone", isLocal: false };
    const sessionId = f.slot.id;
    const turn = f.turn([seenAt("seen", finder), handTo("hand", finder)]);
    const offer = await waitFor(() => (f.slot.toolExecutions.get("hand")?.partialResult as { details?: { offer?: string } } | undefined)?.details?.offer, "the native offer");
    const { controlId } = await rpc("computer.handoff.start").handle({ commandId: "sweep-start", sessionId, toolCallId: "hand", offer }, phone) as { controlId: string };
    const notSent = { name: "GatewayError", code: "invalid_request", details: undefined, message: expect.stringContaining("nothing is known to have been sent") };
    const frame = () => rpc("computer.handoff.frame").handle({ controlId }, phone) as Promise<{ capture: string }>;
    const input = (commandId: string, value: Record<string, unknown>) => rpc("computer.handoff.input").handle({ commandId, controlId, input: value }, phone);
    let shown = await frame();
    const tap = { kind: "tap", capture: shown.capture, x: 1, y: 1 };
    const agent = (await f.calls()).find(call => call.tool === "get_window_state")!.session;
    const writes = async () => (await f.calls()).filter(call => call.session !== agent && (call.tool === "click" || call.tool === "scroll")).map(call => call.tool);
    if (effect === "unknown") {
      expect(await input("tap-1", tap)).toEqual({ outcome: "outcomeUnknown" });
      await turn;
      expect(JSON.stringify(f.result("hand").content)).toContain("without Hand Back (unverified)");
      await expect(frame()).rejects.toThrow("does not have control");
      expect(await writes()).toEqual(["click"]);
      return;
    }
    expect(await input("tap-1", tap)).toEqual({ outcome: "completed" });
    shown = await frame();
    const phoneCalls = (await f.calls()).filter(call => call.session !== agent);
    expect(phoneCalls.filter(call => call.tool === "start_session")).toHaveLength(phoneCalls.filter(call => call.tool === "get_window_state").length);
    expect(phoneCalls.filter(call => call.tool === "list_windows").length).toBeGreaterThan(0);
    await f.sweep();
    await expect(input("tap-stale", { kind: "tap", capture: shown.capture, x: 1, y: 1 })).rejects.toMatchObject(notSent);
    shown = await frame();
    expect(shown.capture.startsWith("g2-")).toBe(true);
    expect(await input("tap-fresh", { kind: "tap", capture: shown.capture, x: 1, y: 1 })).toEqual({ outcome: "completed" });
    await expect(input("tap-again", { kind: "tap", capture: shown.capture, x: 1, y: 1 })).rejects.toThrow();
    shown = await frame();
    await f.sweep();
    await expect(input("scroll-stale", { kind: "scroll", capture: shown.capture, x: 1, y: 1, dx: 0, dy: 3 })).rejects.toMatchObject(notSent);
    shown = await frame();
    expect(await input("scroll-fresh", { kind: "scroll", capture: shown.capture, x: 1, y: 1, dx: 0, dy: 3 })).toEqual({ outcome: "completed" });
    expect(await writes()).toEqual(["click", "click", "click", "scroll", "scroll"]);
    await rpc("computer.handoff.end").handle({ commandId: "sweep-end", controlId, reason: "stop" }, phone);
    await turn;
    expect(JSON.stringify(f.result("hand").content)).toContain("without Hand Back (stop)");
  });

  it("keeps a Mac that relocked idle under an offer locked for the read-only view and wakes it once for the Take Over frame", async () => {
    const broker = await lockedUseBroker();
    const f = await fixture();
    const finder = await runningFinder();
    expect(finder, "this test needs a logged-in GUI session: it hands off a window of the running Finder").toBeGreaterThan(1);
    boundary.console = { locked: true, asleep: false };
    await f.mode(`app:${finder}`);
    const rpc = (method: string) => f.registry.moduleHost!.rpc(method)!;
    const phone = { client: "phone-connection", identity: "phone", isLocal: false };
    const sessionId = f.slot.id;
    const turn = f.turn([seenAt("seen", finder), handTo("hand", finder)]);
    const offer = await waitFor(() => (f.slot.toolExecutions.get("hand")?.partialResult as { details?: { offer?: string } } | undefined)?.details?.offer, "the native offer");
    expect(broker.grants).toHaveLength(1);
    broker.relock("idle");
    await expect(rpc("computer.handoff.view").handle({ sessionId, toolCallId: "hand", offer }, phone)).rejects.toThrow("mac_locked");
    expect(boundary.console.locked).toBe(true);
    expect(broker.grants).toHaveLength(1);
    const { controlId } = await rpc("computer.handoff.start").handle({ commandId: "locked-start", sessionId, toolCallId: "hand", offer }, phone) as { controlId: string };
    expect(broker.grants).toHaveLength(1);
    const frame = await rpc("computer.handoff.frame").handle({ controlId }, phone) as { mimeType: string; interactive: boolean };
    expect(frame).toMatchObject({ mimeType: "image/jpeg", interactive: true });
    expect(broker.grants).toHaveLength(2);
    broker.relock("idle");
    await expect(rpc("computer.handoff.frame").handle({ controlId }, phone)).rejects.toThrow("mac_locked");
    await turn;
    expect(broker.grants).toHaveLength(2);
    expect(JSON.stringify(f.result("hand").content)).toContain("without Hand Back (locked)");
  });

  it("releases the OS assertion when the owning runtime process is killed", async () => {
    const source = new URL("../../machine/console-probe.ts", import.meta.url).href;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
      `import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const spawn = cp.spawn; cp.spawn = (file, args, options) => spawn(file, args.map(arg => arg === "PreventUserIdleDisplaySleep" ? "PreventUserIdleSystemSleep" : arg), options);
syncBuiltinESMExports();
const { DisplayActivity } = await import(${JSON.stringify(source)}); new DisplayActivity().hold(); process.send("ready");`],
      { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let diagnostic = "";
    child.stderr!.on("data", chunk => { diagnostic += chunk; });
    const ended = once(child, "exit");
    try {
      await Promise.race([once(child, "message"), ended.then(() => { throw new Error(`Activity runtime exited before ready: ${diagnostic}`); })]);
      await waitFor(async () => await heldAssertions(child.pid!) === 1, "the runtime's scoped OS assertion");
      const holders = await assertionHolders(child.pid!);
      child.kill("SIGKILL");
      await ended;
      await waitFor(async () => await heldAssertions(child.pid!, holders) === 0, "assertion release after the runtime died");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});
