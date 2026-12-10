import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatch, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { HELD_WORKFLOW_SCRIPT, STEERED_WORKFLOW_SCRIPT } from "../../../../test-support/home-task-subagent-child.js";
import { HOME_TASK_PRODUCER_REFUSAL_REASON } from "../../../kernel/delegation/task-worker-extension.js";
import { HOME_TASK_SUBAGENT_STOP_JOIN_MS } from "../../../kernel/delegation/task-subagents.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { closeSubagentFixtures, bound, childModel, captureTimer, captureDeadline, launchResults, asyncState, holdingWorkflowLaunch, workflowChildRunId, holdingAsyncLaunch, waitBetweenTurns, toolResultText, launchedAsyncDir, type FauxContext } from "../../../../test-support/home-task-subagents-support.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { droppingAnyTurnFrame } from "../../../../test-support/turn-frame.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { admitToolDisplayProjection } from "../../../display/display-contract.js";
import { projectTranscriptPage } from "../../../kernel/projection/projection.js";
import { BlobStore } from "../../../sessions/blob-store.js";

afterEach(closeSubagentFixtures);

describe("subagent notices on the phone", () => {
  it("keeps a notice's typed event when its details exceed the projection's JSON budget", () => {
    const manager = SessionManager.inMemory("/workspace");
    manager.appendCustomMessageEntry("subagent_control_notice", "scout needs attention", true,
      { event: { type: "needs_attention", runId: "run-1", agent: "scout" }, noticeText: "x".repeat(100_000) });
    const notice = projectTranscriptPage(admitToolDisplayProjection, manager, new BlobStore()).items.find(item => item.kind === "customMessage");
    expect((notice as { details?: { inbound?: unknown } } | undefined)?.details?.inbound, "the typed event survives a truncated details projection")
      .toEqual({ kind: "subagent", notice: "needs-attention", runId: "run-1", agent: "scout" });
  });
});

describe("Home task subagents: waiting, wakes and run controls", () => {
  it("settles without a completion notice the bound never records, counts it, and keeps the outcome", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    let stopJoin: ReturnType<typeof captureTimer> | undefined;
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      async () => {
        await waitFor(() => child.heldRequests() === 1, "async child live", bound);
        child.releaseHeld();
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => !slot.catalogHasActiveSubagents, "async run ended before the report", bound);
        const canonical = slot.canonicalSessionEntries.bind(slot);
        vi.spyOn(slot, "canonicalSessionEntries").mockImplementation(() =>
          canonical().filter(entry => !(entry.type === "custom_message" && entry.customType === "subagent-notify")));
        stopJoin = captureTimer(HOME_TASK_SUBAGENT_STOP_JOIN_MS);
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    await waitFor(() => stopJoin?.armed() === true, "notice join bounded", bound);
    stopJoin!.expire();
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(f.signals).toContainEqual(expect.objectContaining({ event: "home.task.subagents", started: 1, stoppedAtEnd: 0, noticesUndelivered: 1 }));
    expect(await homeOwnerOf(f.registry).taskStatus(run.taskId)).toMatchObject({ subagents: { started: 1, stoppedAtEnd: 0 } });
  }, 60_000);

  it("lists a live subagent run in task status until settlement, then lists none, though the worker read its status (#2867)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    const seen: { live?: any; ended?: any; runId?: string } = {};
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      async (context: FauxContext) => {
        await waitFor(() => child.heldRequests() === 1, "async child live", bound);
        seen.runId = basename(launchedAsyncDir(context, "async-launch"));
        seen.live = await homeOwnerOf(f.registry).taskStatus("task-one");
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "status", id: seen.runId }, { id: "run-status" })], { stopReason: "toolUse" });
      },
      async () => {
        child.releaseHeld();
        seen.ended = await waitFor(async () => {
          const status = await homeOwnerOf(f.registry).taskStatus("task-one") as any;
          return status.subagentRuns.total === 0 && status;
        }, "task status lists the ended run as live", bound);
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    const result = await run.completion;
    expect(seen.live).toMatchObject({ subagentRuns: { total: 1, runs: [
      { runId: seen.runId, agent: "task-child", state: "running", startedAt: expect.any(String) },
    ] } });
    expect(seen.ended).toMatchObject({ subagentRuns: { total: 0, runs: [] } });
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
  }, 60_000);
  it("waits between turns for a live async run, and the run's completion starts the task's next turn", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      fauxAssistantMessage("Launched the background check; waiting for it."),
      async () => fauxAssistantMessage([reportCall("report-after-wake")], { stopReason: "toolUse" }),
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1, "async child live", bound);
    await waitBetweenTurns(slot);
    child.releaseHeld();
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    const [launch] = (await launchResults(f.registry, run.sessionId)).filter(item => item.toolCallId === "async-launch");
    expect(await asyncState(launch!.details!.asyncDir as string)).toBe("complete");
    expect(child.abortedRequests()).toBe(0);
    expect(await homeOwnerOf(f.registry).taskStatus(run.taskId)).toMatchObject({ subagents: { started: 1, stoppedAtEnd: 0 } });
  }, 60_000);

  it("lets a subagent wake into a worker parked on a decision run its tool batches until it reports (#2864)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    let afterWake = 0;
    const posted = (context: FauxContext) => /(dc-[0-9a-f]{8}-[0-9a-f-]{27})/u.exec(JSON.stringify(context.messages.filter(message => message.role === "toolResult" && message.toolName === "decision")))?.[1];
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      fauxAssistantMessage([fauxToolCall("decision", { action: "post", key: "wake-while-parked", kind: "choice", audience: "maintainer", category: "scope", pattern: "one-off",
        title: "Which branch?", question: "Main or release?", context: "Both are green.", recommended: "main", why: "Default", blocks: { text: "The landing" },
        options: [{ id: "main", label: "Main", consequence: "Next train" }, { id: "release", label: "Release", consequence: "Today" }] })], { stopReason: "toolUse" }),
      (context: FauxContext) => fauxAssistantMessage([fauxToolCall("checkin", { step: "Waiting", done: "Asked", next: "Continue", waitFor: { decision: posted(context)! } })], { stopReason: "toolUse" }),
      () => { afterWake++; return fauxAssistantMessage([fauxToolCall("bash", { command: "echo woke" })], { stopReason: "toolUse" }); },
      () => { afterWake++; return fauxAssistantMessage([reportCall("report-after-wake")], { stopReason: "toolUse" }); },
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1 && slot.ownedTurns.waitingTask !== undefined && slot.ownedTurns.worker?.waiting?.decision !== undefined, "parked on its decision with a live child", bound);
    child.releaseHeld();
    await waitFor(() => afterWake === 2, "the wake turn runs its tool batch and continues to the report", bound);
    expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
  });

  it("continues the waiting task from Home's steering and the maintainer's message in one ordered lane (#929)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    const turns: string[] = [];
    const lastUser = (context: FauxContext) => {
      const content = droppingAnyTurnFrame(context.messages).findLast(message => message.role === "user")?.content;
      return typeof content === "string" ? content : (content ?? []).map((part: { type: string; text?: string }) => part.text ?? "").join("");
    };
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      fauxAssistantMessage("Launched the background check; waiting for it."),
      (context: FauxContext) => { turns.push(lastUser(context)); return fauxAssistantMessage("Noted Home's instruction."); },
      (context: FauxContext) => { turns.push(lastUser(context)); return fauxAssistantMessage("Noted the maintainer's message."); },
      async () => fauxAssistantMessage([reportCall("report-after-shared-lane")], { stopReason: "toolUse" }),
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1, "async child live", bound);
    await waitBetweenTurns(slot);
    await homeOwnerOf(f.registry).steerTask(f.home.sessionId, { taskId: run.taskId, operationId: run.operationId, text: "Home between turns" });
    await waitFor(() => turns.length === 1, "Home's steering starts the task's next turn", bound);
    await waitFor(() => (slot as unknown as { ownedTurns: { waitingTask?: { wakeOperationId?: string } } }).ownedTurns.waitingTask?.wakeOperationId === undefined
      && (slot as unknown as { ownedTurns: { waitingTask?: unknown } }).ownedTurns.waitingTask !== undefined, "task waits again", bound);
    await slot.prompt("Maintainer between turns");
    await waitFor(() => turns.length === 2, "the maintainer's message starts the task's next turn", bound);
    await waitBetweenTurns(slot);
    child.releaseHeld();
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(turns).toEqual(["[from: tron-home; kind: steer; authority: task]\nHome between turns", "Maintainer between turns"]);
  }, 60_000);

  it("stops the turn a provider wake starts when the task is stopped during that turn", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    let wakeTurnStarted = false;
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      fauxAssistantMessage("Launched the background check; waiting for it."),
      (_context, options) => {
        wakeTurnStarted = true;
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("wake turn stopped")), { once: true });
        });
      },
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1, "async child live", bound);
    await waitBetweenTurns(slot);
    child.releaseHeld();
    await waitFor(() => wakeTurnStarted, "the completion wake starts a turn", bound);
    await homeOwnerOf(f.registry).stopTask({ taskId: run.taskId, operationId: run.operationId });
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "interrupted", reason: "task-stop" });
    expect(await homeOwnerOf(f.registry).taskStatus(run.taskId)).toMatchObject({ subagents: { started: 1, stoppedAtEnd: 0 } });
  }, 60_000);

  it("steers and interrupts a long bash command inside a provider wake's turn, and seals its report over a queued steer (#1251)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    const pidFile = join(f.cwd, "wake-command.pid");
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const pid = async () => { try { return Number(await readFile(pidFile, "utf8")); } catch { return 0; } };
    let openReportTurn!: () => void;
    const reportTurnOpen = new Promise<void>(resolve => { openReportTurn = resolve; });
    const seen: string[] = [];
    let reportTurnStarted = false;
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      fauxAssistantMessage("Launched the background check; waiting for it."),
      () => fauxAssistantMessage([fauxToolCall("bash", { command: `echo $$ > ${pidFile}; exec sleep 600` }, { id: "wake-stuck" })], { stopReason: "toolUse" }),
      async (context: FauxContext, options?: { signal?: AbortSignal }) => {
        seen.push(...context.messages.filter(message => message.role === "user").map(message => typeof message.content === "string"
          ? message.content : (message.content as Array<{ text?: string }>).map(part => part.text ?? "").join("")));
        reportTurnStarted = true;
        await new Promise<void>((resolve, reject) => {
          void reportTurnOpen.then(resolve);
          options?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        });
        return fauxAssistantMessage([reportCall("wake-steered", "Steered and interrupted in the wake turn")], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1, "async child live", bound);
    await waitBetweenTurns(slot);
    child.releaseHeld();
    await waitFor(async () => { const value = await pid(); return value > 0 && alive(value); }, "the wake turn's command running", bound);
    const commandPid = await pid();

    const steered = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "steer", taskId: run.taskId, text: "STEER-DURING-WAKE" });
    expect(steered).toMatchObject({ accepted: true, taskId: run.taskId });
    const interrupted = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "interrupt", taskId: run.taskId });
    expect(interrupted).toMatchObject({ accepted: true, interrupted: ["bash"] });
    await waitFor(() => !alive(commandPid), "the wake turn's command to end", bound);
    await waitFor(() => reportTurnStarted, "the turn that reads the steer", bound);
    expect(seen.join("\n")).toMatch(/STEER-DURING-WAKE/u);
    await expect(homeOwnerOf(f.registry).steerTask(f.home.sessionId, { taskId: run.taskId, operationId: "stale-operation", text: "late" })).rejects.toThrow(/Stale or terminal task operation/u);
    await expect(homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "steer", taskId: run.taskId, operationId: "private-wrong-operation", text: "late" })).rejects.toThrow(/operationId guard/u);
    const refused = f.signals.filter(record => record.event === "home.task.control" && record.disposition === "refused");
    expect(refused).toEqual([
      expect.objectContaining({ action: "steer", reason: "stale-operation" }),
      expect.objectContaining({ action: "steer", reason: "operation-guard-mismatch" }),
    ]);
    expect(JSON.stringify(refused)).not.toContain(run.taskId);
    expect(JSON.stringify(refused)).not.toContain("private-wrong-operation");

    await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "steer", taskId: run.taskId, text: "STEER-AFTER-REPORT" });
    openReportTurn();
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    await expect(homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "stop", taskId: run.taskId })).rejects.toThrow(/stop does not apply/u);
    expect(f.signals).toContainEqual(expect.objectContaining({ event: "home.task.control", action: "stop", disposition: "refused", reason: "action-unavailable" }));
    const reportPath = join(process.cwd(), "test-results", "home-task-control-wake.json");
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify({ steer: steered, interrupt: interrupted, terminal: result.terminalEvidence,
      refusals: f.signals.filter(record => record.event === "home.task.control" && record.disposition === "refused") }, null, 2)}\n`);
  }, 60_000);

  it("expires the 24-hour deadline while a task waits between turns, and stops its live async run", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    const deadline = captureDeadline();
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch"),
      fauxAssistantMessage("Launched the background check; waiting for it."),
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1 && deadline.armed(), "async child live under the deadline", bound);
    await waitBetweenTurns(slot);
    deadline.expire();
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "limited", reason: "deadline" });
    const [launch] = (await launchResults(f.registry, run.sessionId)).filter(item => item.toolCallId === "async-launch");
    expect(await asyncState(launch!.details!.asyncDir as string)).toBe("stopped");
    await waitFor(() => child.abortedRequests() === 1, "stopped async child request closed", bound);
    expect(await homeOwnerOf(f.registry).taskStatus(run.taskId)).toMatchObject({ subagents: { started: 1, stoppedAtEnd: 1 } });
  }, 60_000);

  it("reminds once after a normal end with no live run, then settles without another turn", async () => {
    const f = await fixture(false, false, undefined, true);
    let reminders = 0;
    let unexpectedTurns = 0;
    f.faux.setResponses([
      fauxAssistantMessage("Finished without a report and without any run."),
      context => { reminders++; expect(JSON.stringify(context.messages)).toContain("Call report now"); return fauxAssistantMessage("Still no report"); },
      () => { unexpectedTurns++; return fauxAssistantMessage("a turn after settlement"); },
    ]);
    const run = await dispatch(f);
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "unknown", reason: "no-report" });
    expect(reminders).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(unexpectedTurns).toBe(0);
  }, 60_000);

  it("admits a resume of its own completed async run, and counts the resumed run as a launch", async () => {
    const f = await fixture(false, false, undefined, true);
    await childModel(f);
    const seen: { resume?: ReturnType<typeof toolResultText> } = {};
    let run!: Awaited<ReturnType<typeof dispatch>>;
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("subagent", { agent: "task-child", task: "CHILD-DONE first pass", async: true }, { id: "async-launch" })], { stopReason: "toolUse" }),
      async (context: FauxContext) => {
        const firstRun = basename(launchedAsyncDir(context, "async-launch"));
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => !slot.catalogHasActiveSubagents, "first run ended before the resume", bound);
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", id: firstRun, message: "CHILD-DONE second pass" }, { id: "resume" })], { stopReason: "toolUse" });
      },
      async (context: FauxContext) => {
        seen.resume = toolResultText(context, "resume");
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => !slot.catalogHasActiveSubagents, "resumed run ended before the report", bound);
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    run = await dispatch(f);
    const result = await run.completion;
    expect(seen.resume).toMatchObject({ isError: false });
    expect(seen.resume?.text).not.toBe(HOME_TASK_PRODUCER_REFUSAL_REASON);
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(await homeOwnerOf(f.registry).taskStatus(run.taskId)).toMatchObject({ subagents: { started: 2, stoppedAtEnd: 0 } });
  }, 60_000);

  it("settles a revived async run the worker read the status of: task status and its row read ended, the report is admitted, and a restart lists no live run (#2876)", async () => {
    const f = await fixture(false, false, undefined, true);
    await childModel(f);
    const seen: { revivedDir?: string; statusRead?: boolean } = {};
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("subagent", { agent: "task-child", task: "CHILD-DONE first pass", async: true }, { id: "async-launch" })], { stopReason: "toolUse" }),
      async (context: FauxContext) => {
        await waitFor(async () => await asyncState(launchedAsyncDir(context, "async-launch")) === "complete", "first run ended before the resume", bound);
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", id: basename(launchedAsyncDir(context, "async-launch")), message: "CHILD-DONE second pass" }, { id: "resume" })], { stopReason: "toolUse" });
      },
      (context: FauxContext) => {
        seen.revivedDir = launchedAsyncDir(context, "resume");
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "status", id: basename(seen.revivedDir) }, { id: "revived-status" })], { stopReason: "toolUse" });
      },
      async () => { seen.statusRead = true; await gate; return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }); },
    ]);
    const run = await dispatch(f);
    try {
      await waitFor(() => seen.statusRead, "the worker to read the revived run's status", bound);
      await waitFor(async () => await asyncState(seen.revivedDir!) === "complete", "the provider to finish the revived run", bound);
      const slot = await f.registry.acquire(run.sessionId);
      await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(run.taskId) as any).subagentRuns.total === 0,
        "task status to list no live run once the revived run ended", bound);
      await waitFor(() => slot.ownedTurns.extensionActivities.get("resume")?.lifecycle?.state === "completed",
        "the revived run's row to read completed", bound);
    } finally {
      release();
    }
    expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    const slot = await (await f.restart()).acquire(run.sessionId);
    expect(slot.catalogHasActiveSubagents).toBe(false);
    expect(await slot.ownedTurns.liveSubagentRuns()).toEqual([]);
  });

  it("releases a completion notice steered into the worker's turn, so a restart records and replays no pending notice (#2874)", async () => {
    const f = await fixture(false, false, undefined, true);
    await childModel(f);
    let run!: Awaited<ReturnType<typeof dispatch>>;
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("subagent", { agent: "task-child", task: "CHILD-DONE first pass", async: true }, { id: "async-launch" })], { stopReason: "toolUse" }),
      async () => {
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => slot.runtime.session.agent.hasQueuedMessages(), "the completion notice steered into the worker's turn", bound);
        return fauxAssistantMessage("Reading the notice.");
      },
      fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }),
    ]);
    run = await dispatch(f);
    expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    const slot = await (await f.restart()).acquire(run.sessionId);
    const entries = slot.canonicalSessionEntries();
    expect(entries.filter(entry => entry.type === "custom" && entry.customType === "subagent-notify-pending")).toEqual([]);
    expect(entries.filter(entry => entry.type === "custom_message" && entry.customType === "subagent-notify")).toHaveLength(1);
  });

  it("stops a child of its owned workflow by the 8-character prefix of the workflow's run, and the workflow's child ends (#2868)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    await writeFile(join(f.cwd, "hold-workflow.js"), HELD_WORKFLOW_SCRIPT);
    const seen: { stop?: ReturnType<typeof toolResultText>; workflowDir?: string } = {};
    f.faux.setResponses([
      holdingWorkflowLaunch("workflow-launch"),
      async (context: FauxContext) => {
        await waitFor(() => child.heldRequests() === 1, "workflow child live", bound);
        seen.workflowDir = launchedAsyncDir(context, "workflow-launch");
        const workflowRun = basename(seen.workflowDir);
        return fauxAssistantMessage([
          fauxToolCall("subagent", { action: "stop", id: workflowRun, runId: "unknown-run-id" }, { id: "dual-key-stop" }),
          fauxToolCall("subagent", { action: "stop", id: "", index: 0 }, { id: "empty-stop" }),
          fauxToolCall("subagent", { action: "stop", id: workflowRun.slice(0, 8), index: 0 }, { id: "stop-child" }),
        ], { stopReason: "toolUse" });
      },
      async (context: FauxContext) => {
        for (const id of ["dual-key-stop", "empty-stop"]) expect(toolResultText(context, id)).toMatchObject({ isError: true, text: HOME_TASK_PRODUCER_REFUSAL_REASON });
        seen.stop = toolResultText(context, "stop-child");
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => !slot.catalogHasActiveSubagents, "stopped workflow ended before the report", bound);
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    const result = await run.completion;
    expect(seen.stop).toMatchObject({ isError: false });
    expect(seen.stop?.text).not.toBe(HOME_TASK_PRODUCER_REFUSAL_REASON);
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(await asyncState(join(dirname(seen.workflowDir!), await workflowChildRunId(seen.workflowDir!)))).toBe("stopped");
    expect(child.abortedRequests()).toBe(1);
  }, 60_000);

  it("steers a workflow child by its own run id, and the steer reaches the child's model, after a launch whose reuseFrom is a model's unset placeholder (#2869)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    await writeFile(join(f.cwd, "steered-workflow.js"), STEERED_WORKFLOW_SCRIPT);
    const seen: { workflowDir?: string; childRunId?: string; launch?: ReturnType<typeof toolResultText>; steer?: ReturnType<typeof toolResultText> } = {};
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("subagent", { workflow: "./steered-workflow.js", async: true, options: { reuseFrom: "null" } }, { id: "workflow-launch" })], { stopReason: "toolUse" }),
      async (context: FauxContext) => {
        seen.launch = toolResultText(context, "workflow-launch");
        if (seen.launch?.isError) return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
        await waitFor(() => child.heldRequests() === 1, "workflow child live", bound);
        seen.workflowDir = launchedAsyncDir(context, "workflow-launch");
        seen.childRunId = await workflowChildRunId(seen.workflowDir);
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "steer", id: seen.childRunId, message: "STEER-PROBE change course" }, { id: "steer-child" })], { stopReason: "toolUse" });
      },
      async (context: FauxContext) => {
        seen.steer = toolResultText(context, "steer-child");
        child.releaseHeld();
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => child.steerProbeRequests() === 1, "steer reached the child's model", bound);
        await waitFor(() => !slot.catalogHasActiveSubagents, "steered workflow child ended before the report", bound);
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    const result = await run.completion;
    expect(seen.launch).toMatchObject({ isError: false });
    expect(seen.steer).toMatchObject({ isError: false });
    expect(seen.steer?.text).not.toBe(HOME_TASK_PRODUCER_REFUSAL_REASON);
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(child.steerProbeRequests()).toBe(1);
    expect(await asyncState(join(dirname(seen.workflowDir!), seen.childRunId!))).toBe("complete");
  }, 60_000);

  it("refuses a control of a workflow child, or a reuseFrom of the workflow, that another task owns, by full id or prefix, and of an unknown or empty run id (#2869)", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    await writeFile(join(f.cwd, "hold-workflow.js"), HELD_WORKFLOW_SCRIPT);
    const seen: { foreignChildRunId?: string; foreignWorkflowRunId?: string; results?: Record<string, { isError: boolean; text: string }> } = {};
    const refused = ["foreign-steer", "foreign-prefix-stop", "unknown-stop", "foreign-reuse", "foreign-prefix-reuse", "unknown-reuse", "empty-reuse"];
    const reuse = (reuseFrom: string, id: string) => fauxToolCall("subagent", { workflow: "./hold-workflow.js", async: true, options: { reuseFrom } }, { id });
    f.faux.setResponses([
      holdingWorkflowLaunch("workflow-launch"),
      fauxAssistantMessage("Launched the search; waiting for it."),
      () => {
        assert.ok(seen.foreignChildRunId, "the first task must publish its workflow child ID before the foreign control");
        return fauxAssistantMessage([
          fauxToolCall("subagent", { action: "steer", id: seen.foreignChildRunId, message: "STEER-PROBE" }, { id: "foreign-steer" }),
          fauxToolCall("subagent", { action: "stop", id: seen.foreignChildRunId.slice(0, 8) }, { id: "foreign-prefix-stop" }),
          fauxToolCall("subagent", { action: "stop", id: "unknown-run-id" }, { id: "unknown-stop" }),
          reuse(seen.foreignWorkflowRunId!, "foreign-reuse"),
          reuse(seen.foreignWorkflowRunId!.slice(0, 8), "foreign-prefix-reuse"),
          reuse("unknown-run-id", "unknown-reuse"),
          reuse("", "empty-reuse"),
        ], { stopReason: "toolUse" });
      },
      (context: FauxContext) => {
        for (const id of refused) seen.results = { ...seen.results, [id]: toolResultText(context, id)! };
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const first = await dispatch(f, "task-one");
    const firstSlot = await f.registry.acquire(first.sessionId);
    await waitFor(() => child.heldRequests() === 1, "first task's workflow child live", bound);
    await waitBetweenTurns(firstSlot);
    const [launch] = (await launchResults(f.registry, first.sessionId)).filter(item => item.toolCallId === "workflow-launch");
    seen.foreignChildRunId = await workflowChildRunId(launch!.details!.asyncDir as string);
    seen.foreignWorkflowRunId = basename(launch!.details!.asyncDir as string);
    const second = await dispatch(f, "task-two");
    const secondResult = await second.completion;
    expect(secondResult.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    for (const id of refused) {
      expect(seen.results?.[id]).toMatchObject({ isError: true, text: HOME_TASK_PRODUCER_REFUSAL_REASON });
    }
    expect(child.steerProbeRequests()).toBe(0);
    const setTimer = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      setTimer(callback, new Error().stack?.includes("waitForImportedAsyncRoot") ? 3_000 : delay, ...args)) as typeof setTimeout);
    await homeOwnerOf(f.registry).stopTask({ taskId: first.taskId, operationId: first.operationId });
    expect((await first.completion).terminalEvidence).toMatchObject({ outcome: "interrupted", reason: "task-stop" });
    const mission = JSON.parse(await readFile(launch!.details!.missionPath as string, "utf8")) as { workflowChildren?: Array<{ key: string; status: string }> };
    expect(mission.workflowChildren?.find(entry => entry.key === "hold")?.status).not.toBe("running");
    expect(await asyncState(join(dirname(launch!.details!.asyncDir as string), seen.foreignChildRunId!))).toBe("stopped");
  }, 60_000);

  it("refuses a supervisor reply that does not name a request of the task's own run, and admits its reads", async () => {
    const f = await fixture(false, false, undefined, true);
    const seen: { results?: Record<string, { isError: boolean; text: string }> } = {};
    f.faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("subagent_supervisor", { action: "reply", replyTo: "foreign-request", message: "Proceed" }, { id: "foreign-reply" }),
        fauxToolCall("subagent_supervisor", { action: "reply", message: "Proceed" }, { id: "implicit-reply" }),
        fauxToolCall("subagent_supervisor", { action: "pending" }, { id: "pending" }),
        fauxToolCall("subagent_supervisor", { action: "list" }, { id: "list" }),
      ], { stopReason: "toolUse" }),
      (context: FauxContext) => {
        seen.results = {};
        for (const id of ["foreign-reply", "implicit-reply", "pending", "list"]) seen.results[id] = toolResultText(context, id)!;
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    for (const id of ["foreign-reply", "implicit-reply"]) {
      expect(seen.results?.[id]).toMatchObject({ isError: true, text: HOME_TASK_PRODUCER_REFUSAL_REASON });
    }
    for (const id of ["pending", "list"]) expect(seen.results?.[id]?.text).not.toBe(HOME_TASK_PRODUCER_REFUSAL_REASON);
    expect(f.signals).toContainEqual(expect.objectContaining({ event: "home.task.producer-refused", reason: "subagent-mutation" }));
  }, 60_000);

  it("answers a supervisor request from its own run, and the request wakes the waiting task", async () => {
    const f = await fixture(false, false, undefined, true);
    const child = await childModel(f);
    const seen: { requestId?: string; answer?: ReturnType<typeof toolResultText> } = {};
    f.faux.setResponses([
      holdingAsyncLaunch("async-launch", "ASK-SUPERVISOR which branch should the search take?"),
      fauxAssistantMessage("Launched the search; waiting for its question."),
      async () => {
        const slot = await f.registry.acquire(run.sessionId);
        const request = slot.canonicalSessionEntries().findLast(entry => entry.type === "custom_message"
          && entry.customType === "subagent_supervisor_request");
        assert.ok(request?.type === "custom_message", "the wake must retain its canonical supervisor request");
        const details = request.details;
        assert.ok(details && typeof details === "object" && "requestId" in details);
        assert.ok(typeof details.requestId === "string", "the supervisor reply must target the recorded request ID");
        seen.requestId = details.requestId;
        return fauxAssistantMessage([fauxToolCall("subagent_supervisor", { action: "reply", replyTo: seen.requestId, message: "Proceed" }, { id: "answer" })], { stopReason: "toolUse" });
      },
      async (context: FauxContext) => {
        seen.answer = toolResultText(context, "answer");
        const slot = await f.registry.acquire(run.sessionId);
        await waitFor(() => !slot.catalogHasActiveSubagents, "answered run ended before the report", bound);
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      },
    ]);
    const run = await dispatch(f);
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => child.heldRequests() === 1, "child live before its question", bound);
    await waitBetweenTurns(slot);
    child.releaseHeld();
    const result = await run.completion;
    expect(seen.requestId).toEqual(expect.any(String));
    expect(seen.answer).toMatchObject({ isError: false });
    expect(seen.answer?.text).not.toBe(HOME_TASK_PRODUCER_REFUSAL_REASON);
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(child.abortedRequests()).toBe(0);
  }, 60_000);
});
