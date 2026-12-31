import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../../../../test-support/wait-for.js";
import { disposeFixtures, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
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

describe("Stop and resume of a worker interrupted in an extension tool (#961)", () => {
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
