import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setHomeMemoryModels } from "../../../../test-support/settings-dependencies.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { BlobStore } from "../../../sessions/blob-store.js";
import { projectTranscriptPage } from "../../../kernel/projection/projection.js";
import { disposeFixtures, dispatch, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import type { GatewayError } from "../../../errors.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";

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
  const model = f.faux.getModel();
  await setHomeMemoryModels(f.registry, [{ provider: model.provider, id: model.id }]);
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
  it("wakes for a worker blocker without ending it, rate limits across resume, and preserves the separate final result", async () => {
    const f = await fixture();
    await configure(f);
    const owner = homeOwnerOf(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    let workerTurns = 0;
    let homeTurns = 0;
    const alert = { step: "Validation", done: "Reproduced failure", next: "Continue independent checks", blocker: "Need Home to coordinate the shared test lane", needsAttention: true };
    const respond: FauxResponseFactory = (context, options) => {
      if (context.messages.some(message => message.role === "system" && JSON.stringify(message).includes("This is a finite Home task."))) {
        workerTurns++;
        if (workerTurns <= 2) return fauxAssistantMessage([fauxToolCall("checkin", alert)], { stopReason: "toolUse" });
        return untilStopped("worker stopped")(context, options);
      }
      homeTurns++;
      return fauxAssistantMessage("I will coordinate the lane; continue independent checks.");
    };
    f.faux.setResponses(Array.from({ length: 20 }, () => respond));
    const run = await dispatch(f, "attention-worker");
    await waitFor(async () => (await settledTask(f, run.taskId)).attention?.wake.state === "acknowledged" && workerTurns >= 3, "blocker wake acknowledged while worker continues").catch(async error => { throw new Error(`${error.message}; worker=${workerTurns}; home=${homeTurns}; task=${JSON.stringify(await settledTask(f, run.taskId))}; signals=${JSON.stringify(f.signals.slice(-20))}`); });
    const active = await owner.taskStatus(run.taskId);
    expect(active.lifecycle).toBe("active");
    expect(active.reportRef).toBeNull();
    expect(active.checkins?.map(row => row.attention)).toEqual(["requested", "rate-limited"]);
    expect(homeTurns).toBe(1);
    expect(results(home.canonicalSessionEntries() as Entry[])).toHaveLength(1);
    expect(JSON.stringify(results(home.canonicalSessionEntries() as Entry[]))).toContain("not a final report");
    await owner.stopTask({ taskId: run.taskId, operationId: run.operationId });
    await run.completion;
    await waitAcknowledged(f, run.taskId);
    expect((await settledTask(f, run.taskId)).attention?.wake.state).toBe("acknowledged");
    const beforeResume = homeTurns;
    let resumedTurns = 0;
    const resumedResponse: FauxResponseFactory = (context, options) => {
      if (context.messages.some(message => message.role === "system" && JSON.stringify(message).includes("This is a finite Home task."))) {
        if (++resumedTurns === 1) return fauxAssistantMessage([fauxToolCall("checkin", alert)], { stopReason: "toolUse" });
        return untilStopped("resumed stopped")(context, options);
      }
      homeTurns++;
      return fauxAssistantMessage("Stopped result acknowledged.");
    };
    f.faux.setResponses(Array.from({ length: 20 }, () => resumedResponse));
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", taskId: run.taskId }) as { taskId: string; operationId: string };
    await waitFor(() => resumedTurns === 2, "resumed worker continues after limited checkin");
    const resumedStatus = await owner.taskStatus(resumed.taskId);
    expect(resumedStatus.checkins?.at(-1)).toMatchObject({ attention: "rate-limited", operationId: resumed.operationId });
    expect(resumedStatus.lastAttentionAt).toBe(active.lastAttentionAt);
    expect(homeTurns).toBe(beforeResume);
    await owner.stopTask(resumed);
    await waitAcknowledged(f, resumed.taskId);
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 31 * 60 * 1000);
    resumedTurns = 0;
    const afterCooldown = await owner.taskTool(f.home.sessionId, { action: "resume", taskId: resumed.taskId }) as { taskId: string; operationId: string };
    await waitFor(async () => (await settledTask(f, afterCooldown.taskId)).attention?.wake.state === "acknowledged" && resumedTurns === 2, "attention allowed again after durable cooldown");
    const later = await owner.taskStatus(afterCooldown.taskId);
    expect(later.checkins?.at(-1)).toMatchObject({ attention: "requested", operationId: afterCooldown.operationId });
    expect(later.lifecycle).toBe("active");
    await owner.stopTask(afterCooldown);
    await waitAcknowledged(f, afterCooldown.taskId);
    checkinEvidence.push({ case: "attention-wake-rate-limit-resume", active, resumed: resumedStatus, afterCooldown: later, delivered: results(home.canonicalSessionEntries() as Entry[]) });
  }, 30_000);

  it("keeps an admitted blocker wake intact when the worker reports before Home replies", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    let workerTurns = 0;
    let homeTurns = 0;
    let releaseWorker!: () => void;
    const homeEntered = new Promise<void>(resolve => { releaseWorker = resolve; });
    const response: FauxResponseFactory = async context => {
      if (context.messages.some(message => message.role === "system" && JSON.stringify(message).includes("This is a finite Home task."))) {
        if (++workerTurns === 1) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Testing", done: "Investigated", next: "Report findings", blocker: "Home coordination needed", needsAttention: true })], { stopReason: "toolUse" });
        await homeEntered;
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      }
      if (++homeTurns === 1) { releaseWorker(); await hold.wait; }
      return fauxAssistantMessage("Acknowledged task update");
    };
    f.faux.setResponses(Array.from({ length: 8 }, () => response));
    const run = await dispatch(f, "attention-report-race");
    try {
      const final = await run.completion;
      expect(final.attention?.wake.state).toBe("admitted");
      expect(final.wake?.state).toBe("pending");
      expect(final.terminalEvidence?.outcome).toBe("final");
      expect(final.attention?.wake.eventId).not.toBe(final.wake?.eventId);
    } finally { hold.open(); }
    await waitAcknowledged(f, run.taskId);
    const final = await settledTask(f, run.taskId);
    expect(final.attention?.wake.state).toBe("acknowledged");
    expect(homeTurns).toBe(2);
    checkinEvidence.push({ case: "attention-report-race", task: final });
  }, 30_000);

  it("delivers a known provider usage limit without inventing a report or exposing provider text", async () => {
    const f = await fixture();
    await configure(f);
    f.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Subscription usage limit reached: fixture-private-provider-detail" }),
      fauxAssistantMessage("Provider limit noted; work outcome remains unknown"),
    ]);
    const run = await dispatch(f, "limited-no-report");
    await run.completion;
    await waitAcknowledged(f, run.taskId);
    const home = await f.registry.acquire(f.home.sessionId);
    const delivered = results(home.canonicalSessionEntries() as Entry[])[0] as Entry & { content: string; details: { terminalEvidence: unknown; resultRef: unknown } };
    expect(delivered.content).toContain("No accepted report. Outcome: unknown (no-report; provider-usage-limit)");
    expect(delivered.content).not.toContain("fixture-private-provider-detail");
    expect(delivered.details).toMatchObject({ resultRef: null, terminalEvidence: { outcome: "unknown", reason: "no-report", failureCause: "provider-usage-limit" } });
    checkinEvidence.push({ case: "provider-failure-delivery", delivered });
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
    expect((await homeOwnerOf(f.registry).taskStatus("task-wake")).title).toBe(delivered.details.taskTitle);
    expect(delivered.content).toMatch(/^\[from: worker; kind: task-result; authority: none\]\nHome task: Finite work \| outcome: final \| subagents: 0 started, 0 stopped at end \| duration: \d+ms\n\nVerified result\n\nEvidence:\n- focused check passed$/);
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
      expect(operationsWithResults(entries)).toHaveLength(10);
      expect(homeTurns).toBe(10);
      checkinEvidence.push({ case: "successive-90s-and-active-wake", intervalMs: Date.now() - firstAt,
        homeTurns, tasks: await Promise.all(["successive-a", "successive-b", "successive-c"].map(id => settledTask(f, id))) });
    } finally { hold.open(); vi.useRealTimers(); }
  });

  it("delivers two results that settle during a user turn in one wake, after that turn", async () => {
    const f = await fixture();
    await configure(f);
    const hold = gate();
    f.faux.setResponses([
      async () => { await hold.wait; return fauxAssistantMessage("user reply"); },
      fauxAssistantMessage([reportCall("ra", "Result A")], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("rb", "Result B")], { stopReason: "toolUse" }),
      fauxAssistantMessage("Wake reply for both"),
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
    await turn;
    await waitAcknowledged(f, "task-a");
    await waitAcknowledged(f, "task-b");
    const entries = home.canonicalSessionEntries() as Entry[];
    expect(results(entries)).toHaveLength(2);
    expect(operationsWithResults(entries)).toHaveLength(1);
    await waitFor(() => homePushes(f).length === 2, "user turn and wake pushes");
    expect(f.notifications.filter(isWakePush)).toHaveLength(0);
  }, 30_000);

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
    await home.prompt("racing input");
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

  it("refuses a prompt admitted with a waiting result by its memory cause, not an admission failure", async () => {
    const f = await fixture(false, false, undefined, false, undefined, { queueSummarizer: true });
    await configure(f);
    const hold = gate();
    const LIMIT = "429 You have hit your ChatGPT usage limit (usage_limit_reached). Try again in 3 days.";
    let homeTurns = 0;
    let workerTurns = 0;
    f.faux.setResponses(Array.from({ length: 60 }, () => async (_context: unknown, options: { sessionId?: string } | undefined) => {
      if (options?.sessionId?.startsWith("tron-episodic:")) return fauxAssistantMessage("", { stopReason: "error", errorMessage: LIMIT });
      if (homeTurns === 0) { homeTurns += 1; return fauxAssistantMessage("First Home answer"); }
      workerTurns += 1;
      await hold.wait;
      return fauxAssistantMessage([reportCall("rl", "Result while limited")], { stopReason: "toolUse" });
    }));
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt(`first turn for the limit ${"first detail ".repeat(200)}`);
    await waitFor(async () => (await homeOwnerOf(f.registry).memoryStatus()).blocked === "usage-limit", "memory blocked by the limit");
    const run = await dispatch(f, "task-limited-result");
    hold.open();
    await run.completion;
    await waitFor(async () => (await settledTask(f, "task-limited-result")).wake?.push === "decided", "task-finished push decided");
    const wake = (await settledTask(f, "task-limited-result")).wake;
    const refusal = await home.prompt("prompt while the limit holds").then(() => undefined, (error: unknown) => error as GatewayError);
    expect(refusal).toBeDefined();
    expect(refusal!.message).toMatch(/^Home request refused \(memory-usage-limit\): .*usage limit/u);
    expect(refusal!.details).toMatchObject({ outcomeUnknown: true });
    expect(wake?.state).toBe("pending");
  }, 60_000);

  it("wakes through a blocked memory once its cause clears, keeping results pending until then", async () => {
    const f = await fixture(false, false, undefined, false, undefined, { queueSummarizer: true });
    await configure(f);
    const REFUSAL = "invalid_request_error: unsupported message";
    let memoryFails = true;
    let summaries = 0;
    let homeTurns = 0;
    const work: Record<string, ReturnType<typeof gate>> = { first: gate(), second: gate() };
    f.faux.setResponses(Array.from({ length: 80 }, () => async (context: { messages: unknown[] }, options: { sessionId?: string } | undefined) => {
      if (options?.sessionId?.startsWith("tron-episodic:")) {
        summaries += 1;
        return memoryFails ? fauxAssistantMessage("", { stopReason: "error", errorMessage: REFUSAL }) : fauxAssistantMessage("bounded summary");
      }
      const text = JSON.stringify(context.messages);
      if (text.includes("worker-first") && !text.includes("Home task:")) { await work.first!.wait; return fauxAssistantMessage([reportCall("rf", "First result")], { stopReason: "toolUse" }); }
      if (text.includes("worker-second") && !text.includes("Home task:")) { await work.second!.wait; return fauxAssistantMessage([reportCall("rs", "Second result")], { stopReason: "toolUse" }); }
      homeTurns += 1;
      return fauxAssistantMessage(homeTurns === 1 ? "First Home answer" : "Reviewed both results");
    }));
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt(`first turn ${"first detail ".repeat(200)}`);
    await waitFor(async () => (await homeOwnerOf(f.registry).memoryStatus()).blocked === "permanent-failure", "memory blocked");

    const first = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "task-first", intent: "worker-first", target: f.cwd });
    work.first!.open();
    await first.completion;
    await waitFor(async () => (await settledTask(f, "task-first")).wake?.push === "decided", "first result push decided");
    const pendingWhileFailing = (await settledTask(f, "task-first")).wake?.state;
    const turnsWhileFailing = homeTurns;
    const summariesWhileFailing = summaries;
    const pushesWhileFailing = f.notifications.length;

    memoryFails = false;
    const second = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "task-second", intent: "worker-second", target: f.cwd });
    work.second!.open();
    await second.completion;
    await waitAcknowledged(f, "task-first");
    await waitAcknowledged(f, "task-second");
    const row = {
      pendingWhileFailing,
      homeTurnsWhileFailing: turnsWhileFailing,
      wakeRearmedWhileFailing: summariesWhileFailing > 1,
      pushesWhileFailing,
      delivered: results(home.canonicalSessionEntries() as Entry[]).length,
      blockedAfter: (await homeOwnerOf(f.registry).memoryStatus()).blocked ?? null,
    };
    checkinEvidence.push({ case: "wake-heals-blocked-memory", ...row });
    expect(row.pendingWhileFailing).toBe("pending");
    expect(row.homeTurnsWhileFailing).toBe(1);
    expect(row.wakeRearmedWhileFailing).toBe(true);
    expect(row.pushesWhileFailing).toBeGreaterThan(0);
    expect(row.delivered).toBe(2);
    expect(row.blockedAfter).toBeNull();
    expect(homeTurns).toBe(2);
  }, 60_000);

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

  it("parks on a Home question with no authority, continues under the same task on Home's steer, and is no stall", async () => {
    const f = await fixture();
    await configure(f);
    const owner = homeOwnerOf(f.registry);
    let workerTurns = 0;
    let homeTurns = 0;
    const respond: FauxResponseFactory = context => {
      if (isWorker(context)) {
        workerTurns++;
        if (workerTurns === 1) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Choosing branch", done: "Mapped both", next: "Implement", waitFor: { home: "Land on main or on the release branch?" } })], { stopReason: "toolUse" });
        if (workerTurns === 2) return fauxAssistantMessage("Waiting for Home.");
        return fauxAssistantMessage([reportCall("answered", "Used the release branch")], { stopReason: "toolUse" });
      }
      homeTurns++;
      return fauxAssistantMessage("Noted the question.");
    };
    f.faux.setResponses(Array.from({ length: 12 }, () => respond));
    const run = await start(f, "asks-home", "Finite work with a question");
    await waitFor(async () => (await settledTask(f, run.taskId)).attention?.wake.state === "acknowledged" && await parked(f, run.sessionId), "question wakes Home while the worker is parked");
    const home = await f.registry.acquire(f.home.sessionId);
    const delivered = results(home.canonicalSessionEntries() as Entry[]) as Array<Entry & { content: string }>;
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.content.startsWith("[from: worker; kind: checkin; authority: none]\n")).toBe(true);
    expect(delivered[0]!.content).toContain("Question: Land on main or on the release branch?");
    expect(homeTurns).toBe(1);
    const row = (await owner.taskTool(f.home.sessionId, { action: "status", taskId: run.taskId }) as { control: Record<string, unknown> }).control;
    expect(row).toMatchObject({ state: "running", waitingFor: { home: "Land on main or on the release branch?" }, lastEntryAt: expect.any(String) });
    await dispatcher(f).sweepStalls(Date.now() + 46 * 60 * 1000);
    expect((await settledTask(f, run.taskId)).stall).toBeUndefined();
    expect(workerTurns).toBe(2);
    await owner.taskTool(f.home.sessionId, { action: "steer", taskId: run.taskId, text: "Use the release branch." });
    const final = await run.completion;
    expect(final).toMatchObject({ taskId: run.taskId, operationId: run.operationId, terminalEvidence: { outcome: "final", reason: "explicit-report" } });
    expect(workerTurns).toBe(3);
    checkinEvidence.push({ case: "wait-home-steer", delivered: delivered[0], row, final });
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
        if (waiterTurns === 2) return fauxAssistantMessage("Parked until B settles.");
        return fauxAssistantMessage([reportCall("a-done", "Integrated B")], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Result noted.");
    };
    f.faux.setResponses(Array.from({ length: 16 }, () => respond));
    const b = await start(f, "wait-b", "Blocking work B");
    const a = await start(f, "wait-a", "Waiting work A");
    await waitFor(() => parked(f, a.sessionId), "A parks on B");
    expect(waiterTurns).toBe(2);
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
        if (waiterTurns === 2) return fauxAssistantMessage("Parked for a heavy slot.");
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

  it("settles an open wait as needs-input on Stop and on a drain, and a version change releases only the drained wait in place", async () => {
    const f = await fixture();
    await configure(f);
    let turns = 0;
    const respond: FauxResponseFactory = context => {
      if (isWorker(context) && briefed(context, "Tron was updated from aaa1111 to bbb2222")) return fauxAssistantMessage([reportCall("released", "Continued after the update")], { stopReason: "toolUse" });
      if (isWorker(context)) {
        if (++turns % 2 === 1) return fauxAssistantMessage([fauxToolCall("checkin", { step: "Need a heavy slot", done: "Built", next: "Run suite", waitFor: { home: "May I take the mini?" } })], { stopReason: "toolUse" });
        return fauxAssistantMessage("Waiting.");
      }
      return fauxAssistantMessage("Noted.");
    };
    f.faux.setResponses(Array.from({ length: 16 }, () => respond));
    const stopped = await start(f, "wait-stop", "Finite stop work");
    await waitFor(() => parked(f, stopped.sessionId), "parked before Stop");
    await homeOwnerOf(f.registry).stopTask({ taskId: stopped.taskId, operationId: stopped.operationId });
    expect((await stopped.completion).terminalEvidence).toMatchObject({ outcome: "needs-input", reason: "wait-stopped", detail: "Waiting for Home's answer: May I take the mini?" });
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
    await dispatcher(f).sweepStalls(t0 + 46 * 60 * 1000);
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
    await dispatcher(f).sweepStalls(t0 + 90 * 60 * 1000);
    const home = await f.registry.acquire(f.home.sessionId);
    const delivered = results(home.canonicalSessionEntries() as Entry[]) as Array<Entry & { content: string }>;
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.content).toMatch(/^\[from: worker; kind: checkin; authority: none\]\nHome worker has written nothing since/u);
    expect(homeTurns).toBe(1);
    expect((await settledTask(f, run.taskId)).lifecycle).toBe("active");
    await homeOwnerOf(f.registry).stopTask({ taskId: run.taskId, operationId: run.operationId });
    await run.completion;
    checkinEvidence.push({ case: "stall-wake-once", delivered: delivered[0] });
  });
});
