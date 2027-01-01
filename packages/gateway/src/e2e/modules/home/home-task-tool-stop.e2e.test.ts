import { realpath, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt, fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../../../../test-support/wait-for.js";
import { STOPPED_CALL_RESULT } from "../../../kernel/host/interrupted-calls-module.js";
import { disposeFixtures, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { taskCommandScopeOf } from "../../../kernel/run/task-command-scope.js";

afterEach(disposeFixtures);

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
      await writeFile(join(f.cwd, "released"), "");
    }
    const entries = (await f.registry.acquire(run.sessionId)).canonicalSessionEntries();
    expect(JSON.stringify(entries.filter(entry => entry.type === "custom"))).not.toContain("DO_NOT_ECHO");
    const owner = homeOwnerOf(await f.restart());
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
