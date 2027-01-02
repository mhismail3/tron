import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { realpath, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt, fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { awaitsWithin, waitFor } from "../../../../test-support/wait-for.js";
import { STOPPED_CALL_RESULT } from "../../../kernel/host/interrupted-calls-module.js";
import { disposeFixtures, fixture, releaseHome, reportCall } from "../../../../test-support/home-task-fixture.js";
import { canonicalItems, HOME_STOPPED_WHILE_RUNNING, projectionItems } from "../../../modules/home/home-recent-window.js";
import { INTERRUPTED_CARRY } from "../../../modules/home/home-interrupted-attempts.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";

afterEach(disposeFixtures);

describe("Stop of a worker blocked in a tool that ignores cancellation (#961)", () => {
  for (const tool of ["write", "edit"] as const) for (const nested of [false, true]) it(`protects a changed target on cold resume after Stop interrupts ${nested ? "nested" : "direct"} ${tool}`, async () => {
    const f = await fixture(true);
    const file = join(f.cwd, "target");
    const extensions = join(f.cwd, ".pi", "extensions");
    const barrier = join(extensions, "hold.ts");
    await mkdir(extensions, { recursive: true });
    await writeFile(file, "old");
    await writeFile(barrier, `import { access, readFile, writeFile, mkdir } from "node:fs/promises";
      import { ${tool === "edit" ? "createEditToolDefinition" : "createWriteToolDefinition"} as make } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
      export default function(pi) {
        let stopped;
        pi.on("tool_call", (event, ctx) => {
          if (event.toolName === "${tool}") stopped = new Promise(resolve => ctx.signal.addEventListener("abort", resolve, { once: true }));
        });
        pi.registerTool(make(${JSON.stringify(f.cwd)}, { operations: {
          access, readFile, mkdir: dir => mkdir(dir, { recursive: true }),
          writeFile: async (path, content) => { await writeFile(path, content); if (path.endsWith("/target")) await stopped; }
        }}));
      }`);
    const call = (id: string, name: string, args: Record<string, unknown>) => fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
    const change = tool === "write" ? { content: "new" } : { edits: [{ oldText: "old", newText: "new" }] };
    const mutate = (id: string, path: string, script: boolean) => script
      ? call(id, "codemode", { code: `await tools.write({path:"other",content:"x".repeat(9000)}); return await tools.${tool}(${JSON.stringify({ path, ...change })})` })
      : call(id, tool, { path, ...change });
    f.faux.setResponses([mutate("first", "./target", nested)]);
    const home = homeOwnerOf(f.registry);
    const run = await home.dispatchTask(f.home.sessionId, { taskId: "files", intent: "Finite work", target: f.cwd });
    await waitFor(async () => await readFile(file, "utf8") === "new", "file mutation before acknowledgment");
    await home.stopTask({ taskId: run.taskId, operationId: run.operationId });
    expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "interrupted" });
    await rm(barrier);
    await writeFile(file, "old + intervening");
    const owner = homeOwnerOf(await f.restart());
    let ref: string | undefined;
    let afterRetry = "";
    let prompt = "";
    let stoppedResult = "";
    const delivered: string[] = [];
    await writeFile(join(f.cwd, "unrelated"), "unrelated");
    const errors: string[] = [];
    const observe = (next: () => ReturnType<typeof call> | Promise<ReturnType<typeof call>>) => async (ctx: Context) => {
      const last = ctx.messages.findLast(message => message.role === "toolResult");
      if (last?.isError) { errors.push(last.toolCallId); delivered.push(JSON.stringify(last.content)); }
      ref ??= /Interrupted file ([\w.-]+)/u.exec(JSON.stringify(last?.content))?.[1];
      return next();
    };
    const reconcile = (id: string) => call(id, "checkin", { step: "Verify", done: "Checked target", next: "Finish", reconcile: ref });
    f.faux.setResponses([
      (ctx: Context) => {
        prompt = getCurrentSystemPrompt(ctx.messages) ?? "";
        stoppedResult = JSON.stringify(ctx.messages.find(message => message.role === "toolResult" && message.toolCallId === "first")?.content ?? null);
        return mutate("repeat", file, false);
      },
      observe(() => mutate("nested-repeat", file, true)),
      observe(async () => {
        afterRetry = await readFile(file, "utf8");
        return fauxAssistantMessage([reportCall("early")], { stopReason: "toolUse" });
      }),
      observe(() => call("inspect", "read", { path: "target" })),
      observe(async () => {
        await writeFile(file, "old + replacement");
        return reconcile("stale");
      }),
      observe(() => call("fresh", "read", { path: file })),
      observe(() => reconcile("checked")),
      observe(() => call("unrelated", "read", { path: "unrelated" })),
      observe(() => fauxAssistantMessage([reportCall()], { stopReason: "toolUse" })),
    ]);
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: run.taskId }) as { taskId: string; sessionId: string };
    expect(resumed.sessionId).toBe(run.sessionId);
    await waitFor(async () => (await owner.taskStatus(resumed.taskId)).lifecycle === "terminal", "reconciled worker");
    expect(afterRetry).toBe("old + intervening");
    expect(stoppedResult, "the next turn is told the stopped call may have partly run").toContain(STOPPED_CALL_RESULT);
    const target = await realpath(file);
    expect(prompt, "the resumed worker is told which file to read").toContain(`read ${JSON.stringify(target)} (no limit; follow offsets)`);
    expect(delivered.slice(0, 3).every(text => text.includes(JSON.stringify(JSON.stringify(target)).slice(1, -1))), "every refusal names the target").toBe(true);
    expect(errors).toEqual(["repeat", "nested-repeat", "call-early", "stale"]);
    expect((await owner.taskStatus(resumed.taskId)).terminalEvidence).toMatchObject({ outcome: "final" });
  });
});

for (const mode of ["effect", "effect then reload", "partial batch", "success then stop", "before-dispatch", "ordinary failure", "clean"] as const) it(`tells Home's next activation what its stopped activation left unknown (${mode})`, async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  let home = await f.registry.acquire(f.home.sessionId);
  const effects = join(f.cwd, "effects");
  const other = join(f.cwd, "other");
  const hold = join(f.cwd, "hold");
  await writeFile(effects, "");
  await writeFile(other, "");
  execFileSync("mkfifo", [hold]);
  onTestFinished(() => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {}));
  const stopped = (text: string) => (_context: Context, options?: { signal?: AbortSignal }) => new Promise<ReturnType<typeof fauxAssistantMessage>>(resolve => {
    if (options?.signal?.aborted) resolve(fauxAssistantMessage(text));
    options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage(text)), { once: true });
  });
  f.faux.setResponses(mode === "before-dispatch" ? [stopped("never")]
    : mode === "clean" ? [fauxAssistantMessage([fauxToolCall("bash", { command: `printf a >> ${effects}` }, { id: "ok" })], { stopReason: "toolUse" }), fauxAssistantMessage("Sent.")]
    : mode === "success then stop" ? [fauxAssistantMessage([fauxToolCall("bash", { command: `printf a >> ${effects}` }, { id: "ok" })], { stopReason: "toolUse" }), stopped("after")]
    : mode === "ordinary failure" ? [fauxAssistantMessage([fauxToolCall("bash", { command: `printf a >> ${effects}; exit 3` }, { id: "failed" })], { stopReason: "toolUse" }), fauxAssistantMessage("Tried.")]
    : mode === "partial batch" ? [fauxAssistantMessage([fauxToolCall("bash", { command: `printf b >> ${other}` }, { id: "quick" }),
      fauxToolCall("bash", { command: `exec 3<>${hold}; printf a >> ${effects}; read -r -u 3 line` }, { id: "cut" })], { stopReason: "toolUse" }), stopped("after")]
    : [fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${hold}; printf a >> ${effects}; read -r -u 3 line` }, { id: "cut" })], { stopReason: "toolUse" }), stopped("after")]);
  await home.prompt("Send the invoice");
  if (mode.startsWith("effect") || mode === "partial batch") await waitFor(async () => (await readFile(effects, "utf8")) === "a" || undefined, "the command took effect");
  if (mode === "partial batch") await waitFor(() => home.toolExecutions.get("quick")?.status === "completed" || undefined, "the quick call returned");
  if (mode === "before-dispatch") await waitFor(() => f.faux.state.callCount >= 1 || undefined, "the reply is streaming");
  if (mode === "success then stop") await waitFor(async () => (await readFile(effects, "utf8")) === "a" && f.faux.state.callCount >= 2 || undefined, "the follow-up is streaming");
  if (mode !== "clean" && mode !== "ordinary failure") await home.abort("user");
  await waitFor(() => home.snapshot().operation === undefined || undefined, "the first activation ended");
  if (mode === "effect then reload") { f.registry = await f.restart(); home = await f.registry.acquire(f.home.sessionId); }
  if (mode === "effect") await expect(home.compact(), "Home never compacts, so the lines come from its canonical entries").rejects.toThrow("manual compaction is unavailable");
  let next = "";
  f.faux.setResponses([(context: Context) => { next = JSON.stringify(context.messages); return fauxAssistantMessage([fauxToolCall("bash", { command: `printf u >> ${other}` }, { id: "unrelated" })], { stopReason: "toolUse" }); },
    fauxAssistantMessage("Ok.")]);
  await home.prompt("Is it done? Then do something else.");
  await waitFor(() => next !== "" && home.snapshot().operation === undefined || undefined, "the next activation ended");
  const ran = next.split("A bash call of yours ended in error while your activation was being stopped, so it may have taken effect.").length - 1;
  const reply = next.includes("A reply of yours was stopped before it finished; no tool call had run since the message before it.") ? "none ran"
    : next.includes("A reply of yours was stopped after every tool call since the message before it had returned; that reply made no further call.") ? "after calls" : false;
  expect({ ran, reply, effects: await readFile(effects, "utf8"), other: await readFile(other, "utf8") }).toEqual({
    effect: { ran: 1, reply: false, effects: "a", other: "u" },
    "effect then reload": { ran: 1, reply: false, effects: "a", other: "u" },
    "partial batch": { ran: 1, reply: false, effects: "a", other: "bu" },
    "success then stop": { ran: 0, reply: "after calls", effects: "a", other: "u" },
    "before-dispatch": { ran: 0, reply: "none ran", effects: "", other: "u" },
    "ordinary failure": { ran: 0, reply: false, effects: "a", other: "u" },
    clean: { ran: 0, reply: false, effects: "a", other: "u" },
  }[mode]);
  expect(next, "no raw call arguments").not.toContain("printf a");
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
  await write(holdB);
  expect(await awaitsWithin(b.completion, "unrelated task settles while A is held")).toMatchObject({ terminalEvidence: { outcome: "final" } });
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

it("carries a call stopped while running into the successor chapter's record on a real rollover", async () => {
  const f = await fixture();
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  const effects = join(f.cwd, "effects");
  const hold = join(f.cwd, "hold");
  await writeFile(effects, "");
  execFileSync("mkfifo", [hold]);
  onTestFinished(() => open(hold, constants.O_WRONLY | constants.O_NONBLOCK).then(async handle => { await handle.write("\n"); await handle.close(); }, () => {}));
  f.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: `exec 3<>${hold}; printf a >> ${effects}; read -r -u 3 line` }, { id: "cut" })], { stopReason: "toolUse" }),
    (_context: Context, options?: { signal?: AbortSignal }) => new Promise(resolve => options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("after")), { once: true }))]);
  await home.prompt("Send the invoice");
  await waitFor(async () => (await readFile(effects, "utf8")) === "a" || undefined, "the command took effect");
  await home.abort("user");
  await waitFor(() => home.snapshot().operation === undefined || undefined, "the activation ended");
  const owner = homeOwnerOf(f.registry);
  (owner as unknown as { options: { sessions: { chapterMetrics?: unknown } } }).options.sessions.chapterMetrics = async () => ({ bytes: 0, entries: 50_001, quiescent: true });
  await owner.chapterQuiescent(home.id);
  const successor = (await owner.chapterList()).chapters.at(-1)!;
  expect(successor.state).toBe("reserved");
  const slot = await owner.materializer.materialize(successor.sessionId);
  const record = slot.canonicalSessionEntries().find(entry => entry.type === "custom" && entry.customType === INTERRUPTED_CARRY);
  expect(record?.type === "custom" ? record.data : undefined, "the successor's record carries the stopped call").toMatchObject({ v: 1, chapter: successor.sessionId, gaps: [],
    out: [{ s: home.id, o: 1, i: 0, tool: "bash", w: 0 }] });
});

it("scopes a stopped reply's line to the calls since the message before it, in both window readers", () => {
  const NONE = "A reply of yours was stopped before it finished; no tool call had run since the message before it.";
  const AFTER = "A reply of yours was stopped after every tool call since the message before it had returned; that reply made no further call.";
  const messages: Array<[string, Record<string, unknown>]> = [
    ["s0", { role: "assistant", stopReason: "aborted", content: [] }],
    ["u1", { role: "user", content: "one" }],
    ["r1", { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] }],
    ["u2", { role: "user", content: "two" }],
    ["s2", { role: "assistant", stopReason: "aborted", content: [] }],
    ["r3", { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] }],
    ["w3", { role: "custom", customType: "tron.home-trigger.v1", content: "wake" }],
    ["s3a", { role: "assistant", stopReason: "aborted", content: [] }],
    ["r3b", { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] }],
    ["i3", { role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }] }],
    ["s3", { role: "assistant", stopReason: "aborted", content: [] }],
    ["r4", { role: "toolResult", toolName: "bash", isError: true, content: [], details: { [HOME_STOPPED_WHILE_RUNNING]: true } }],
    ["u5", { role: "user", content: "five" }],
    ["r5", { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] }],
    ["s5", { role: "assistant", stopReason: "aborted", content: [] }],
  ];
  const expected = [["maintainer", "one"], ["maintainer", "two"], ["event", NONE], ["event", "wake"], ["event", NONE], ["event", AFTER],
    ["event", "A bash call of yours ended in error while your activation was being stopped, so it may have taken effect."], ["maintainer", "five"], ["event", AFTER]];
  const canonical = canonicalItems(messages.map(([id, message]) => message.role === "custom"
    ? { id, parentId: null, timestamp: "2027-01-01T00:00:00.000Z", type: "custom_message", raw: { customType: message.customType, content: message.content }, line: "" }
    : { id, parentId: null, timestamp: "2027-01-01T00:00:00.000Z", type: "message", raw: { message }, line: "" }) as never);
  const projection = projectionItems({ entries: messages.map(([id, message]) => ({ sourceEntry: { id }, messages: [message] })) } as never, messages.length);
  expect(canonical.map(item => [item.speaker, item.text]), "canonical").toEqual(expected);
  expect(projection.map(item => [item.speaker, item.text]), "projection").toEqual(expected);
});

it("names a stopped reply by the calls since the message before it, and only a marked error result as possibly done", () => {
  const entry = (id: string, message: Record<string, unknown>) => ({ id, parentId: null, timestamp: "2027-01-01T00:00:00.000Z", type: "message", raw: { message }, line: "" });
  const items = canonicalItems([
    entry("u1", { role: "user", content: "first" }),
    entry("s1", { role: "assistant", stopReason: "aborted", content: [] }),
    entry("u2", { role: "user", content: "second" }),
    entry("r2", { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] }),
    entry("s2", { role: "assistant", stopReason: "aborted", content: [] }),
    entry("u3", { role: "user", content: "third" }),
    entry("a", { role: "assistant", stopReason: "aborted", content: [{ type: "toolCall", id: "c", name: "bash", arguments: {} }] }),
    entry("b", { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "Command aborted" }], details: { [HOME_STOPPED_WHILE_RUNNING]: true } }),
    entry("c", { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "exit 3" }] }),
    entry("d", { role: "toolResult", toolName: "Bad\nName", isError: true, content: [], details: { [HOME_STOPPED_WHILE_RUNNING]: true } }),
    entry("s3", { role: "assistant", stopReason: "aborted", content: [] }),
  ] as never);
  expect(items.map(item => [item.speaker, item.text])).toEqual([
    ["maintainer", "first"],
    ["event", "A reply of yours was stopped before it finished; no tool call had run since the message before it."],
    ["maintainer", "second"],
    ["event", "A reply of yours was stopped after every tool call since the message before it had returned; that reply made no further call."],
    ["maintainer", "third"],
    ["event", "A reply of yours was stopped before any of its tool calls ran."],
    ["event", "A bash call of yours ended in error while your activation was being stopped, so it may have taken effect."],
    ["event", "A tool call of yours ended in error while your activation was being stopped, so it may have taken effect."],
  ]);
});
