import { constants, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { lstat, open, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { RunMarkerStore } from "../../kernel/run/run-markers.js";
import { acquireAgentRuntimeLock } from "../../sessions/agent-runtime-lock.js";
import { INTERRUPTED_CALL_RESULT } from "../../kernel/host/interrupted-calls-module.js";
import { SCRIPTED_MODEL, SCRIPTED_PROVIDER, startGatewayProcess, type GatewayProcess, type ProcessClient, type ScriptedRequest } from "../../../test-support/gateway-process.js";
import { awaitsWithin, waitFor } from "../../../test-support/wait-for.js";
import { withoutTurnFrame } from "../../../test-support/turn-frame.js";

const gateways: GatewayProcess[] = [];
afterAll(async () => {
  const failures = (await Promise.allSettled(gateways.map((gateway) => gateway.dispose())))
    .flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "Gateway process disposal failed");
});

it.runIf(process.platform === "darwin")("a paused Gateway excludes aliases after its heartbeat expires", async () => {
  const gateway = await startGatewayProcess();
  gateways.push(gateway);
  const alias = join(gateway.root, "alias");
  await symlink(gateway.agentDir, alias);
  process.kill(gateway.pid(), "SIGSTOP");
  try {
    await utimes(join(alias, ".tron-gateway-runtime.lock.lock"), 0, 0);
    await expect(acquireAgentRuntimeLock(alias)).rejects.toMatchObject({ code: "conflict" });
  } finally {
    process.kill(gateway.pid(), "SIGKILL");
  }
});

it.runIf(process.platform === "darwin")("an exact witness keeps a paused owner exclusive and admits its crash successor", async () => {
  const gateway = await startGatewayProcess();
  gateways.push(gateway);
  const witness = join(gateway.agentDir, ".tron-gateway-runtime.lock.lock");
  const marker = "tron-agent-runtime-lock-v1\n";
  const workspaceWitness = join(gateway.tronHome, "state", "workspace-state.lock");
  await gateway.restart({ whileStopped: async () => {
    await writeFile(witness, marker, { flag: "wx", mode: 0o600 });
    await writeFile(workspaceWitness, "tron-workspace-lock-v1\n", { flag: "wx", mode: 0o600 });
  } });
  const inode = (await lstat(witness)).ino;
  const alias = join(gateway.root, "marked-alias");
  await symlink(gateway.agentDir, alias);
  process.kill(gateway.pid(), "SIGSTOP");
  try {
    await expect(acquireAgentRuntimeLock(alias)).rejects.toThrow("Another Tron Gateway already owns");
  } finally {
    process.kill(gateway.pid(), "SIGKILL");
  }
  await gateway.restart();
  expect(await readFile(witness, "utf8")).toBe(marker);
  expect((await lstat(witness)).ino).toBe(inode);

  const pending = "tron-agent-runtime-lock-??\n";
  await expect(gateway.restart({ whileStopped: () => writeFile(witness, pending) }))
    .rejects.toThrow("Invalid runtime ownership witness");
  expect(await readFile(witness, "utf8")).toBe(pending);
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
    await waitFor(async () => (await gateway.log()).filter((record) => record.event === "gateway.startup-step" && record.step === "home-task-recovery").length >= 4 || undefined,
      "Home task recovery after the restart");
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

function userTexts(snapshot: Snapshot): string[] {
  return snapshot.transcript.filter((item) => item.kind === "message" && item.role === "user")
    .map((item) => (item.content as Array<{ type: string; text?: string }>).filter((part) => part.type === "text")
      .map((part) => part.text).join(""));
}

async function listPhase(client: ProcessClient, sessionId: string): Promise<string | undefined> {
  const listed = await client.request("session.list", {});
  expect(listed.ok, JSON.stringify(listed)).toBe(true);
  return (listed.result.sessions as Array<{ id: string; phase: string }>).find((row) => row.id === sessionId)?.phase;
}

async function recoveries(gateway: GatewayProcess, count: number): Promise<void> {
  await waitFor(async () => (await gateway.log()).filter((record) => record.event === "gateway.startup-step"
    && record.step === "attention-recovery").length === count || undefined, `Gateway start ${count} finished attention recovery`);
}

describe.concurrent("an accepted prompt across a real Gateway-process restart", () => {
  it("reports the held prompt interrupted, never replays it, and runs the next prompt (#2235)", async () => {
    const gateway = await startGatewayProcess();
    gateways.push(gateway);
    const prompt = "Hold this prompt across the restart.";
    let reach = (): void => {};
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    gateway.provider.script([(_request, signal) => {
      reach();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }]);

    const phone = await gateway.connect();
    const created = await phone.request("session.create", { commandId: "restart-held-create", cwd: gateway.cwd });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionId = created.result.sessionId as string;
    await openAndSync(phone, sessionId);
    const admitted = await phone.request("session.prompt", { commandId: "restart-held-command", sessionId, text: prompt });
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    await awaitsWithin(reached, "the held provider request");
    await phone.close();
    await recoveries(gateway, 1);

    const before = gateway.pid();
    const hold = join(gateway.root, "attention-recovery");
    await gateway.restart({ environment: { TRON_TEST_HOLD_ATTENTION_RECOVERY: hold } });
    expect(gateway.pid()).not.toBe(before);
    await waitFor(async () => existsSync(`${hold}.held`) || undefined, "attention recovery is held");

    const reconnected = await gateway.connect();
    const expectInterrupted = async (label: string) => {
      const status = await reconnected.request("command.status", { method: "session.prompt", commandId: "restart-held-command" });
      expect(status.ok, JSON.stringify(status)).toBe(true);
      expect(status.result, label).toEqual({ status: "completed", result: { operationId: admitted.result.operationId } });
      const snapshot = await openAndSync(reconnected, sessionId);
      expect(snapshot.phase, label).toBe("interrupted");
      expect(snapshot.operation ?? null, label).toBeNull();
      expect(userTexts(snapshot), label).toEqual([prompt]);
      const lifecycle = snapshot.transcript.find((item) => item.kind === "message" && item.role === "user")?.semantic?.lifecycle;
      expect(lifecycle, label).toBe("outcomeUnknown");
      expect(await listPhase(reconnected, sessionId), label).toBe("interrupted");
      expect(gateway.provider.requests, label).toHaveLength(1);
    };
    await expectInterrupted("during startup attention recovery");
    await writeFile(`${hold}.go`, "");
    await recoveries(gateway, 2);
    await expectInterrupted("after startup attention recovery");

    gateway.provider.script([() => ({ chunks: ["Fresh reply."] })]);
    const next = await reconnected.request("session.prompt", { commandId: "restart-next-command", sessionId, text: "A new prompt." });
    expect(next.ok, JSON.stringify(next)).toBe(true);
    const done = await waitFor(async () => {
      const snapshot = await openAndSync(reconnected, sessionId);
      return snapshot.phase === "idle" && !snapshot.operation
        && JSON.stringify(snapshot.transcript).includes("Fresh reply.") ? snapshot : undefined;
    }, "the new prompt settled");
    expect(userTexts(done)).toEqual([prompt, "A new prompt."]);
    expect(gateway.provider.requests).toHaveLength(2);
    expect(withoutTurnFrame(gateway.provider.requests[1]!.messages).filter((message) => message.role === "user")
      .map((message) => JSON.stringify(message.content)))
      .toEqual([JSON.stringify([{ type: "text", text: prompt }]), JSON.stringify([{ type: "text", text: "A new prompt." }])]);
    expect(gateway.provider.errors).toEqual([]);
    await reconnected.close();
  });

  it("reads a prompt whose completion is durably stamped as settled, inside and after the recovery window (#2235)", async () => {
    const gateway = await startGatewayProcess();
    gateways.push(gateway);
    gateway.provider.script([() => ({ chunks: ["Completed reply."] })]);
    const phone = await gateway.connect();
    const created = await phone.request("session.create", { commandId: "stamped-create", cwd: gateway.cwd });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionId = created.result.sessionId as string;
    await openAndSync(phone, sessionId);
    const admitted = await phone.request("session.prompt", { commandId: "stamped-command", sessionId, text: "Complete this prompt." });
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    const settled = await waitFor(async () => {
      const snapshot = await openAndSync(phone, sessionId);
      return snapshot.phase === "idle" && JSON.stringify(snapshot.transcript).includes("Completed reply.") ? snapshot : undefined;
    }, "the prompt settled");
    const completion = settled.transcript.find((item) => item.kind === "message" && item.role === "assistant")!;
    await phone.close();
    await recoveries(gateway, 1);

    const hold = join(gateway.root, "attention-recovery");
    await gateway.restart({
      environment: { TRON_TEST_HOLD_ATTENTION_RECOVERY: hold },
      whileStopped: async () => {
        const markers = new RunMarkerStore(gateway.tronHome);
        await markers.mark(sessionId, admitted.result.operationId);
        await markers.markAssistantCompletion(sessionId, admitted.result.operationId, completion.id, completion.timestamp);
      },
    });
    await waitFor(async () => existsSync(`${hold}.held`) || undefined, "attention recovery is held");
    const reconnected = await gateway.connect();
    const expectSettled = async (label: string) => {
      const snapshot = await openAndSync(reconnected, sessionId);
      expect(snapshot.phase, label).toBe("idle");
      expect(await listPhase(reconnected, sessionId), label).toBe("idle");
    };
    await expectSettled("during startup attention recovery");
    await writeFile(`${hold}.go`, "");
    await recoveries(gateway, 2);
    await expectSettled("after startup attention recovery");
    expect(await new RunMarkerStore(gateway.tronHome).evidenceFor(sessionId)).toEqual([]);
    expect(gateway.provider.requests).toHaveLength(1);
    expect(gateway.provider.errors).toEqual([]);
    await reconnected.close();
  });
});
