import { createEventBus } from "@earendil-works/pi-coding-agent";
import { ProviderUsageOwner } from "../../../providers/provider-usage.js";
import { DeviceEventInbox } from "../../../modules/iphone/device-events.js";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { HOME_SOFT_BYTES } from "../../../modules/home/home-chapter-state.js";
import { BlobStore } from "../../../sessions/blob-store.js";
import { projectTranscriptPage } from "../../../kernel/projection/projection.js";
import { disposeFixtures, dispatch, fixture, reportCall, releaseHome, TASK_REASONING_MODEL_ID } from "../../../../test-support/home-task-fixture.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { homeOwnerOf, queueOwnerOf } from "../../../../test-support/gateway-registry.js";
import { setModelQueue } from "../../../../test-support/settings-dependencies.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { CONTEXT_DELIVERY_RECEIPT_TYPE } from "../../../kernel/receipts/delivery-tags.js";
import { INVOCATION_RECEIPT_TYPE } from "../../../kernel/receipts/invocation-receipts.js";
import { toolCallRefusal } from "../../../modules/home/home-effect-durability.js";
import { drainDurableWriteStats } from "../../../foundation/durable-json.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Entry = { type: string; id: string; customType?: string; message?: { role: string }; details?: { operationId?: string; eventId?: string } };

const RESULT = "tron.home-task-result.v1";
const checkinEvidence: unknown[] = [];
afterAll(async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir("test-results", { recursive: true });
  await writeFile("test-results/home-task-checkin-wake.json", JSON.stringify(checkinEvidence, null, 2));
});
const isWakePush = (input: { sourceId: string }) => input.sourceId.startsWith("home-wake:");
const homePushes = (f: Fixture) => f.notifications.filter(input => input.sessionId === f.home.sessionId);
const untilStopped = (text: string): FauxResponseFactory => (_context, options) => new Promise(resolve => {
  options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage(text)), { once: true });
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}
async function configure(f: Fixture): Promise<void> {
  await releaseHome(f.registry);
}
async function settledTask(f: Fixture, taskId: string) {
  return (await homeOwnerOf(f.registry).taskResult(taskId));
}
async function waitAcknowledged(f: Fixture, taskId: string): Promise<void> {
  await waitFor(async () => (await settledTask(f, taskId)).wake?.state === "acknowledged", `wake of ${taskId} acknowledged`);
}
function results(entries: readonly Entry[]): Entry[] {
  return entries.filter(entry => entry.type === "custom_message" && entry.customType === RESULT);
}
function userMessages(entries: readonly Entry[]): Entry[] {
  return entries.filter(entry => entry.type === "message" && entry.message?.role === "user");
}
function operationsWithResults(entries: readonly Entry[]): string[] {
  return [...new Set(results(entries).map(entry => entry.details?.operationId ?? ""))];
}

describe("Home wakes on its own task results (#749)", () => {
  it("retains the declared finish through interrupted returns, without replaying work or repeatedly correcting", async () => {
    const f = await fixture();
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    const outcome = (fields: Record<string, string>) => fauxAssistantMessage([fauxToolCall("task", { action: "outcome", ...fields })], { stopReason: "toolUse" });
    const finish = "Deliver the audited inventory";
    const worker = gate();
    f.faux.setResponses([async () => { await worker.wait; return fauxAssistantMessage([reportCall("smoke", "Access works")], { stopReason: "toolUse" }); }]);
    const run = await dispatch(f, "check-access");
    await waitFor(() => f.faux.state.callCount === 1, "access check started");
    try {
      f.faux.setResponses([
        outcome({ finish, disposition: "transfer", taskId: run.taskId, text: "Read inventory once access works" }),
        outcome({ finish: "Other delivery", disposition: "hold", text: "Maintainer explicitly paused this" }),
        fauxAssistantMessage("Waiting"),
      ]);
      await home.prompt("Check access then audit inventory");
      await waitFor(() => home.snapshot().configurationBlocker === null, "waiting on a live worker");
      expect(f.faux.state.callCount).toBe(4);
      f.faux.setResponses([untilStopped("interrupted")]);
    } finally { worker.open(); }
    await run.completion;
    await waitFor(() => f.faux.state.callCount === 5, "result in flight");
    await home.abort("agent");
    await waitFor(() => home.snapshot().operation === undefined, "interrupted return settled");
    f.registry = await f.restart();
    const restarted = await f.registry.acquire(f.home.sessionId);
    const requests: string[] = [];
    const reply = (text: string): FauxResponseFactory => context => { requests.push(JSON.stringify(context.messages)); return fauxAssistantMessage(text); };
    f.faux.setResponses([reply("Access works"), reply("Still open"), reply("Unrelated reply")]);
    await restarted.prompt("Status");
    await waitFor(() => restarted.snapshot().configurationBlocker === null, "correction settled");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("Open Home outcomes");
    expect(requests[0]).toContain(finish);
    expect(requests[1]).toContain("Disposition missing");
    await restarted.prompt("Another question");
    await waitFor(() => restarted.snapshot().configurationBlocker === null, "next activation settled");
    expect(requests).toHaveLength(3);
    expect(f.faux.state.callCount).toBe(8);
    expect(results(restarted.canonicalSessionEntries() as Entry[])).toHaveLength(1);
  });

  it.each(["shutdown", "stop"])("bounds correction recovery after %s during the correction request", async mode => {
    const f = await fixture();
    await configure(f);
    const home = () => f.registry.acquire(f.home.sessionId);
    const open = fauxAssistantMessage([fauxToolCall("task", { action: "outcome", disposition: "direct", finish: "Deliver inventory", text: "Verify totals" })], { stopReason: "toolUse" });
    const interrupt = async (responses: Parameters<typeof f.faux.setResponses>[0]) => {
      const slot = await home();
      const expected = f.faux.state.callCount + responses.length + 1;
      f.faux.setResponses([...responses, untilStopped("interrupted")]);
      await slot.prompt("Status");
      await waitFor(() => f.faux.state.callCount === expected || slot.snapshot().configurationBlocker === null, "correction or idle");
      expect(f.faux.state.callCount).toBe(expected);
      if (mode === "stop") await slot.abort("agent");
      f.registry = await f.restart();
      expect(f.faux.state.callCount).toBe(expected);
    };
    await interrupt([open, fauxAssistantMessage("Noted")]);
    if (mode === "shutdown") await interrupt([fauxAssistantMessage("Back")]);
    const final = await home();
    const calls = f.faux.state.callCount;
    f.faux.setResponses([fauxAssistantMessage("Another answer"), fauxAssistantMessage("Unexpected correction")]);
    await final.prompt("Another question");
    await waitFor(() => final.snapshot().configurationBlocker === null, "ordinary reply settled");
    expect(f.faux.state.callCount).toBe(calls + 1);
    expect(final.canonicalSessionEntries().filter(entry => entry.type === "custom_message" && entry.customType === "tron.home-return.v1"))
      .toHaveLength(mode === "shutdown" ? 2 : 1);
  });

  it("uses shared file and shell tools alike on maintainer turns and result wakes", async () => {
    const f = await fixture();
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    const path = join(f.cwd, "home-shared-tools.txt");
    const shellPath = join(f.cwd, "home-shell.txt");
    const heads: Array<{ system: string; tools: string }> = [];
    const head = (context: Parameters<FauxResponseFactory>[0]) => heads.push({ system: getCurrentSystemPrompt(context.messages), tools: JSON.stringify(getCurrentTools(context.messages)) });
    f.faux.setResponses([
      context => { head(context); return fauxAssistantMessage([fauxToolCall("write", { path, content: "before" })], { stopReason: "toolUse" }); },
      fauxAssistantMessage([fauxToolCall("edit", { path, oldText: "before", newText: "after" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command: `printf shell-proof > '${shellPath}'` })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Shared tools finished"),
    ]);
    await home.prompt("Use the shared tools on these bounded fixture files.");
    await waitFor(() => home.snapshot().configurationBlocker === null, "shared user turn settled");
    expect(await readFile(path, "utf8")).toBe("after");
    expect(await readFile(shellPath, "utf8")).toBe("shell-proof");

    const wakeTools: string[][] = [];
    const wakeReply: FauxResponseFactory = context => {
      head(context);
      wakeTools.push(getCurrentTools(context.messages).map(tool => tool.name));
      return fauxAssistantMessage([fauxToolCall("write", { path, content: "wake wrote" }),
        fauxToolCall("bash", { command: `printf wake-shell > '${shellPath}'` })], { stopReason: "toolUse" });
    };
    f.faux.setResponses([
      fauxAssistantMessage([reportCall("shared-tools-result", "Update the fixture files.")], { stopReason: "toolUse" }),
      wakeReply,
      fauxAssistantMessage("Wake finished its edits"),
    ]);
    const run = await dispatch(f, "shared-tools-wake");
    await run.completion;
    await waitAcknowledged(f, run.taskId);
    expect(wakeTools).toHaveLength(1);
    expect(heads).toHaveLength(2);
    expect(heads[0]!.system).toContain("## Learned profile");
    expect(heads[1]).toEqual(heads[0]);
    expect(wakeTools[0]).toContain("read");
    for (const name of ["write", "edit", "bash", "computer"]) expect(wakeTools[0]).toContain(name);
    const refused = (home.canonicalSessionEntries() as Array<{ message?: { role: string; toolName?: string; isError?: boolean; content?: Array<{ text?: string }> } }>)
      .flatMap(entry => entry.message?.role === "toolResult" && entry.message.isError ? [{ tool: entry.message.toolName, text: entry.message.content?.map(part => part.text ?? "").join("") }] : []);
    expect(refused).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("wake wrote");
    expect(await readFile(shellPath, "utf8")).toBe("wake-shell");
    expect(results(home.canonicalSessionEntries() as Entry[])).toHaveLength(1);

    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("edit", { path, oldText: "wake wrote", newText: "next maintainer" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Next maintainer turn finished"),
    ]);
    await home.prompt("Make the next bounded edit.");
    await waitFor(() => home.snapshot().configurationBlocker === null, "next user turn settled");
    expect(await readFile(path, "utf8")).toBe("next maintainer");
  }, 30_000);

  it.each(["usage", "fallback", "stop", "pause"])("reconsiders pending Home input once on observed capacity (%s)", async mode => {
    const bus = createEventBus();
    let clock = Date.now(), remaining = 1, reads = 0;
    bus.on("antigravity-acp:quota:request", data => {
      reads++;
      (data as { reply(body: unknown): void }).reply({ ok: true, quota: { groups: [{ displayName: "Gemini", buckets: [{ window: "weekly", remainingFraction: remaining }] }] } });
    });
    const usage = new ProviderUsageOwner({ events: bus, now: () => clock });
    const provider = "antigravity-acp";
    const neon = fauxProvider({ provider, api: provider, models: [{ id: "gemini" }] });
    let inbox: DeviceEventInbox;
    const f = await fixture(false, undefined, undefined, { providers: [neon.provider], providerUsage: usage, triggerSources: () => inbox ? [inbox] : [] });
    const owner = homeOwnerOf(f.registry);
    inbox = new DeviceEventInbox(() => owner.triggerRoute(), () => owner.notifyTrigger(), id => f.registry.sessionFile(id));
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.setModel(provider, "gemini");
    const requests: string[] = [];
    const receive: FauxResponseFactory = context => { requests.push(JSON.stringify(context.messages)); return fauxAssistantMessage("Noted"); };
    neon.setResponses([fauxAssistantMessage("Ready"), receive]);
    f.faux.setResponses([receive]);
    await home.prompt("Begin");
    await waitFor(() => home.snapshot().configurationBlocker === null, "bootstrap turn settled");
    const read = () => { clock += 3_600_000; return usage.read(f.gateway, provider); };
    remaining = 0;
    await read();
    inbox.accept({ event: "capacity probe" });
    const wakes = () => f.signals.filter(row => row.outcome === "wake");
    await waitFor(() => wakes().some(row => row.reason === "failed"), "model refusal before input admission");
    const before = wakes().length;
    const queue = queueOwnerOf(f.registry)!;
    const other = `${f.model.provider}/${f.model.id}`;
    await read();
    await queue.availability("worker", undefined, [other]);
    expect(wakes()).toHaveLength(before);
    expect(inbox.pending(owner.triggerRoute()!, "wake")).toBe(true);
    if (mode === "stop") await home.abort("agent");
    if (mode === "pause") await owner.pauseMemory();
    if (mode === "fallback") {
      await setModelQueue({ registry: f.registry, agentDir: f.agentDir, tronHome: f.tronHome, trust: f.trust, modelRuntime: f.gateway }, "worker", [other]);
      await Promise.all([1, 2].map(() => queue.availability("worker", undefined, [other])));
    } else {
      remaining = 1;
      await read();
      await usage.read(f.gateway, provider);
    }
    if (mode === "stop" || mode === "pause") {
      await read();
      expect(wakes()).toHaveLength(before);
      expect(inbox.pending(owner.triggerRoute()!, "user")).toBe(true);
      expect(requests).toHaveLength(0);
      return;
    }
    await waitFor(() => requests.length === 1 && home.snapshot().configurationBlocker === null, "one activation without another event");
    await read();
    expect(reads).toBe(mode === "fallback" ? 4 : 5);
    expect(requests[0]).toContain("capacity probe");
    expect(wakes().slice(before).map(row => row.reason)).toEqual(["delivered"]);
    expect(inbox.pending(owner.triggerRoute()!, "user")).toBe(false);
    expect(userMessages(home.canonicalSessionEntries() as Entry[])).toHaveLength(1);
  });

  it.each(["live", "restart", "fallback"])("drains a shared usage-limit result once at the first known reset without new input (%s)", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const f = await fixture();
      await configure(f);
      const home = await f.registry.acquire(f.home.sessionId);
      f.faux.setResponses([fauxAssistantMessage("Ready")]);
      await home.prompt("Begin");
      await waitFor(() => home.snapshot().configurationBlocker === null, "Home persisted");
      const reset = Date.now() + 300_000;
      const fallback = mode === "fallback";
      if (fallback) {
        const other = `${f.model.provider}/${TASK_REASONING_MODEL_ID}`;
        await setModelQueue({ registry: f.registry, agentDir: f.agentDir, tronHome: f.tronHome, trust: f.trust, modelRuntime: f.gateway },
          "worker", [`${f.model.provider}/${f.model.id}`, other]);
        queueOwnerOf(f.registry)!.recordUsageLimit("worker", other, `Usage limit reached resets_at=${reset}`);
      }
      const requests: string[] = [];
      f.faux.setResponses([
        fauxAssistantMessage("", { stopReason: "error", errorMessage: `Subscription usage limit reached: fixture-private-provider-detail resets_at=${fallback ? reset + 300_000 : reset}` }),
        context => { requests.push(JSON.stringify(context.messages)); return fauxAssistantMessage("Limit noted"); },
      ]);
      const run = await dispatch(f, "shared-limit");
      await run.completion;
      const refusals = () => f.signals.filter(row => row.outcome === "wake" && row.reason === "failed").length;
      await waitFor(async () => (await settledTask(f, run.taskId)).wake?.push === "decided", "shared model refused");
      const pending = await settledTask(f, run.taskId);
      expect(pending.wake).toMatchObject({ state: "pending", delivery: null });
      if (mode === "restart") {
        f.registry = await f.restart();
        await waitFor(() => refusals() === 2, "recovered Home still limited");
      }
      expect(f.faux.state.callCount).toBe(2);
      vi.advanceTimersByTime(reset - Date.now());
      await waitAcknowledged(f, run.taskId);
      const recovered = await f.registry.acquire(f.home.sessionId);
      await waitFor(() => recovered.snapshot().configurationBlocker === null, "recovered wake settled");
      vi.advanceTimersByTime(600_000);
      const entries = recovered.canonicalSessionEntries() as Entry[];
      expect(results(entries)).toMatchObject([{ details: { eventId: pending.wake!.eventId, resultRef: null,
        terminalEvidence: { outcome: "unknown", reason: "no-report", failureCause: "provider-usage-limit" } } }]);
      expect(userMessages(entries)).toHaveLength(1);
      expect(f.notifications.filter(input => input.kind === "waiting")).toHaveLength(1);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("provider-usage-limit");
      expect(JSON.stringify([requests, entries, f.notifications])).not.toContain("fixture-private-provider-detail");
      expect(f.faux.state.callCount).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it("delivers a known provider usage limit without inventing a report or exposing provider text", async () => {
    const f = await fixture();
    await configure(f);
    f.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Subscription usage limit reached: fixture-private-provider-detail" }),
      fauxAssistantMessage("Provider limit noted; work outcome remains unknown"),
    ]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, {
      taskId: "limited-no-report", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, reason: "Keep Home available when the worker model is limited",
    });
    await run.completion;
    await waitAcknowledged(f, run.taskId);
    const home = await f.registry.acquire(f.home.sessionId);
    const entries = results(home.canonicalSessionEntries() as Entry[]);
    expect(entries).toMatchObject([{
      content: expect.stringContaining("No accepted report. Outcome: unknown (no-report; provider-usage-limit)"),
      details: { taskId: run.taskId, resultRef: null, terminalEvidence: { outcome: "unknown", reason: "no-report", failureCause: "provider-usage-limit" } },
    }]);
    expect(JSON.stringify(entries)).not.toContain("fixture-private-provider-detail");
    checkinEvidence.push({ case: "provider-failure-delivery", delivered: entries[0] });
  });

  it("wakes an idle Home on a settled result, and Home replies with no user message", async () => {
    const f = await fixture();
    await configure(f);
    f.faux.setResponses([fauxAssistantMessage([reportCall("ra", "Verified result")], { stopReason: "toolUse" }),
      fauxAssistantMessage("Summary for the maintainer")]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, {
      taskId: "task-wake", intent: "Finite work", target: f.cwd, title: "Review chip labels",
    });
    await run.completion;
    await waitAcknowledged(f, "task-wake");
    const home = await f.registry.acquire(f.home.sessionId);
    const entries = home.canonicalSessionEntries() as Entry[];
    expect(userMessages(entries)).toHaveLength(0);
    expect(results(entries)).toHaveLength(1);
    const delivered = results(entries)[0] as Entry & { content?: string; details: { taskTitle?: string } };
    expect(delivered.details.taskTitle).toBe("Review chip labels");
    expect((delivered.details as { inbound?: unknown }).inbound, "the typed result event the app draws").toEqual({ kind: "task-result", taskId: "task-wake",
      title: "Review chip labels", outcome: "final", reported: true, reason: "explicit-report", durationMs: expect.any(Number), excerpt: "Verified result" });
    expect((await homeOwnerOf(f.registry).taskStatus("task-wake")).title).toBe(delivered.details.taskTitle);
    expect(delivered.content).toMatch(/^\[from: worker; kind: task-result; authority: none\]\nHome task: Finite work \| outcome: final \| duration: \d+ms\n\nVerified result\n\nEvidence:\n- focused check passed$/);
    expect(delivered.content).not.toContain("task-wake");
    expect(delivered.content).not.toContain('"taskId"');
    expect(entries.some(entry => entry.type === "message" && entry.message?.role === "assistant"
      && JSON.stringify(entry).includes("Summary for the maintainer"))).toBe(true);
    await waitFor(() => homePushes(f).length === 1, "wake reply push");
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
    const eventId = (await settledTask(f, "task-wake")).wake!.eventId;
    expect(f.notifications.filter(input => input.sourceId === eventId)).toHaveLength(0);
    const session = (home as unknown as { runtime: { session: { settingsManager: { getCompactionSettings(model: unknown): { enabled: boolean } }; model: unknown } } }).runtime.session;
    expect(session.settingsManager.getCompactionSettings(session.model).enabled).toBe(false);
    checkinEvidence.push({ case: "worker-result-title", taskTitle: delivered.details.taskTitle });
    const rows = projectTranscriptPage((...args) => f.registry.moduleHost.policy("toolResultProjection")?.().display(...args), (home as unknown as { sessionManager: never }).sessionManager, new BlobStore()).items
      .map(item => item.kind === "message" ? `message:${item.role}` : item.kind)
      .filter(kind => kind !== "modelChange");
    expect(rows.slice(rows.indexOf("customMessage"))).toEqual(["customMessage", "message:assistant"]);
  }, 30_000);

  it("starts and acknowledges successive result turns 90s apart and drains a result arriving during a wake without user input", async () => {
    const f = await fixture();
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    const hold = gate();
    let homeTurns = 0;
    let holdNext = false;
    const response: FauxResponseFactory = async context => {
      if (context.messages.some(message => message.role === "system" && JSON.stringify(message).includes("This is a finite Home task."))) {
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      }
      homeTurns++;
      if (holdNext) { holdNext = false; await hold.wait; }
      return fauxAssistantMessage(`Home result reply ${homeTurns}`);
    };
    f.faux.setResponses(Array.from({ length: 40 }, () => response));
    try {
      for (let i = 0; i < 7; i++) {
        await (await dispatch(f, `warmup-${i}`)).completion;
        await waitAcknowledged(f, `warmup-${i}`);
      }
      await (await dispatch(f, "successive-a")).completion;
      await waitAcknowledged(f, "successive-a");
      const firstAt = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(firstAt + 90_000);
      holdNext = true;
      await (await dispatch(f, "successive-b")).completion;
      await waitFor(() => homeTurns === 9, "ninth result starts Home with no user prompt");
      await (await dispatch(f, "successive-c")).completion;
      expect((await settledTask(f, "successive-c")).wake?.state).toBe("pending");
      hold.open();
      await waitAcknowledged(f, "successive-b");
      await waitAcknowledged(f, "successive-c");
      const entries = home.canonicalSessionEntries() as Entry[];
      expect(userMessages(entries)).toHaveLength(0);
      expect(results(entries)).toHaveLength(10);
      expect(operationsWithResults(entries)).toHaveLength(9);
      expect(results(entries).at(-1)!.details?.operationId).toBe(results(entries).at(-2)!.details?.operationId);
      expect(homeTurns).toBe(10);
      checkinEvidence.push({ case: "successive-90s-and-active-wake", intervalMs: Date.now() - firstAt,
        homeTurns, tasks: await Promise.all(["successive-a", "successive-b", "successive-c"].map(id => settledTask(f, id))) });
    } finally { hold.open(); vi.useRealTimers(); }
  });

  it("delivers two results that settle during a user turn into that turn at its next steer point, with no separate wake", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    let continuation = "";
    f.faux.setResponses([
      async () => { await hold.wait; return fauxAssistantMessage("user reply"); },
      fauxAssistantMessage([reportCall("ra", "Result A")], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("rb", "Result B")], { stopReason: "toolUse" }),
      context => { continuation = JSON.stringify(context.messages); return fauxAssistantMessage("Reply for both results"); },
    ]);
    const home = await f.registry.acquire(f.home.sessionId);
    const turn = home.prompt("hello");
    await waitFor(() => f.faux.state.callCount >= 1, "user turn request");
    const a = await dispatch(f, "task-a");
    const b = await dispatch(f, "task-b");
    await a.completion; await b.completion;
    await waitFor(async () => (await settledTask(f, "task-a")).lifecycle === "terminal" && (await settledTask(f, "task-b")).lifecycle === "terminal", "both results settled");
    expect(results(home.canonicalSessionEntries() as Entry[])).toHaveLength(0);
    hold.open();
    const { operationId } = await turn;
    await waitAcknowledged(f, "task-a");
    await waitAcknowledged(f, "task-b");
    const entries = home.canonicalSessionEntries() as Entry[];
    expect(results(entries)).toHaveLength(2);
    expect(operationsWithResults(entries)).toEqual([operationId]);
    expect(continuation).toContain("Result A");
    expect(continuation).toContain("Result B");
    await waitFor(() => homePushes(f).length === 1, "user turn push");
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
  }, 30_000);

  it("settles a result steered into a turn that fails before its next request only once the result's receipt is written", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    f.faux.setResponses([
      async () => { await hold.wait; return fauxAssistantMessage("user reply"); },
      fauxAssistantMessage([reportCall("rs", "Result S")], { stopReason: "toolUse" }),
    ]);
    const home = await f.registry.acquire(f.home.sessionId);
    const session = (home as unknown as { runtime: { session: AgentSession } }).runtime.session;
    const manager = session.sessionManager;
    const append = manager.appendCustomEntry.bind(manager);
    let receiptHeld = true;
    let refusedReceipts = 0;
    vi.spyOn(manager, "appendCustomEntry").mockImplementation((customType, data) => {
      const target = (data as { targetEntryId?: string } | undefined)?.targetEntryId;
      if (customType === CONTEXT_DELIVERY_RECEIPT_TYPE && receiptHeld && results(manager.getBranch() as Entry[]).some(entry => entry.id === target)) {
        refusedReceipts++;
        throw new Error("controlled receipt write failure");
      }
      if (customType === INVOCATION_RECEIPT_TYPE && (data as { receiptKind?: string }).receiptKind === "terminal") receiptHeld = false;
      return append(customType, data);
    });
    const prepare = session.agent.prepareNextTurnWithContext!;
    let preparations = 0;
    session.agent.prepareNextTurnWithContext = async (context, signal) => {
      if (preparations++ === 0) throw new Error("controlled next-turn preparation failure");
      return prepare(context, signal);
    };
    const turn = home.prompt("hello");
    await waitFor(() => f.faux.state.callCount >= 1, "user turn request");
    await (await dispatch(f, "task-s")).completion;
    await waitFor(async () => (await settledTask(f, "task-s")).lifecycle === "terminal", "result settled");
    hold.open();
    const { operationId } = await turn;
    await waitFor(async () => ["acknowledged", "outcome-unknown"].includes((await settledTask(f, "task-s")).wake?.state ?? ""), "steered result settled");
    expect(refusedReceipts).toBeGreaterThan(0);
    expect(preparations).toBe(1);
    const entries = home.canonicalSessionEntries() as Entry[];
    expect(operationsWithResults(entries)).toEqual([operationId]);
    expect((await settledTask(f, "task-s")).wake?.state).toBe("acknowledged");
  });

  it("does not wake a paused Home, and the task-finished push stays as it is today", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    f.faux.setResponses([async () => { await hold.wait; return fauxAssistantMessage([reportCall("rp", "Paused result")], { stopReason: "toolUse" }); }]);
    const run = await dispatch(f, "task-paused");
    await homeOwnerOf(f.registry).pauseMemory();
    hold.open();
    const task = await run.completion;
    await waitFor(async () => (await settledTask(f, "task-paused")).wake?.push === "decided", "task-finished push decided");
    expect(f.faux.state.callCount).toBe(1);
    expect(results((await f.registry.acquire(f.home.sessionId)).canonicalSessionEntries() as Entry[])).toHaveLength(0);
    expect(f.notifications.filter(input => input.sourceId === task.wake!.eventId)).toHaveLength(1);
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
    f.faux.setResponses([fauxAssistantMessage("Reviewed after resume")]);
    await homeOwnerOf(f.registry).resumeMemory();
    await waitAcknowledged(f, "task-paused");
    const entries = (await f.registry.acquire(f.home.sessionId)).canonicalSessionEntries() as Entry[];
    expect(results(entries)).toHaveLength(1);
    expect(userMessages(entries)).toHaveLength(0);
  }, 30_000);

  it("does not wake a disabled Home, and the task-finished push stays as it is today", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    f.faux.setResponses([async () => { await hold.wait; return fauxAssistantMessage([reportCall("rd", "Disabled result")], { stopReason: "toolUse" }); }]);
    const run = await dispatch(f, "task-disabled");
    const disable = homeOwnerOf(f.registry).disable();
    hold.open();
    await disable;
    const task = await run.completion;
    await waitFor(async () => (await settledTask(f, "task-disabled")).wake?.push === "decided", "task-finished push decided");
    expect(f.faux.state.callCount).toBe(1);
    expect(f.notifications.filter(input => input.sourceId === task.wake!.eventId)).toHaveLength(1);
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
  }, 30_000);

  it("pushes a result while Home is unavailable but its record is retained", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    f.faux.setResponses([async () => { await hold.wait; return fauxAssistantMessage([reportCall("ru", "Unavailable result")], { stopReason: "toolUse" }); }]);
    const run = await dispatch(f, "task-unavailable");
    (homeOwnerOf(f.registry) as unknown as { unavailable?: string }).unavailable = "Home ledger publication is being reconciled";
    hold.open();
    const task = await run.completion;
    await waitFor(async () => (await settledTask(f, "task-unavailable")).wake?.push === "decided", "task-finished push decided");
    expect(f.notifications.filter(input => input.sourceId === task.wake!.eventId)).toHaveLength(1);
  });

  it("wakes exactly once after a restart that finds pending results", async () => {
    const f = await fixture();
    await configure(f);
    f.faux.setResponses([fauxAssistantMessage("Hello reply")]);
    await (await f.registry.acquire(f.home.sessionId)).prompt("hello");
    await waitFor(async () => (await f.registry.acquire(f.home.sessionId)).snapshot().operation === undefined, "hello settled");
    f.faux.setResponses([fauxAssistantMessage([reportCall("rr", "Restart result")], { stopReason: "toolUse" })]);
    await homeOwnerOf(f.registry).pauseMemory();
    await (await dispatch(f, "task-restart")).completion;
    await waitFor(async () => (await settledTask(f, "task-restart")).wake?.push === "decided", "paused push decided");
    const beforeRestart = f.faux.state.callCount;
    await homeOwnerOf(f.registry).resumeMemory();
    f.faux.setResponses([fauxAssistantMessage("Restart wake reply")]);
    f.registry = await f.restart();
    await waitAcknowledged(f, "task-restart");
    expect(f.faux.state.callCount).toBe(beforeRestart + 1);
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
    const restartEventId = (await settledTask(f, "task-restart")).wake!.eventId;
    expect(f.notifications.filter(input => input.sourceId === restartEventId)).toHaveLength(1);
  }, 60_000);

  it("keeps one delivery when a user prompt races a wake", async () => {
    const f = await fixture();
    await configure(f);
    f.faux.setResponses([
      fauxAssistantMessage([reportCall("rx", "Raced result")], { stopReason: "toolUse" }),
      fauxAssistantMessage("Reply to the race"),
      fauxAssistantMessage("Second reply"),
    ]);
    const run = await dispatch(f, "task-race");
    await run.completion;
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("racing input", [], home.snapshot().operation ? "followUp" : undefined);
    await waitAcknowledged(f, "task-race");
    await waitFor(() => home.snapshot().operation === undefined && home.snapshot().configurationBlocker === null, "race settled");
    const entries = home.canonicalSessionEntries() as Entry[];
    expect(results(entries)).toHaveLength(1);
    expect(userMessages(entries)).toHaveLength(1);
    expect(operationsWithResults(entries)).toHaveLength(1);
  }, 30_000);

  it("attributes a result drained by a user activation without an extension error", async () => {
    const f = await fixture();
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    await homeOwnerOf(f.registry).pauseMemory();
    f.faux.setResponses([fauxAssistantMessage([reportCall("drained-report", "Drained result")], { stopReason: "toolUse" })]);
    await (await dispatch(f, "drained")).completion;
    f.faux.setResponses([fauxAssistantMessage("Reply to the maintainer")]);
    const eventsBeforeDrain = f.events.length;
    await homeOwnerOf(f.registry).resumeMemory();
    await home.prompt("hello");
    await waitAcknowledged(f, "drained");
    expect(f.events.slice(eventsBeforeDrain).filter(event => event.topic === "session.extensionError")).toEqual([]);
    expect(results(home.canonicalSessionEntries() as Entry[])).toHaveLength(1);
  }, 30_000);

  it("leaves Home idle when a prompt is refused while delivering a waiting result, so the next prompt runs", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    f.faux.setResponses([async () => { await hold.wait; return fauxAssistantMessage([reportCall("rf", "Refused delivery result")], { stopReason: "toolUse" }); }]);
    const run = await dispatch(f, "task-refused-delivery");
    await homeOwnerOf(f.registry).pauseMemory();
    hold.open();
    await run.completion;
    await waitFor(async () => (await settledTask(f, "task-refused-delivery")).wake?.push === "decided", "task-finished push decided");
    const home = await f.registry.acquire(f.home.sessionId);
    const calls = f.faux.state.callCount;
    await expect(home.prompt("while memory is paused")).rejects.toThrow();
    expect(f.faux.state.callCount).toBe(calls);
    expect(home.snapshot()).toMatchObject({ phase: "idle", configurationBlocker: null });
    expect(home.snapshot().operation).toBeUndefined();

    await homeOwnerOf(f.registry).resumeMemory();
    f.faux.setResponses([fauxAssistantMessage("Answered after resume")]);
    await home.prompt("after resume");
    await waitFor(() => home.snapshot().configurationBlocker === null, "second prompt settled");
    expect(f.faux.state.callCount).toBe(calls + 1);
  }, 30_000);

  it("never wakes Home for a user activation that Stop ends, even with a result waiting", async () => {
    const f = await fixture();
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    f.faux.setResponses([untilStopped("never delivered")]);
    const turn = home.prompt("hello");
    await waitFor(() => f.faux.state.callCount === 1, "user turn request");
    f.faux.setResponses([fauxAssistantMessage([reportCall("stop-report", "Waiting result")], { stopReason: "toolUse" })]);
    await (await dispatch(f, "stop-user")).completion;
    expect((await settledTask(f, "stop-user")).wake?.state).toBe("pending");
    await home.abort("agent");
    await turn.catch(() => {});
    await waitFor(() => home.snapshot().operation === undefined, "stopped user activation settled");
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(f.faux.state.callCount).toBe(2);
    expect((await settledTask(f, "stop-user")).wake?.state).toBe("pending");
  }, 30_000);

  it("never wakes Home again after Stop ends a wake, though another result waits", async () => {
    const f = await fixture();
    await configure(f);
    const home = await f.registry.acquire(f.home.sessionId);
    f.faux.setResponses([fauxAssistantMessage([reportCall("stop-a", "Result A")], { stopReason: "toolUse" }), untilStopped("never delivered")]);
    await (await dispatch(f, "stop-wake-a")).completion;
    await waitFor(() => f.faux.state.callCount === 2, "wake for A in flight");
    f.faux.setResponses([fauxAssistantMessage([reportCall("stop-b", "Result B")], { stopReason: "toolUse" })]);
    await (await dispatch(f, "stop-wake-b")).completion;
    expect((await settledTask(f, "stop-wake-b")).wake?.state).toBe("pending");
    await home.abort("agent");
    await waitFor(() => home.snapshot().operation === undefined, "stopped wake settled");
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(f.faux.state.callCount).toBe(3);
    expect((await settledTask(f, "stop-wake-b")).wake?.state).toBe("pending");
  }, 30_000);

  it("restarts during a wake: its trigger is never replayed, and the waiting result wakes Home once after recovery", async () => {
    const f = await fixture();
    await configure(f);
    f.faux.setResponses([
      fauxAssistantMessage([reportCall("mid-a", "Result A")], { stopReason: "toolUse" }),
      untilStopped("never delivered"),
      fauxAssistantMessage([reportCall("mid-b", "Result B")], { stopReason: "toolUse" }),
    ]);
    await (await dispatch(f, "midwake-a")).completion;
    await waitFor(() => f.faux.state.callCount === 2, "wake for A in flight");
    await (await dispatch(f, "midwake-b")).completion;
    expect((await settledTask(f, "midwake-b")).wake?.state).toBe("pending");
    const beforeRestart = f.faux.state.callCount;
    f.faux.setResponses([fauxAssistantMessage("Wake reply for B")]);
    f.registry = await f.restart();
    await waitAcknowledged(f, "midwake-b");
    const a = await settledTask(f, "midwake-a");
    expect(["acknowledged", "outcome-unknown"]).toContain(a.wake?.state);
    const entries = (await f.registry.acquire(f.home.sessionId)).canonicalSessionEntries() as Entry[];
    expect(results(entries).filter(entry => JSON.stringify(entry).includes("Result A"))).toHaveLength(1);
    expect(f.faux.state.callCount).toBe(beforeRestart + 1);
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
  }, 60_000);
});

describe("Workers wait in place and stalls wake Home once (#2695, #2696)", () => {
  const isWorker = (context: Parameters<FauxResponseFactory>[0]) => context.messages.some(message => message.role === "system" && JSON.stringify(message).includes("This is a finite Home task."));
  const briefed = (context: Parameters<FauxResponseFactory>[0], marker: string) => JSON.stringify(context.messages).includes(marker);
  const start = (f: Fixture, taskId: string, intent: string) => homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId, intent, target: f.cwd });
  const dispatcher = (f: Fixture) => (homeOwnerOf(f.registry) as unknown as { tasks: { sweepStalls(now: number): Promise<void>; commands: { sweep(): Promise<void>; reading(): { cpuSeconds: ReadonlyMap<string, number> } | undefined } } }).tasks;
  const parked = async (f: Fixture, sessionId: string) => {
    const waiting = (await f.registry.acquire(sessionId)).ownedTurns.waitingTask;
    return waiting !== undefined && waiting.wakeOperationId === undefined;
  };
  const ask = (audience: "home" | "maintainer") => ({ action: "post", key: `branch-${audience}`, kind: "choice", audience, category: "scope", pattern: "one-off",
    title: "Which branch?", question: "Land on main or on the release branch?", context: "Both are green.", recommended: "release", why: "It is due today",
    options: [{ id: "main", label: "Main", consequence: "Ships with the next train" }, { id: "release", label: "Release", consequence: "Ships today" }],
    blocks: { text: "The landing" } });
  const postedId = (context: Parameters<FauxResponseFactory>[0]) => /(dc-[0-9a-f]{8}-[0-9a-f-]{27})/u.exec(JSON.stringify(context.messages.filter(message => message.role === "toolResult" && message.toolName === "decision")))?.[1];

  it("tells each Home activation how many cards wait on the maintainer, excluding expired, proceeding and Home cards, across restart and answer", async () => {
    const f = await fixture();
    await configure(f);
    const frames: string[] = [];
    const DAY = 86_400_000;
    const seen = (reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory => context => {
      const last = context.messages.findLast(message => message.role === "user");
      frames.push(/Decision Center: [^\n"\\]*/u.exec(JSON.stringify(last?.content))?.[0] ?? "none");
      return reply;
    };
    const post = (key: string, extra: Record<string, unknown>) => fauxToolCall("decision", { ...ask("maintainer"), key, ...extra });
    f.faux.setResponses([
      seen(fauxAssistantMessage([post("required", {}), post("optional", { expiresAt: new Date(Date.now() + DAY).toISOString() }),
        post("landed", { proceeding: true }), post("home", { audience: "home" })], { stopReason: "toolUse" })),
      fauxAssistantMessage("Posted"),
    ]);
    let home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Post the cards");
    await waitFor(() => home.snapshot().configurationBlocker === null, "cards posted");
    f.faux.setResponses([seen(fauxAssistantMessage("Two cards wait"))]);
    await home.prompt("Anything for me?");
    await waitFor(() => home.snapshot().configurationBlocker === null, "open turn");
    let registry = f.registry;
    const list = async (state: "open" | "history") => (await registry.moduleHost.rpc("decision.list")!.handle({ state, limit: 50 },
      { client: "phone", identity: "maintainer", isLocal: false })) as { items: Array<{ id: string; key: string; state: string }> };
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + 2 * DAY);
    f.faux.setResponses([seen(fauxAssistantMessage("The optional card expired"))]);
    registry = await f.restartToReadiness();
    await waitFor(async () => (await list("history")).items.some(item => item.key === "optional" && item.state === "expired") || undefined, "optional expired");
    home = await registry.acquire(f.home.sessionId);
    await waitFor(() => (frames.length === 3 && home.snapshot().configurationBlocker === null) || undefined, "expiry wake");
    f.faux.setResponses([seen(fauxAssistantMessage("Here is what you missed"))]);
    await home.prompt("I'm back. What did I miss?");
    await waitFor(() => home.snapshot().configurationBlocker === null, "return turn");
    const required = (await list("open")).items.find(item => item.key === "required")!;
    f.faux.setResponses([seen(fauxAssistantMessage("Noted the answer"))]);
    await registry.moduleHost.rpc("decision.answer")!.handle({ id: required.id, revision: 1, commandId: required.id, optionId: "release" },
      { client: "phone", identity: "maintainer", isLocal: false });
    await waitFor(() => frames.length === 5 || undefined, "answer wake");
    const counts = (maintainer: number, expiring: number, proceeding: number, forHome: number) =>
      `Decision Center: ${maintainer} open for the maintainer (${expiring} expire unanswered), ${proceeding} proceeding, ${forHome} for Home; decision list shows them.`;
    expect(frames).toEqual([counts(0, 0, 0, 0), counts(2, 1, 1, 1), counts(1, 0, 1, 1), counts(1, 0, 1, 1), counts(0, 0, 1, 1)]);
  });

  it("rechecks a shared decision across Home chapters and rejects stale completion after transfer to direct work", async () => {
    const f = await fixture();
    await configure(f);
    let home = await f.registry.acquire(f.home.sessionId);
    const owner = homeOwnerOf(f.registry);
    let decisionId = "";
    const finish = "Deliver the selected release";
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("decision", ask("maintainer"))], { stopReason: "toolUse" }),
      context => {
        decisionId = postedId(context)!;
        return fauxAssistantMessage([fauxToolCall("task", { action: "outcome", disposition: "wait", finish, text: "Deliver after selection", decisionId })], { stopReason: "toolUse" });
      },
      fauxAssistantMessage("Waiting"),
    ]);
    await home.prompt("Choose a release");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home waited");
    expect(f.faux.state.callCount).toBe(3);
    const refs = () => home.canonicalSessionEntries().flatMap(entry => entry.type === "custom" && entry.customType === "tron.home-outcome.v1"
      ? [(entry.data as { receiptId: string }).receiptId] : []);
    expect(refs()).toHaveLength(1);
    const original = refs()[0]!;
    await expect(owner.taskTool(f.home.sessionId, { action: "outcome", disposition: "direct", finish, text: "Duplicate" })).rejects.toThrow("already open");
    await home.persistCanonicalCustomEntry("fixture-chapter-growth", { receiptId: "growth", padding: "x".repeat(HOME_SOFT_BYTES) }, "growth");
    await owner.chapterQuiescent(home.id);
    const next = owner.open().sessionId;
    expect(next).not.toBe(home.id);
    await owner.materializer.materialize(next);
    home = await f.registry.acquire(next);
    const wait = { action: "outcome", disposition: "wait", finish: "Publish notes", text: "After selection", decisionId };
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("task", wait)], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting too")]);
    await home.prompt("Also publish the release notes");
    await waitFor(() => home.snapshot().configurationBlocker === null, "second wait");
    expect(refs()).toEqual([original, expect.any(String)]);
    f.faux.setResponses([
      fauxAssistantMessage("Selection received"),
      fauxAssistantMessage([fauxToolCall("task", { action: "outcome", disposition: "direct", outcomeRef: original, text: "Verify delivery" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("task", { action: "outcome", disposition: "done", outcomeRef: refs()[2], text: "Verified delivery" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Delivered"),
    ]);
    await f.registry.moduleHost.rpc("decision.answer")!.handle({ id: decisionId, revision: 1, commandId: decisionId, optionId: "release" },
      { client: "phone", identity: "maintainer", isLocal: false });
    await waitFor(() => f.faux.state.callCount >= 6 && home.snapshot().configurationBlocker === null, "answer settled");
    expect(refs()).toHaveLength(4);
    expect(f.faux.state.callCount).toBe(9);
    await expect(owner.taskTool(next, { ...wait, finish: "Closed" })).rejects.toThrow("open decision");
    await expect(owner.taskTool(next, { action: "outcome", disposition: "done", outcomeRef: original, text: "Stale" })).rejects.toThrow("already changed");
  });

  it("parks on a decision for Home, wakes Home with it, and Home's answer releases the worker under the same task; a parked wait is no stall", async () => {
    const f = await fixture();
    await configure(f);
    const owner = homeOwnerOf(f.registry);
    const hold = gate();
    let workerTurns = 0;
    let homeTurns = 0;
    const respond: FauxResponseFactory = async context => {
      if (isWorker(context)) {
        workerTurns++;
        if (workerTurns === 1) return fauxAssistantMessage([fauxToolCall("decision", ask("home"))], { stopReason: "toolUse" });
        if (workerTurns === 2) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Choosing branch", done: "Mapped both", next: "Implement", waitFor: { decision: postedId(context)! } })], { stopReason: "toolUse" });
        return fauxAssistantMessage([reportCall("answered", "Used the release branch")], { stopReason: "toolUse" });
      }
      homeTurns++;
      await hold.wait;
      const asked = /Decision (dc-[0-9a-f-]{36}) asks Home/u.exec(JSON.stringify(context.messages))?.[1];
      const answered = context.messages.some(message => message.role === "toolResult" && message.toolName === "decision");
      return asked && !answered ? fauxAssistantMessage([fauxToolCall("decision", { action: "answer", id: asked, revision: 1, optionId: "release" })], { stopReason: "toolUse" })
        : fauxAssistantMessage("Answered.");
    };
    f.faux.setResponses(Array.from({ length: 16 }, () => respond));
    const run = await start(f, "asks-home", "Finite work with a question");
    await waitFor(async () => workerTurns === 2 && await parked(f, run.sessionId), "the worker parks on its decision; the Gateway ends its turn");
    const row = (await owner.taskTool(f.home.sessionId, { action: "status", taskId: run.taskId }) as { control: Record<string, unknown> }).control;
    expect(row).toMatchObject({ state: "running", waitingFor: { decision: expect.stringMatching(/^dc-/u) } });
    await expect(owner.taskTool(f.home.sessionId, { action: "outcome", disposition: "wait", finish: "Foreign", text: "Wait",
      decisionId: (row.waitingFor as { decision: string }).decision })).rejects.toThrow("open decision");
    await dispatcher(f).sweepStalls(Date.now() + 46 * 60 * 1000);
    expect((await settledTask(f, run.taskId)).stall).toBeUndefined();
    hold.open();
    const final = await run.completion;
    expect(final).toMatchObject({ taskId: run.taskId, operationId: run.operationId, terminalEvidence: { outcome: "final", reason: "explicit-report" } });
    expect(workerTurns).toBe(3);
    const home = await f.registry.acquire(f.home.sessionId);
    const asked = (home.canonicalSessionEntries() as Array<Entry & { content?: unknown }>).filter(entry => entry.type === "custom_message" && JSON.stringify(entry.content).includes("asks Home"));
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0]!.content)).toContain("[from: worker; kind: decision; authority: none]");
    expect((asked[0] as { details?: { inbound?: unknown } }).details?.inbound, "the typed ask the app draws").toEqual({ kind: "decision-ask",
      decisionId: expect.stringMatching(/^dc-/u), title: "Which branch?", question: "Land on main or on the release branch?", postedBy: run.taskId,
      options: [{ id: "main", label: "Main" }, { id: "release", label: "Release" }], recommended: "release", posterTitle: expect.any(String) });
    const worker = await f.registry.acquire(run.sessionId);
    const answers = (worker.canonicalSessionEntries() as Array<{ type: string; message?: { role: string; content?: unknown } }>)
      .filter(entry => entry.type === "message" && entry.message?.role === "user" && JSON.stringify(entry.message.content).includes("answered by Home"));
    expect(answers).toHaveLength(1);
    expect(JSON.stringify(answers[0]!.message!.content)).toContain("Release");
    checkinEvidence.push({ case: "wait-decision-home-answer", row, final, homeTurns });
  }, 40_000);

  it("a worker messages Home and another running task without waiting; each arrives once with no authority, and a message to a settled task is refused", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    let senderTurns = 0;
    let homeSaw = "";
    const respond: FauxResponseFactory = async context => {
      if (isWorker(context) && briefed(context, "Receiving work")) {
        await hold.wait;
        if (!briefed(context, "Message from task msg-sender")) return fauxAssistantMessage("Working.");
        return fauxAssistantMessage([reportCall("receiver-done", "Took the note")], { stopReason: "toolUse" });
      }
      if (isWorker(context)) {
        senderTurns++;
        if (senderTurns === 1) return fauxAssistantMessage([fauxToolCall("message", { to: "home", text: "Schema v2 is done; the iOS lane can start." }),
          fauxToolCall("message", { to: "msg-receiver", text: "I own decision-store.ts until I report." }),
          fauxToolCall("message", { to: "home", text: "A second note before the first arrives." })], { stopReason: "toolUse" });
        if (senderTurns === 2) { hold.open(); return fauxAssistantMessage("Kept working."); }
        return fauxAssistantMessage([reportCall("sender-done", "Sent")], { stopReason: "toolUse" });
      }
      homeSaw += JSON.stringify(context.messages);
      return fauxAssistantMessage("Noted.");
    };
    f.faux.setResponses(Array.from({ length: 20 }, () => respond));
    const receiver = await start(f, "msg-receiver", "Receiving work");
    const sender = await start(f, "msg-sender", "Sending work");
    await sender.completion;
    await receiver.completion;
    const replies = (await f.registry.acquire(sender.sessionId)).canonicalSessionEntries().flatMap(entry =>
      entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "message"
        ? [[entry.message.isError, (entry.message.content as Array<{ text?: string }>).map(part => part.text).join("")]] : []);
    expect(replies).toEqual([[false, expect.stringMatching(/^Queued for Home as message /u)], [false, "Delivered to task msg-receiver; keep working."],
      [true, expect.stringMatching(/previous message to Home is not delivered yet/u)]]);
    const received = JSON.stringify((await f.registry.acquire(receiver.sessionId)).canonicalSessionEntries());
    expect(received).toContain("[from: worker; kind: steer; authority: none]\\nMessage from task msg-sender: I own decision-store.ts until I report.");
    await waitFor(() => homeSaw.includes("Schema v2 is done"), "Home receives the message");
    const home = (await f.registry.acquire(f.home.sessionId)).canonicalSessionEntries() as Array<Entry & { content?: unknown }>;
    const notes = home.filter(entry => entry.type === "custom_message" && JSON.stringify(entry.content).includes("Schema v2 is done"));
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0]!.content)).toContain("[from: worker; kind: message; authority: none]");
    const late = await homeOwnerOf(f.registry).deliverToTask("msg-receiver", "too late", "worker", { kind: "message", taskId: "msg-sender", text: "too late" });
    expect(late).toBe(false);
  });

  it("releases a task wait when the named task settles, under the same task and operation", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    let waiterTurns = 0;
    const respond: FauxResponseFactory = async context => {
      if (isWorker(context) && briefed(context, "Blocking work B")) {
        await hold.wait;
        if (!briefed(context, "would make a cycle")) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Circular", done: "Tried", next: "Wait on A", waitFor: { task: "wait-a", until: "settled" } })], { stopReason: "toolUse" });
        return fauxAssistantMessage([reportCall("b-done", "B done")], { stopReason: "toolUse" });
      }
      if (isWorker(context)) {
        waiterTurns++;
        if (waiterTurns === 1) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Waiting on B", done: "Prepared", next: "Integrate B", waitFor: { task: "wait-b", until: "settled" } })], { stopReason: "toolUse" });
        return fauxAssistantMessage([reportCall("a-done", "Integrated B")], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Result noted.");
    };
    f.faux.setResponses(Array.from({ length: 16 }, () => respond));
    const b = await start(f, "wait-b", "Blocking work B");
    const a = await start(f, "wait-a", "Waiting work A");
    await waitFor(() => parked(f, a.sessionId), "A parks on B");
    expect(waiterTurns).toBe(1);
    expect((await settledTask(f, a.taskId)).lifecycle).toBe("active");
    const delegation = f.registry.delegation;
    const steer = delegation.steerWorker.bind(delegation);
    const refused = vi.spyOn(delegation, "steerWorker").mockImplementationOnce(async () => { throw new Error("refused while a wake turn starts"); });
    hold.open();
    await b.completion;
    await waitFor(() => refused.mock.calls.length === 1, "first release steer refused");
    expect((await settledTask(f, a.taskId)).lifecycle).toBe("active");
    expect(await parked(f, a.sessionId)).toBe(true);
    refused.mockImplementation(steer);
    await dispatcher(f).sweepStalls(Date.now());
    const final = await a.completion;
    expect(final).toMatchObject({ taskId: "wait-a", operationId: a.operationId, terminalEvidence: { outcome: "final" } });
    const worker = await f.registry.acquire(a.sessionId);
    const release = (worker.canonicalSessionEntries() as Array<{ type: string; message?: { role: string; content?: unknown } }>)
      .filter(entry => entry.type === "message" && entry.message?.role === "user" && JSON.stringify(entry.message.content).includes("task wait-b has settled"));
    expect(release).toHaveLength(1);
    expect(JSON.stringify(release[0]!.message!.content)).toContain("[from: gateway; kind: steer; authority: none]");
    checkinEvidence.push({ case: "wait-task-release", final });
  });

  it("refuses a task wait during a heavy phase and hands the heavy slot to the parked waiter on heavy done", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    let holderTurns = 0;
    let waiterTurns = 0;
    const respond: FauxResponseFactory = async context => {
      if (isWorker(context) && briefed(context, "Heavy holder")) {
        holderTurns++;
        if (holderTurns === 1) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Suite", done: "Built", next: "Run", heavy: "start" })], { stopReason: "toolUse" });
        if (holderTurns === 2) { await hold.wait; return fauxAssistantMessage([fauxToolCall("checkin", { step: "Suite", done: "Ran", next: "Wait", waitFor: { task: "heavy-waiter", until: "settled" } })], { stopReason: "toolUse" }); }
        if (holderTurns === 3) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Suite", done: "Ran", next: "Report", heavy: "done" })], { stopReason: "toolUse" });
        return fauxAssistantMessage([reportCall("holder-done", "Suite ran")], { stopReason: "toolUse" });
      }
      if (isWorker(context)) {
        waiterTurns++;
        if (waiterTurns === 1) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Need a slot", done: "Ready", next: "Run", waitFor: { heavy: true } })], { stopReason: "toolUse" });
        return fauxAssistantMessage([reportCall("waiter-done", "Ran in the freed slot")], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Noted.");
    };
    f.faux.setResponses(Array.from({ length: 20 }, () => respond));
    const holder = await start(f, "heavy-holder", "Heavy holder");
    await waitFor(() => holderTurns === 2, "holder in heavy phase");
    const waiter = await start(f, "heavy-waiter", "Heavy waiter");
    await waitFor(() => parked(f, waiter.sessionId), "waiter parks on the heavy slot");
    hold.open();
    const holderFinal = await holder.completion;
    expect(holderFinal.terminalEvidence).toMatchObject({ outcome: "final" });
    const entries = JSON.stringify((await f.registry.acquire(holder.sessionId)).canonicalSessionEntries());
    expect(entries).toContain("Wait refused: this task is in a heavy phase");
    expect((await waiter.completion)).toMatchObject({ operationId: waiter.operationId, terminalEvidence: { outcome: "final" } });
    expect(JSON.stringify((await f.registry.acquire(waiter.sessionId)).canonicalSessionEntries())).toContain("a heavy slot is free");
    checkinEvidence.push({ case: "heavy-slot-handoff", holder: holderFinal.terminalEvidence });
  });

  it("routes a stopped task's late answer to Home unless its successor explicitly waits for that decision", async () => {
    const f = await fixture();
    await configure(f);
    const owner = homeOwnerOf(f.registry);
    const ids: string[] = [];
    let turns = 0;
    const respond: FauxResponseFactory = context => {
      if (!isWorker(context)) return fauxAssistantMessage("Noted.");
      if (++turns === 1) return fauxAssistantMessage(["old", "continued"].map(key => fauxToolCall("decision", { ...ask("maintainer"), key })), { stopReason: "toolUse" });
      if (turns === 2) ids.push(...new Set(JSON.stringify(context.messages).match(/dc-[0-9a-f-]{36}/gu)));
      if (turns <= 3) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Choosing", done: "Asked", next: "Land", waitFor: { decision: ids[turns - 2]! } })], { stopReason: "toolUse" });
      return fauxAssistantMessage([reportCall("done", "Branch chosen")], { stopReason: "toolUse" });
    };
    f.faux.setResponses(Array.from({ length: 16 }, () => respond));
    const run = await start(f, "wait-old", "Choose branches");
    await waitFor(() => parked(f, run.sessionId), "original wait");
    expect(ids).toHaveLength(2);
    await owner.stopTask({ taskId: run.taskId, operationId: run.operationId });
    await run.completion;
    const next = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: run.taskId, operationId: run.operationId }) as { taskId: string };
    await waitFor(() => parked(f, run.sessionId), "successor wait");
    const answer = (id: string) => f.registry.moduleHost.rpc("decision.answer")!.handle({ id, revision: 1, commandId: id, optionId: "release" },
      { client: "phone", identity: "maintainer", isLocal: false });
    const home = await f.registry.acquire(f.home.sessionId);
    const received = () => JSON.stringify(home.canonicalSessionEntries()).includes(`Decision ${ids[0]} answered by the maintainer`);
    await answer(ids[0]!);
    await waitFor(() => turns > 3 || received(), "late answer routed");
    expect(received()).toBe(true);
    expect(await parked(f, run.sessionId)).toBe(true);
    await answer(ids[1]!);
    await waitFor(async () => (await owner.taskStatus(next.taskId)).lifecycle === "terminal", "continued answer");
    const messages = JSON.stringify(userMessages((await f.registry.acquire(run.sessionId)).canonicalSessionEntries() as Entry[]));
    expect(messages).not.toContain(`Decision ${ids[0]} answered`);
    expect(messages).toContain(`Decision ${ids[1]} answered`);
  });

  it("settles an open wait as needs-input on Stop and on a drain, and a version change releases only the drained wait in place", async () => {
    const f = await fixture();
    await configure(f);
    let turns = 0;
    const respond: FauxResponseFactory = context => {
      if (isWorker(context) && briefed(context, "Tron was updated from aaa1111 to bbb2222")) return fauxAssistantMessage([reportCall("released", "Continued after the update")], { stopReason: "toolUse" });
      if (isWorker(context)) {
        const phase = ++turns % 2;
        if (phase === 1) return fauxAssistantMessage([fauxToolCall("decision", { ...ask("maintainer"), key: `mini-${turns}` })], { stopReason: "toolUse" });
        return fauxAssistantMessage([fauxToolCall("checkin", { step: "Need the mini", done: "Built", next: "Run suite", waitFor: { decision: postedId(context)! } })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Noted.");
    };
    f.faux.setResponses(Array.from({ length: 16 }, () => respond));
    const stopped = await start(f, "wait-stop", "Finite stop work");
    await waitFor(() => parked(f, stopped.sessionId), "parked before Stop");
    await homeOwnerOf(f.registry).stopTask({ taskId: stopped.taskId, operationId: stopped.operationId });
    expect((await stopped.completion).terminalEvidence).toMatchObject({ outcome: "needs-input", reason: "wait-stopped", detail: expect.stringMatching(/^Waiting for decision dc-/u) });
    const drained = await start(f, "wait-drain", "Finite drain work");
    await waitFor(() => parked(f, drained.sessionId), "parked before drain");
    f.registry.beginAdministrativeDrain();
    expect((await drained.completion).terminalEvidence).toMatchObject({ outcome: "needs-input", reason: "wait-drained" });
    f.registry = await f.restart();
    const change = { from: "aaa1111", to: "bbb2222", migrations: [] };
    const released = await homeOwnerOf(f.registry).releaseParkedWorkers(change);
    expect(released).toEqual({ released: ["wait-drain.resume-1"], refused: [] });
    const resumed = await homeOwnerOf(f.registry).taskStatus("wait-drain.resume-1");
    expect(resumed).toMatchObject({ sessionId: drained.sessionId, resumes: { taskId: drained.taskId } });
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus("wait-drain.resume-1")).lifecycle === "terminal", "released worker reports");
    expect(await homeOwnerOf(f.registry).taskStatus("wait-drain.resume-1")).toMatchObject({ terminalEvidence: { outcome: "final" } });
    expect((await homeOwnerOf(f.registry).taskStatus(stopped.taskId)).terminalEvidence).toMatchObject({ reason: "wait-stopped" });
    expect(await homeOwnerOf(f.registry).releaseParkedWorkers(change)).toEqual({ released: [], refused: [] });
    checkinEvidence.push({ case: "wait-stop-drain", released });
  });

  it("does not wake Home for a running command that streams output or burns CPU past the silence window (#2748)", async () => {
    const f = await fixture();
    await configure(f);
    const command = (context: Parameters<FauxResponseFactory>[0]) => briefed(context, "Streaming build") ? "while :; do echo building; sleep 0.2; done" : "while :; do :; done";
    let homeTurns = 0;
    const respond: FauxResponseFactory = context => {
      if (!isWorker(context)) { homeTurns++; return fauxAssistantMessage("Noted."); }
      return fauxAssistantMessage([fauxToolCall("bash", { command: command(context) })], { stopReason: "toolUse" });
    };
    f.faux.setResponses(Array.from({ length: 8 }, () => respond));
    const runs = [await start(f, "streaming", "Streaming build"), await start(f, "busy", "Busy build")];
    for (const run of runs) await waitFor(async () => [...(await f.registry.acquire(run.sessionId)).toolExecutions.values()].some(call => call.status === "running"), `${run.taskId} command running`);
    const t0 = Date.now();
    await dispatcher(f).commands.sweep();
    await dispatcher(f).sweepStalls(t0);
    const first = new Map(dispatcher(f).commands.reading()!.cpuSeconds);
    await waitFor(async () => {
      await dispatcher(f).commands.sweep();
      const cpu = dispatcher(f).commands.reading()!.cpuSeconds;
      return runs.every(run => (cpu.get(run.taskId) ?? 0) !== (first.get(run.taskId) ?? 0));
    }, "task command CPU time moves");
    await dispatcher(f).sweepStalls(t0 + 25 * 60 * 1000);
    for (const run of runs) expect((await settledTask(f, run.taskId)).stall).toBeUndefined();
    expect(homeTurns).toBe(0);
    for (const run of runs) {
      await homeOwnerOf(f.registry).stopTask({ taskId: run.taskId, operationId: run.operationId });
      await run.completion;
    }
  });

  it("wakes Home once per silent span for a running worker with no progress for 10 minutes", async () => {
    const f = await fixture();
    await configure(f);
    let homeTurns = 0;
    let workerAwaitingModel = false;
    const respond: FauxResponseFactory = (context, options) => {
      if (isWorker(context)) { workerAwaitingModel = true; return untilStopped("stopped")(context, options); }
      homeTurns++;
      return fauxAssistantMessage("Leaving it.");
    };
    f.faux.setResponses(Array.from({ length: 8 }, () => respond));
    const run = await start(f, "stalled", "Finite stalled work");
    await waitFor(() => workerAwaitingModel, "worker waiting on its model, its brief written");
    const t0 = Date.now();
    await dispatcher(f).sweepStalls(t0);
    await dispatcher(f).sweepStalls(t0 + 9 * 60 * 1000);
    expect((await settledTask(f, run.taskId)).stall).toBeUndefined();
    await dispatcher(f).sweepStalls(t0 + 11 * 60 * 1000);
    await waitFor(async () => (await settledTask(f, run.taskId)).stall?.wake.state === "acknowledged", "stall wake delivered");
    await dispatcher(f).sweepStalls(t0 + 25 * 60 * 1000);
    const home = await f.registry.acquire(f.home.sessionId);
    const delivered = results(home.canonicalSessionEntries() as Entry[]) as Array<Entry & { content: string }>;
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.content).toMatch(/^\[from: worker; kind: checkin; authority: none\]\nHome worker has written nothing since/u);
    expect((delivered[0] as { details?: { inbound?: unknown } }).details?.inbound, "the typed silence event the app draws").toEqual({ kind: "task-silent",
      taskId: run.taskId, title: "Finite stalled work", idleSince: expect.any(String) });
    expect(homeTurns).toBe(1);
    expect((await settledTask(f, run.taskId)).lifecycle).toBe("active");
    await homeOwnerOf(f.registry).stopTask({ taskId: run.taskId, operationId: run.operationId });
    await run.completion;
    checkinEvidence.push({ case: "stall-wake-once", delivered: delivered[0] });
  });

  it("wakes Home once when a worker keeps calling tools but sends no check-in for 30 minutes, and a check-in re-arms it (#2998)", async () => {
    const f = await fixture();
    await configure(f);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const advance = async (minutes: number) => { vi.setSystemTime(Date.now() + minutes * 60_000); await dispatcher(f).sweepStalls(Date.now()); };
      let step = gate();
      let calls = 0;
      let waiting = false;
      let checkIn = false;
      let homeTurns = 0;
      const respond: FauxResponseFactory = async (context, options) => {
        if (!isWorker(context)) { homeTurns++; return fauxAssistantMessage("Leaving it."); }
        const current = step;
        waiting = true;
        const go = await new Promise<boolean>(resolve => {
          void current.wait.then(() => resolve(true));
          options?.signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
        if (!go) return fauxAssistantMessage("stopped");
        calls++;
        if (checkIn) { checkIn = false; return fauxAssistantMessage([fauxToolCall("checkin", { step: "Wiring the wake", done: "Read the sweep", next: "Write the test" })], { stopReason: "toolUse" }); }
        return fauxAssistantMessage([fauxToolCall("bash", { command: "echo tick" })], { stopReason: "toolUse" });
      };
      const tick = async () => {
        const before = calls;
        const released = step;
        waiting = false;
        step = gate();
        released.open();
        await waitFor(() => calls > before && waiting, "the worker calls a tool and asks its model again");
      };
      f.faux.setResponses(Array.from({ length: 40 }, () => respond));
      const run = await start(f, "no-checkin", "Finite busy work");
      await waitFor(() => waiting, "worker waiting on its model");
      await dispatcher(f).sweepStalls(Date.now());
      const wakes = async () => results((await f.registry.acquire(f.home.sessionId)).canonicalSessionEntries() as Entry[]) as Array<Entry & { content: string }>;
      for (const minutes of [10, 10, 9]) { await tick(); await advance(minutes); }
      expect((await settledTask(f, run.taskId)).stall, "busy for 29 minutes without a check-in").toBeUndefined();
      await tick(); await advance(2);
      await waitFor(async () => (await settledTask(f, run.taskId)).stall?.wake.state === "acknowledged", "no-check-in wake delivered");
      await tick(); await advance(10);
      await tick(); await advance(10);
      const first = await wakes();
      expect(first).toHaveLength(1);
      expect(first[0]!.content).toMatch(/^\[from: worker; kind: checkin; authority: none\]\nHome worker no-checkin has not checked in for 31 minutes but is still working \(not a final report\)\. Last step: none; no check-in since it started\./u);
      expect((first[0] as { details?: { inbound?: unknown } }).details?.inbound).toEqual({ kind: "task-silent", taskId: run.taskId, title: "Finite busy work",
        idleSince: new Date((await settledTask(f, run.taskId)).createdAt).toISOString() });
      checkIn = true;
      await tick();
      await tick(); await advance(1);
      await advance(11);
      await waitFor(async () => (await wakes()).length === 2 && (await settledTask(f, run.taskId)).stall?.wake.state === "acknowledged", "silence wake delivered");
      expect((await wakes())[1]!.content).toContain("Home worker has written nothing since");
      await tick(); await advance(10);
      expect(await wakes(), "22 minutes after the check-in").toHaveLength(2);
      await tick(); await advance(9);
      await waitFor(async () => (await wakes()).length === 3, "no-check-in wake 31 minutes after the check-in, past the silence wake");
      expect((await wakes())[2]!.content).toContain("Home worker no-checkin has not checked in for 31 minutes but is still working (not a final report). Last step: \"Wiring the wake\".");
      await tick(); await advance(30);
      expect(await wakes(), "one no-check-in wake per gap").toHaveLength(3);
      checkIn = true;
      await tick();
      await tick(); await advance(20);
      expect(await wakes(), "a check-in re-arms the clock").toHaveLength(3);
      await tick(); await advance(11);
      await waitFor(async () => (await wakes()).length === 4, "next no-check-in wake delivered");
      expect((await wakes())[3]!.content).toContain("Home worker no-checkin has not checked in for 31 minutes but is still working (not a final report). Last step: \"Wiring the wake\".");
      await tick(); await advance(30);
      expect(await wakes()).toHaveLength(4);
      checkIn = true;
      await tick(); await advance(1);
      await advance(11);
      await waitFor(async () => (await wakes()).length === 5 && (await settledTask(f, run.taskId)).stall?.wake.state === "acknowledged", "silence wake after the last check-in delivered");
      expect((await wakes())[4]!.content).toContain("Home worker has written nothing since");
      await advance(10);
      expect(await wakes(), "still silent 22 minutes after the check-in").toHaveLength(5);
      await advance(9);
      await waitFor(async () => (await wakes()).length === 6 && (await settledTask(f, run.taskId)).stall?.wake.state === "acknowledged", "no-check-in wake while the worker stays silent");
      expect((await wakes())[5]!.content).toContain("Home worker no-checkin has not checked in for 31 minutes but is still working (not a final report). Last step: \"Wiring the wake\".");
      await advance(30);
      expect(await wakes(), "each anchor wakes once while silent").toHaveLength(6);
      expect(homeTurns).toBe(6);
      expect((await settledTask(f, run.taskId)).lifecycle).toBe("active");
      await homeOwnerOf(f.registry).stopTask({ taskId: run.taskId, operationId: run.operationId });
      await run.completion;
      checkinEvidence.push({ case: "no-checkin-wake-once", delivered: await wakes() });
    } finally { vi.useRealTimers(); }
  });
});

describe("Home tool calls are durable before they run", () => {
  it("admits only calls of the current assistant entry, keeps nested and top-level ids apart, and syncs the chapter", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const root = await mkdtemp(join(tmpdir(), "home-durable-"));
    try {
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const assistant = (manager: ReturnType<typeof SessionManager.create>, ids: string[]) => manager.appendMessage({ role: "assistant", content: ids.map(id => ({ type: "toolCall", id, name: "bash", arguments: {} })),
        api: "faux", provider: "faux", model: "faux", stopReason: "toolUse", timestamp: 0, usage } as never);
      const manager = SessionManager.create(root, root);
      manager.appendMessage({ role: "user", content: "go", timestamp: 0 } as never);
      const older = assistant(manager, ["call-1", "parent-old"]);
      assistant(manager, ["call-2", "call-3"]);
      drainDurableWriteStats();
      expect(await toolCallRefusal(manager, "call-2")).toBeUndefined();
      expect(drainDurableWriteStats().count, "the chapter file and, except on Windows, its directory were synced").toBe(process.platform === "win32" ? 1 : 2);
      expect(await Promise.all([toolCallRefusal(manager, "nested-1", "call-3"), toolCallRefusal(manager, "sibling-1", "call-3")]), "two nested calls admitted concurrently").toEqual([undefined, undefined]);
      expect(await Promise.all([toolCallRefusal(manager, "nested-2", "nested-1"), toolCallRefusal(manager, "sibling-2", "sibling-1")]), "calls nested under either concurrently admitted sibling").toEqual([undefined, undefined]);
      expect(await toolCallRefusal(manager, "nested-1"), "a top-level call cannot borrow an admitted nested id").toBe("not-current");
      expect(await toolCallRefusal(manager, "nested-3", "parent-old"), "a parent from an older entry").toBe("not-current");
      expect(await toolCallRefusal(manager, "call-1"), "a call only an older entry holds").toBe("not-current");
      const pending = toolCallRefusal(manager, "call-2");
      assistant(manager, ["call-4"]);
      expect(await pending, "the current entry changed while the call was being synced").toBe("changed");
      expect(await toolCallRefusal(manager, "call-4")).toBeUndefined();
      const path = manager.getSessionFile()!;
      let reads = 0;
      const moved = { getBranch: () => manager.getBranch(), getSessionFile: () => ++reads === 1 ? path : `${path}.moved` };
      expect(await toolCallRefusal(moved, "call-4"), "the chapter path changed while the call was being synced").toBe("changed");
      drainDurableWriteStats();
      manager.branch(older);
      expect(await toolCallRefusal(manager, "call-2"), "after a branch switch the newer entry's call is not current").toBe("not-current");
      const memory = SessionManager.inMemory(root);
      memory.appendMessage({ role: "user", content: "go", timestamp: 0 } as never);
      assistant(memory, ["memory-1"]);
      expect(await toolCallRefusal(memory, "memory-1"), "an entry that is never written to a file").toBe("not-current");
      expect(drainDurableWriteStats().count, "refused calls sync nothing").toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
