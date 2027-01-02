import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitsWithin, waitFor } from "../../../../test-support/wait-for.js";
import type { RuntimeSlot } from "../../../kernel/run/runtime-slot.js";
import { disposeFixtures, fixture, reportCall, releaseHome, shortSteerDeadline } from "../../../../test-support/home-task-fixture.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { WakeInboxOwner } from "../../../modules/home/home-wake-inbox.js";
import { droppingAnyTurnFrame } from "../../../../test-support/turn-frame.js";

const REPORT = "test-results/home-task-tool-race.json";
const evidence: Array<Record<string, unknown>> = [];
afterEach(disposeFixtures);
afterAll(async () => {
  await mkdir("test-results", { recursive: true });
  await writeFile(REPORT, `${JSON.stringify({ suite: "home-task-tool-race", evidence }, null, 2)}\n`);
});

for (const position of ["queued behind a held worker prompt", "holding the worker's admission"] as const) it(`keeps Home answering while its steer is ${position}, and keeps the attempt traceable`, async () => {
  const f = await fixture(true);
  await releaseHome(f.registry);
  const armed = join(f.cwd, "armed");
  const hold = join(f.cwd, "input-hold");
  const holdB = join(f.cwd, "b-hold");
  execFileSync("mkfifo", [hold]);
  execFileSync("mkfifo", [holdB]);
  const write = (fifo: string) => open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {});
  onTestFinished(() => write(hold));
  onTestFinished(() => write(holdB));
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "input-hold.ts"), `import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
export default function (pi) { pi.on("input", async () => { if (existsSync(${JSON.stringify(armed)})) await readFile(${JSON.stringify(hold)}); }); }`);
  let waiterTurns = 0;
  let blockingTurns = 0;
  let a!: { taskId: string; operationId: string; sessionId: string };
  const toolResults: string[] = [];
  const has = (context: Context, text: string) => JSON.stringify(context.messages).includes(text);
  f.faux.setResponses(Array.from({ length: 24 }, () => async (context: Context) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult" && last.toolName === "task") { toolResults.push(JSON.stringify(last.content)); return fauxAssistantMessage("Steer attempted."); }
    if (has(context, "Unrelated question")) return fauxAssistantMessage("Unrelated answered.");
    if (has(context, "Steer task a now")) return fauxAssistantMessage([fauxToolCall("task", { action: "steer", taskId: a.taskId, operationId: a.operationId, text: "home steer" })], { stopReason: "toolUse" });
    if (has(context, "Blocking work B")) return ++blockingTurns === 1
      ? fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${holdB}; read -r -u 3 line` })], { stopReason: "toolUse" })
      : fauxAssistantMessage([reportCall("b")], { stopReason: "toolUse" });
    if (has(context, "Waiting work A")) return ++waiterTurns === 1
      ? fauxAssistantMessage([fauxToolCall("checkin", { step: "Wait", done: "Prepared", next: "Integrate B", waitFor: { task: "b", until: "settled" } })], { stopReason: "toolUse" })
      : fauxAssistantMessage([reportCall("a")], { stopReason: "toolUse" });
    return fauxAssistantMessage("Noted.");
  }));
  const owner = homeOwnerOf(f.registry);
  shortSteerDeadline(owner);
  const b = await owner.dispatchTask(f.home.sessionId, { taskId: "b", intent: "Blocking work B", target: f.cwd });
  a = await owner.dispatchTask(f.home.sessionId, { taskId: "a", intent: "Waiting work A", target: f.cwd }) as typeof a;
  const worker = await f.registry.acquire(a.sessionId);
  await waitFor(() => (waiterTurns === 1 && worker.snapshot().phase === "idle") || undefined, "A parks on B");
  await writeFile(armed, "");
  const home = await f.registry.acquire(f.home.sessionId);
  const activation = async (text: string, reply: string) => {
    await home.prompt(text);
    await waitFor(() => (JSON.stringify(home.canonicalSessionEntries()).includes(reply) && home.snapshot().operation === undefined) || undefined, `Home answers "${text}"`);
  };
  const held = position === "queued behind a held worker prompt"
    ? worker.prompt("maintainer prompt", [], "steer", undefined, undefined, { operationId: "held-prompt", originalText: "maintainer prompt",
      taskFence: { taskId: a.taskId, operationId: a.operationId }, origin: { kind: "gateway", ownerId: a.taskId, title: "held", confidence: "boundary" },
      inbound: { kind: "steer", by: "maintainer" }, onTerminal: () => {} }) : undefined;
  held?.catch(() => {});
  if (held) await waitFor(() => worker.isAgentAdmissionSettling || undefined, "another prompt holds the worker's admission");
  const steering = activation("Steer task a now.", "Steer attempted.");
  const tasks = (owner as unknown as { tasks: { liveHomeSteer(sessionId: string): string | undefined } }).tasks;
  const second = held ? undefined : waitFor(() => tasks.liveHomeSteer(a.sessionId), "Home's steer holds the worker's admission")
    .then(() => owner.taskTool(f.home.sessionId, { action: "steer", taskId: a.taskId, operationId: a.operationId, text: "second steer" }));
  second?.catch(() => {});
  await steering;
  expect(toolResults, "Home's steer returned instead of freezing Home").toHaveLength(1);
  const status = async () => await owner.taskTool(f.home.sessionId, { action: "status", taskId: a.taskId }) as { homeSteers: Array<{ steerOperationId: string; state: string }> };
  const starts = () => worker.canonicalSessionEntries().flatMap(entry => entry.type === "custom" && entry.customType === "tron.chat-invocation.v1"
    && (entry.data as { receiptKind?: string }).receiptKind === "start" ? [(entry.data as { operationId: string }).operationId] : []);
  let steerOperationId: string | undefined;
  if (held) {
    expect(toolResults[0], "a definite refusal").toMatch(/was not sent/u);
    expect((await status()).homeSteers, "a refused steer leaves no attempt").toEqual([]);
  } else {
    expect(toolResults[0], "an unresolved steer says so and names its attempt").toMatch(/unresolved and may still be delivered/u);
    steerOperationId = /steer ([0-9a-f-]{36})/u.exec(toolResults[0]!)?.[1];
    expect(starts(), "the attempt id is the durable start receipt's operation id").toContain(steerOperationId);
    expect((await status()).homeSteers, "task status shows the live attempt").toEqual([{ steerOperationId, state: "started" }]);
    await expect(second, "a second steer while the first holds the worker is definitely not sent").rejects.toMatchObject({ code: "busy", retryable: true });
  }
  await activation("Unrelated question?", "Unrelated answered.");
  if (held) {
    await write(holdB);
    expect(await awaitsWithin(b.completion, "unrelated task settles while A is held")).toMatchObject({ terminalEvidence: { outcome: "final" } });
  }
  await rm(armed);
  await write(hold);
  if (held) await held;
  expect(await awaitsWithin(a.completion as unknown as Promise<unknown>, "the released worker finishes")).toMatchObject({ terminalEvidence: { outcome: "final" } });
  const written = JSON.stringify(worker.canonicalSessionEntries());
  expect(written.includes("second steer"), "a refused steer is never written").toBe(false);
  if (held) expect(written.includes("home steer"), "a refused steer is never written, even after the worker unblocks").toBe(false);
  else {
    expect(written.split("home steer").length - 1, "the unresolved steer is delivered late exactly once, never resent").toBe(1);
    expect(starts().filter(id => id === steerOperationId), "exactly one start receipt for the attempt").toHaveLength(1);
    expect((await status()).homeSteers, "task status shows it settled").toEqual([{ steerOperationId, state: "completed" }]);
  }
});

it("names the attempt when Home cancels its steer after the worker took it, and never reports an unreadable worker as empty", async () => {
  const f = await fixture(true);
  await releaseHome(f.registry);
  const armed = join(f.cwd, "armed");
  const hold = join(f.cwd, "input-hold");
  const holdB = join(f.cwd, "b-hold");
  execFileSync("mkfifo", [hold]);
  execFileSync("mkfifo", [holdB]);
  const writeTo = (fifo: string) => open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {});
  const write = () => writeTo(hold);
  onTestFinished(write);
  onTestFinished(() => writeTo(holdB));
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "input-hold.ts"), `import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
export default function (pi) { pi.on("input", async () => { if (existsSync(${JSON.stringify(armed)})) await readFile(${JSON.stringify(hold)}); }); }`);
  let turns = 0;
  let blockingTurns = 0;
  const has = (context: Context, text: string) => JSON.stringify(context.messages).includes(text);
  f.faux.setResponses(Array.from({ length: 12 }, () => async (context: Context) => {
    if (has(context, "Blocking work B")) return ++blockingTurns === 1
      ? fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${holdB}; read -r -u 3 line` })], { stopReason: "toolUse" })
      : fauxAssistantMessage([reportCall("b")], { stopReason: "toolUse" });
    return ++turns === 1
      ? fauxAssistantMessage([fauxToolCall("checkin", { step: "Wait", done: "Prepared", next: "Integrate", waitFor: { task: "b", until: "settled" } })], { stopReason: "toolUse" })
      : fauxAssistantMessage([reportCall("a")], { stopReason: "toolUse" });
  }));
  const owner = homeOwnerOf(f.registry);
  await owner.dispatchTask(f.home.sessionId, { taskId: "b", intent: "Blocking work B", target: f.cwd });
  const a = await owner.dispatchTask(f.home.sessionId, { taskId: "a", intent: "Waiting work A", target: f.cwd });
  const worker = await f.registry.acquire(a.sessionId!);
  await waitFor(() => (turns === 1 && worker.snapshot().phase === "idle") || undefined, "A parks");
  await writeFile(armed, "");
  const controller = new AbortController();
  const steer = owner.taskTool(f.home.sessionId, { action: "steer", taskId: a.taskId, operationId: a.operationId, text: "home steer" }, undefined, controller.signal);
  steer.catch(() => {});
  const tasks = (owner as unknown as { tasks: { liveHomeSteer(sessionId: string): string | undefined } }).tasks;
  await waitFor(() => tasks.liveHomeSteer(a.sessionId!), "the worker took Home's steer");
  const steerOperationId = tasks.liveHomeSteer(a.sessionId!);
  controller.abort();
  await expect(awaitsWithin(steer, "a cancelled steer returns"), "cancellation after the worker took it is unresolved and names the attempt")
    .rejects.toMatchObject({ details: { outcomeUnknown: true, steerOperationId } });
  const status = async () => (await owner.taskTool(f.home.sessionId, { action: "status", taskId: a.taskId }) as { homeSteers: unknown }).homeSteers;
  expect(await status(), "task status still lists the attempt").toEqual([expect.objectContaining({ steerOperationId })]);
  const runtimes = (owner as unknown as { options: { runtimes: { readTaskEvidence: (sessionId: string) => Promise<unknown> } } }).options.runtimes;
  const read = runtimes.readTaskEvidence;
  runtimes.readTaskEvidence = async () => { throw new Error("unreadable"); };
  try { expect(await status(), "an unreadable worker is never reported as having no attempts").toEqual({ unavailable: true }); }
  finally { runtimes.readTaskEvidence = read; }
  await rm(armed);
  await write();
  await waitFor(async () => JSON.stringify(await status()).includes(`"steerOperationId":"${steerOperationId}","state":"`) && !/"state":"(started|pending)"/u.test(JSON.stringify(await status())) || undefined, "the attempt settles");
  expect(JSON.stringify(worker.canonicalSessionEntries()).split("home steer").length - 1, "the cancelled steer is never resent").toBeLessThanOrEqual(1);
});

const lastUser = (context: Context) => {
  const content = droppingAnyTurnFrame(context.messages).findLast(message => message.role === "user")?.content;
  return typeof content === "string" ? content : (content ?? []).map(part => part.type === "text" ? part.text : "").join("");
};
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, wait: (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    void opened.then(resolve);
    signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  }) };
}

async function promptHomeControl(home: RuntimeSlot, text: string, afterIdle?: () => Promise<void>) {
  await waitFor(() => !home.isBusy && home.snapshot().configurationBlocker === null, "Home idle");
  await afterIdle?.();
  return home.prompt(text, [], "followUp");
}

describe("Home's task tool against a task-result wake (#1231, #2213)", () => {
  it("admits a control exactly once when a task-result wake wins the idle-to-prompt race (#1231)", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const finishWorker = gate(), finishWake = gate();
    let wakeStarted = false;
    const inputs: string[] = [];
    const results: unknown[] = [];
    f.faux.setResponses([
      async (_context, options) => {
        await finishWorker.wait(options?.signal);
        return fauxAssistantMessage([reportCall("race-result", "Ready")], { stopReason: "toolUse" });
      },
      async (_context, options) => {
        wakeStarted = true;
        await finishWake.wait(options?.signal);
        return fauxAssistantMessage("Wake handled");
      },
      context => {
        inputs.push(lastUser(context));
        return fauxAssistantMessage([fauxToolCall("task", { action: "status", taskId: "race-worker" })], { stopReason: "toolUse" });
      },
      context => {
        results.push(droppingAnyTurnFrame(context.messages).at(-1));
        return fauxAssistantMessage("Control handled");
      },
    ]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "race-worker", intent: "Finite work", target: f.cwd });
    try {
      await promptHomeControl(home, "Inspect race-worker", async () => {
        finishWorker.open();
        await run.completion;
        await waitFor(() => wakeStarted, "real task-result wake owns Home");
        expect(home.isBusy).toBe(true);
      });
    } finally {
      finishWorker.open();
      finishWake.open();
    }
    await waitFor(() => results.length === 1 && !home.isBusy, "queued control and wake settle");
    expect(inputs).toEqual(["Inspect race-worker"]);
    expect(results).toEqual([expect.objectContaining({ role: "toolResult", toolName: "task", isError: false })]);
    const entries = home.canonicalSessionEntries();
    expect(entries.filter(entry => entry.type === "message" && entry.message.role === "user")).toHaveLength(1);
    expect(entries.filter(entry => entry.type === "custom_message" && entry.customType === "tron.home-task-result.v1")).toHaveLength(1);
    expect((await homeOwnerOf(f.registry).taskResult("race-worker")).wake?.state).toBe("acknowledged");
    evidence.push({ case: "idle-to-prompt-wake-race", inputs, results });
  });

  it("stays busy until the wake's inbox acknowledgement settles (#2213)", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const finishWorker = gate(), finishWake = gate(), holdSettle = gate();
    let wakeStarted = false, settleHeld = 0;
    const settle = WakeInboxOwner.prototype.settle;
    vi.spyOn(WakeInboxOwner.prototype, "settle").mockImplementation(async function(this: WakeInboxOwner, ...args: Parameters<typeof settle>) {
      settleHeld += 1;
      await holdSettle.wait();
      return settle.apply(this, args);
    });
    const results: unknown[] = [];
    f.faux.setResponses([
      async (_context, options) => {
        await finishWorker.wait(options?.signal);
        return fauxAssistantMessage([reportCall("race-result", "Ready")], { stopReason: "toolUse" });
      },
      async (_context, options) => {
        wakeStarted = true;
        await finishWake.wait(options?.signal);
        return fauxAssistantMessage("Wake handled");
      },
      () => fauxAssistantMessage([fauxToolCall("task", { action: "status", taskId: "race-worker" })], { stopReason: "toolUse" }),
      context => { results.push(droppingAnyTurnFrame(context.messages).at(-1)); return fauxAssistantMessage("Control handled"); },
    ]);
    try {
      const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "race-worker", intent: "Finite work", target: f.cwd });
      try {
        await promptHomeControl(home, "Inspect race-worker", async () => {
          finishWorker.open();
          await run.completion;
          await waitFor(() => wakeStarted, "real task-result wake owns Home");
        });
      } finally { finishWorker.open(); finishWake.open(); }
      try {
        await waitFor(() => results.length === 1 && settleHeld > 0, "control answered and the wake settlement started");
        const idleEarly = await waitFor(() => !home.isBusy || undefined, "home idle", { boundMs: 1500 }).then(() => true, () => false);
        expect(idleEarly).toBe(false);
      } finally { holdSettle.open(); }
      await waitFor(() => !home.isBusy, "home idle after settlement");
      expect((await homeOwnerOf(f.registry).taskResult("race-worker")).wake?.state).toBe("acknowledged");
    } finally { holdSettle.open(); vi.restoreAllMocks(); }
  });
});
