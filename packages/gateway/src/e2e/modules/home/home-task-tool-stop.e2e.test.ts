import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../../../../test-support/wait-for.js";
import { disposeFixtures, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { taskCommandScopeOf } from "../../../kernel/run/task-command-scope.js";
import { droppingAnyTurnFrame } from "../../../../test-support/turn-frame.js";

const REPORT = "test-results/home-task-tool-stop.json";
const evidence: Array<Record<string, unknown>> = [];
afterEach(disposeFixtures);
afterAll(async () => {
  await mkdir("test-results", { recursive: true });
  await writeFile(REPORT, `${JSON.stringify({ suite: "home-task-tool-stop", evidence }, null, 2)}\n`);
});

const lastUser = (context: Context) => {
  const content = droppingAnyTurnFrame(context.messages).findLast(message => message.role === "user")?.content;
  return typeof content === "string" ? content : (content ?? []).map(part => part.type === "text" ? part.text : "").join("");
};

describe("Stop of a worker blocked in a tool that ignores cancellation (#961)", () => {
  for (const source of ["read", "append", "nested append", "timeout", "nested timeout"]) it(`reconciles an interrupted shell ${source} across cold resume`, async () => {
    const readOnly = source === "read";
    const f = await fixture(true);
    const file = join(f.cwd, "count");
    await writeFile(file, "");
    const command = `secret=DO_NOT_ECHO; ${readOnly ? "wc -c < count" : "printf x >> count"}; test -f released || exec tail -f /dev/null`;
    const timer = source.endsWith("timeout");
    const args = (id: string, script: string) => id === "first" && timer ? { command: script, timeout: 1 } : { command: script };
    const shell = (id: string, script = command) => fauxAssistantMessage([fauxToolCall("bash", args(id, script), { id })], { stopReason: "toolUse" });
    const claim = () => fauxAssistantMessage([reportCall("done")], { stopReason: "toolUse" });
    const nested = (id: string) => fauxAssistantMessage([fauxToolCall("codemode", {
      code: `await tools.bash({command:"exit 7"}); return await tools.bash(${JSON.stringify(args(id, command))})`,
    }, { id })], { stopReason: "toolUse" });
    const first = source.startsWith("nested") ? nested("first") : shell("first");
    f.faux.setResponses(timer ? [
      first, async () => { await writeFile(join(f.cwd, "released"), ""); return shell("live"); },
      nested("live-nested"), claim(), fauxAssistantMessage([fauxToolCall("report", {
        resultId: "open", outcome: "progress", text: "Inspect before retry", evidence: [], findings: [],
      })], { stopReason: "toolUse" }),
    ] : [first]);
    const home = homeOwnerOf(f.registry);
    const run = await home.dispatchTask(f.home.sessionId, { taskId: "shell", intent: "Finite work", target: f.cwd });
    if (timer) expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "progress" });
    else {
      await waitFor(async () => readOnly ? !!await readFile(taskCommandScopeOf(run.sessionId)!.groups, "utf8").catch(() => "")
        : await readFile(file, "utf8") === "x", "shell started");
      await home.stopTask({ taskId: run.taskId, operationId: run.operationId });
      expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "interrupted" });
    }
    const entries = (await f.registry.acquire(run.sessionId)).canonicalSessionEntries();
    expect(JSON.stringify(entries.filter(entry => entry.type === "custom"))).not.toContain("DO_NOT_ECHO");
    const owner = homeOwnerOf(await f.restart());
    if (!timer) await writeFile(join(f.cwd, "released"), "");
    const seen: string[] = [];
    const last = (context: Context) => {
      const reply = context.messages.findLast(message => message.role === "toolResult");
      const text = JSON.stringify(reply?.content);
      seen.push(text);
      return text;
    };
    let action = "";
    const reconcile = (id: string) => fauxAssistantMessage([fauxToolCall("checkin", {
      step: "Inspect", done: readOnly ? "Empty; original only read" : "Single byte present", next: "Finish", reconcile: action,
    }, { id })], { stopReason: "toolUse" });
    f.faux.setResponses([
      shell("blind"),
      (ctx: Context) => { last(ctx); return nested("blind-nested"); },
      (ctx: Context) => { last(ctx); return claim(); },
      (ctx: Context) => { action = /Interrupted shell ([\w.-]+)/u.exec(last(ctx))?.[1] ?? ""; return reconcile("early"); },
      (ctx: Context) => { last(ctx); return shell("inspect", "wc -c < count"); },
      (ctx: Context) => { last(ctx); return reconcile("checked"); },
      (ctx: Context) => { last(ctx); return readOnly ? shell("retry") : claim(); },
      (ctx: Context) => { last(ctx); return claim(); },
    ]);
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: run.taskId }) as { taskId: string; sessionId: string };
    expect(resumed.sessionId).toBe(run.sessionId);
    await waitFor(async () => (await owner.taskStatus(resumed.taskId)).lifecycle === "terminal", "resumed worker settled");
    expect(await readFile(file, "utf8")).toBe(readOnly ? "" : "x");
    for (const index of [0, 1, 2]) expect(seen[index]).toContain("Interrupted shell");
    expect(seen[3]).toContain("inspection");
    expect(seen.join("")).not.toContain("DO_NOT_ECHO");
    expect(seen[5]).toContain("Check-in saved");
    if (readOnly) expect(seen[6]).toContain("0");
    expect((await owner.taskStatus(resumed.taskId)).terminalEvidence).toMatchObject({ outcome: "final" });
  });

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
    const errors: string[] = [];
    const observe = (next: () => ReturnType<typeof call> | Promise<ReturnType<typeof call>>) => async (ctx: Context) => {
      const last = ctx.messages.findLast(message => message.role === "toolResult");
      if (last?.isError) errors.push(last.toolCallId);
      ref ??= /Interrupted file ([\w.-]+)/u.exec(JSON.stringify(last?.content))?.[1];
      return next();
    };
    const reconcile = (id: string) => call(id, "checkin", { step: "Verify", done: "Checked target", next: "Finish", reconcile: ref });
    f.faux.setResponses([
      mutate("repeat", file, false),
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
      observe(() => fauxAssistantMessage([reportCall()], { stopReason: "toolUse" })),
    ]);
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: run.taskId }) as { taskId: string; sessionId: string };
    expect(resumed.sessionId).toBe(run.sessionId);
    await waitFor(async () => (await owner.taskStatus(resumed.taskId)).lifecycle === "terminal", "reconciled worker");
    expect(afterRetry).toBe("old + intervening");
    expect(errors).toEqual(["repeat", "nested-repeat", "call-early", "stale"]);
    expect((await owner.taskStatus(resumed.taskId)).terminalEvidence).toMatchObject({ outcome: "final" });
  });

  for (const mode of ["abandoned", "late", "acknowledged", "failed", "thrown"]) it(`resumes in place after Stop: ${mode} extension call`, async () => {
    const f = await fixture(true);
    const extensionDir = join(f.cwd, ".pi", "extensions");
    const count = join(f.cwd, "count");
    await mkdir(extensionDir, { recursive: true });
    await writeFile(count, "");
    await writeFile(join(extensionDir, "hang.ts"), `import { appendFile } from "node:fs/promises";
      export default function (pi) {
        pi.registerTool({ name: "hang", label: "Hang", description: "Append once", annotations: { readOnlyHint: true },
          parameters: { type: "object", properties: { key: { type: "string" } } },
          async execute(_id, _params, signal) {
            await appendFile(${JSON.stringify(count)}, "x");
            if ("${mode}" === "abandoned") return new Promise(() => {});
            if ("${mode}" === "late" && !signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
            if ("${mode}" === "thrown") throw new Error("Lookup failed");
            const failed = "${mode}" === "failed";
            return { isError: failed, content: [{ type: "text", text: failed ? "Lookup failed" : "Appended" }] };
          } });
      }`);
    const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    const send = (nested: boolean) => nested ? call("codemode", { code: 'return await tools.hang({key:"private-fixture"})' })
      : call("hang", { key: "private-fixture" });
    const acknowledged = mode === "acknowledged" || mode === "failed";
    let received = false;
    const premature = fauxAssistantMessage([reportCall("premature")], { stopReason: "toolUse" });
    f.faux.setResponses([send(mode === "late"), ...(mode === "thrown" ? [send(true), premature] : []), (ctx: Context, options) => {
      received = ctx.messages.some(m => m.role === "toolResult" && m.toolName === "hang" && m.isError === (mode !== "acknowledged"));
      return new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
    }]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "hung", intent: "Finite work", target: f.cwd });
    const worker = await f.registry.acquire(run.sessionId!);
    await waitFor(async () => worker.snapshot().phase === "running" && await readFile(count, "utf8") === "x"
      && (mode === "abandoned" || mode === "late" || received), "the worker performed the effect");
    if (mode === "thrown") {
      expect(worker.canonicalSessionEntries().flatMap(e => e.type === "message" && e.message.role === "toolResult"
        && e.message.isError ? [e.message.toolName] : [])).toEqual(["hang", "codemode", "report"]);
    }
    const started = Date.now();
    expect(await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "stop", taskId: "hung" })).toMatchObject({ accepted: true, taskId: "hung" });
    const stopMs = Date.now() - started;
    expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "interrupted", reason: "task-stop" });
    if (mode === "abandoned") {
      const abandoned = worker.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "hang");
      expect(JSON.stringify(abandoned)).toMatch(/Tool hang did not stop within 2000 ms of cancellation/u);
      expect(stopMs).toBeLessThan(10_000);
    }
    expect(JSON.stringify(worker.canonicalSessionEntries().filter(e => e.type === "custom"))).not.toContain("private-fixture");
    const owner = homeOwnerOf(await f.restart());
    const final = () => fauxAssistantMessage([reportCall("after-hang", "Continued after the stuck tool")], { stopReason: "toolUse" });
    let resumedText = "", ref = "";
    const errors: string[] = [];
    const observe = (next: typeof final) => (ctx: Context) => {
      const last = ctx.messages.findLast(m => m.role === "toolResult");
      if (last?.isError) errors.push(last.toolName);
      ref ||= /Unknown effect ([\w.-]+)/u.exec(JSON.stringify(last?.content))?.[1] ?? "";
      return next();
    };
    f.faux.setResponses([
      (ctx: Context) => { resumedText = lastUser(ctx); return final(); },
      observe(() => send(mode !== "late")),
      observe(() => call("read", { path: "count" })),
      observe(() => call("checkin", { step: "Check", done: "Read a file", next: "Finish", reconcile: ref })),
      observe(() => call("report", { resultId: "blocked", outcome: "progress", text: "Unknown effect", findings: ["Verify independently"], evidence: ["No reply"] })),
    ]);
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: "hung", text: "Skip the stuck tool" }) as { taskId: string; sessionId: string };
    expect(resumed).toMatchObject({ taskId: "hung.resume-1", sessionId: run.sessionId });
    await waitFor(async () => (await owner.taskStatus("hung.resume-1")).lifecycle === "terminal", "the resumed task settling");
    const result = await owner.taskResult(resumed.taskId);
    expect(resumedText).toMatch(/Skip the stuck tool/u);
    expect(await readFile(count, "utf8")).toBe("x");
    if (acknowledged) expect(result.terminalEvidence).toMatchObject({ outcome: "final" });
    else {
      expect(ref).toBeTruthy();
      expect(errors).toEqual(["report", mode === "late" ? "hang" : "codemode", "checkin"]);
      expect(result).toMatchObject({ terminalEvidence: { outcome: "progress" }, reportRef: { resultId: "blocked" } });
    }
    if (mode === "abandoned") evidence.push({ case: "stop-abandons-tool-ignoring-cancellation", stopMs, resumed: resumed.taskId, sessionId: resumed.sessionId });
  });
});
