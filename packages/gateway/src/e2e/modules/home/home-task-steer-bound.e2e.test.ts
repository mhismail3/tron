import { execFileSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { awaitsWithin, waitFor } from "../../../../test-support/wait-for.js";
import { disposeFixtures, fixture, releaseHome, reportCall } from "../../../../test-support/home-task-fixture.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { GatewayError } from "../../../errors.js";
import { INBOUND_EVENT_RECEIPT_TYPE, inboundEventReceipt } from "../../../kernel/receipts/inbound-event-receipts.js";
import { INVOCATION_RECEIPT_TYPE } from "../../../kernel/receipts/invocation-receipts.js";


afterEach(disposeFixtures);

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

function shortSteerDeadline(owner: ReturnType<typeof homeOwnerOf>) {
  (owner as unknown as { options: { steerDeadlineMs?: number } }).options.steerDeadlineMs = 1_000;
}

function admissionClock() {
  const slowMs = 86_400_123;
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const armed: Array<{ callback: () => void; handle: ReturnType<typeof setTimeout>; done: boolean }> = [];
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== slowMs) return set(callback, ms, ...rest);
    const timer = { callback, handle: set(() => {}, ms), done: false };
    armed.push(timer);
    return timer.handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    for (const timer of armed) if (timer.handle === handle) timer.done = true;
    clear(handle);
  }) as typeof clearTimeout;
  onTestFinished(() => { globalThis.setTimeout = set; globalThis.clearTimeout = clear; });
  const fire = () => { for (const timer of armed) if (!timer.done) { timer.done = true; timer.callback(); } };
  return { slowMs, fire };
}

async function parkedWorker() {
  const f = await fixture(true);
  await releaseHome(f.registry);
  const holdB = join(f.cwd, "b-hold");
  execFileSync("mkfifo", [holdB]);
  const releaseB = () => open(holdB, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {});
  onTestFinished(releaseB);
  const armed = join(f.cwd, "armed");
  const inputHold = join(f.cwd, "input-hold");
  const entered = join(f.cwd, "input-entered");
  execFileSync("mkfifo", [inputHold]);
  const releaseInput = () => open(inputHold, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {});
  onTestFinished(releaseInput);
  await mkdir(join(f.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(f.cwd, ".pi", "extensions", "input-hold.ts"), `import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
export default function (pi) { pi.on("input", async () => { if (existsSync(${JSON.stringify(armed)})) { await writeFile(${JSON.stringify(entered)}, ""); await readFile(${JSON.stringify(inputHold)}); } }); }`);
  const input = { entered: () => existsSync(entered), arm: () => writeFile(armed, ""), release: async () => { await rm(armed, { force: true }); await releaseInput(); } };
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
  const status = async () => (await owner.taskTool(f.home.sessionId, { action: "status", taskId: a.taskId }) as { homeSteers: unknown }).homeSteers;
  const steer = (text: string) => owner.taskTool(f.home.sessionId, { action: "steer", taskId: a.taskId, operationId: a.operationId, text });
  const admission = (worker as unknown as { dependencies: { beforeRunAdmission: (sessionId: string) => Promise<void> } }).dependencies;
  const finish = async () => {
    await releaseB();
    expect(await awaitsWithin(a.completion as unknown as Promise<unknown>, "the parked worker finishes once its blocker settles")).toMatchObject({ terminalEvidence: { outcome: "final" } });
  };
  return { f, owner, a, worker, status, steer, admission, finish, input };
}

it("passes a definite refusal the worker raises before its start receipt through to Home, with no attempt listed", async () => {
  const { a, worker, status, steer, admission, finish } = await parkedWorker();
  const original = admission.beforeRunAdmission;
  admission.beforeRunAdmission = async sessionId => { if (sessionId === a.sessionId) throw new GatewayError("conflict", "Worker admission closed for this test"); await original(sessionId); };
  try {
    await expect(awaitsWithin(steer("refused steer"), "a definite refusal returns"), "the original refusal reaches Home, not an unresolved result")
      .rejects.toThrow(/refused \(conflict\): Worker admission closed for this test/u);
  } finally { admission.beforeRunAdmission = original; }
  expect(await status(), "nothing was started, so no attempt is listed").toEqual([]);
  await finish();
  expect(JSON.stringify(worker.canonicalSessionEntries()).includes("refused steer"), "a refused steer is never written, even after the worker runs").toBe(false);
});

it("lists a steer still before its start receipt as pending, and never drops it from status while it settles", async () => {
  const { a, owner, status, steer, admission } = await parkedWorker();
  shortSteerDeadline(owner);
  const tasks = (owner as unknown as { tasks: { liveHomeSteer: (sessionId: string) => string | undefined } }).tasks;
  const original = admission.beforeRunAdmission;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  admission.beforeRunAdmission = async sessionId => { if (sessionId === a.sessionId) await gate; await original(sessionId); };
  let unresolved: { details: { steerOperationId: string; phase: string } };
  try {
    unresolved = await awaitsWithin(steer("pending steer").then(() => { throw new Error("resolved"); }, error => error), "the deadline returns");
  } finally { admission.beforeRunAdmission = original; }
  const id = unresolved.details.steerOperationId;
  expect(unresolved.details.phase, "the deadline hit before the start receipt").toBe("preStart");
  expect(await status(), "a steer before its start receipt is listed pending").toEqual([{ steerOperationId: id, state: "pending" }]);
  release();
  const seen: string[] = [];
  const clearedEarly: string[] = [];
  await waitFor(async () => {
    const marked = tasks.liveHomeSteer(a.sessionId!) === id;
    const listed = await status();
    const state = Array.isArray(listed) ? (listed as Array<{ steerOperationId: string; state: string }>).find(attempt => attempt.steerOperationId === id)?.state ?? "missing" : "unavailable";
    seen.push(state);
    if (!marked && ["pending", "started", "missing", "outcomeUnknown"].includes(state)) clearedEarly.push(state);
    return !["pending", "started", "missing", "unavailable"].includes(state) || undefined;
  }, "the attempt settles");
  expect(seen, "the attempt is listed on every read while it settles").not.toContain("missing");
  expect(clearedEarly, "the live marker clears only once a receipt past the start is readable").toEqual([]);
});

it("keeps a steer that settles during the status read listed as pending or started", async () => {
  const { owner, status, worker, finish } = await parkedWorker();
  const runtimes = (owner as unknown as { options: { runtimes: { readTaskEvidence: (sessionId: string) => Promise<unknown[]> } } }).options.runtimes;
  const tasks = (owner as unknown as { tasks: { liveHomeSteer: (sessionId: string) => string | undefined } }).tasks;
  const read = runtimes.readTaskEvidence;
  const live = tasks.liveHomeSteer;
  const invocationId = "settling-invocation";
  const steerOperationId = "settling-steer";
  const inbound = { type: "custom", customType: INBOUND_EVENT_RECEIPT_TYPE, data: inboundEventReceipt(invocationId, { kind: "steer", by: "home" }) };
  const brief = worker.canonicalSessionEntries().find(entry => entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE
    && (entry.data as { receiptKind?: string }).receiptKind === "start");
  const start = { type: "custom", customType: INVOCATION_RECEIPT_TYPE,
    data: { ...(brief as { data: Record<string, unknown> }).data, receiptId: `start:${invocationId}`, invocationId, operationId: steerOperationId } };
  try {
    for (const [snapshot, state] of [[[inbound], "pending"], [[inbound, start], "started"]] as const) {
      let live = true;
      tasks.liveHomeSteer = () => live ? steerOperationId : undefined;
      runtimes.readTaskEvidence = async () => { live = false; return [...snapshot]; };
      expect(await status(), `settling during the read with ${snapshot.length === 1 ? "no receipt" : "only a start receipt"}`).toEqual([{ steerOperationId, state }]);
    }
  } finally { runtimes.readTaskEvidence = read; tasks.liveHomeSteer = live; }
  await finish();
});

it("logs one sanitized phase record for an admission held in Pi's preflight, one for a prompt waiting for the lane, and their late settlement", async () => {
  const { a, worker, finish, input } = await parkedWorker();
  const records: Array<Record<string, unknown>> = [];
  const dependencies = (worker as unknown as { dependencies: { admissionDiagnostic?: unknown } }).dependencies;
  const original = dependencies.admissionDiagnostic;
  const clock = admissionClock();
  dependencies.admissionDiagnostic = { slowMs: clock.slowMs, report: (record: Record<string, unknown>) => { if (record.sessionId === a.sessionId) records.push(record); } };
  onTestFinished(() => { dependencies.admissionDiagnostic = original; });
  await input.arm();
  const held = worker.prompt("secret held prompt", [], "steer", undefined, undefined, { operationId: "held-prompt", originalText: "secret held prompt",
    taskFence: { taskId: a.taskId, operationId: a.operationId }, origin: { kind: "gateway", ownerId: a.taskId, title: "held", confidence: "boundary" },
    inbound: { kind: "steer", by: "maintainer" }, onTerminal: () => {} });
  held.catch(() => {});
  await waitFor(() => input.entered() || undefined, "the held admission waits in Pi's input hook");
  clock.fire();
  expect(records.map(record => [record.outcome, record.step]), "the held admission is reported at Pi's preflight").toEqual([["held", "sdk"]]);
  const queued = worker.prompt("secret queued prompt", [], "steer");
  queued.catch(() => {});
  await waitFor(() => { clock.fire(); return records.length === 2 || undefined; }, "the queued prompt is reported while the held admission keeps the lane");
  expect(records.map(record => [record.outcome, record.step]), "one record per admission, naming Pi's preflight and the lane wait").toEqual([["held", "sdk"], ["held", "lane"]]);
  await input.release();
  await held;
  const queuedOutcome = await queued.then(() => "settled", () => "failed");
  await waitFor(() => records.filter(record => record.outcome !== "held").length === 2 || undefined, "both admissions report their settlement");
  expect(records.filter(record => record.outcome !== "held").map(record => record.outcome).sort(), "each settlement matches its admission's own result")
    .toEqual(["settled", queuedOutcome].sort());
  const elapsed = (outcome: "held" | "settled") => records.filter(record => (record.outcome === "held") === (outcome === "held")).map(record => record.elapsedMs as number);
  expect(records.every(record => Number.isInteger(record.elapsedMs) && (record.elapsedMs as number) >= 0), "elapsed time is whole milliseconds").toBe(true);
  expect(Math.max(...elapsed("settled")), "a settlement comes after its hold was reported").toBeGreaterThanOrEqual(Math.max(...elapsed("held")));
  await finish();
  expect(records.filter(record => record.outcome === "held"), "no admission is reported twice").toHaveLength(2);
  expect(records.every(record => Object.keys(record).sort().join() === "elapsedMs,outcome,sessionId,step"), "records carry only the phase, outcome, session and elapsed time").toBe(true);
  expect(JSON.stringify(records).includes("secret"), "no prompt content is logged").toBe(false);
});

it("logs a Tron-side admission await by name, then its settlement once", async () => {
  const { a, worker, steer, admission, finish } = await parkedWorker();
  const records: Array<Record<string, unknown>> = [];
  const dependencies = (worker as unknown as { dependencies: { admissionDiagnostic?: unknown } }).dependencies;
  const original = dependencies.admissionDiagnostic;
  onTestFinished(() => { dependencies.admissionDiagnostic = original; });
  const waiting = admission.beforeRunAdmission;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  let entered = false;
  admission.beforeRunAdmission = async sessionId => { if (sessionId === a.sessionId) { entered = true; await gate; } await waiting(sessionId); };
  const clock = admissionClock();
  dependencies.admissionDiagnostic = { slowMs: clock.slowMs, report: (record: Record<string, unknown>) => { if (record.sessionId === a.sessionId) records.push(record); } };
  const pending = steer("gated steer");
  pending.catch(() => {});
  await waitFor(() => entered || undefined, "the admission waits in the Tron await");
  clock.fire();
  expect(records[0], "a Tron await is named").toMatchObject({ outcome: "held", step: "before-admission" });
  admission.beforeRunAdmission = waiting;
  release();
  await waitFor(() => records.some(record => record.outcome === "settled") || undefined, "its settlement is reported");
  await finish();
  expect(records.map(record => record.outcome), "held once, then settled once").toEqual(["held", "settled"]);
});

it("keeps a failed admission's own error, logs it as failed, and is unaffected by a reporter that throws", async () => {
  const { a, worker, admission, finish } = await parkedWorker();
  const dependencies = (worker as unknown as { dependencies: { admissionDiagnostic?: unknown } }).dependencies;
  const original = dependencies.admissionDiagnostic;
  onTestFinished(() => { dependencies.admissionDiagnostic = original; });
  const waiting = admission.beforeRunAdmission;
  onTestFinished(() => { admission.beforeRunAdmission = waiting; });
  const clock = admissionClock();
  let entered = false;
  const gated = (outcome: "refuse" | "pass") => {
    entered = false;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    admission.beforeRunAdmission = async sessionId => {
      if (sessionId === a.sessionId) { entered = true; await gate; if (outcome === "refuse") throw new GatewayError("conflict", "Admission refused after the wait"); }
      await waiting(sessionId);
    };
    return open;
  };
  const records: Array<Record<string, unknown>> = [];
  dependencies.admissionDiagnostic = { slowMs: clock.slowMs, report: (record: Record<string, unknown>) => { if (record.sessionId === a.sessionId) records.push(record); } };
  let open = gated("refuse");
  const refused = worker.prompt("first", [], "steer");
  await waitFor(() => entered || undefined, "the admission waits in the Tron await");
  clock.fire();
  open();
  await expect(refused, "the admission's own error reaches its caller").rejects.toThrow("Admission refused after the wait");
  expect(records.map(record => record.outcome), "held, then failed").toEqual(["held", "failed"]);
  let reported = 0;
  dependencies.admissionDiagnostic = { slowMs: clock.slowMs, report: () => { reported += 1; throw new Error("reporter down"); } };
  open = gated("refuse");
  const refusedAgain = worker.prompt("second", [], "steer");
  await waitFor(() => entered || undefined, "the admission waits in the Tron await");
  clock.fire();
  expect(reported, "the throwing reporter is called for the hold").toBe(1);
  open();
  await expect(refusedAgain, "a throwing reporter does not replace the admission's error").rejects.toThrow("Admission refused after the wait");
  expect(reported, "held and failed were both attempted").toBe(2);
  admission.beforeRunAdmission = waiting;
  dependencies.admissionDiagnostic = { slowMs: clock.slowMs, report: (record: Record<string, unknown>) => { if (record.sessionId === a.sessionId) records.push(record); } };
  const before = records.length;
  await expect(worker.prompt("normal", [], "steer"), "a normal admission succeeds").resolves.toMatchObject({ operationId: expect.any(String) });
  clock.fire();
  expect(records.length, "an admission that settles before its threshold clears its timer and logs nothing").toBe(before);
  await finish();
});
