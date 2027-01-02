import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { INTERRUPTED_CALL_RESULT } from "../../kernel/host/interrupted-calls-module.js";
import { SCRIPTED_MODEL, SCRIPTED_PROVIDER, startGatewayProcess, type GatewayProcess, type ScriptedRequest } from "../../../test-support/gateway-process.js";
import { waitFor } from "../../../test-support/wait-for.js";

const gateways: GatewayProcess[] = [];
afterAll(async () => {
  const failures = (await Promise.allSettled(gateways.map((gateway) => gateway.dispose())))
    .flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "Gateway process disposal failed");
});

it.runIf(process.platform === "darwin")("shows a tool call cut by an abrupt Gateway death as outcome unknown to the next request, beside a settled call", async () => {
  const gateway = await startGatewayProcess({ settings: { defaultProjectTrust: "always" } });
  gateways.push(gateway);
  await gateway.restart({ whileStopped: async () => {
    await writeFile(join(gateway.agentDir, ".tron-gateway-runtime.lock.lock"), "tron-agent-runtime-lock-v1\n", { flag: "wx", mode: 0o600 });
    await writeFile(join(gateway.tronHome, "state", "workspace-state.lock"), "tron-workspace-lock-v1\n", { flag: "wx", mode: 0o600 });
  } });
  const effects = join(gateway.cwd, "effects");
  const hold = join(gateway.root, "hold");
  await writeFile(effects, "");
  execFileSync("mkfifo", [hold]);
  const release = () => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async (handle) => { await handle.write("\n"); await handle.close(); }, () => {});
  onTestFinished(release);
  const pid = gateway.pid();
  const next: ScriptedRequest[] = [];
  gateway.provider.answerModel(SCRIPTED_MODEL, (request) => {
    const tools = request.messages.filter((message) => message.role === "tool").length;
    if (JSON.stringify(request.messages).includes("After the restart.")) { next.push(request); return { chunks: ["Noted."] }; }
    if (tools === 0) return { toolCalls: [{ id: "settled", name: "bash", arguments: { command: `printf a >> ${effects}` } }] };
    if (tools === 1) return { toolCalls: [{ id: "cut", name: "bash", arguments: { command: `exec 3<>${hold}; printf b >> ${effects}; read -r -u 3 line` } }] };
    return { chunks: ["Unexpected."] };
  });
  const phone = await gateway.connect();
  const created = await phone.request("session.create", { commandId: "cut-create", cwd: gateway.cwd });
  const sessionId = created.result.sessionId as string;
  await openAndSync(phone, sessionId);
  expect((await phone.request("session.prompt", { commandId: "cut-prompt", sessionId, text: "Run both." })).ok).toBe(true);
  await waitFor(async () => (await readFile(effects, "utf8")) === "ab" || undefined, "the cut call took effect");
  process.kill(pid, "SIGKILL");
  await release();
  await gateway.restart();
  const reconnected = await gateway.connect();
  await openAndSync(reconnected, sessionId);
  expect((await reconnected.request("session.prompt", { commandId: "cut-next", sessionId, text: "After the restart." })).ok).toBe(true);
  await waitFor(() => next.length > 0 || undefined, "the next provider request");
  expect(next[0]!.messages.filter((message) => message.role === "tool").map((message) => [message.tool_call_id, message.content]), "what the provider received")
    .toEqual([["settled", "(no output)"], ["cut", INTERRUPTED_CALL_RESULT]]);
  const tools = (request: ScriptedRequest) => (JSON.parse(request.body) as { tools?: Array<{ function: { name: string } }> }).tools?.map((tool) => tool.function.name);
  expect(tools(next[0]!), "the projected request keeps the native tool declarations").toEqual(tools(gateway.provider.requests[0]!));
  expect(await readFile(effects, "utf8"), "the restart re-executed nothing").toBe("ab");
});

it.runIf(process.platform === "darwin")("wakes Home once about a call cut by an abrupt Gateway death, and not again after it answered", async () => {
  const gateway = await startGatewayProcess({ settings: { defaultProjectTrust: "always" } });
  gateways.push(gateway);
  await gateway.restart({ whileStopped: async () => {
    await writeFile(join(gateway.agentDir, ".tron-gateway-runtime.lock.lock"), "tron-agent-runtime-lock-v1\n", { flag: "wx", mode: 0o600 });
    await writeFile(join(gateway.tronHome, "state", "workspace-state.lock"), "tron-workspace-lock-v1\n", { flag: "wx", mode: 0o600 });
  } });
  const effects = join(gateway.cwd, "effects");
  const hold = join(gateway.root, "hold");
  await writeFile(effects, "");
  execFileSync("mkfifo", [hold]);
  const release = () => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async (handle) => { await handle.write("\n"); await handle.close(); }, () => {});
  onTestFinished(release);
  const notice = "Home tool calls interrupted before their results were saved:";
  const notices: string[] = [];
  const probes: string[] = [];
  let cut = false;
  gateway.provider.answerModel(SCRIPTED_MODEL, (request) => {
    const body = JSON.stringify(request.messages);
    if (body.split(notice).length - 1 > notices.length) { notices.push(body.slice(body.lastIndexOf(notice), body.lastIndexOf(notice) + 300)); return { chunks: ["Noted."] }; }
    const probe = [...body.matchAll(/CUT-PROBE-\d/gu)].at(-1)?.[0];
    if (probe && !probes.includes(probe)) { probes.push(probe); return { chunks: ["Noted."] }; }
    if (body.includes("CUT-FIRST") && !cut) { cut = true; return { toolCalls: [{ id: "cut", name: "bash", arguments: { command: `exec 3<>${hold}; printf x >> ${effects}; read -r -u 3 line` } }] }; }
    return { chunks: ["Noted."] };
  });
  const token = (await gateway.pair("Cut phone")).token;
  let phone = await gateway.connect({ token });
  const designated = await phone.request("home.designate", { commandId: "cut-home", model: { provider: SCRIPTED_PROVIDER, id: SCRIPTED_MODEL } });
  expect(designated.ok, JSON.stringify(designated)).toBe(true);
  expect((await phone.request("device.event", { commandId: "cut-event", event: "First", payload: "CUT-FIRST" })).ok).toBe(true);
  await waitFor(async () => (await readFile(effects, "utf8")) === "x" || undefined, "the cut call took effect");
  process.kill(gateway.pid(), "SIGKILL");
  await release();
  await gateway.restart();
  await waitFor(() => notices.length > 0 || undefined, "the idle notice");
  expect(notices[0], "the notice names the cut call as unknown").toMatch(/bash: outcome unknown; nothing records whether it took effect\./u);
  const recovered = async () => {
    phone = await gateway.connect({ token });
    await waitFor(async () => {
      const steps = (await gateway.log()).filter((record) => record.event === "gateway.startup-step").map((record) => record.step);
      return steps.slice(steps.lastIndexOf("modules")).includes("home-task-recovery") || undefined;
    }, "Home task recovery after the restart");
  };
  const probe = async (label: string) => {
    expect((await phone.request("device.event", { commandId: label, event: "Probe", payload: label })).ok).toBe(true);
    await waitFor(() => probes.includes(label) || undefined, label);
  };
  phone = await gateway.connect({ token });
  await probe("CUT-PROBE-1");
  process.kill(gateway.pid(), "SIGKILL");
  await gateway.restart();
  await recovered();
  await probe("CUT-PROBE-2");
  expect(notices, "an answered notice is not repeated after a second abrupt restart").toHaveLength(1);
  expect(await readFile(effects, "utf8"), "the cut call was never re-executed").toBe("x");
});

type Snapshot = { phase: string; operation?: unknown; transcript: Array<Record<string, any>> };

async function openAndSync(client: ProcessClient, sessionId: string): Promise<Snapshot> {
  const opened = await client.request("session.open", { sessionId });
  expect(opened.ok, JSON.stringify(opened)).toBe(true);
  const synced = await client.request("session.sync", { sessionId, syncToken: opened.result.syncToken });
  expect(synced.ok, JSON.stringify(synced)).toBe(true);
  return opened.result.session as Snapshot;
}
