import { childTasksOf, displayOwnerOf, homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { DeviceEventInbox } from "../../../modules/iphone/device-events.js";
import { TaskOwners } from "../../../kernel/tasks/task-owners.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DeviceStore } from "../../../security/device-store.js";
import { GatewayServer } from "../../../transport/server.js";
import { GatewayService, type GatewayServiceDependencies } from "../../../transport/gateway-service.js";
import { CommandReceiptStore } from "../../../transport/command-receipts.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { disposeFixtures, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { TRON_ASK_USER_INTERRUPTED } from "../../../extensions/tron-ask-user-contract.js";
import { GatewayProtocolClient } from "../../../client/gateway-client.js";
import { readLocalCredential } from "../../../client/local-credential.js";
import { droppingAnyTurnFrame } from "../../../../test-support/turn-frame.js";
import { getCurrentTools } from "../../../kernel/pi/ai.js";

const REPO = resolve(process.cwd(), "../..");
const evidence: Array<Record<string, unknown>> = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
  await disposeFixtures();
});
afterAll(async () => {
  await mkdir("test-results", { recursive: true });
  await writeFile("test-results/home-task-continuity.json", JSON.stringify({ suite: "home-task-continuity", evidence }, null, 2));
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const holding = (entered: { count: number }) => (_context: Context, options?: { signal?: AbortSignal }) => {
  entered.count += 1;
  return new Promise<never>((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  });
};

async function listen(f: Fixture, extra: Partial<GatewayServiceDependencies> = {}) {
  const devices = new DeviceStore(f.tronHome, "machine-task-test");
  await devices.initialize();
  const uploads = {
    acquire: async () => ({ release: () => {} }), removeSession: async () => {},
    materialize: async (ids: string[]) => ids.includes("screenshot-upload")
      ? { envelope: "[Attached image: screenshot.png]", images: [{ type: "image", data: PIXEL, mimeType: "image/png" }], attachments: [], photoCount: 1, fileAttachmentCount: 0 }
      : { envelope: "", images: [], attachments: [], photoCount: 0, fileAttachmentCount: 0 },
  };
  const service = new GatewayService({
    display: displayOwnerOf(f.registry), config: { tronHome: f.tronHome }, sessions: f.registry, home: homeOwnerOf(f.registry), uploads,
    tasks: new TaskOwners({ home: () => homeOwnerOf(f.registry).taskPort(), children: () => childTasksOf(f.registry), sessions: f.registry }),
    receipts: new CommandReceiptStore(join(f.root, "receipts")), logger: { log: () => {} }, ...extra } as unknown as GatewayServiceDependencies);
  const server = new GatewayServer({ display: displayOwnerOf(f.registry), host: "127.0.0.1", port: 0, maxFrameBytes: 1_048_576, devices, sessions: f.registry, service,
    uploads: uploads as never,
    auth: { cancelOwner: () => {}, detachClient: () => {} } as never, logger: { log: () => {} } as never });
  await server.listen();
  cleanups.push(async () => { service.dispose(); await server.close(); });
  return { service, port: (server as unknown as { server: { address(): { port: number } } }).server.address().port };
}

const APPROVAL = { title: "Approval", questions: [{ question: "Move the claim to the active worker?", options: [{ label: "Move it" }, { label: "Keep it" }] }] };
const lastUser = (context: Context) => {
  const message = droppingAnyTurnFrame(context.messages).findLast(candidate => candidate.role === "user");
  const content = message?.content;
  return typeof content === "string" ? content : (content ?? []).map(part => part.type === "text" ? part.text : "").join("");
};
async function maintainerClient(f: Fixture, port: number) {
  const client = new GatewayProtocolClient(`ws://127.0.0.1:${port}/v1/socket`, await readLocalCredential(f.tronHome));
  await client.connect(5_000);
  cleanups.push(async () => client.close());
  return {
    request: client.request.bind(client),
    open: async (sessionId: string) => {
      const baseline = await client.request("session.open", { sessionId }) as { syncToken: string };
      await client.request("session.sync", { sessionId, syncToken: baseline.syncToken });
    },
    send: async (sessionId: string, text: string, behavior?: "followUp" | "steer", uploadIds: string[] = []) => await client.request("session.prompt",
      { sessionId, text, uploadIds, commandId: randomUUID(), ...(behavior ? { behavior } : {}) }) as { operationId: string },
    stop: async (sessionId: string, operationId: string) => await client.request("session.abort", { sessionId, kind: "agent", operationId, commandId: randomUUID() }),
  };
}

const reAsk = (seen: string[]) => (context: Context) => {
  const brief = lastUser(context);
  seen.push(brief);
  const start = brief.indexOf("{", brief.indexOf("ask it again"));
  const json = brief.slice(start, brief.lastIndexOf("}") + 1);
  return fauxAssistantMessage([fauxToolCall("ask_user", JSON.parse(json))], { stopReason: "toolUse" });
};

describe("resuming a stopped Home worker in place", () => {
  it("resumes a reported worker after a report-only reminder without a stranded running phase", async () => {
    const f = await fixture();
    const { port } = await listen(f);
    const app = await maintainerClient(f, port);
    const markers = (f.registry as unknown as { markers: import("../../../kernel/run/run-markers.js").RunMarkerStore }).markers;
    const stamp = markers.reassertAssistantCompletion.bind(markers);
    let releaseStamp!: () => void;
    const stampGate = new Promise<void>(resolve => { releaseStamp = resolve; });
    cleanups.push(async () => releaseStamp());
    const completions = new Set<string>();
    markers.reassertAssistantCompletion = async (...args) => {
      completions.add(args[2]);
      if (completions.size > 1) await stampGate;
      return stamp(...args);
    };
    const extensionDir = join(f.cwd, ".pi", "extensions");
    await mkdir(extensionDir, { recursive: true });
    await writeFile(join(extensionDir, "late-notice.ts"), `export default function(pi) {
      let notified = false;
      pi.on("turn_end", event => {
        if (!notified && event.message.stopReason === "stop") {
          notified = true;
          pi.sendMessage({ customType: "late-child-notice", content: "The background review has completed.", display: false }, { triggerTurn: true });
        }
      });
    }`);
    f.faux.setResponses([
      fauxAssistantMessage("Partial work is ready."),
      async () => {
        const worker = await f.registry.acquire(run.sessionId);
        await (worker as unknown as { runAttention: { attentionBarrier?: Promise<void> } }).runAttention.attentionBarrier;
        return fauxAssistantMessage("The review is ready too.");
      },
      fauxAssistantMessage([fauxToolCall("report", { resultId: "partial-result", outcome: "progress", text: "Partial work and review recorded", evidence: ["Review completed"] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("continued-result")], { stopReason: "toolUse" }),
    ]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "reported-worker", intent: "Finite work", target: f.cwd });
    const slot = await f.registry.acquire(run.sessionId);
    try {
      await waitFor(() => slot.canonicalSessionEntries().some(entry => entry.type === "custom" && entry.customType === "tron.chat-invocation.v1"
        && (entry.data as { receiptKind?: string }).receiptKind === "terminal"), "worker invocation terminal before delayed completion stamp");
    } finally { releaseStamp(); }
    const result = await run.completion;
    const stop = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "stop", taskId: run.taskId })
      .then(() => "accepted", (error: Error) => error.message);
    const diagnostics = () => f.events.filter(event => event.topic === "session.diagnostic");
    evidence.push({ case: "reported-worker-resume", result: result.terminalEvidence, stop,
      snapshot: { phase: slot.snapshot().phase, operation: slot.snapshot().operation }, diagnostics: diagnostics() });
    expect(result.terminalEvidence).toMatchObject({ outcome: "progress", reason: "explicit-report" });
    await app.open(run.sessionId);
    const resumed = await app.send(run.sessionId, "Continue the same worker");
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus("reported-worker.resume-1")).lifecycle === "terminal", "reported worker continuation settles");
    expect(await homeOwnerOf(f.registry).taskStatus("reported-worker.resume-1")).toMatchObject({ sessionId: run.sessionId, operationId: resumed.operationId,
      terminalEvidence: { outcome: "final", reason: "explicit-report" } });
    expect(diagnostics().filter(event => (event.payload as { data?: { code?: string } }).data?.code !== "settings-run-applied")).toEqual([]);
  }, 60_000);
  it("keeps bounded worker check-ins through stop, cold reads and resume with exact operation attribution", async () => {
    const f = await fixture();
    const { port } = await listen(f);
    const client = new GatewayProtocolClient(`ws://127.0.0.1:${port}/v1/socket`, await readLocalCredential(f.tronHome));
    await client.connect(5_000);
    cleanups.push(async () => client.close());
    const entered = { count: 0 };
    const checkin = { step: "Reproducing the failure", done: "Mapped task ownership", next: "Run the real Gateway journey", refs: { issue: "#1044", branch: "feature/checkins" } };
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("checkin", checkin)], { stopReason: "toolUse" }), holding(entered),
    ]);
    const task = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "checkin-worker", intent: "Finite work", target: f.cwd });
    await waitFor(() => entered.count === 1, "worker continues after checkin");
    const status = await client.request("tasks.status", { owner: "home", taskId: task.taskId }) as any;
    expect(status.checkins).toEqual([expect.objectContaining({ ...checkin, taskId: task.taskId, operationId: task.operationId, sessionId: task.sessionId, at: expect.any(String) })]);
    const list = await client.request("tasks.list", { owner: "home" }) as any;
    expect(list.items.find((row: any) => row.taskId === task.taskId).checkins).toEqual(status.checkins);
    const toolList = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "list" }) as any;
    expect(toolList.tasks.find((row: any) => row.taskId === task.taskId).checkins).toEqual(status.checkins);
    expect(f.notifications).toHaveLength(0);
    expect(f.signals.filter(row => row.outcome === "wake" && row.decision === "admitted")).toHaveLength(0);
    await homeOwnerOf(f.registry).stopTask({ taskId: task.taskId, operationId: task.operationId });
    await task.completion;
    expect((await client.request("tasks.status", { owner: "home", taskId: task.taskId }) as any).checkins).toEqual(status.checkins);
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("checkin", { step: "Validating the fix", done: "Resumed in place", next: "Report evidence" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }),
    ]);
    const resumed = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: task.taskId }) as { taskId: string; operationId: string };
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).lifecycle === "terminal", "checkin successor settles");
    const final = await client.request("tasks.status", { owner: "home", taskId: resumed.taskId }) as any;
    expect(final.checkins).toEqual([expect.objectContaining({ taskId: resumed.taskId, operationId: resumed.operationId, sessionId: task.sessionId, step: "Validating the fix" })]);
    expect((await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "status", taskId: resumed.taskId }) as any).control.checkins).toEqual(final.checkins);
    expect((await client.request("tasks.status", { owner: "home", taskId: task.taskId }) as any).checkins).toEqual(status.checkins);
    await client.close();
    const cold = await f.restart();
    expect((await homeOwnerOf(cold).taskStatus(resumed.taskId) as any).checkins).toEqual(final.checkins);
    evidence.push({ case: "durable-checkins-stop-resume", status, list, resumed: final });
  }, 60_000);
  it("projects one current row per resumed lineage without merging separate same-title delegations", async () => {
    const f = await fixture(true);
    const { service } = await listen(f);
    const client = { clientId: "lineage-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    const owner = homeOwnerOf(f.registry);
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("report", { resultId: "first-result", outcome: "progress", text: "Awaiting approval", evidence: ["Retained work"] })], { stopReason: "toolUse" })]);
    const first = await owner.dispatchTask(f.home.sessionId, { taskId: "lineage", intent: "Same title", target: f.cwd });
    await first.completion;
    const entered = { count: 0 };
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("checkin", { step: "Review resumed work", done: "Clean 99a69ce97\nretained", next: "Capture 4 light/dark images" })], { stopReason: "toolUse" }), holding(entered)]);
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: first.taskId }) as { taskId: string; operationId: string };
    await waitFor(() => entered.count === 1, "resumed worker check-in");
    const page = await service.invoke(client, "tasks.list", { owner: "home", limit: 1 }) as any;
    expect(page.items.map((row: any) => row.taskId)).toEqual([resumed.taskId]);
    expect(page.nextCursor).toBeUndefined();
    expect(page.counts).toEqual({ active: 1, finished: 0 });
    expect(page.items[0]).toMatchObject({ sessionId: first.sessionId, lifecycle: "active" });
    expect(page.items[0].checkins.at(-1).done).toBe("Clean 99a69ce97\nretained");
    await owner.stopTask(resumed);
    await waitFor(async () => (await owner.taskStatus(resumed.taskId)).lifecycle === "terminal", "resume stopped");
    f.faux.setResponses([fauxAssistantMessage([reportCall("separate-result")], { stopReason: "toolUse" })]);
    await (await owner.dispatchTask(f.home.sessionId, { taskId: "separate", intent: "Same title", target: f.cwd })).completion;
    const all = await service.invoke(client, "tasks.list", { owner: "home" }) as any;
    expect(all.items.map((row: any) => row.taskId)).toEqual(["separate", resumed.taskId]);
    expect((await service.invoke(client, "tasks.list", { owner: "home", filter: "open" }) as any).items).toEqual([]);
    expect((await owner.taskStatus(first.taskId)).terminalEvidence?.outcome).toBe("progress");
    evidence.push({ case: "one-row-per-lineage", page, all });
  }, 60_000);

  it("pages every canonical check-in and every operation across resumes, beyond the recent-record limit", async () => {
    const f = await fixture(true);
    const { service } = await listen(f);
    const client = { clientId: "history-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    const owner = homeOwnerOf(f.registry);
    const request = { step: "Readable progress", done: "Clean 99a69ce97\nrc65 uncapped 289.538s", next: "Same 4 light/dark captures" };
    f.faux.setResponses([fauxAssistantMessage(Array.from({ length: 14 }, (_, index) => fauxToolCall("checkin", { ...request, step: `Milestone ${index}` })), { stopReason: "toolUse" }), fauxAssistantMessage([reportCall("history-initial")], { stopReason: "toolUse" })]);
    const first = await owner.dispatchTask(f.home.sessionId, { taskId: "history-lineage", intent: "Finite history", target: f.cwd });
    await first.completion;
    f.faux.setResponses([fauxAssistantMessage([reportCall("history-empty-resume")], { stopReason: "toolUse" })]);
    const second = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: first.taskId }) as { taskId: string };
    await waitFor(async () => (await owner.taskStatus(second.taskId)).lifecycle === "terminal", "empty resume settles");
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("checkin", { ...request, step: "Final review" })], { stopReason: "toolUse" }), fauxAssistantMessage([reportCall("history-final")], { stopReason: "toolUse" })]);
    const third = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: second.taskId }) as { taskId: string };
    await waitFor(async () => (await owner.taskStatus(third.taskId)).lifecycle === "terminal", "final resume settles");
    const items: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.invoke(client, "home.taskHistory", { taskId: first.taskId, limit: 4, ...(cursor ? { cursor } : {}) }) as any;
      expect(page.items.length).toBeLessThanOrEqual(4);
      expect(page.total).toBe(18);
      items.push(...page.items); cursor = page.nextCursor;
    } while (cursor);
    const checkins = items.filter(row => row.checkin).map(row => row.checkin);
    expect(checkins.map(row => row.step)).toEqual(["Final review", ...Array.from({ length: 14 }, (_, index) => `Milestone ${13 - index}`)]);
    expect(new Set(checkins.map(row => row.id)).size).toBe(15);
    expect(checkins.every(row => row.done === request.done && row.next === request.next)).toBe(true);
    expect(items.filter(row => !row.checkin).map(row => row.taskId)).toEqual([third.taskId, second.taskId, first.taskId]);
    const newest = await service.invoke(client, "home.taskHistory", { taskId: third.taskId, limit: 4 }) as any;
    expect(newest.items).toEqual(items.slice(0, 4));
    const summaries = f.signals.filter(record => record.event === "home.task.history-summary");
    expect(summaries.length).toBeGreaterThan(1);
    expect(new Set(summaries.map(record => record.taskHash)).size).toBe(1);
    for (const summary of summaries) {
      expect(summary.counts).toMatchObject({ lineages: 1, operations: 3, resumes: 2, complete: 1 });
      expect(JSON.stringify(summary)).not.toContain(request.done);
      expect(JSON.stringify(summary)).not.toContain(f.cwd);
    }
    evidence.push({ case: "all-operation-checkin-history", items, healthSummaries: summaries });
  }, 60_000);

  it("does not present an inherited blocker as the current resumed operation's check-in", async () => {
    const f = await fixture();
    const { service } = await listen(f);
    const client = { clientId: "current-operation-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    const owner = homeOwnerOf(f.registry);
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("checkin", { step: "Earlier review", done: "Work retained", next: "Approve", blocker: "Old approval" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("report", { resultId: "old-blocker-result", outcome: "progress", text: "Needs approval", evidence: ["Work retained"] })], { stopReason: "toolUse" }),
    ]);
    const first = await owner.dispatchTask(f.home.sessionId, { taskId: "old-blocker", intent: "Finite work", target: f.cwd });
    await first.completion;
    const entered = { count: 0 }; f.faux.setResponses([holding(entered)]);
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: first.taskId }) as { taskId: string; operationId: string };
    await waitFor(() => entered.count === 1, "resumed worker before its first check-in");
    const page = await service.invoke(client, "tasks.list", { owner: "home", filter: "open" }) as any;
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ taskId: resumed.taskId, lifecycle: "active", checkins: [] });
    expect((await owner.taskStatus(first.taskId)).checkins).toHaveLength(1);
    const retro = await owner.taskTool(f.home.sessionId, { action: "metrics", taskId: resumed.taskId }) as
      import("../../../modules/home/home-task-metrics.js").HomeTaskMetrics;
    expect(retro.tasks[0]).toMatchObject({ taskId: first.taskId, resumes: 1,
      parks: { status: "partial", recordedCount: 0, recorded: [] },
      tokens: { status: "partial", recordedOperations: 1, admittedOperations: 2 } });
    expect(retro.scorecard.resumesPerTask).toMatchObject({ value: null, denominator: 0 });
    for (const taskId of ["", " ", 42, "x".repeat(161)])
      await expect(owner.taskTool(f.home.sessionId, { action: "metrics", taskId })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(owner.taskTool(f.home.sessionId, { action: "metrics", from: "2026-02-30T00:00:00Z", to: "2026-03-03T00:00:00Z" }))
      .rejects.toMatchObject({ code: "invalid_request" });
    await owner.stopTask(resumed);
    await waitFor(async () => (await owner.taskStatus(resumed.taskId)).lifecycle === "terminal", "resumed worker settled");
    evidence.push({ case: "current-operation-without-inherited-blocker", page });
  }, 60_000);

  it("does not number refused resume admissions as worker operations in history", async () => {
    const f = await fixture();
    const { service } = await listen(f);
    const client = { clientId: "refused-history-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    const owner = homeOwnerOf(f.registry);
    f.faux.setResponses([fauxAssistantMessage([reportCall("admitted-first")], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("admitted-next")], { stopReason: "toolUse" })]);
    const first = await owner.dispatchTask(f.home.sessionId, { taskId: "refused-history", intent: "Finite work", target: f.cwd });
    await first.completion;
    const registry = f.registry.administrativeWorkRegistry;
    const busy = registry.begin({ kind: "compaction-export", sessionId: first.sessionId, hostEpoch: registry.runtimeEpoch });
    try { await expect(owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: first.taskId })).rejects.toThrow(/busy/u); }
    finally { busy.settle(); }
    const resumed = await owner.taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: first.taskId }) as { taskId: string };
    await waitFor(async () => (await owner.taskStatus(resumed.taskId)).lifecycle === "terminal", "admitted resume settled");
    const page = await service.invoke(client, "home.taskHistory", { taskId: first.taskId }) as any;
    expect(page.items).toHaveLength(2);
    expect(page.items.map((row: any) => [row.taskId, row.operationNumber])).toEqual([[resumed.taskId, 2], [first.taskId, 1]]);
    expect((await owner.taskStatus("refused-history.resume-1")).operationId).toBeNull();
    const retro = await owner.taskTool(f.home.sessionId, { action: "metrics", taskId: first.taskId }) as
      import("../../../modules/home/home-task-metrics.js").HomeTaskMetrics;
    expect(retro.tasks[0]).toMatchObject({ taskId: first.taskId, resumes: 1, operationRecords: 3,
      tokens: { status: "recorded", admittedOperations: 2, recordedOperations: 2 } });
    expect(retro.tasks[0]!.operations.filter(operation => operation.admitted)).toHaveLength(2);
    expect(retro.scorecard.resumesPerTask).toMatchObject({ value: 1, denominator: 1, admittedResumes: 1 });
    expect(f.signals.filter(record => record.event === "home.task.history-summary").at(-1)?.counts)
      .toMatchObject({ lineages: 1, operations: 2, resumes: 1, complete: 1 });
    evidence.push({ case: "refused-admission-not-a-worker-operation", page });
  }, 60_000);

  it("refuses a history read whose operation settles during canonical evidence loading", async () => {
    const f = await fixture();
    const { service } = await listen(f);
    const client = { clientId: "racing-history-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    let releaseModel!: () => void; let releaseRead!: () => void;
    const modelGate = new Promise<void>(resolve => { releaseModel = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let modelEntered = false; let readEntered = false;
    f.faux.setResponses([async () => { modelEntered = true; await modelGate; return fauxAssistantMessage([reportCall("history-race-result")], { stopReason: "toolUse" }); }]);
    const task = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "history-race", intent: "Finite work", target: f.cwd });
    const read = f.registry.readTaskEvidence.bind(f.registry);
    f.registry.readTaskEvidence = async id => {
      if (id === task.sessionId) { readEntered = true; await readGate; }
      return read(id);
    };
    cleanups.push(async () => { releaseModel(); releaseRead(); f.registry.readTaskEvidence = read; });
    await waitFor(() => modelEntered, "worker model admitted");
    const result = service.invoke(client, "home.taskHistory", { taskId: task.taskId }).then(value => ({ value }), error => ({ error }));
    await waitFor(() => readEntered, "history reached the real canonical evidence port");
    releaseModel(); await task.completion; releaseRead();
    expect(await result).toMatchObject({ error: { code: "conflict" } });
    f.registry.readTaskEvidence = read;
    evidence.push({ case: "history-refuses-cross-version-evidence" });
  }, 60_000);

  it("refuses contradictory persisted lineage links as a typed conflict on both read APIs", async () => {
    const f = await fixture();
    const { service } = await listen(f);
    const client = { clientId: "invalid-lineage-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    f.faux.setResponses([fauxAssistantMessage([reportCall("valid-lineage-result")], { stopReason: "toolUse" })]);
    const task = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "invalid-lineage", intent: "Finite work", target: f.cwd });
    await task.completion;
    const directory = join(f.tronHome, "state/home/tasks");
    const file = join(directory, (await readdir(directory)).find(name => name.endsWith(`-${task.taskId}.json`))!);
    const record = JSON.parse(await readFile(file, "utf8"));
    record.resumes = { taskId: "missing-parent", operationId: "missing-operation" };
    await writeFile(file, JSON.stringify(record));
    await expect(service.invoke(client, "tasks.list", { owner: "home" })).rejects.toMatchObject({ code: "conflict" });
    await expect(service.invoke(client, "home.taskHistory", { taskId: task.taskId })).rejects.toMatchObject({ code: "conflict" });
    evidence.push({ case: "invalid-lineage-fails-closed-with-conflict" });
  }, 60_000);

  it("does not claim completeness when old nested check-ins outlive their retained evidence", async () => {
    const f = await fixture(true);
    const { service } = await listen(f);
    const client = { clientId: "nested-history-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: 'for (let index = 0; index < 14; index++) await tools.checkin({step: "Nested " + index, done: "Normal spaced prose", next: "Retain history"});' })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("nested-history-result")], { stopReason: "toolUse" }),
    ]);
    const task = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "nested-history", intent: "Finite work", target: f.cwd });
    await task.completion;
    const page = await service.invoke(client, "home.taskHistory", { taskId: task.taskId, limit: 50 }) as any;
    expect(page.complete).toBe(false);
    expect(f.signals.filter(record => record.event === "home.task.history-summary").at(-1)?.counts)
      .toMatchObject({ complete: 0, operations: 1, resumes: 0 });
    expect(page.items.filter((row: any) => row.checkin)).toHaveLength(12);
    evidence.push({ case: "unrecoverable-nested-history-is-explicit", page });
  }, 60_000);

  it("proves retained nested check-ins complete through cold history reads and refuses foreign lineage cursors", async () => {
    const f = await fixture(true);
    const { service } = await listen(f);
    const client = { clientId: "complete-history-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    const owner = homeOwnerOf(f.registry);
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: 'for (let index = 0; index < 2; index++) await tools.checkin({step: "Nested " + index, done: "Normal spaced prose", next: "Retain history"});' })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("complete-nested-result")], { stopReason: "toolUse" }),
    ]);
    const task = await owner.dispatchTask(f.home.sessionId, { taskId: "complete-history", intent: "Finite work", target: f.cwd });
    await task.completion;
    const page = await service.invoke(client, "home.taskHistory", { taskId: task.taskId, limit: 1 }) as any;
    expect(page.complete).toBe(true);
    expect(page.total).toBe(3);
    f.faux.setResponses([fauxAssistantMessage([reportCall("foreign-history-result")], { stopReason: "toolUse" })]);
    await (await owner.dispatchTask(f.home.sessionId, { taskId: "foreign-history", intent: "Separate work", target: f.cwd })).completion;
    await expect(service.invoke(client, "home.taskHistory", { taskId: "foreign-history", cursor: page.nextCursor })).rejects.toMatchObject({ code: "conflict" });
    const cold = await f.restart();
    const coldService = new GatewayService({ display: displayOwnerOf(cold), sessions: cold, home: homeOwnerOf(cold) } as unknown as GatewayServiceDependencies);
    const reopened = await coldService.invoke(client, "home.taskHistory", { taskId: task.taskId, limit: 50 }) as any;
    expect(reopened.complete).toBe(true);
    expect(reopened.items.filter((row: any) => row.checkin).map((row: any) => row.checkin.step)).toEqual(["Nested 1", "Nested 0"]);
    evidence.push({ case: "complete-nested-cold-history", reopened });
  }, 60_000);

  it("honors the SDK nested-call completeness flag when calls exceed its retained catalog", async () => {
    const f = await fixture(true);
    const { service } = await listen(f);
    const client = { clientId: "capped-history-reader" } as import("../../../transport/gateway-service.js").ClientContext;
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: 'for (let index = 0; index < 256; index++) { try { await tools.read({path: "missing-" + index}); } catch {} } await tools.checkin({step: "After the nested catalog cap", done: "Accepted after other calls", next: "Read retained evidence"});' })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall("capped-history-result")], { stopReason: "toolUse" }),
    ]);
    const task = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "capped-history", intent: "Finite work", target: f.cwd });
    await task.completion;
    const page = await service.invoke(client, "home.taskHistory", { taskId: task.taskId }) as any;
    expect(page.complete).toBe(false);
    expect(page.items.filter((row: any) => row.checkin).map((row: any) => row.checkin.step)).toEqual(["After the nested catalog cap"]);
    evidence.push({ case: "sdk-nested-catalog-gap-is-explicit", page });
  }, 60_000);

  it("bounds check-in storage and projections and refuses malformed requests without ending the worker", async () => {
    const f = await fixture(true);
    const request = { step: "Validating", done: "Previous milestone", next: "Next milestone" };
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("checkin", { ...request, step: "x".repeat(257) }),
        fauxToolCall("checkin", { ...request, unknownField: true }),
        fauxToolCall("checkin", { ...request, done: "界".repeat(200) }),
        ...Array.from({ length: 14 }, (_, index) => fauxToolCall("checkin", { ...request, step: `Milestone ${index}` })),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }),
    ]);
    const task = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "bounded-checkins", intent: "Finite work", target: f.cwd });
    const final = await task.completion;
    expect(final.terminalEvidence?.outcome).toBe("final");
    expect(final.checkins).toHaveLength(12);
    expect(final.checkins?.map(row => row.step)).toEqual(Array.from({ length: 12 }, (_, index) => `Milestone ${index + 2}`));
    const status = await homeOwnerOf(f.registry).taskStatus(task.taskId);
    expect(status.checkins?.map(row => row.step)).toEqual(["Milestone 11", "Milestone 12", "Milestone 13"]);
    const entries = (await f.registry.acquire(task.sessionId)).canonicalSessionEntries();
    const results = entries.filter(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "checkin");
    expect(results.filter(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError)).toHaveLength(3);
    expect(f.signals.filter(row => row.event === "home.task.checkin")).toHaveLength(14);
    evidence.push({ case: "bounded-checkins", retained: final.checkins?.length, status: status.checkins, refused: 3 });
  }, 30_000);

  it("continues the same session and worktree from Home's task tool and re-asks the question the stop interrupted inside codemode", async () => {
    const f = await fixture(true);
    const seen: string[] = [];
    const turn = (context: Context) => {
      const last = droppingAnyTurnFrame(context.messages).at(-1);
      if (last?.role === "toolResult" && last.toolName === "ask_user") {
        seen.push(JSON.stringify(last.content));
        return fauxAssistantMessage([reportCall("resumed-result", "Claim moved")], { stopReason: "toolUse" });
      }
      return lastUser(context).includes("ask it again") && last?.role === "user" ? reAsk(seen)(context) : fauxAssistantMessage("stopped");
    };
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: `return await tools.ask_user(${JSON.stringify(APPROVAL)});` }, { id: "approval-parent" })], { stopReason: "toolUse" }),
      turn, turn, turn,
    ]);
    const stopped = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "ios-worker", intent: "Finite work", target: f.cwd });
    const slot = await f.registry.acquire(stopped.sessionId);
    await waitFor(() => slot.snapshot().extensionPresentation.pendingInteractions.some(item => item.method === "form"), "codemode approval question pending");
    await homeOwnerOf(f.registry).stopTask({ taskId: stopped.taskId, operationId: stopped.operationId });
    expect((await stopped.completion).terminalEvidence).toMatchObject({ outcome: "interrupted", reason: "task-stop" });
    const interrupted = slot.canonicalSessionEntries().filter(entry => entry.type === "custom" && entry.customType === TRON_ASK_USER_INTERRUPTED);
    expect(interrupted).toHaveLength(1);

    const sessionsBefore = (await f.registry.list("all")).length;
    const resumed = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: stopped.taskId, operationId: stopped.operationId }) as
      { taskId: string; sessionId: string; operationId: string };
    expect(resumed).toMatchObject({ taskId: "ios-worker.resume-1", sessionId: stopped.sessionId });
    expect(resumed.operationId).not.toBe(stopped.operationId);
    expect(await f.registry.acquire(stopped.sessionId)).toBe(slot);
    expect(slot.cwd).toBe((await homeOwnerOf(f.registry).taskStatus(stopped.taskId)).target);
    await waitFor(() => slot.snapshot().extensionPresentation.pendingInteractions.some(item => item.method === "form"), "re-asked approval question").catch(async error => {
      throw new Error(`${error.message}; seen=${JSON.stringify(seen).slice(0, 3000)}; status=${JSON.stringify((await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).terminalEvidence)}; tail=${JSON.stringify(slot.canonicalSessionEntries().slice(-6)).slice(0, 4000)}`);
    });
    const asked = slot.snapshot().extensionPresentation.pendingInteractions.find(item => item.method === "form")!;
    expect(asked.method === "form" && asked.form.questions.map(question => question.question)).toEqual([APPROVAL.questions[0]!.question]);
    expect(seen[0]).toContain(`Continue Home task ${stopped.taskId} in place`);
    slot.respondToInteraction(asked.id, asked.hostEpoch, asked.presentationRevision,
      { version: 1, answers: [{ questionId: "question-0", optionIds: ["question-0-option-0"] }] }, false);
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).lifecycle === "terminal", "resumed task settles");
    const final = await homeOwnerOf(f.registry).taskStatus(resumed.taskId);
    expect(final).toMatchObject({ sessionId: stopped.sessionId, resumes: { taskId: stopped.taskId, operationId: stopped.operationId },
      terminalEvidence: { outcome: "final", reason: "explicit-report" } });
    expect(seen[1]).toContain("Move it");
    expect((await f.registry.list("all")).length).toBe(sessionsBefore);
    expect(await homeOwnerOf(f.registry).taskStatus(stopped.taskId)).toMatchObject({ terminalEvidence: { outcome: "interrupted" } });
    await expect(homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: stopped.taskId, operationId: stopped.operationId }))
      .rejects.toThrow(/operationId guard .* does not match "ios-worker\.resume-1"/u);
    evidence.push({ case: "resume-in-place", stopped: stopped.taskId, resumed: resumed.taskId, sessionId: stopped.sessionId, reAsked: APPROVAL.questions[0]!.question, outcome: "final" });
  }, 60_000);

  it("resumes a stopped worker from the maintainer's message in its chat instead of refusing it", async () => {
    const f = await fixture();
    const { port } = await listen(f);
    const app = await maintainerClient(f, port);
    const entered = { count: 0 };
    const seen: string[] = [];
    let images = 0;
    f.faux.setResponses([holding(entered), (context: Context) => {
      seen.push(lastUser(context));
      const content = droppingAnyTurnFrame(context.messages).findLast(message => message.role === "user")?.content;
      images = Array.isArray(content) ? content.filter(part => part.type === "image").length : 0;
      return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
    }]);
    const stopped = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "stopped-worker", intent: "Finite work", target: f.cwd });
    await waitFor(() => entered.count === 1, "worker turn");
    await homeOwnerOf(f.registry).stopTask({ taskId: stopped.taskId, operationId: stopped.operationId });
    await stopped.completion;
    await app.open(stopped.sessionId);
    const accepted = await app.send(stopped.sessionId, "continue with these screenshots", undefined, ["screenshot-upload"]);
    const resumed = await homeOwnerOf(f.registry).taskStatus("stopped-worker.resume-1");
    expect(resumed).toMatchObject({ sessionId: stopped.sessionId, operationId: accepted.operationId });
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus("stopped-worker.resume-1")).lifecycle === "terminal", "maintainer-resumed task settles");
    expect(seen[0]).toContain("Instruction:\ncontinue with these screenshots\n\n[Attached image: screenshot.png]");
    expect(images).toBe(1);
    evidence.push({ case: "maintainer-message-resumes", sessionId: stopped.sessionId, resumed: "stopped-worker.resume-1" });
  }, 60_000);

  it("declares the task tools again when a worker resumes after a restart and a plain turn in its session", async () => {
    const f = await fixture();
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("report", { resultId: "before-restart", outcome: "progress", text: "Partial work", evidence: ["Retained work"] })], { stopReason: "toolUse" })]);
    const first = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "restarted-worker", intent: "Finite work", target: f.cwd });
    await first.completion;
    f.registry = await f.restart();
    const slot = await f.registry.acquire(first.sessionId);
    f.faux.setResponses([fauxAssistantMessage("Nothing new.")]);
    await slot.prompt("A plain turn.");
    await waitFor(() => !slot.isBusy, "plain turn in the settled worker session");
    expect(slot.canonicalSessionEntries().some(entry => entry.type === "message" && entry.message.role === "system"
      && entry.message.toolsRemoved?.some(tool => tool.name === "report"))).toBe(true);
    const declared: string[][] = [];
    f.faux.setResponses([(context: Context) => {
      declared.push(getCurrentTools(context.messages).map(tool => tool.name));
      return fauxAssistantMessage([fauxToolCall("checkin", { step: "Resumed after restart", done: "Read state", next: "Report" })], { stopReason: "toolUse" });
    }, fauxAssistantMessage([reportCall("after-restart")], { stopReason: "toolUse" })]);
    const resumed = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: first.taskId }) as { taskId: string; operationId: string };
    await waitFor(() => declared.length > 0, "resumed worker's first request");
    try { expect(declared[0]).toEqual(expect.arrayContaining(["checkin", "message", "report"])); }
    catch (error) { await homeOwnerOf(f.registry).stopTask(resumed); throw error; }
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).lifecycle === "terminal", "resumed worker settles");
    expect(await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).toMatchObject({ terminalEvidence: { outcome: "final", reason: "explicit-report" },
      checkins: [expect.objectContaining({ step: "Resumed after restart" })] });
  });
});

describe("workers stopped by a Mac app replacement (#984)", () => {
  it("returns an unreported busy attempt, respects Stop and recovers a receipted but unappended attempt once", async () => {
    let events: DeviceEventInbox;
    const f = await fixture(false, undefined, undefined, { triggerSources: () => events ? [events] : [] });
    let wakes = 0;
    const boot = async () => {
      const home = homeOwnerOf(f.registry);
      events = new DeviceEventInbox(() => home.triggerRoute(), () => { wakes++; home.notifyTrigger(); }, id => f.registry.sessionFile(id));
      const { service, port } = await listen(f, { homeTriggers: events });
      return { home, service, port, slot: await f.registry.acquire(f.home.sessionId) };
    };
    const first = await boot();
    await first.home.resumeMemory();
    const entered = { count: 0 };
    f.faux.setResponses([fauxAssistantMessage("Ready"), holding(entered), fauxAssistantMessage("Noted")]);
    await first.slot.prompt("Check the release");
    await waitFor(() => !first.slot.isBusy, "approval turn settled");
    const id = randomUUID();
    const store = join(f.root, ".tron-maintenance", "replace");
    const directory = join(store, id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(store, "current.json"), JSON.stringify({ id }));
    const publish = async (state: string, attempt: number) => {
      await writeFile(join(directory, "next"), JSON.stringify({ schema: 1, kind: "tron-mac-replace", id, steps: [], state, attempt,
        busyAttempt: attempt, source: { homeCheckpoint: true }, checkpoint: f.home }));
      await rename(join(directory, "next"), join(directory, "journal.json"));
    };
    await publish("running", 1);
    await first.service.macReplace.observeCheckpoint();
    await publish("failed", 1);
    await waitFor(() => entered.count === 1, "journal alone returns the refusal to Home");
    const app = await maintainerClient(f, first.port);
    await app.open(first.slot.id);
    await app.stop(first.slot.id, first.slot.snapshot().operation!.id);
    await waitFor(() => !first.slot.isBusy, "Stop settles");
    await first.service.macReplace.observeCheckpoint();
    expect(wakes).toBe(1);
    await first.home.pauseMemory();
    await publish("failed", 2);
    const command = { operationId: id, commandId: `mac-replace:${id}:2` };
    await app.request("mac.replace.complete", command);
    await app.request("mac.replace.complete", command);
    expect(wakes).toBe(2);
    const received = (slot: typeof first.slot) => slot.canonicalSessionEntries().filter(entry => entry.type === "custom_message" && entry.customType === "tron.home-trigger.v1");
    expect(received(first.slot)).toHaveLength(1);
    first.service.dispose();
    f.registry = await f.restart();
    const second = await boot();
    await second.service.macReplace.observeCheckpoint();
    await second.home.resumeMemory();
    await waitFor(() => !second.slot.isBusy && received(second.slot).length === 2, "new inbox returns the second attempt without user input");
    expect(received(second.slot)).toMatchObject([1, 2].map(attempt => ({ details: { eventId: `gateway:mac-replace:${id}:${attempt}` } })));
    second.service.dispose();
    f.registry = await f.restart();
    const third = await boot();
    await third.service.macReplace.observeCheckpoint();
    expect(wakes).toBe(3);
    await third.home.pauseMemory();
    const steer = async () => third.home.steerTaskResults(f.home.sessionId, randomUUID(), async () => { throw new Error("stale refusal"); },
      async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, entries: 1e4, bytes: 1e8 }));
    await publish("failed", 3);
    await third.service.macReplace.observeCheckpoint();
    expect(wakes).toBe(4);
    await publish("queued", 3);
    await steer();
    await publish("failed", 4);
    await third.service.macReplace.observeCheckpoint();
    expect(wakes).toBe(5);
    await third.home.disable();
    await third.home.designate({}, () => f.model);
    await steer();
  });

  it("returns a busy checkpoint to Home once, but stops and resumes a worker for manual Replace", async () => {
    let events: DeviceEventInbox;
    const f = await fixture(false, undefined, undefined, { triggerSources: () => events ? [events] : [] });
    const home = homeOwnerOf(f.registry);
    events = new DeviceEventInbox(() => home.triggerRoute(), () => home.notifyTrigger(), id => f.registry.sessionFile(id));
    await home.resumeMemory();
    const announced: Array<{ from: string; to: string; rolledBack: boolean; released: readonly string[] }> = [];
    const { port } = await listen(f, { homeTriggers: { replaceRefused: events.replaceRefused.bind(events), versionChanged: change => {
      if (announced.push(change) === 1) throw new Error("Tron Home is not enabled; nothing received this event");
      return "event";
    } } });
    const entered = { count: 0 };
    const seen: string[] = [];
    let parkedTurns = 0;
    const respond = (context: Context, options?: { signal?: AbortSignal }) => {
      const brief = JSON.stringify(context.messages);
      if (!brief.includes("This is a finite Home task.")) return fauxAssistantMessage("Noted.");
      if (brief.includes("Parked work")) {
        parkedTurns++;
        if (parkedTurns === 1) return fauxAssistantMessage([fauxToolCall("decision", { action: "post", key: "which-branch", kind: "choice", audience: "maintainer", category: "scope",
          pattern: "one-off", title: "Which branch?", question: "Main or release?", context: "Both are green.", recommended: "main", why: "Default", blocks: { text: "The landing" },
          options: [{ id: "main", label: "Main", consequence: "Next train" }, { id: "release", label: "Release", consequence: "Today" }] })], { stopReason: "toolUse" });
        const id = /(dc-[0-9a-f]{8}-[0-9a-f-]{27})/u.exec(brief)?.[1];
        return fauxAssistantMessage([fauxToolCall("checkin", { step: "Waiting", done: "Ready", next: "Continue", waitFor: { decision: id! } })], { stopReason: "toolUse" });
      }
      if (lastUser(context).includes("The Mac app was replaced")) {
        seen.push(lastUser(context));
        return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
      }
      return holding(entered)(context, options);
    };
    f.faux.setResponses(Array.from({ length: 20 }, () => respond));
    const parked = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "parked-worker", intent: "Parked work", target: f.cwd });
    await waitFor(async () => parkedTurns === 2 && (await homeOwnerOf(f.registry).taskList({ limit: 50 })).items.some(row => row.taskId === "parked-worker" && row.waitingFor?.decision?.startsWith("dc-")), "parked worker lists its open wait");
    const running = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "replace-worker", intent: "Long work", target: f.cwd });
    await waitFor(() => entered.count === 1, "worker turn");
    const drainWorkers = async (operation: string, checkpoint: boolean) => {
      const store = join(f.root, ".tron-maintenance", "replace");
      const drain = await promisify(execFile)("/usr/bin/python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from tron_mac_replace import Runner
from tron_mac_replace_journal import Journal, write_json_atomic
from tron_mac_replace_platform import MacPlatform
class Fixture(MacPlatform):
    port = int(sys.argv[3])
    drain_settle_timeout = 0
    def quit_app(self, log): raise AssertionError('unexpected Quit')
    def offline_blocker(self): return 'fixture running'
    def token(self): return json.loads((Path(sys.argv[4]) / 'state/local-auth.json').read_text())['bearerToken']
    def node(self): return Path(sys.argv[5]), Path(sys.argv[6])
    def protocol(self): return int(sys.argv[7])
    def gateway_pid(self): return int(sys.argv[9])
store, operation = Path(sys.argv[2]), sys.argv[8]
source = {'root': '.', 'revision': '0' * 40, 'fromRevision': '1' * 40}
if sys.argv[10] == 'true': source['homeCheckpoint'] = True
journal = Journal.create(store / operation, operation, 'full', 'fixture', source)
if source.get('homeCheckpoint'):
    journal.data['checkpoint'] = json.loads(sys.argv[11])
    journal.save()
write_json_atomic(store / 'current.json', {'id': operation})
runner = Runner(Fixture(store.parents[1]), journal)
if source.get('homeCheckpoint'):
    journal.data['steps'] = [step for step in journal.data['steps'] if step['name'] in ('drain-workers', 'stop-gateway')]
    runner.run_locked()
    runner.notify()
    stopped = journal.data['workers']
else:
    journal.start_step('drain-workers')
    stopped = runner.stop_workers()
    journal.finish_step('drain-workers', f'stopped {len(stopped)}')
    journal.settle('succeeded')
print(json.dumps([task['taskId'] for task in stopped]))
`, join(REPO, "scripts"), store, String(port), f.tronHome, process.execPath, join(REPO, "packages/gateway/node_modules"),
        String((await import("../../../version.js")).PROTOCOL_VERSION), operation, String(process.pid), String(checkpoint), JSON.stringify(f.home)], { encoding: "utf8" });
      expect(drain.stderr).toBe("");
      return JSON.parse(drain.stdout);
    };
    const checkpoint = randomUUID();
    const slot = await f.registry.acquire(f.home.sessionId);
    await slot.prompt("Prepare for the checkpoint");
    await waitFor(() => !slot.isBusy, "Home is idle before the refusal");
    expect(await drainWorkers(checkpoint, true)).toEqual([]);
    expect(await home.taskStatus(running.taskId)).toMatchObject({ lifecycle: "active", stopIntent: null });
    expect(f.registry.administrativeWorkRegistry.isAdmissionOpen).toBe(true);
    const refusals = () => slot.canonicalSessionEntries().filter(entry => entry.type === "custom_message" && entry.customType === "tron.home-trigger.v1");
    await waitFor(() => refusals().length > 0 && !slot.isBusy, "Home receives the busy checkpoint");
    expect(refusals()).toMatchObject([{ content: expect.stringContaining(checkpoint), details: { trigger: { kind: "gateway", title: "gateway.replace-refused" } } }]);
    expect(announced).toEqual([]);
    await home.pauseMemory();
    const operation = randomUUID();
    expect(await drainWorkers(operation, false)).toEqual(["replace-worker"]);
    expect(await running.completion).toMatchObject({ terminalEvidence: { outcome: "interrupted", reason: "task-stop" } });
    expect(await homeOwnerOf(f.registry).taskStatus("parked-worker")).toMatchObject({ lifecycle: "active", operationId: parked.operationId });
    expect(f.registry.administrativeDrainSnapshot().blockers.filter(blocker => blocker.sessionId === parked.sessionId)).toEqual([]);
    const sessionId = (await homeOwnerOf(f.registry).taskStatus("replace-worker")).sessionId!;
    expect(sessionId).toBeTruthy();

    const app = new GatewayProtocolClient(`ws://127.0.0.1:${port}/v1/socket`, await readLocalCredential(f.tronHome));
    await app.connect(5_000);
    cleanups.push(async () => app.close());
    const waiting = async () => ((await app.request("decision.list", { state: "open" })) as { items: Array<{ waitingTask?: { taskId: string; title: string; since: string } }> }).items.map(item => item.waitingTask);
    expect(await waiting()).toEqual([expect.objectContaining({ taskId: "parked-worker", title: expect.any(String), since: expect.any(String) })]);
    const waitedOn = (await homeOwnerOf(f.registry).taskList({ limit: 50 })).items.find(row => row.taskId === "parked-worker")!.waitingFor!.decision!;
    const announcements = () => f.events.filter(event => event.topic === "decision.changed" && (event.payload as { ids: string[] }).ids.includes(waitedOn)).length;
    expect(announcements(), "the post, then the worker parking on it, each announce the decision").toBe(2);
    await (await homeOwnerOf(f.registry).taskPort().tasks()).steer({ taskId: parked.taskId, operationId: parked.operationId, text: "Keep waiting" }, "maintainer");
    await waitFor(async () => parkedTurns === 3 && (await homeOwnerOf(f.registry).taskList({ limit: 50 })).items.some(row => row.taskId === "parked-worker" && row.waitingFor?.decision === waitedOn), "the steered worker parks again");
    expect(announcements(), "a steer ending the wait and the worker parking again each announce the decision").toBe(4);
    expect(await app.request("mac.replace.complete", { commandId: randomUUID(), operationId: operation })).toEqual({ state: "unavailable" });
    expect(await app.request("mac.replace.complete", { commandId: randomUUID(), operationId: operation })).toEqual({ state: "unavailable" });
    expect(announced).toHaveLength(2);
    expect(announced[1]).toMatchObject({ from: "111111111111", to: "000000000000", rolledBack: false });
    expect(await app.request("mac.replace.complete", { commandId: randomUUID(), operationId: operation })).toEqual({ state: "unavailable" });
    expect(announced).toHaveLength(2);
    const before = await app.request("mac.replace.status", {}) as { operation: { id: string }; workers: Array<{ taskId: string; sessionId: string; state: string }> };
    expect(before.operation.id).toBe(operation);
    expect(before.workers).toEqual([expect.objectContaining({ taskId: "replace-worker", sessionId, state: "resumable" })]);
    const sessionsBefore = (await f.registry.list("all")).length;
    const resumed = await app.request("mac.replace.resumeWorker", { commandId: randomUUID(), operationId: operation, taskId: "replace-worker" }) as { taskId: string; sessionId: string };
    expect(resumed).toMatchObject({ taskId: "replace-worker.resume-1", sessionId });
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus("replace-worker.resume-1")).lifecycle === "terminal", "resumed worker settles");
    expect(seen[0]).toContain("The Mac app was replaced while this task ran");
    expect((await f.registry.list("all")).length).toBe(sessionsBefore);
    const after = await app.request("mac.replace.status", {}) as { workers: Array<{ state: string }> };
    expect(after.workers[0]!.state).toBe("resumed");
    await expect(app.request("mac.replace.resumeWorker", { commandId: randomUUID(), operationId: operation, taskId: "replace-worker" }))
      .rejects.toThrow(/already resumed/u);
    await homeOwnerOf(f.registry).stopTask({ taskId: parked.taskId, operationId: parked.operationId });
    expect((await parked.completion).terminalEvidence).toMatchObject({ outcome: "needs-input", reason: "wait-stopped" });
    expect(await waiting()).toEqual([undefined]);
    expect(announcements(), "the parked worker settling announces the decision again").toBe(5);
    evidence.push({ case: "mac-replace-stop-and-resume", stopped: "replace-worker", resumed: resumed.taskId, sessionId });
  }, 60_000);
});

describe("one ordered message lane per Home worker", () => {
  it("orders the maintainer's composer message after Home's steering while the worker runs", async () => {
    const f = await fixture();
    const { port } = await listen(f);
    const app = await maintainerClient(f, port);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.faux.setResponses([
      async () => { await gate; return fauxAssistantMessage([fauxToolCall("read", { path: "missing" })], { stopReason: "toolUse" }); },
      fauxAssistantMessage([fauxToolCall("read", { path: "missing" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }),
    ]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "shared-lane", intent: "Finite work", target: f.cwd });
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => slot.isBusy, "worker running");
    await app.open(run.sessionId);
    await homeOwnerOf(f.registry).steerTask(f.home.sessionId, { taskId: run.taskId, operationId: run.operationId, text: "Home first" });
    await app.send(run.sessionId, "Maintainer second", "followUp");
    release();
    const result = await run.completion;
    expect(result.terminalEvidence?.outcome).toBe("final");
    const users = slot.canonicalSessionEntries().flatMap(entry => entry.type === "message" && entry.message.role === "user"
      ? [typeof entry.message.content === "string" ? entry.message.content : entry.message.content.map(part => part.type === "text" ? part.text : "").join("")] : []);
    const homeFirst = "[from: tron-home; kind: steer; authority: task]\nHome first";
    expect(users.indexOf(homeFirst)).toBeGreaterThan(0);
    expect(users.indexOf("Maintainer second")).toBeGreaterThan(users.indexOf(homeFirst));
    evidence.push({ case: "shared-lane-maintainer-and-home", order: users.slice(1) });
  }, 60_000);
});

const reporting = (seen: string[], id = "report-one") => (context: Context) => {
  seen.push(lastUser(context));
  return fauxAssistantMessage([reportCall(id)], { stopReason: "toolUse" });
};

describe("maintainer messages to Home workers (#959)", () => {
  it("steers a message into a running worker in its session and never stops it", async () => {
    const f = await fixture();
    const { port } = await listen(f);
    const app = await maintainerClient(f, port);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const seen: string[] = [];
    f.faux.setResponses([
      async () => { await gate; return fauxAssistantMessage([fauxToolCall("read", { path: "missing" })], { stopReason: "toolUse" }); },
      reporting(seen),
    ]);
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "running-worker", intent: "Finite work", target: f.cwd });
    const slot = await f.registry.acquire(run.sessionId);
    await waitFor(() => slot.isBusy, "worker running");
    await app.open(run.sessionId);
    const accepted = await app.send(run.sessionId, "I did a vertical stroke");
    expect(accepted.operationId).toBeTruthy();
    expect(await homeOwnerOf(f.registry).taskStatus(run.taskId)).toMatchObject({ lifecycle: "active", operationId: run.operationId, stopIntent: null });
    release();
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "final", reason: "explicit-report" });
    expect(seen[0]).toBe("I did a vertical stroke");
    await expect(homeOwnerOf(f.registry).taskStatus(`${run.taskId}.resume-1`)).rejects.toThrow();
    evidence.push({ case: "959-running-worker-steered", taskId: run.taskId, delivered: seen[0], stopped: false });
  }, 60_000);

  it("keeps a stopped worker resumable after a refused resume and carries the undelivered message to the next one", async () => {
    const f = await fixture();
    const { port } = await listen(f);
    const app = await maintainerClient(f, port);
    const entered = { count: 0 };
    const seen: string[] = [];
    f.faux.setResponses([holding(entered), reporting(seen)]);
    const stopped = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "refused-worker", intent: "Finite work", target: f.cwd });
    await waitFor(() => entered.count === 1, "worker turn");
    await app.open(stopped.sessionId);
    await app.stop(stopped.sessionId, stopped.operationId);
    await stopped.completion;
    const registry = f.registry.administrativeWorkRegistry;
    const work = registry.begin({ kind: "compaction-export", sessionId: stopped.sessionId, hostEpoch: registry.runtimeEpoch });
    await expect(app.send(stopped.sessionId, "I did a vertical stroke")).rejects.toThrow(/worker session is busy \(compaction-export\)/u);
    const refused = await homeOwnerOf(f.registry).taskStatus("refused-worker.resume-1");
    expect(refused).toMatchObject({ lifecycle: "terminal", sessionId: null, operationId: null,
      terminalEvidence: { outcome: "unknown", reason: "admission-refused", detail: expect.stringMatching(/busy \(compaction-export\)/u) } });
    work.settle();
    const resumed = await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: stopped.taskId, operationId: stopped.operationId, text: "Then a horizontal one" }) as
      { taskId: string; sessionId: string; operationId: string };
    expect(resumed).toMatchObject({ taskId: "refused-worker.resume-2", sessionId: stopped.sessionId });
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).lifecycle === "terminal", "second resume settles");
    expect(await homeOwnerOf(f.registry).taskStatus(resumed.taskId)).toMatchObject({ resumes: { taskId: stopped.taskId, operationId: stopped.operationId },
      terminalEvidence: { outcome: "final" } });
    expect(seen[0]).toMatch(/I did a vertical stroke[\s\S]*Then a horizontal one/u);
    await expect(homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: stopped.taskId, operationId: stopped.operationId }))
      .rejects.toThrow(/operationId guard .* does not match "refused-worker\.resume-2"/u);
    evidence.push({ case: "959-refused-resume-stays-resumable", refused: "refused-worker.resume-1", resumed: resumed.taskId, carried: true });
  }, 60_000);
});
