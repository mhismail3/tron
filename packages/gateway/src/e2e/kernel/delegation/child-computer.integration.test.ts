import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createTestRegistry } from "../../../../test-support/gateway-registry.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { TrustService } from "../../../kernel/resources/trust-service.js";
import { ManagedSubagents } from "../../../kernel/delegation/managed-subagents.js";
import { delegatedArtifactRoot, delegatedProviderEnvironment, DELEGATED_PROVIDER_ROOT_ENV } from "../../../kernel/delegation/delegated-provider.js";
import type { RuntimeRegistry } from "../../../kernel/session/runtime-registry.js";

const DRIVER = "/Applications/Tron.app/Contents/Library/Native/cua-driver";
const boundary = vi.hoisted(() => ({ driver: "", host: [] as string[], holds: [] as Array<{ exitCode: number | null; signalCode: string | null }> }));
vi.mock("../../../machine/locked-use.js", async original => {
  const actual = await original<typeof import("../../../machine/locked-use.js")>();
  return { ...actual, LockedUse: class extends actual.LockedUse { constructor() { super("/nonexistent/locked-use.sock"); } } };
});
vi.mock("../../../machine/native-capture-transport.js", () => ({ openNativeCaptureTransport: () => {
  const identity = { bootID: crypto.randomUUID(), connectionID: crypto.randomUUID(), sessionID: crypto.randomUUID() };
  const generation = crypto.randomUUID();
  return {
    request: async (control: Buffer) => {
      const request = JSON.parse(control.toString());
      boundary.host.push(request.operation);
      const reply: Record<string, unknown> = { version: 1, status: request.operation, loadID: request.loadID, ...identity, commandID: request.commandID };
      if (request.operation === "hello") reply.status = "ready";
      if (request.operation === "automationEndpoint") Object.assign(reply, { socket: `/tmp/tron-cua-${generation}/s`, generation });
      if (request.operation === "stop") reply.status = "joined";
      return { control: Buffer.from(JSON.stringify(reply)), jpeg: null };
    },
    closeLocal: async () => {},
  };
} }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const run = promisify(actual.execFile);
  const execFile = Object.assign((...args: any[]) => (actual.execFile as any)(...args), {
    [promisify.custom]: async (file: string, args: string[], options: any) => {
      if (file === "/usr/bin/osascript" && args.some(arg => arg.includes("CGSSessionScreenIsLocked"))) return { stdout: JSON.stringify({ locked: false, asleep: false }), stderr: "" };
      return file === DRIVER ? run(process.execPath, [boundary.driver, ...args], options) : run(file, args, options);
    },
  });
  const spawn = (file: string, args: string[], options: any) => {
    if (file !== "/usr/bin/osascript") return actual.spawn(file, args, options);
    const hold = actual.spawn("/bin/sleep", ["600"], options); boundary.holds.push(hold); return hold;
  };
  return { ...actual, execFile, spawn };
});

const AGENTS: Record<string, string> = {
  "ambient-child": "",
  "other-child": "tools: read\n",
  "excluded-child": "tools: read, computer\nexcludeTools: computer\n",
  "computer-child": "tools: computer\n",
};

it("only a child that lists computer loads it, through the Gateway's one computer owner, with one Cua session per child and cleanup", async () => {
  const root = await mkdtemp("/tmp/cc-");
  const agentDir = join(root, "agent"); const cwd = join(root, "project"); const tronHome = join(root, "tron");
  const calls = join(root, "driver-calls.jsonl");
  const envKeys = ["PI_CODING_AGENT_DIR", DELEGATED_PROVIDER_ROOT_ENV, "PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT", "PI_SUBAGENT_CHILD"];
  const previous = new Map(envKeys.map(key => [key, process.env[key]]));
  let registry: RuntimeRegistry | undefined;
  let socketRoot: string | undefined;
  const childTools = new Map<string, string[]>(); const childResults = new Map<string, unknown>();
  try {
    await Promise.all([mkdir(agentDir), mkdir(join(cwd, ".pi", "agents"), { recursive: true })]);
    boundary.driver = join(root, "driver.cjs");
    await writeFile(boundary.driver, `const fs = require('node:fs');
const tool = process.argv[3], args = JSON.parse(process.argv[4] || '{}');
if (tool === 'start_session') { console.log(JSON.stringify({ active: true, revived: false })); return; }
if (tool === 'end_session') { fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ tool, session: args.session }) + '\\n'); console.log(JSON.stringify({ active: false })); return; }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ tool, session: args.session }) + '\\n');
const png = Buffer.alloc(33); Buffer.from([137,80,78,71,13,10,26,10]).copy(png); png.writeUInt32BE(13, 8); png.write('IHDR', 12); png.writeUInt32BE(4, 16); png.writeUInt32BE(4, 20);
if (args.screenshot_out_file) fs.writeFileSync(args.screenshot_out_file, png);
console.log(JSON.stringify({ status: 'completed', ...(args.screenshot_out_file ? { screenshot_file_path: args.screenshot_out_file, screenshot_width: 4, screenshot_height: 4 } : {}) }));
`);
    process.env.PI_CODING_AGENT_DIR = agentDir; delete process.env.PI_SUBAGENT_CHILD;
    delegatedProviderEnvironment(delegatedArtifactRoot(tronHome));
    for (const [name, tools] of Object.entries(AGENTS)) {
      await writeFile(join(cwd, ".pi", "agents", `${name}.md`), `---\nname: ${name}\ndescription: ${name} probe\nmodel: tron-child-computer/fixture\n${tools}inheritProjectContext: false\n---\nYou are ${name}.\n`);
    }
    const managedSubagents = ManagedSubagents.activateForStartup(tronHome);
    const faux = fauxProvider({ provider: "tron-child-computer", models: [{ id: "fixture" }], tokensPerSecond: 1000000 });
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false }); runtime.registerNativeProvider(faux.provider);
    const trust = new TrustService(agentDir); await trust.set(cwd, true);
    registry = await createTestRegistry({ agentDir, tronHome, trust, managedSubagents, modelRuntimeFactory: async () => runtime,
      idleRuntimeMs: 60000, broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {} });
    await registry.initialize(); const slot = await registry.create(cwd); await slot.setModel("tron-child-computer", "fixture");
    const tasks = [...Object.keys(AGENTS), "computer-child"].map((agent, index) => ({ agent, task: `probe ${agent} ${index}` }));
    const respond: FauxResponseFactory = context => {
      const tools = getCurrentTools(context.messages).map(tool => tool.name);
      const last = context.messages.at(-1);
      const label = JSON.stringify(context.messages.find(message => message.role === "user")).match(/probe [a-z-]+ \d/u)?.[0];
      if (!label) {
        const next = tasks[context.messages.filter(message => message.role === "toolResult").length];
        return next ? fauxAssistantMessage(fauxToolCall("subagent", { ...next, async: false, acceptance: { level: "none", reason: "Child computer gating probe" } }))
          : fauxAssistantMessage("PARENT_DONE");
      }
      childTools.set(label, tools);
      if (last?.role === "toolResult") { childResults.set(label, last); return fauxAssistantMessage(`DONE ${label}`); }
      return tools.includes("computer") ? fauxAssistantMessage(fauxToolCall("computer", { tool: "get_desktop_state", arguments: {} })) : fauxAssistantMessage(`DONE ${label}`);
    };
    faux.setResponses(Array.from({ length: 24 }, () => respond));
    await slot.prompt("Launch the child computer probes");
    await waitFor(() => !slot.isBusy, "children and parent settled");

    expect([...childTools.keys()].sort()).toEqual(tasks.map(({ task }) => task).sort());
    for (const { task, agent } of tasks) expect(childTools.get(task)!.includes("computer"), task).toBe(agent === "computer-child");
    const requesting = tasks.filter(({ agent }) => agent === "computer-child").map(({ task }) => task);
    expect(requesting).toHaveLength(2);
    for (const task of requesting) {
      expect(childResults.get(task)).toMatchObject({ role: "toolResult", toolName: "computer", isError: false });
      expect(JSON.stringify(childResults.get(task))).toContain("image/png");
    }
    const driverCalls = (await readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { tool: string; session: string });
    const observed = driverCalls.filter(call => call.tool === "get_desktop_state");
    expect(observed).toHaveLength(2);
    expect(new Set(observed.map(call => call.session)).size).toBe(2);
    expect(driverCalls.filter(call => call.tool === "end_session").map(call => call.session).sort()).toEqual(observed.map(call => call.session).sort());
    expect(boundary.host.filter(operation => operation === "automationEndpoint")).toHaveLength(2);
    expect(boundary.holds.every(hold => hold.exitCode !== null || hold.signalCode !== null)).toBe(true);

    const child = pathToFileURL(join(process.cwd(), "src", "display", "computer-child.ts")).href;
    const scopes = (await Promise.all((await readdir("/tmp")).filter(name => name.startsWith("tron-computer-")).map(async name => {
      const directory = join("/tmp", name);
      const modules = await readdir(directory).catch(() => [] as string[]);
      return Promise.all(modules.filter(file => file.endsWith(".ts")).map(async file => ({ directory, text: await readFile(join(directory, file), "utf8") })));
    }))).flat().filter(({ text }) => text.includes(child));
    const [scope] = scopes.filter(({ text }) => text.includes("computerChild("));
    socketRoot = scope!.directory;
    const [, socketPath, token] = scope!.text.match(/computerChild\(("[^"]+"), ("[0-9a-f]{64}")\)/u)!.map((value, index) => index ? JSON.parse(value) : value);
    const lease = (credential: string) => new Promise<{ lines: string[]; send(message: object): void; kill(): void; closed: Promise<void> }>(resolve => {
      const socket = connect(socketPath); const lines: string[] = []; let buffer = "";
      const closed = new Promise<void>(done => socket.on("close", () => done()));
      socket.setEncoding("utf8"); socket.on("error", () => {});
      socket.on("data", (chunk: string) => { buffer += chunk; for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) { lines.push(buffer.slice(0, i)); buffer = buffer.slice(i + 1); } });
      socket.write(`${JSON.stringify({ token: credential })}\n`);
      resolve({ lines, send: message => socket.write(`${JSON.stringify(message)}\n`), kill: () => socket.destroy(), closed });
    });
    const forged = await lease("0".repeat(64));
    await forged.closed;
    expect(forged.lines).toEqual([]);
    const killed = await lease(token);
    await waitFor(() => killed.lines.length === 1, "lease admitted");
    killed.send({ id: 1, op: "invoke", tool: "get_desktop_state", arguments: {} });
    await waitFor(() => killed.lines.length === 2, "killed child observed");
    expect(JSON.parse(killed.lines[1]!)).toMatchObject({ id: 1, result: { details: { status: "completed" } } });
    const ended = () => readFile(calls, "utf8").then(text => text.trim().split("\n").filter(line => line.includes("end_session")).length);
    const before = await ended();
    killed.kill();
    await waitFor(async () => await ended() === before + 1, "a killed child's Cua session ended by the Gateway");
    await waitFor(() => boundary.holds.every(hold => hold.exitCode !== null || hold.signalCode !== null), "a killed child's display hold released");
    await registry.dispose(); registry = undefined;
    expect(await readdir(scope!.directory)).toEqual(["s"]);
  } finally {
    await registry?.dispose();
    if (socketRoot) await rm(socketRoot, { recursive: true, force: true });
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
