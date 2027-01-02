import { execFileSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { disposeFixtures, dispatch, fixture, reportCall, releaseHome } from "../../../../test-support/home-task-fixture.js";
import { awaitsWithin, waitFor } from "../../../../test-support/wait-for.js";
import { HOME_TASK_RESULT_MESSAGE } from "../../../modules/home/home-wake-inbox.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { invocationReceipts } from "../../../kernel/receipts/invocation-receipts.js";

afterEach(async () => { vi.restoreAllMocks(); await disposeFixtures(); });

it("returns an unpersisted wake trigger to pending before terminal settlement, then delivers it once on resume", async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  f.faux.setResponses([fauxAssistantMessage("Home canonical baseline")]);
  await home.prompt("initialize the canonical Home chapter");
  await waitFor(() => home.snapshot().configurationBlocker === null, "initial Home settled");
  await homeOwnerOf(f.registry).pauseMemory();
  f.faux.setResponses([fauxAssistantMessage([reportCall("release-proof", "Retained result")], { stopReason: "toolUse" })]);
  const run = await dispatch(f, "release-boundary");
  await run.completion;
  await waitFor(async () => (await homeOwnerOf(f.registry).taskResult(run.taskId)).wake?.push === "decided", "paused result push decided");
  const eventId = (await homeOwnerOf(f.registry).taskResult(run.taskId)).wake!.eventId;
  const entries = async () => {
    const text = await readFile(home.sessionFile!, "utf8");
    const end = text.lastIndexOf("\n");
    return end < 0 ? [] : text.slice(0, end).split("\n").map(line => JSON.parse(line) as SessionEntry);
  };
  const rows = async () => (await entries())
    .filter(entry => entry.type === "custom_message" && entry.customType === HOME_TASK_RESULT_MESSAGE
      && (entry.details as { eventId?: string } | undefined)?.eventId === eventId);
  const refusalSettled = async () => invocationReceipts(await entries(), f.home.sessionId)
    .some(receipt => receipt.receiptKind === "terminal" && receipt.source === "homeWake" && receipt.errorCode === "preflight-rejected");
  const calls = f.faux.state.callCount;
  const session = (home as unknown as { runtime: { session: AgentSession } }).runtime.session;
  const send = session.sendCustomMessage.bind(session);
  let refused = false;
  let stateAfterRefusal: string | undefined;
  let callsBeforePersistence: number | undefined;
  let triggerSendAttemptsBeforeResume: number | undefined;
  const fault = vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
    if (!refused && options?.triggerTurn && message.customType === HOME_TASK_RESULT_MESSAGE) {
      refused = true;
      throw new Error("controlled pre-persistence trigger refusal");
    }
    return send(message, options);
  });
  const triggerSends = () => fault.mock.calls.filter(([message, options]) =>
    options?.triggerTurn && message.customType === HOME_TASK_RESULT_MESSAGE);
  try {
    await homeOwnerOf(f.registry).resumeMemory();
    await waitFor(async () => triggerSends().length > 1 || await refusalSettled(), "wake refusal settled or retried");
    triggerSendAttemptsBeforeResume = triggerSends().length;
    expect(triggerSends()).toHaveLength(1);
    expect(await refusalSettled()).toBe(true);
    await waitFor(() => refused && home.snapshot().phase === "idle" && home.snapshot().operation === undefined
      && home.snapshot().configurationBlocker === null, "failed wake retired");
    const wake = (await homeOwnerOf(f.registry).taskResult(run.taskId)).wake;
    stateAfterRefusal = wake?.state;
    callsBeforePersistence = f.faux.state.callCount - calls;
    expect(wake).toMatchObject({ eventId, state: "pending" });
    expect(await rows()).toEqual([]);
    expect(f.faux.state.callCount).toBe(calls);
  } finally { fault.mockRestore(); }

  await homeOwnerOf(f.registry).pauseMemory();
  f.faux.setResponses([fauxAssistantMessage("Read the retained result")]);
  await homeOwnerOf(f.registry).resumeMemory();
  await waitFor(async () => (await homeOwnerOf(f.registry).taskResult(run.taskId)).wake?.state === "acknowledged", "released result acknowledged");
  await waitFor(() => home.snapshot().phase === "idle" && home.snapshot().configurationBlocker === null, "resumed wake retired");
  const deliveryRows = await rows();
  expect(deliveryRows).toHaveLength(1);
  expect(f.faux.state.callCount).toBe(calls + 1);
  await f.registry.administrativeWorkRegistry.waitUntilSettled();
  expect(f.registry.administrativeWorkRegistry.size).toBe(0);
  await mkdir("test-results/input-admission", { recursive: true });
  await writeFile("test-results/input-admission/unpersisted-trigger.json", JSON.stringify({
    stateAfterRefusal, triggerSendAttemptsBeforeResume, refusalSettled: await refusalSettled(),
    providerCallsBeforePersistence: callsBeforePersistence, canonicalDeliveries: deliveryRows.length,
    stateAfterResume: (await homeOwnerOf(f.registry).taskResult(run.taskId)).wake?.state,
    providerCallsAfterRelease: f.faux.state.callCount - calls,
    administrativeWork: f.registry.administrativeWorkRegistry.size,
  }, null, 2));
});

for (const hook of ["input", "before_agent_start"] as const) it(`refuses a prompt whose ${hook} hook returns after shutdown began, after draining the hook, without starting its run`, async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  const armed = join(f.cwd, "armed");
  const entered = join(f.cwd, "entered");
  const hold = join(f.cwd, "hold");
  execFileSync("mkfifo", [hold]);
  const signal = () => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); return true; }, () => undefined);
  const release = async () => { await waitFor(signal, "the held hook reads its release"); };
  onTestFinished(signal);
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "held-hook.ts"), `import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
export default function (pi) { pi.on(${JSON.stringify(hook)}, async () => { if (!existsSync(${JSON.stringify(armed)})) return; await writeFile(${JSON.stringify(entered)}, ""); await readFile(${JSON.stringify(hold)}); pi.appendEntry("held-hook-effect", {}); }); }`);
  const slot = await f.registry.create(f.cwd);
  f.faux.setResponses([fauxAssistantMessage("normal answer"), fauxAssistantMessage("retry answer")]);
  await expect(slot.prompt("normal prompt"), "an unheld prompt runs normally").resolves.toMatchObject({ operationId: expect.any(String) });
  await waitFor(() => slot.snapshot().phase === "idle" || undefined, "the normal run settles");
  const calls = f.faux.state.callCount;
  await writeFile(armed, "");
  const late = slot.prompt("late prompt").then(() => undefined, (error: unknown) => error);
  await waitFor(() => existsSync(entered) || undefined, `the ${hook} hook holds the prompt`);
  let returned = false;
  const shutdown = slot.shutdown().then(() => { returned = true; });
  const held = slot as unknown as { lane: { waiting: Set<unknown> }; runtime: { session: { _agentRunAbortRequested: boolean } } };
  await waitFor(() => (hook === "input" ? held.lane.waiting.size > 0 : held.runtime.session._agentRunAbortRequested) || undefined,
    hook === "input" ? "shutdown waits for the admission's lane" : "shutdown waits for the starting run to go idle");
  expect(returned, "shutdown drains the hook instead of returning past it").toBe(false);
  await release();
  await awaitsWithin(shutdown, "shutdown returns once the hook drains");
  const refusal = await late as { code?: string; retryable?: boolean; message?: string };
  expect(refusal, "the late prompt is refused, retryably, as shutting down").toMatchObject({ code: "conflict", retryable: true, message: "Session runtime is shutting down" });
  const entries = (await readFile(slot.sessionFile!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEntry);
  const receipts = invocationReceipts(entries, slot.id);
  const lateInvocation = receipts.filter(receipt => receipt.receiptKind === "start").at(-1)!.invocationId;
  expect(receipts.filter(receipt => receipt.invocationId === lateInvocation).map(receipt => [receipt.receiptKind, receipt.lifecycle, receipt.errorCode]),
    "its start receipt, written before the hook, ends definitely as a preflight refusal").toEqual([["start", "staged", undefined], ["terminal", "failed", "preflight-rejected"]]);
  expect(JSON.stringify(entries).includes("late prompt"), "the refused prompt's message is never written").toBe(false);
  expect(f.faux.state.callCount, "no model request starts for it").toBe(calls);
  expect(entries.some(entry => entry.type === "custom" && entry.customType === "held-hook-effect"), "the hook's own effect before the refusal is not undone").toBe(true);
  await rm(armed);
  const reopened = await f.registry.acquire(slot.id);
  await expect(reopened.prompt("retry prompt"), "the session accepts a retry after restart").resolves.toMatchObject({ operationId: expect.any(String) });
  await waitFor(() => reopened.snapshot().phase === "idle" || undefined, "the retry settles");
  const after = await readFile(slot.sessionFile!, "utf8");
  expect([after.split("late prompt").length - 1, after.split("retry prompt").length - 1], "the refused prompt is never replayed; the retry runs once").toEqual([0, 1]);
});

for (const cut of ["restart", "user stop"] as const) it(`${cut === "restart" ? "brings a wake whose turn a restart cut before any reply back to Home once on recovery" : "never brings back a wake whose turn the user stopped"}, without delivering it again`, async () => {
  const f = await fixture();
  const contexts: string[] = [];
  const phase = { worker: false, reported: false };
  f.faux.setResponses(Array.from({ length: 12 }, () => async (context: Context) => {
    if (phase.worker && !phase.reported) { phase.reported = true; return fauxAssistantMessage([reportCall("task-one", "Result R1")], { stopReason: "toolUse" }); }
    contexts.push(JSON.stringify(context.messages));
    return fauxAssistantMessage(`Home answer ${contexts.length}`);
  }));
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  await home.prompt("initialize the canonical Home chapter");
  await waitFor(() => (contexts.length === 1 && home.snapshot().phase === "idle") || undefined, "Home history settled");
  const runner = (home as unknown as { runtime: { session: { _extensionRunner: { emitBeforeAgentStart: (...args: unknown[]) => Promise<unknown> } } } }).runtime.session._extensionRunner;
  const before = runner.emitBeforeAgentStart.bind(runner);
  let entered = false;
  let openGate!: () => void;
  const held = new Promise<void>(resolve => { openGate = resolve; });
  onTestFinished(() => openGate());
  runner.emitBeforeAgentStart = async (...args: unknown[]) => { if (!entered) { entered = true; await held; } return await before(...args); };
  phase.worker = true;
  const run = await dispatch(f, "task-one");
  await run.completion;
  await waitFor(() => entered || undefined, "the Home wake's start reaches before_agent_start");
  let cold;
  if (cut === "restart") {
    const restarted = f.restart();
    await waitFor(() => (home as unknown as { shuttingDown: boolean }).shuttingDown || undefined, "shutdown began");
    openGate();
    cold = await restarted;
  } else {
    const stopping = (home as unknown as { abort(by: string): Promise<unknown> }).abort("agent");
    openGate();
    await stopping;
    await waitFor(() => home.snapshot().phase !== "running" || undefined, "the stopped wake turn settles");
    cold = await f.restart();
  }
  const eventId = (await homeOwnerOf(cold).taskResult(run.taskId)).wake!.eventId;
  const entries = async () => (await readFile(home.sessionFile!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEntry);
  const triggers = async () => (await entries()).filter(entry => entry.type === "custom_message" && (entry.details as { eventId?: string } | undefined)?.eventId === eventId).length;
  expect(contexts, "the cut wake never reached the model").toHaveLength(1);
  if (cut === "user stop") {
    const interrupted = (homeOwnerOf(cold) as unknown as { interrupted: { pending(route: { enabled: boolean }): boolean } }).interrupted;
    expect(invocationReceipts(await entries(), f.home.sessionId).filter(receipt => receipt.receiptKind === "terminal" && receipt.source === "homeWake").at(-1)?.errorCode,
      "the wake turn ended by the user's Stop").toBe("user-abort");
    expect(interrupted.pending({ enabled: true }), "recovery raises nothing for a stopped wake").toBe(false);
    expect(await triggers(), "nor delivers it again").toBe(1);
    return;
  }
  await waitFor(() => contexts.length === 2 || undefined, "recovery wakes Home by itself");
  expect(contexts[1], "Home is told the cut message is in its history").toContain("a message that woke you; your turn for it was cut before you replied.");
  expect(await triggers(), "the cut message is never delivered again").toBe(1);
  expect((await homeOwnerOf(cold).taskResult(run.taskId)).wake?.state, "its consumption stays recorded").toBe("acknowledged");
  const coldHome = await cold.acquire(f.home.sessionId);
  await waitFor(() => coldHome.snapshot().phase === "idle" || undefined, "Home answered the notice");
  const again = await f.restart();
  const interrupted = (homeOwnerOf(again) as unknown as { interrupted: { pending(route: { enabled: boolean }): boolean } }).interrupted;
  expect(interrupted.pending({ enabled: true }), "a second restart raises nothing once Home replied").toBe(false);
  expect(await triggers(), "still delivered once").toBe(1);
  expect(contexts, "no further Home turn").toHaveLength(2);
});

it("ends a follow-up still undelivered at a graceful shutdown as not delivered, leaves a steer the abort delivered alone, and runs neither", async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  const hold = join(f.cwd, "hold");
  execFileSync("mkfifo", [hold]);
  onTestFinished(() => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {}));
  let calls = 0;
  f.faux.setResponses(Array.from({ length: 6 }, () => async (_context: Context) => (++calls === 1
    ? fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${hold}; read -r -u 3 line` }, { id: "hold" })], { stopReason: "toolUse" })
    : fauxAssistantMessage(`reply ${calls}`))));
  const slot = await f.registry.create(f.cwd);
  const running = await slot.prompt("long command", [], "steer");
  await waitFor(() => (slot.snapshot().phase === "running" && calls === 1) || undefined, "the run is inside its tool call");
  const followUp = await slot.prompt("queued follow-up", [], "followUp");
  const steer = await slot.prompt("queued steer", [], "steer");
  const queue = (slot as unknown as { runQueue: { queuedMessages: Array<{ id: string }> } }).runQueue.queuedMessages.map(item => item.id);
  expect(queue, "both are still queued at the shutdown").toEqual(expect.arrayContaining([followUp.operationId, steer.operationId]));
  const cold = await f.restart();
  const entries = (await readFile(slot.sessionFile!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEntry);
  const terminal = (operationId: string) => invocationReceipts(entries, slot.id).filter(receipt => receipt.operationId === operationId && receipt.receiptKind === "terminal")
    .map(receipt => [receipt.lifecycle, receipt.errorCode]);
  expect(terminal(followUp.operationId), "the queued follow-up ends definitely as not delivered").toEqual([["failed", "not-delivered"]]);
  expect(terminal(steer.operationId), "a steer the abort delivered into the session keeps its own settlement").toEqual([["completed", undefined]]);
  expect(terminal(running.operationId), "the running turn stays unknown").toEqual([["outcomeUnknown", "runtime-disposed"]]);
  expect([JSON.stringify(entries).includes("queued follow-up"), JSON.stringify(entries).includes("queued steer")], "only the steer reached the session").toEqual([false, true]);
  const reopened = await cold.acquire(slot.id);
  await waitFor(() => reopened.snapshot().phase !== "running" || undefined, "the reopened session settles");
  expect(calls, "nothing runs them after the restart").toBe(1);
});

async function equalTextRun(followText: string, steerText: string) {
  const f = await fixture();
  await releaseHome(f.registry);
  const fifo = (name: string) => { const path = join(f.cwd, name); execFileSync("mkfifo", [path]); return path; };
  const toolHold = fifo("tool-hold"), lastHold = fifo("last-hold"), turnHold = fifo("turn-hold");
  const release = (path: string) => open(path, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); return true; }, () => undefined);
  onTestFinished(async () => { for (const path of [toolHold, lastHold, turnHold]) await release(path); });
  const armed = join(f.cwd, "armed"), entered = join(f.cwd, "entered");
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "turn-hold.ts"), `import { existsSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
export default function (pi) {
  pi.on("input", (event) => event.text.startsWith("xform:") ? { action: "transform", text: "same text" } : undefined);
  pi.on("turn_start", async () => { if (!existsSync(${JSON.stringify(armed)})) return; rmSync(${JSON.stringify(armed)}); await writeFile(${JSON.stringify(entered)}, ""); await readFile(${JSON.stringify(turnHold)}); });
}`);
  const seen: string[][] = [];
  f.faux.setResponses(Array.from({ length: 10 }, () => async (context: Context) => {
    seen.push(context.messages.flatMap(message => message.role === "user" && Array.isArray(message.content) && message.content[0]?.type === "text" ? [message.content[0].text] : []));
    if (seen.length === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${toolHold}; read -r -u 3 line` }, { id: "first" })], { stopReason: "toolUse" });
    if (seen.length === 3) return fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${lastHold}; read -r -u 3 line` }, { id: "last" })], { stopReason: "toolUse" });
    return fauxAssistantMessage(`reply ${seen.length}`);
  }));
  const slot = await f.registry.create(f.cwd);
  const running = await slot.prompt("long command", [], "steer");
  await waitFor(() => seen.length === 1 || undefined, "the run is inside its first tool call");
  const followUp = await slot.prompt(followText, [], "followUp");
  await writeFile(armed, "");
  await waitFor(() => release(toolHold), "the first tool call reads its release");
  await waitFor(() => existsSync(entered) || undefined, "the turn after the tool call starts");
  await rm(entered);
  await writeFile(armed, "");
  await waitFor(() => release(turnHold), "the turn after the tool call is released");
  await waitFor(() => existsSync(entered) || undefined, "Pi took the follow-up and holds its turn start");
  const steer = await slot.prompt(steerText, [], "steer");
  await waitFor(() => release(turnHold), "the follow-up's turn is released");
  await waitFor(() => (seen.length === 3 && slot.snapshot().phase === "running") || undefined, "the follow-up's turn is inside its tool call");
  const receipts = async () => invocationReceipts((await readFile(slot.sessionFile!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEntry), slot.id);
  const terminal = async (operationId: string) => (await receipts()).filter(receipt => receipt.operationId === operationId && receipt.receiptKind === "terminal")
    .map(receipt => [receipt.lifecycle, receipt.errorCode]);
  const queue = slot as unknown as { queueCommands: { clearQueue(): Promise<void>; replaceQueue(revision: number, items: unknown[]): Promise<unknown> };
    runQueue: { queueRevision: number; queuedMessages: Array<{ id: string }> } };
  return { f, slot, seen, running, followUp, steer, receipts, terminal, queue, releaseLast: () => waitFor(() => release(lastHold), "the follow-up's tool call is released") };
}

it("never claims delivery certainty for different submissions an input hook prepares into one text across both queues, whose starts Pi tells apart only by text", async () => {
  const { f, running, followUp, steer, receipts, terminal } = await equalTextRun("xform:follow-up", "xform:steer");
  await f.restart();
  expect([await terminal(followUp.operationId), await terminal(steer.operationId)], "both equal-text operations end unknown, whichever Pi started")
    .toEqual([[["outcomeUnknown", "delivery-ambiguous"]], [["outcomeUnknown", "delivery-ambiguous"]]]);
  expect((await receipts()).filter(receipt => receipt.errorCode === "not-delivered"), "no definite non-delivery is claimed").toEqual([]);
  expect(await terminal(running.operationId), "the first turn keeps its own settlement").toEqual([["completed", undefined]]);
});

for (const after of ["natural drain", "stop"] as const) it(`refuses queue edits while hook-prepared equal texts are ambiguous, and neither drops nor replays a message on ${after}`, async () => {
  const { slot, seen, queue, releaseLast } = await equalTextRun("xform:follow-up", "xform:steer");
  const listed = queue.runQueue.queuedMessages.map(item => item.id);
  await expect(queue.queueCommands.replaceQueue(queue.runQueue.queueRevision, []), "removing the listed entry is refused").rejects.toMatchObject({ code: "conflict", retryable: true });
  await expect(queue.queueCommands.clearQueue(), "clearing is refused").rejects.toMatchObject({ code: "conflict", retryable: true });
  expect(queue.runQueue.queuedMessages.map(item => item.id), "the queue is untouched").toEqual(listed);
  if (after === "stop") await (slot as unknown as { abort(kind: string): Promise<void> }).abort("agent");
  else await releaseLast();
  await waitFor(() => slot.snapshot().phase !== "running" || undefined, "the run settles");
  const agent = (slot as unknown as { runtime: { session: { agent: { steeringQueue: { messages: unknown[] }; followUpQueue: { messages: unknown[] } } } } }).runtime.session.agent;
  expect([agent.steeringQueue.messages.length, agent.followUpQueue.messages.length], "nothing is left hidden in Pi's queues").toEqual([0, 0]);
  if (after === "stop") {
    await slot.prompt("next prompt", [], "steer");
    await waitFor(() => slot.snapshot().phase === "idle" || undefined, "the next prompt settles");
  }
  const lastContext = seen.at(-1)!.filter(text => !text.startsWith("<turn-frame>"));
  expect(lastContext.filter(text => text === "same text"), "each equal-text message reached the model's context exactly once").toHaveLength(2);
});

it("still lets a legitimately queued, different message be removed", async () => {
  const { f, steer, queue, terminal, releaseLast } = await equalTextRun("follow text", "steer text");
  expect(queue.runQueue.queuedMessages.map(item => item.id), "only the steer is still queued").toEqual([steer.operationId]);
  await queue.queueCommands.replaceQueue(queue.runQueue.queueRevision, []);
  await releaseLast();
  await f.restart();
  expect(await terminal(steer.operationId), "the removed steer ends as removed").toEqual([["interrupted", "queue-replaced"]]);
});

it("ends a follow-up still queued at shutdown as unknown when a hook prepared it into a queued steer's text, never not delivered", async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "prepare.ts"), `export default function (pi) { pi.on("input", (event) => event.text.startsWith("xform:") ? { action: "transform", text: "same text" } : undefined); }`);
  const hold = join(f.cwd, "hold");
  execFileSync("mkfifo", [hold]);
  onTestFinished(() => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {}));
  let calls = 0;
  f.faux.setResponses(Array.from({ length: 4 }, () => async (_context: Context) => (++calls === 1
    ? fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${hold}; read -r -u 3 line` }, { id: "hold" })], { stopReason: "toolUse" })
    : fauxAssistantMessage(`reply ${calls}`))));
  const slot = await f.registry.create(f.cwd);
  await slot.prompt("long command", [], "steer");
  await waitFor(() => calls === 1 || undefined, "the run is inside its tool call");
  const followUp = await slot.prompt("xform:follow-up", [], "followUp");
  const steer = await slot.prompt("xform:steer", [], "steer");
  expect((slot as unknown as { runQueue: { queuedMessages: Array<{ id: string }> } }).runQueue.queuedMessages.map(item => item.id), "both are queued at the shutdown")
    .toEqual([steer.operationId, followUp.operationId]);
  await f.restart();
  const entries = (await readFile(slot.sessionFile!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEntry);
  const terminal = (operationId: string) => invocationReceipts(entries, slot.id).filter(receipt => receipt.operationId === operationId && receipt.receiptKind === "terminal")
    .map(receipt => [receipt.lifecycle, receipt.errorCode]);
  expect([terminal(followUp.operationId), terminal(steer.operationId)], "neither equal-text operation gets a definite terminal")
    .toEqual([[["outcomeUnknown", "delivery-ambiguous"]], [["outcomeUnknown", "delivery-ambiguous"]]]);
});

it("refuses a queued prompt whose text is waiting in the other queue or still starting, before accepting it, and keeps same-queue order", async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  const fifo = (name: string) => { const path = join(f.cwd, name); execFileSync("mkfifo", [path]); return path; };
  const toolHold = fifo("tool-hold"), turnHold = fifo("turn-hold");
  const release = (path: string) => waitFor(() => open(path, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); return true; }, () => undefined), "a hold reads its release");
  onTestFinished(async () => { for (const path of [toolHold, turnHold]) await open(path, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {}); });
  const armed = join(f.cwd, "armed"), entered = join(f.cwd, "entered");
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "turn-hold.ts"), `import { existsSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
export default function (pi) { pi.on("turn_start", async () => { if (!existsSync(${JSON.stringify(armed)})) return; rmSync(${JSON.stringify(armed)}); await writeFile(${JSON.stringify(entered)}, ""); await readFile(${JSON.stringify(turnHold)}); }); }`);
  const seen: string[][] = [];
  f.faux.setResponses(Array.from({ length: 12 }, () => async (context: Context) => {
    seen.push(context.messages.flatMap(message => message.role === "user" && Array.isArray(message.content) && message.content[0]?.type === "text" && !message.content[0].text.startsWith("<turn-frame>") ? [message.content[0].text] : []));
    return seen.length === 1 ? fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${toolHold}; read -r -u 3 line` }, { id: "hold" })], { stopReason: "toolUse" }) : fauxAssistantMessage(`reply ${seen.length}`);
  }));
  const slot = await f.registry.create(f.cwd);
  const indistinct = { code: "conflict", retryable: true, message: "Queued messages with the same text cannot be told apart, so the queue cannot be edited until the run settles." };
  const starts = async () => invocationReceipts((await readFile(slot.sessionFile!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEntry), slot.id)
    .filter(receipt => receipt.receiptKind === "start").length;
  await writeFile(armed, "");
  const starting = slot.prompt("same", [], "steer");
  await waitFor(() => existsSync(entered) || undefined, "the first prompt is held before its message starts");
  await expect(slot.prompt("same", [], "followUp"), "a follow-up equal to the prompt still starting is refused").rejects.toMatchObject(indistinct);
  await rm(entered);
  await release(turnHold);
  await starting;
  await waitFor(() => seen.length === 1 || undefined, "the run is inside its tool call");
  await slot.prompt("other", [], "followUp");
  await expect(slot.prompt("other", [], "steer"), "a steer equal to a queued follow-up is refused").rejects.toMatchObject(indistinct);
  await expect(slot.prompt("other", [{ type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", mimeType: "image/png" }], "steer"),
    "so is one with an attachment").rejects.toMatchObject(indistinct);
  await slot.prompt("steer only", [], "steer");
  await expect(slot.prompt("steer only", [], "followUp"), "a follow-up equal to a queued steer is refused").rejects.toMatchObject(indistinct);
  await slot.prompt("other", [], "followUp");
  const queue = slot as unknown as { queueCommands: { replaceQueue(revision: number, items: Array<{ id: string; behavior: string; text: string }>): Promise<unknown> };
    runQueue: { queueRevision: number; queuedMessages: Array<{ id: string; behavior: string; text: string }> }; runtime: { session: { getSteeringMessages(): readonly string[]; getFollowUpMessages(): readonly string[] } } };
  const before = queue.runQueue.queuedMessages.map(item => ({ ...item }));
  const piBefore = [[...queue.runtime.session.getSteeringMessages()], [...queue.runtime.session.getFollowUpMessages()]];
  await expect(queue.queueCommands.replaceQueue(queue.runQueue.queueRevision, before.map(item => ({ id: item.id, behavior: item.behavior, text: item.behavior === "steer" ? "other" : item.text }))),
    "a replace that would put one text in both queues is refused before it touches Pi").rejects.toMatchObject(indistinct);
  expect([[...queue.runtime.session.getSteeringMessages()], [...queue.runtime.session.getFollowUpMessages()]], "Pi's queues are untouched").toEqual(piBefore);
  expect(await starts(), "only the four accepted prompts have start receipts; refusals wrote nothing").toBe(4);
  await release(toolHold);
  await waitFor(() => slot.snapshot().phase === "idle" || undefined, "the run drains");
  expect(seen.at(-1)!.filter(text => ["same", "other", "steer only"].includes(text)), "every accepted prompt reached the model once, equal follow-ups in order").toEqual(["same", "steer only", "other", "other"]);
});
