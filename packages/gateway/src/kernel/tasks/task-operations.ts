import type { TaskWorkerControl, TaskControlRefusalReason, TaskWorkerDiagnostic } from "../delegation/worker-contract.js";
import { settleTaskSubagents } from "../delegation/subagent-settlement.js";
import { isUsageLimitError } from "../../util/upstream-error.js";
import { createHash, randomUUID } from "node:crypto";
import type { AssistantMessage, ImageContent, ModelThinkingLevel } from "../pi/ai.js";
import { clampThinkingLevel } from "../pi/ai.js";
import type { FileEntry } from "../pi/coding-agent.js";
import type { GatewayWorkHandle } from "../run/gateway-work-registry.js";
import type { SessionOperations } from "../session/runtime-registry.js";
import { TASK_STOP_WAITING, type OwnedOperationTerminal } from "../delegation/owned-operation-terminal.js";
import { steeringTitle, type OwnedOperationDeadline } from "../delegation/delegation-operations.js";
import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../receipts/invocation-receipts.js";
import { GatewayError } from "../../errors.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { injectedText } from "../host/injected-text.js";
import { TaskAuthorization, TaskAuthorizationError, type TaskAuthorizationDiagnostic } from "./task-authorization.js";
import { changeReview } from "../settings/settings-types.js";
import type { ConfirmChange } from "../settings/tool-contract.js";

export type TaskGrantApproval = { confirm: ConfirmChange } | { maintainerCommand: string };
const TASK_GRANT_USE_MS = 60_000;
import { TASK_TITLE_CHARACTERS, TaskStore, taskTitle, TaskStoreError, parentFields, parentOf, taskIntentDigest, taskResultWake, taskStallWake, type HomeParent, type TaskParent, type TaskRecord, type TaskWrite, type TaskFailureCause, type TaskStoreDiagnostic, type TaskStoreCode } from "./task-store.js";
import { taskPromptTokens, taskSpend, type TaskSpend } from "./task-spend.js";
import { HOME_TASK_CHECKIN_LIMIT, HOME_TASK_CHECKIN_VISIBLE, homeTaskWaitText } from "../delegation/task-checkin.js";
import { HOME_TASK_MARKER, HOME_TASK_REPORT, HomeTaskReportOwner, homeTaskOperationSpan, parseHomeTaskReport, type HomeTaskReport } from "../delegation/task-report.js";
import type { FixedSetting, TaskModelQueues } from "../settings/tool-contract.js";
import { HOME_TASK_SUBAGENTS, HOME_TASK_STATUS_RUN_LIMIT, homeTaskSubagentLaunches, homeTaskSubagentsProjection, parseHomeTaskSubagentsEntry, type HomeTaskSubagentRuns, type HomeTaskSubagents } from "../delegation/task-subagents.js";
import type { HomeTaskCheckin, HomeTaskCounts, HomeTaskDisplay, HomeTaskPage, HomeTaskSummary, HomeTaskWaitFor } from "../../protocol/types.js";
import { basename } from "node:path";
import { TRON_ASK_USER_INTERRUPTED } from "../../extensions/tron-ask-user-contract.js";
import { abortableRead } from "../../util/abortable-read.js";
import { hostAdmission, type HostMemory } from "../../foundation/host-memory.js";
import { HostPressure, type HostPressureDiagnostic } from "./host-pressure.js";
import { ProgressLiveness } from "../delegation/progress-liveness.js";
import { TaskCommandSweep, type HeavyProcessKind, type TaskCommandDiagnostic } from "./task-command-sweep.js";
import { readTaskHistory } from "./task-history.js";

interface ListFlight { result: Promise<HomeTaskPage>; readers: number; controller: AbortController }

const CONTROL_REFUSAL_REASONS: ReadonlyMap<string, TaskControlRefusalReason> = new Map([
  ["Stale or terminal task operation", "stale-operation"],
  ["Task has no live worker; stop settles it", "no-live-worker"],
  ["Invalid task steering text", "invalid-steering-text"],
  ["Stale or settled task operation cannot accept steering", "steer-not-admitted"],
  ["Task operation changed before Stop", "operation-changed"],
  ["Task operation changed before Interrupt", "operation-changed"],
]);

export type TaskDiagnostic =
  | TaskWorkerDiagnostic
  | TaskAuthorizationDiagnostic
  | TaskStoreDiagnostic
  | { event: "home.task.detached-work"; taskHash: string; operationHash: string; reason: "detached-work-outlived-task" }
  | { event: "home.task.subagents"; taskHash: string; operationHash: string; started: number; stoppedAtEnd: number | null; noticesUndelivered: number }
  | { event: "home.task.transition"; taskHash: string; revision: number; transition: TaskRecord["lifecycle"]; reason: string; operationHash: string | null; errorCode?: string; failureCause?: TaskFailureCause }
  | { event: "home.task.history-summary"; taskHash: string; counts: { lineages: number; operations: number; resumes: number; complete: number; rootCreatedAtMs: number } }
  | { event: "home.task.checkin"; taskHash: string; operationHash: string; revision: number }
  | { event: "home.task.stall"; taskHash: string; operationHash: string; idleMs: number }
  | { event: "home.task.spend"; taskHash: string; spendReference: string; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number }
  | { event: "home.task.dispatch-stage"; taskHash: string; stage: TaskDispatchStage; outcome: "slow" | "timeout" | "cancelled" | "abandon-failed"; durationMs: number }
  | HostPressureDiagnostic
  | TaskCommandDiagnostic
  | { event: "home.task.runaway-stop"; taskHash: string; operationHash: string; elapsedMs: number; cancelAndJoin: "joined" | "failed"; spendReference: string };
type TaskRecoveryStatus = { available: true } | { available: false; reason: TaskStoreCode | "not-started" };
export interface TaskWorkerChoice {
  model?: { provider: string; id: string };
  thinking?: ModelThinkingLevel;
}
export interface TaskPolicy {
  canonicalTarget(target: string): Promise<string>;
  hostMemory(): Promise<HostMemory>;
  modelQueues(): Promise<TaskModelQueues>;
  admitChoice(choice: TaskWorkerChoice): Promise<TaskWorkerChoice>;
  readonly runningLimit?: number;
}
export interface TaskResultInbox {
  publish(taskId: string): Promise<void>;
  publishStall(taskId: string): Promise<void>;
}
export interface TaskDispatchRequest extends TaskWorkerChoice {
  taskId: string; intent: string; target: string; title?: string; reason?: string; tools?: readonly string[];
  provenance?: { model: Pick<FixedSetting, "via" | "reason">; thinking: Pick<FixedSetting, "via" | "reason"> };
  modelQueues?: TaskModelQueues;
}
export interface TaskOwnerSettlement {
  taskId: string; sessionId: string; operationId: string;
  markerEntryId: string; terminalEntryId: string; settlementEntryId: string; stoppedAtEnd: number;
}
type TaskStatus<P extends TaskParent> = Omit<TaskRecord<P>, "checkins"> & HomeTaskDisplay & { checkins: HomeTaskCheckin[]; workerModel: { provider: string; id: string } | null; subagents: HomeTaskSubagents; subagentRuns: HomeTaskSubagentRuns; ownerSettlement: TaskOwnerSettlement | null };
export interface TaskControlRow {
  taskId: string;
  title: string;
  state: "starting" | "running" | "settled";
  outcome: string | null;
  reason?: string;
  failureCause?: TaskFailureCause;
  detail?: string;
  sessionId: string | null;
  operationId: string | null;
  resumes?: string;
  continuedAs?: string;
  updatedAt: string;
  checkins: HomeTaskCheckin[];
  waitingFor?: HomeTaskWaitFor;
  heavy?: true;
  lastEntryAt?: string;
  runningTool?: HomeTaskRunningTool;
}
interface HomeTaskRunningTool { name: string; startedAt: string }
interface LiveOperation {
  taskId: string; sessionId: string; operationId: string; reports: HomeTaskReportOwner;
  heavy: boolean; heavyClaim: boolean; heavyDone: number; waitBaseline: number; waitSince: number; checkins: number; stalledSince?: string;
}
const HOME_TASK_STALL_SWEEP_MS = 60_000;

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length]!;
}
export interface TaskResumeRequest extends TaskWorkerControl { text?: string }

export function successorTaskId(taskId: string): string {
  const match = /^(.*)\.resume-([1-9][0-9]{0,5})$/u.exec(taskId);
  const next = match ? `${match[1]}.resume-${Number(match[2]) + 1}` : `${taskId}.resume-1`;
  if (next.length > 160) throw new GatewayError("conflict", "Task lineage is too long to resume again");
  return next;
}

interface InterruptedQuestion { title: string; questions: unknown[] }
function interruptedQuestion(run: readonly FileEntry[]): InterruptedQuestion | undefined {
  const entry = run.findLast(candidate => candidate.type === "custom" && candidate.customType === TRON_ASK_USER_INTERRUPTED);
  const data = entry?.type === "custom" ? entry.data as { title?: unknown; questions?: unknown } : undefined;
  return data && typeof data.title === "string" && Array.isArray(data.questions) && data.questions.length > 0
    ? { title: data.title, questions: data.questions } : undefined;
}

function resumeBrief(previous: TaskRecord<TaskParent>, instructions: readonly string[], pending: InterruptedQuestion | undefined): string {
  const parts = [`Continue Home task ${previous.taskId} in place. It stopped (${previous.terminalEvidence?.outcome ?? "unknown"}: ${previous.terminalEvidence?.reason ?? "unknown"}); this is the same worker session, so its worktree and branch are still yours. Pick up exactly where it stopped: re-check the state you were in before acting.`];
  if (instructions.length === 1) parts.push(`Instruction:\n${instructions[0]}`);
  else if (instructions.length > 1) parts.push(`Instructions, oldest first (the earlier ones never reached you because a previous resume was refused):\n\n${instructions.join("\n\n---\n\n")}`);
  if (pending) {
    let question = JSON.stringify({ title: pending.title, questions: pending.questions }, null, 2);
    if (Buffer.byteLength(question) > 24 * 1024) question = `${question.slice(0, 24 * 1024)}\n(truncated)`;
    parts.push(`Your last ask_user question was interrupted before it was answered. Unless the instruction above already answers it, ask it again with ask_user, unchanged, before you continue:\n${question}`);
  }
  return parts.join("\n\n");
}
export interface TaskHandle<P extends TaskParent = HomeParent> { taskId: string; sessionId: string; operationId: string; completion: Promise<TaskRecord<P>> }
interface TaskLaunch<P extends TaskParent> {
  task: TaskRecord<P>; authority: Awaited<ReturnType<TaskAuthorization["authorize"]>>;
  input: TaskDispatchRequest; title: string | undefined;
  choice: TaskWorkerChoice; deferredThinking: TaskDispatchRequest["thinking"];
  resume?: { sessionId: string; images: ImageContent[]; exceptWorkToken?: string };
  operationId?: string;
}
const reportDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
export type TaskDispatchStage = "choice" | "setup" | "lookup" | "host-memory" | "target" | "create"
  | "authorize" | "restore-epoch" | "create-worker" | "configure-worker" | "bind";
export const TASK_DISPATCH_STAGE_DEADLINE_MS = 60_000;
const TASK_DISPATCH_STAGE_SLOW_MS = 5_000;

class TaskDispatchStageError extends GatewayError {
  constructor(readonly stage: TaskDispatchStage, readonly outcome: "timeout" | "cancelled") {
    super(outcome === "timeout" ? "busy" : "cancelled", outcome === "timeout"
      ? `Task dispatch step ${stage} did not finish in time` : `Task dispatch was stopped at ${stage}`, outcome === "timeout", { stage });
  }
}

const HOME_TASK_REFUSAL_DETAIL_CHARACTERS = 500;

function homeTaskTitle(brief: string, workerName: string | undefined): string {
  return [...workerName?.trim() || taskTitle(brief)].slice(0, TASK_TITLE_CHARACTERS).join("");
}

function assistantText(entry: FileEntry | undefined): string {
  return entry?.type === "message" && entry.message.role === "assistant"
    ? entry.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("") : "";
}

function providerFailure(message: AssistantMessage | undefined): TaskFailureCause | undefined {
  return message?.stopReason === "error"
    ? isUsageLimitError(message.errorMessage) ? "provider-usage-limit" : "provider-error"
    : undefined;
}

export type TaskHostReading = "unavailable" | {
  sampledAt: string;
  cpuBusyPercent: number | "unavailable";
  memoryFreePercent: number | "unavailable";
  simulatorsBooted: number | "unavailable";
  heavy: Record<string, readonly HeavyProcessKind[] | "unavailable">;
};

const rowUpdatedAt = (task: TaskRecord<TaskParent>, lastEntryAt: string | undefined): number =>
  Math.max(task.updatedAt, lastEntryAt ? Date.parse(lastEntryAt) || 0 : 0);
const currentCheckins = (task: TaskRecord<TaskParent>): HomeTaskCheckin[] =>
  (task.checkins ?? []).filter(checkin => checkin.operationId === task.operationId).slice(-HOME_TASK_CHECKIN_VISIBLE);

function workerParent(task: TaskParent): { homeId: string; generation: number } | { parentSessionId: string } {
  return "parent" in task ? { parentSessionId: task.parent.sessionId } : { homeId: task.homeId, generation: task.generation };
}
const sameWorkerParent = (task: TaskParent, value: Record<string, unknown>) =>
  Object.entries(workerParent(task)).every(([key, expected]) => value[key] === expected);

export class TaskOperations<P extends TaskParent = HomeParent> {
  private readonly listFlights = new Map<string, ListFlight>();
  private readonly running = new Set<string>();
  private readonly live = new Map<string, LiveOperation>();
  private readonly settled = new Set<string>();
  private readonly settledWaiters = new Map<string, Set<() => void>>();
  private stallTimer: NodeJS.Timeout | undefined;
  private readonly liveness = new ProgressLiveness();
  private readonly pressure: HostPressure;
  readonly commands: TaskCommandSweep;
  private readonly setup = new AsyncMutex();
  private recovery: Promise<TaskRecoveryStatus> | undefined;
  constructor(readonly store: TaskStore<P>, readonly authorization: TaskAuthorization,
    private readonly sessions: SessionOperations, private readonly diagnostic: ((record: TaskDiagnostic) => void) | undefined,
    private readonly inbox: TaskResultInbox, private readonly policy: TaskPolicy,
    private readonly decisionWait: (decisionId: string, sessionId: string) => "open" | "closed" | "foreign" = () => "foreign",
    private readonly decisionWaitChanged: (decisionId: string) => void = () => {}) {
    this.pressure = new HostPressure(record => this.diagnostic?.(record));
    this.commands = new TaskCommandSweep({ running: taskId => this.running.has(taskId),
      record: async taskId => { const task = await this.store.read(taskId); return task && { terminal: task.lifecycle === "terminal", sessionId: task.sessionId }; } },
    record => this.diagnostic?.(record));
  }

  recover(): Promise<TaskRecoveryStatus> {
    return this.recovery ??= this.recoverOwned().then(() => {
      if (this.store.parentSessionId !== undefined) return { available: true as const };
      this.commands.start();
      this.stallTimer ??= setInterval(() => void this.sweepStalls().catch(() => {}), HOME_TASK_STALL_SWEEP_MS);
      this.stallTimer.unref();
      return { available: true as const };
    }, error => {
      const reason = error instanceof TaskStoreError ? error.code : "unsafe-state";
      if (!(error instanceof TaskStoreError)) this.diagnostic?.({ event: "home.task.store-refused", reason });
      return { available: false as const, reason };
    });
  }

  recoveryStatus(): Promise<TaskRecoveryStatus> {
    return this.recovery ?? Promise.resolve({ available: false, reason: "not-started" });
  }

  async assertAvailable(): Promise<void> {
    const result = await this.recoveryStatus();
    if (!result.available) throw new GatewayError("conflict", "Home task recovery is unavailable", false, { reason: result.reason });
  }

  private async recoverOwned(): Promise<void> {
    await this.store.removeAbandonedTemporaries();
    const workers: Array<[string, string]> = [];
    const successors: Array<[string, string]> = [];
    try {
      for await (const task of this.store.records()) {
        if (task.sessionId) (task.resumes ? successors : workers).push([task.sessionId, task.taskId]);
        await this.recoverTask(task);
      }
    } finally {
      const sessions = [...workers, ...successors];
      if (sessions.length > 0 && this.store.parentSessionId === undefined) this.sessions.recordTaskWorkers(sessions);
      else if (sessions.length > 0) this.sessions.recordChildTaskSessions(sessions.map(([sessionId]) => sessionId));
    }
  }

  private async recoverTask(task: TaskRecord<P>): Promise<void> {
    if (task.lifecycle !== "terminal") await this.reconcile(task, "cold");
    else if (task.wake?.push === "pending") {
      await this.inbox.publish(task.taskId);
    }
    if (task.sessionId && task.operationId) await this.sessions.clearOwnedOperationMarker(task.sessionId, task.operationId);
  }

  private async reconcile(task: TaskRecord<P>, origin: "cold" | "live", detail?: string): Promise<TaskRecord<P>> {
    const reasons = origin === "cold"
      ? { report: "cold-explicit-report", none: "cold-no-report", unavailable: "cold-evidence-unavailable" }
      : { report: "explicit-report", none: "settlement-failed", unavailable: "evidence-unavailable" };
    let report: HomeTaskReport | undefined;
    let entryId: string | undefined;
    let spend = task.spend;
    let entryIds: string[] = [];
    let reason = reasons.none;
    let failureCause: TaskFailureCause | undefined;
    let evidenceRead = false;
    let detached = false;
    if (task.lifecycle === "active" && task.sessionId && task.operationId) {
      try {
        const entries = await this.sessions.readTaskEvidence(task.sessionId);
        const evidence = await this.reportEvidence(task, entries);
        report = evidence?.report; entryId = evidence?.entryId;
        const runEntries = homeTaskOperationSpan(entries, task.operationId).run;
        const observed = taskSpend(runEntries);
        if (spend && (taskPromptTokens(observed) < taskPromptTokens(spend) || observed.outputTokens < spend.outputTokens)) throw new Error("Canonical spend regressed");
        spend = observed;
        const last = runEntries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
        entryIds = entryId ? [entryId] : last ? [last.id] : [];
        if (report) reason = reasons.report;
        else failureCause = providerFailure(last?.type === "message" && last.message.role === "assistant" ? last.message : undefined);
        const asyncDirs = homeTaskSubagentLaunches(runEntries).flatMap(launch => launch.asyncDir ? [launch.asyncDir] : []);
        homeTaskSubagentsProjection(entries, task.operationId);
        detached = (await this.sessions.delegation.liveSubagentRuns(asyncDirs)).length > 0;
        if (detached) this.diagnostic?.({ event: "home.task.detached-work", taskHash: hash(task.taskId), operationHash: hash(task.operationId), reason: "detached-work-outlived-task" });
        evidenceRead = true;
      } catch (error) {
        if (error instanceof TaskStoreError) throw error;
        report = undefined; entryId = undefined; entryIds = []; reason = reasons.unavailable; failureCause = undefined;
      }
    }
    const final = await this.store.update(task.taskId, current => {
      if (current.lifecycle === "terminal" || current.operationId !== task.operationId) throw new GatewayError("conflict", "Task settled or changed during reconciliation");
      const stopped = evidenceRead && !report && !detached && current.stopIntent !== null;
      const settledReason = detached ? "detached-work-outlived-task" : stopped ? "task-stop" : reason;
      return { ...current, lifecycle: "terminal", spend, wake: taskResultWake(current),
        reportRef: report && entryId ? { resultId: report.resultId, sessionId: task.sessionId!, entryId, digest: reportDigest(report) } : null,
        terminalEvidence: { outcome: detached ? "unknown" : stopped ? "interrupted" : report?.outcome ?? "unknown", sessionId: task.sessionId, entryIds,
          reason: settledReason, ...(!stopped && failureCause ? { failureCause } : {}), ...(detail ? { detail: [...detail].slice(0, HOME_TASK_REFUSAL_DETAIL_CHARACTERS).join("") } : {}) } };
    });
    this.transition(final, final.terminalEvidence!.reason);
    await this.inbox.publish(task.taskId);
    return final;
  }

  private async reportEvidence(task: TaskRecord<P>, entries: readonly FileEntry[]): Promise<{ report: HomeTaskReport; entryId: string } | undefined> {
    const ofOperation = (entry: FileEntry) => entry.type === "custom" && (entry.data as { operationId?: unknown } | null)?.operationId === task.operationId;
    const markers = entries.filter(entry => entry.type === "custom" && entry.customType === HOME_TASK_MARKER && ofOperation(entry));
    if (markers.length !== 1 || markers[0]?.type !== "custom" || !task.sessionId) throw new GatewayError("conflict", "Task marker is missing or contradictory");
    await this.validateMarkerEvidence(task.sessionId, markers[0].data);
    const reports = entries.filter(entry => entry.type === "custom" && entry.customType === HOME_TASK_REPORT && ofOperation(entry));
    if (reports.length > 1) throw new GatewayError("conflict", "Conflicting canonical task reports");
    const entry = reports[0];
    if (!entry || entry.type !== "custom") return undefined;
    const report = parseHomeTaskReport(entry.data);
    if (entries.indexOf(entry) <= entries.indexOf(markers[0]) || report.taskId !== task.taskId
      || !sameWorkerParent(task, report as unknown as Record<string, unknown>) || report.operationId !== task.operationId || report.sessionId !== task.sessionId) throw new GatewayError("conflict", "Task report reference is contradictory");
    return { report, entryId: entry.id };
  }

  async start(identity: P, request: TaskDispatchRequest, signal?: AbortSignal, approval?: TaskGrantApproval): Promise<TaskHandle<P>> {
    if (signal?.aborted) throw new TaskDispatchStageError("choice", "cancelled");
    await this.assertAvailable();
    const registry = this.sessions.administrativeWorkRegistry;
    const work = registry.begin({ kind: "queued-mutation", hostEpoch: registry.runtimeEpoch });
    try { return await this.startOwned(identity, request, work, signal, approval); }
    catch (error) { work.settle(); throw error; }
  }

  private async stage<T>(stage: TaskDispatchStage, taskId: string, signal: AbortSignal | undefined,
    run: () => Promise<T>, abandon?: (value: T) => unknown): Promise<T> {
    if (signal?.aborted) throw this.stageRefused(stage, taskId, "cancelled", 0);
    const started = Date.now();
    const step = run();
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
    const refused = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(this.stageRefused(stage, taskId, "timeout", Date.now() - started)), TASK_DISPATCH_STAGE_DEADLINE_MS);
      stop = () => reject(this.stageRefused(stage, taskId, "cancelled", Date.now() - started));
      signal?.addEventListener("abort", stop, { once: true });
    });
    try {
      const value = await Promise.race([step, refused]);
      const durationMs = Date.now() - started;
      if (durationMs >= TASK_DISPATCH_STAGE_SLOW_MS) {
        this.diagnostic?.({ event: "home.task.dispatch-stage", taskHash: hash(taskId), stage, outcome: "slow", durationMs });
      }
      return value;
    } catch (error) {
      if (error instanceof TaskDispatchStageError) void step.then(value => abandon?.(value), () => {}).catch(() => {
        this.diagnostic?.({ event: "home.task.dispatch-stage", taskHash: hash(taskId), stage, outcome: "abandon-failed", durationMs: Date.now() - started });
      });
      throw error;
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener("abort", stop);
    }
  }

  private stageRefused(stage: TaskDispatchStage, taskId: string, outcome: "timeout" | "cancelled", durationMs: number) {
    this.diagnostic?.({ event: "home.task.dispatch-stage", taskHash: hash(taskId), stage, outcome, durationMs });
    return new TaskDispatchStageError(stage, outcome);
  }

  private async refuseAdmission(task: { taskId: string }, reason: "admission-cancelled" | "admission-timeout"): Promise<void> {
    const final = await this.store.update(task.taskId, current => current.lifecycle === "terminal" ? current : {
      ...current, lifecycle: "terminal", wake: taskResultWake(current),
      terminalEvidence: { outcome: "unknown", sessionId: current.sessionId, entryIds: [], reason } });
    this.transition(final, reason);
    await this.inbox.publish(final.taskId);
  }

  async resume(identity: P, request: TaskResumeRequest,
    options: { signal?: AbortSignal; exceptWorkToken?: string; images?: ImageContent[]; approval?: TaskGrantApproval } = {}): Promise<TaskHandle<P> & { operationId: string }> {
    const { signal } = options;
    if (signal?.aborted) throw new TaskDispatchStageError("choice", "cancelled");
    await this.assertAvailable();
    const registry = this.sessions.administrativeWorkRegistry;
    const work = registry.begin({ kind: "queued-mutation", hostEpoch: registry.runtimeEpoch });
    try { return await this.resumeOwned(identity, request, work, options); }
    catch (error) { work.settle(); throw error; }
  }

  private async resumeOwned(identity: P, request: TaskResumeRequest, work: GatewayWorkHandle,
    options: { signal?: AbortSignal; exceptWorkToken?: string; images?: ImageContent[]; approval?: TaskGrantApproval }): Promise<TaskHandle<P> & { operationId: string }> {
    const { signal } = options;
    const text = request.text?.trim();
    if (typeof request.taskId !== "string" || typeof request.operationId !== "string"
      || (request.text !== undefined && (typeof request.text !== "string" || Buffer.byteLength(request.text) > 32768))) throw new GatewayError("invalid_request", "Invalid task resume");
    const previous = await this.store.read(request.taskId).catch(error => {
      if (error instanceof TaskStoreError && error.code === "not-initialized") return undefined;
      throw error;
    });
    if (!previous) throw new GatewayError("not_found", "No task with this id");
    if (parentOf(previous) !== parentOf(identity)) throw new GatewayError("conflict", "Home task identity changed");
    if (previous.lifecycle !== "terminal" || previous.operationId !== request.operationId || !previous.sessionId)
      throw new GatewayError("conflict", "Only a settled task with a worker session can be resumed in place");
    const sessionId = previous.sessionId;
    const carried: string[] = [];
    let taskId = successorTaskId(previous.taskId);
    for (;;) {
      const existing = await this.stage("lookup", taskId, signal, () => this.store.read(taskId));
      if (!existing) break;
      if (existing.lifecycle !== "terminal" || existing.operationId !== null || existing.resumes?.taskId !== previous.taskId) {
        throw new GatewayError("conflict", `Task was already resumed as ${taskId}`);
      }
      if (existing.resumes.instruction) carried.push(existing.resumes.instruction);
      taskId = successorTaskId(taskId);
    }
    const instructions = [...carried, ...(text ? [text] : [])];
    const epoch = await this.stage("setup", taskId, signal, () => this.store.restoreEpoch());
    const entries = await this.sessions.readTaskEvidence(sessionId, { appendStable: true });
    const brief = resumeBrief(previous, instructions, interruptedQuestion(homeTaskOperationSpan(entries, previous.operationId!).run));
    const task = await this.create(taskId, signal, {
      version: 1, taskId, revision: 1, ...parentFields(identity), wake: null,
      intent: { text: brief }, intentDigest: taskIntentDigest(brief), target: previous.target,
      grantRef: null, scopeRef: null, lifecycle: "pending", sessionId: null, operationId: null,
      stopIntent: null, spend: null, reportRef: null, terminalEvidence: null,
      resumes: { taskId: previous.taskId, operationId: previous.operationId!, ...(text ? { instruction: text } : {}) },
    } as TaskWrite<P>);
    this.transition(task, "created");
    let authority: Awaited<ReturnType<TaskAuthorization["authorize"]>>;
    try {
      authority = await this.authorizeTask(task, epoch, signal, options.approval);
      if (epoch !== await this.stage("restore-epoch", taskId, signal, () => this.store.restoreEpoch())) throw new GatewayError("conflict", "Task namespace identity changed during admission");
    } catch (error) { await this.admissionFailed(task, error); throw error; }
    const operationId = `task-${randomUUID()}`;
    const handle = await this.admit({ task, authority, input: { taskId, intent: brief, target: task.target }, title: undefined, choice: {}, deferredThinking: undefined,
      resume: { sessionId, images: options.images ?? [], ...(options.exceptWorkToken ? { exceptWorkToken: options.exceptWorkToken } : {}) }, operationId }, work, signal);
    return { ...handle, sessionId, operationId };
  }

  private create(taskId: string, signal: AbortSignal | undefined, record: TaskWrite<P>): Promise<TaskRecord<P>> {
    return this.stage("create", taskId, signal, () => this.store.put(record, null).catch(async error => {
      if (error instanceof TaskStoreError && error.code === "publication-uncertain") await this.admissionFailed(record, error).catch(() => {});
      throw error;
    }), created => { this.transition(created, "created"); void this.refuseAdmission(created, "admission-cancelled").catch(() => {}); });
  }

  private async authorizeTask(task: TaskRecord<P>, epoch: string, signal: AbortSignal | undefined, approval: TaskGrantApproval | undefined) {
    const request = { intentDigest: task.intentDigest, target: task.target, authorizationScope: "full-work" as const, restoreEpoch: epoch };
    try { return await this.stage("authorize", task.taskId, signal, () => this.authorization.authorize(request)); }
    catch (error) {
      if (!(error instanceof TaskAuthorizationError) || error.code !== "grant-required" || !error.requestId || !approval) throw error;
      const requestId = error.requestId;
      if ((await this.authorization.list()).decisions.some(decision => decision.requestId === requestId)) throw error;
      const grant = async (decisionId: string) => {
        await this.decideGrant(requestId, { decisionId, approved: true, expiresAt: Date.now() + TASK_GRANT_USE_MS });
        return this.authorization.authorize(request);
      };
      if ("maintainerCommand" in approval) return grant(approval.maintainerCommand);
      const brief = task.intent.text.replace(/\s+/gu, " ").trim();
      const review = changeReview({ subject: "home.task.grant", requestId }, { title: `Allow Home task ${task.taskId} once`, requiresTap: true,
        reason: "No standing scope covers this task; Home asks for one exact run.", items: [
          { label: "Task", before: "Not authorized", after: `One full-work run of ${task.taskId}`, exact: JSON.stringify({ requestId, intentDigest: task.intentDigest }) },
          { label: "Project", before: "No grant", after: task.target },
          { label: "Brief", before: "—", after: brief.length <= 400 ? brief : `${brief.slice(0, 399)}…`, detail: "The exact brief digest binds this tap." },
        ] });
      const authority = await approval.confirm(review, acceptance => grant(acceptance.commandId));
      if (!authority) throw new GatewayError("conflict", "The maintainer declined this task grant; nothing ran");
      return authority;
    }
  }

  private async startOwned(identity: P, request: TaskDispatchRequest, work: GatewayWorkHandle, signal: AbortSignal | undefined, approval?: TaskGrantApproval): Promise<TaskHandle<P>> {
    const input = structuredClone(request);
    const keys = Object.keys(input);
    if (!["taskId", "intent", "target"].every(key => keys.includes(key)) || keys.some(key => !["taskId", "intent", "target", "model", "thinking", "title", "reason", "provenance", "modelQueues", "tools"].includes(key))
      || (input.tools === undefined) !== (this.store.parentSessionId === undefined)
      || (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.some(name => typeof name !== "string")))
      || typeof input.taskId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(input.taskId)
      || typeof input.intent !== "string" || !input.intent.trim() || Buffer.byteLength(input.intent) > 65536) throw new GatewayError("invalid_request", "Invalid task intent");
    const title = typeof input.title === "string" ? input.title.trim() : undefined;
    if (input.title !== undefined && (!title || [...title].length > TASK_TITLE_CHARACTERS)) throw new GatewayError("invalid_request", "Invalid task title");
    const deferredThinking = input.provenance && !input.model ? input.thinking : undefined;
    const taskId = input.taskId;
    const choice = await this.stage("choice", taskId, signal, () => this.policy.admitChoice(deferredThinking === undefined ? input : {}));
    const epoch = await this.stage("setup", taskId, signal, () => this.setup.run(async () => {
      const created = await this.store.initialize();
      const current = await this.store.restoreEpoch();
      if (created || (this.store.parentSessionId !== undefined && (await this.store.authorization.load()).scopes.length === 0)) await this.authorization.enableInitialScope(current);
      return current;
    }));
    if (await this.stage("lookup", taskId, signal, () => this.store.read(taskId))) throw new GatewayError("conflict", "Task already exists; accepted work is never replayed");
    const target = await this.stage("target", taskId, signal, () => this.policy.canonicalTarget(input.target));
    let task = await this.create(taskId, signal, {
      version: 1, taskId, revision: 1, ...parentFields(identity), wake: null,
      intent: { text: input.intent }, intentDigest: taskIntentDigest(input.intent), target, ...(title && this.store.parentSessionId !== undefined ? { title: title.replace(/\s*[\r\n]+\s*/gu, " ") } : {}),
      grantRef: null, scopeRef: null, lifecycle: "pending", sessionId: null, operationId: null,
      stopIntent: null, spend: null, reportRef: null, terminalEvidence: null,
    } as TaskWrite<P>);
    this.transition(task, "created");
    let authority: Awaited<ReturnType<TaskAuthorization["authorize"]>>;
    try {
      authority = await this.authorizeTask(task, epoch, signal, approval);
      if (epoch !== await this.stage("restore-epoch", taskId, signal, () => this.store.restoreEpoch())) throw new GatewayError("conflict", "Task namespace identity changed during admission");
    } catch (error) { await this.admissionFailed(task, error); throw error; }
    return this.admit({ task, authority, input, title, choice, deferredThinking }, work, signal);
  }

  private async admit(launch: TaskLaunch<P>, work: GatewayWorkHandle, signal: AbortSignal | undefined): Promise<TaskHandle<P>> {
    try {
      await this.stage("host-memory", launch.task.taskId, signal, () => this.setup.run(async () => {
        const limit = this.policy.runningLimit;
        if (limit !== undefined && this.running.size >= limit) throw new GatewayError("conflict", `At most ${limit} child tasks run at once`);
        const memory = await this.policy.hostMemory();
        if (hostAdmission(memory) !== "admit") throw new GatewayError("conflict", `Host memory pressure is ${memory.pressure}; start the task once it returns to normal`);
        this.running.add(launch.task.taskId);
      }), () => { this.releaseSlot(launch.task.taskId); });
    } catch (error) { await this.admissionFailed(launch.task, error); throw error; }
    return this.launch(launch, work, signal);
  }

  private async launch(launch: TaskLaunch<P>, work: GatewayWorkHandle, signal: AbortSignal | undefined): Promise<TaskHandle<P>> {
    let { task } = launch;
    const { authority, input, title, choice, deferredThinking } = launch;
    const taskId = task.taskId;
    let lease: Awaited<ReturnType<SessionOperations["acquireOwnedSessionLease"]>> | undefined;
    let deadline: OwnedOperationDeadline | undefined;
    let admissionReport: HomeTaskReportOwner | undefined;
    const dispatch = this.sessions.delegation;
    try {
      const operationId = launch.operationId ?? `task-${randomUUID()}`;
      const child = this.store.parentSessionId !== undefined;
      const reports = new HomeTaskReportOwner({ taskId: task.taskId, ...workerParent(task), operationId }, async () => {
        await this.store.update(task.taskId, current => {
          if (current.lifecycle !== "active" || current.operationId !== operationId) throw new GatewayError("conflict", "Task operation changed before Stop");
          return current.stopIntent ? current : { ...current, stopIntent: { operationId, requestedAt: new Date().toISOString() } };
        });
        this.diagnostic?.({ event: "home.task.control", taskHash: hash(task.taskId), operationHash: hash(operationId), action: "stop", disposition: "persisted" });
        await cancellation("task-stop");
      }, async (sessionId, request) => {
        const wait = request.waitFor;
        const targetSettled = wait?.task !== undefined && await this.waitTargetSettled(task.taskId, wait);
        let accepted!: HomeTaskCheckin;
        const saved = await this.store.update(task.taskId, current => {
          if (current.lifecycle !== "active" || current.stopIntent || current.operationId !== operationId || current.sessionId !== sessionId) throw new GatewayError("conflict", "Check-in operation is no longer active");
          accepted = { ...request, id: randomUUID(), taskId: current.taskId, sessionId, operationId, at: new Date().toISOString() };
          return { ...current, checkins: [...current.checkins ?? [], accepted].slice(-HOME_TASK_CHECKIN_LIMIT) };
        });
        const live = this.live.get(saved.taskId);
        if (live?.operationId === operationId) live.checkins++;
        this.diagnostic?.({ event: "home.task.checkin", taskHash: hash(saved.taskId), operationHash: hash(operationId), revision: saved.revision });
        return { checkin: accepted, reply: this.checkinAccepted(task.taskId, reports, accepted, targetSettled) };
      }, async text => {
        const live = this.live.get(task.taskId);
        if (!live) return true;
        try { await this.sessions.delegation.steerWorker(live.sessionId, { taskId: task.taskId, operationId }, text, "gateway", "Wait released"); return true; }
        catch { return false; }
      }, decisionId => this.decisionWaitChanged(decisionId));
      admissionReport = reports;
      const resume = launch.resume;
      lease = resume
        ? await this.stage("create-worker", taskId, signal, () => dispatch.resumeWorker(resume.sessionId, reports, resume.exceptWorkToken), late => dispatch.abandonWorker(late, reports))
        : await this.stage("create-worker", taskId, signal, () => dispatch.createWorker(task.target, reports), late => dispatch.abandonWorker(late, reports));
      const { slot } = lease;
      if (resume && child) await this.stage("configure-worker", taskId, signal, async () => {
        const recorded = slot.settingsSessionLayer().fixed!["tools.active"]!;
        reports.childTools = recorded.value as string[];
        await slot.setTools([...reports.childTools], undefined, recorded);
      });
      if (!resume) await this.stage("configure-worker", taskId, signal, async () => {
      if (title) await slot.rename(title);
      await slot.setHomeTaskModelQueues(input.modelQueues ?? await this.policy.modelQueues());
      const fixedAt = (value: unknown, field: "model" | "thinking"): FixedSetting => ({ value,
        from: "delegate", at: new Date().toISOString(), ref: randomUUID(), ...input.provenance?.[field] });
      const fixed = slot.settingsSessionLayer().fixed ?? {};
      const projectWins = (field: "model" | "thinking", key: string) => input.provenance !== undefined
        && input.provenance[field]?.via !== "home-explicit" && fixed[key]?.from === "project";
      const model = choice.model ?? (input.provenance ? slot.snapshot().model ?? undefined : undefined);
      const applyModel = model && !projectWins("model", "model.ref[role=chat]");
      if (applyModel) await slot.setModel(model.provider, model.id, undefined, undefined, fixedAt(model, "model"));
      const running = applyModel ? model : slot.snapshot().model ?? undefined;
      const requestedThinking = projectWins("thinking", "model.thinking[role=chat]") ? undefined : choice.thinking ?? deferredThinking;
      const definition = running ? slot.modelRuntime.getModel(running.provider, running.id) : undefined;
      const thinking = requestedThinking !== undefined && definition ? clampThinkingLevel(definition, requestedThinking) : requestedThinking;
      const clamped = thinking !== requestedThinking ? `${requestedThinking} clamped to ${thinking}` : undefined;
      if (thinking !== undefined) {
        const source = fixedAt(thinking, "thinking");
        if (clamped) source.reason = [source.reason, clamped].filter(Boolean).join("; ");
        await slot.setThinking(thinking, undefined, undefined, source);
      }
      if (input.tools) {
        const registered = new Set(slot.runtime.session.getAllTools().map(tool => tool.name));
        const tools = input.tools.filter(name => registered.has(name));
        reports.childTools = tools;
        await slot.setTools(tools, undefined, { value: tools, from: "delegate", at: new Date().toISOString(), ref: randomUUID() });
      }
      });
      task = { ...task, revision: task.revision + 1, lifecycle: "active", sessionId: slot.id, operationId,
        grantRef: authority.kind === "one-use-grant" ? authority.grantId : null,
        scopeRef: authority.kind === "standing-scope" ? authority.scopeId : null };
      const bound = task;
      task = await this.stage("bind", taskId, signal, () => this.store.put(bound, bound.revision - 1),
        late => { this.transition(late, "operation-bound"); void this.refuseAdmission(late, "admission-cancelled").catch(() => {}); });
      this.transition(task, "operation-bound");
      this.commands.bind(slot.id, task.taskId);
      this.live.set(task.taskId, { taskId: task.taskId, sessionId: slot.id, operationId, reports, heavy: false, heavyClaim: false, heavyDone: 0, waitBaseline: 0, waitSince: 0, checkins: 0 });
      let resolve!: (terminal: OwnedOperationTerminal) => void;
      const terminal = new Promise<OwnedOperationTerminal>(done => { resolve = done; });
      const cancellation = async (reason = "interrupted") => {
        reports.cancel();
        await slot.ownedTurns.cancelHomeTaskOperation(operationId, reason);
      };
      deadline = dispatch.armDeadline();
      const bounded = dispatch.enforceDeadline({ operationId, completion: terminal, cancel: cancellation }, deadline);
      work.transition("foreground-agent-operation", slot.id);
      const originalText = task.intent.text;
      const admitted = slot.prompt(injectedText(originalText, child ? "worker" : "tron-home", "brief", "task"), launch.resume?.images ?? [], undefined, undefined, undefined,
        { operationId, originalText, signal: reports.signal, origin: { kind: "gateway", ownerId: task.taskId, title: child ? "Child task" : "Home task", confidence: "boundary" }, onTerminal: resolve });
      void admitted.catch(async () => {
        await cancellation("admission-refused").catch(() => {});
        if (slot.snapshot().operation?.id !== operationId) resolve({ lifecycle: "outcomeUnknown", operationId, invocationId: "admission-unknown", errorCode: "admission-refused" });
      });
      const active = task;
      const ownedLease = lease;
      const completion = (async () => {
        const outcome = await bounded;
        work.transition("terminal-receipt-persistence");
        const deadlineStopFailed = outcome.state === "deadline-stop-failed";
        if (!deadlineStopFailed) await admitted.catch(() => {});
        let reportStopFailed = false;
        try { await reports.joinStop(); } catch { reportStopFailed = true; }
        await slot.dependencies.stopChildren?.(slot.id).catch((error: unknown) => slot.emit("session.diagnostic", {
          code: "child-stop-failed", message: error instanceof Error ? error.message : String(error) }));
        const settled = await settleTaskSubagents(slot, operationId, deadline!.signal);
        await this.commands.settle(slot.id, active.taskId);
        const cut = await this.sessions.readLiveTaskEvidence(slot.id, operationId);
        const entries = cut.state === "present" ? cut.branch : [];
        const runEntries = homeTaskOperationSpan(entries, operationId).run;
        const evidence = cut.state === "present" ? await this.reportEvidence(active, cut.entries) : undefined;
        const report = evidence?.report;
        const last = runEntries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
        const lastMessage = last?.type === "message" && last.message.role === "assistant" ? last.message : undefined;
        const failureCause = report ? undefined : providerFailure(lastMessage);
        const deadlineStopped = outcome.state === "deadline-stopped";
        const detached = slot.catalogHasActiveSubagents;
        const spend = taskSpend(runEntries);
        const interruption = outcome.state !== "terminal" || outcome.terminal.lifecycle !== "interrupted" ? undefined
          : runEntries.find(entry => {
            if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) return false;
            const receipt = parseInvocationReceipt(entry.data);
            return receipt?.receiptKind === "terminal" && receipt.lifecycle === "interrupted"
              && receipt.operationId === outcome.terminal.operationId && receipt.invocationId === outcome.terminal.invocationId && receipt.sessionId === slot.id;
          });
        const interrupted = interruption !== undefined || (outcome.state === "terminal" && outcome.terminal.errorCode === TASK_STOP_WAITING);
        const lastMessageResult = child && lastMessage?.stopReason === "stop";
        const stoppedBeforeConversation = cut.state === "absent";
        if (stoppedBeforeConversation && (!cut.operationSettled || !(await this.store.read(active.taskId))?.stopIntent || deadlineStopFailed || reportStopFailed || detached)) {
          throw new GatewayError("conflict", "Task canonical evidence is unavailable");
        }
        const wait = !report && !stoppedBeforeConversation && !detached && !deadlineStopFailed && !reportStopFailed ? reports.waiting : undefined;
        const final = await this.store.update(active.taskId, current => wait ? { ...current, lifecycle: "terminal", spend, wake: taskResultWake(current), reportRef: null,
          terminalEvidence: { outcome: "needs-input", sessionId: slot.id, entryIds: last ? [last.id] : [],
            reason: current.stopIntent ? "wait-stopped" : deadlineStopped ? "wait-deadline" : !this.sessions.administrativeWorkRegistry.isAdmissionOpen ? "wait-drained" : "wait-ended",
            detail: [...`Waiting for ${homeTaskWaitText(wait)}`].slice(0, HOME_TASK_REFUSAL_DETAIL_CHARACTERS).join("") } } : { ...current, lifecycle: "terminal", spend, wake: taskResultWake(current),
          reportRef: report && evidence ? { resultId: report.resultId, sessionId: slot.id, entryId: evidence.entryId, digest: reportDigest(report) } : null,
          terminalEvidence: { outcome: stoppedBeforeConversation ? "interrupted" : detached || deadlineStopFailed || reportStopFailed ? "unknown" : report ? report.outcome : deadlineStopped || lastMessage?.stopReason === "length" ? "limited" : interrupted && current.stopIntent ? "interrupted" : lastMessageResult ? "final" : "unknown",
            sessionId: slot.id, entryIds: evidence ? [evidence.entryId] : [...(interruption ? [interruption.id] : []), ...(last ? [last.id] : [])],
            reason: stoppedBeforeConversation ? "stopped-before-conversation" : detached ? "detached-work-outlived-task" : deadlineStopFailed ? "deadline-stop-failed" : reportStopFailed ? current.stopIntent ? "task-stop-failed" : "report-stop-failed" : report ? "explicit-report" : deadlineStopped ? "deadline" : lastMessage?.stopReason === "length" ? "length" : interrupted && current.stopIntent ? "task-stop" : lastMessageResult ? "last-message" : "no-report",
            ...(failureCause && !current.stopIntent ? { failureCause } : {}) } });
        this.transition(final, final.terminalEvidence!.reason);
        if (detached) this.diagnostic?.({ event: "home.task.detached-work", taskHash: hash(final.taskId), operationHash: hash(operationId), reason: "detached-work-outlived-task" });
        const subagents = cut.state === "present" ? homeTaskSubagentsProjection(entries, operationId) : { started: 0, stoppedAtEnd: 0 };
        this.diagnostic?.({ event: "home.task.subagents", taskHash: hash(final.taskId), operationHash: hash(operationId), started: subagents.started, stoppedAtEnd: subagents.stoppedAtEnd, noticesUndelivered: settled.noticesUndelivered });
        const spendReference = `${hash(final.taskId)}:${final.revision}`;
        this.diagnostic?.({ event: "home.task.spend", taskHash: hash(final.taskId), spendReference, ...spendCounters(spend) });
        if (outcome.state === "deadline-stopped" || outcome.state === "deadline-stop-failed") this.diagnostic?.({ event: "home.task.runaway-stop", taskHash: hash(final.taskId),
          operationHash: hash(operationId), elapsedMs: outcome.elapsedMs,
          cancelAndJoin: deadlineStopped ? "joined" : "failed", spendReference });
        await dispatch.acknowledge(slot.id, operationId, ownedLease);
        await this.inbox.publish(final.taskId);
        return (await this.store.read(final.taskId))!;
      })().catch(async (error: unknown) => {
        if ((await this.store.read(active.taskId))?.lifecycle === "terminal") { await this.commands.settle(slot.id, active.taskId); throw error; }
        const final = await this.reconcile(active, "live", error instanceof Error && error.message.trim() ? error.message.trim() : "settlement failed");
        await this.commands.settle(slot.id, active.taskId);
        await dispatch.acknowledge(slot.id, operationId, ownedLease).catch(() => {});
        return final;
      }).finally(() => { deadline!.disarm(); reports.retire(); ownedLease.release(); work.settle(); this.releaseSlot(taskId); this.settleLive(taskId, reports); });
      void completion.catch(() => {});
      return { taskId: task.taskId, sessionId: slot.id, operationId, completion };
    } catch (error) {
      deadline?.disarm();
      admissionReport?.retire();
      let failure = error;
      try {
        if (lease && admissionReport) await dispatch.abandonWorker(lease, admissionReport);
        else lease?.release();
      } catch (retirementError) {
        failure = new AggregateError([error, retirementError], "Task admission and worker retirement failed");
      }
      this.releaseSlot(taskId);
      await this.admissionFailed(task, error);
      throw failure;
    }
  }

  private async admissionFailed(task: { taskId: string }, error: unknown): Promise<void> {
    if (error instanceof TaskDispatchStageError) {
      void this.refuseAdmission(task, error.outcome === "timeout" ? "admission-timeout" : "admission-cancelled")
        .catch(() => { });
      return;
    }
    const detail = error instanceof Error && error.message.trim() ? [...error.message.trim()].slice(0, HOME_TASK_REFUSAL_DETAIL_CHARACTERS).join("") : undefined;
    const final = await this.store.update(task.taskId, current => ({ ...current, lifecycle: "terminal", wake: taskResultWake(current),
      terminalEvidence: { outcome: "unknown", sessionId: current.sessionId, entryIds: [], reason: "admission-refused", ...(detail ? { detail } : {}) } }));
    this.transition(final, "admission-refused", error instanceof GatewayError ? error.code : "internal");
    await this.inbox.publish(final.taskId);
  }

  private releaseSlot(taskId: string): void {
    this.running.delete(taskId);
  }

  private settleLive(taskId: string, reports: HomeTaskReportOwner): void {
    const op = this.live.get(taskId);
    if (op?.reports === reports) {
      this.live.delete(taskId); this.liveness.forget(op.operationId);
      reports.endWait();
    }
    this.releaseWaits();
  }

  private async waitTargetSettled(taskId: string, wait: HomeTaskWaitFor): Promise<boolean> {
    const target = wait.task!;
    if (target === taskId) throw new GatewayError("invalid_request", "A task cannot wait for itself");
    const record = await this.store.read(target).catch(() => undefined);
    if (!record) throw new GatewayError("invalid_request", `No task "${target}" to wait for`);
    return record.lifecycle === "terminal";
  }

  private waitCycle(taskId: string, target: string): boolean {
    for (let next: string | undefined = target, hops = 0; next !== undefined && hops <= this.live.size; hops++) {
      const reports: HomeTaskReportOwner | undefined = this.live.get(next)?.reports;
      next = reports?.waitReleased ? undefined : reports?.waiting?.task;
      if (next === taskId) return true;
    }
    return false;
  }

  private heavyFree(taskId: string): boolean {
    return hostAdmission({ heavyHeld: [...this.live.values()].some(op => op.taskId !== taskId && (op.heavy || op.heavyClaim)) }) === "admit";
  }

  private checkinAccepted(taskId: string, reports: HomeTaskReportOwner, checkin: HomeTaskCheckin, targetSettled: boolean): string {
    const op = this.live.get(taskId);
    if (op && checkin.heavy) {
      op.heavy = checkin.heavy === "start"; op.heavyClaim = false;
      if (checkin.heavy === "done") op.heavyDone += 1;
    }
    const wait = checkin.waitFor;
    const decision = wait?.decision === undefined ? undefined : this.decisionWait(wait.decision, checkin.sessionId);
    let reply = "Check-in saved.";
    if (!wait) reply += " Continue working.";
    else if (op?.heavy) reply += " Wait refused: this task is in a heavy phase; check in heavy done first. Continue working.";
    else if (decision === "foreign") reply += ` Wait refused: decision ${wait.decision} is not an item this task posted. Continue working.`;
    else if (decision === "closed") reply += ` Decision ${wait.decision} is already closed; read it with decision list, act on its answer or decide again. Continue now.`;
    else if (wait.task !== undefined && (targetSettled || this.settled.has(wait.task))) reply += ` Task ${wait.task} has already settled; continue now.`;
    else if (wait.task !== undefined && this.waitCycle(taskId, wait.task)) reply += ` Wait refused: task ${wait.task} already waits for this task, which would make a cycle. Continue working.`;
    else if (wait.heavy && op && this.heavyFree(taskId)) { op.heavyClaim = true; reply += " A heavy slot is free: check in heavy start and continue now."; }
    else {
      const pending = reports.openWait(wait);
      if (pending === undefined && op) { op.waitBaseline = wait.task ? this.live.get(wait.task)?.heavyDone ?? 0 : 0; op.waitSince = Date.now(); op.heavyClaim = false; }
      reply += pending !== undefined ? ` ${pending}`
        : ` Waiting for ${homeTaskWaitText(wait)} in this same task. End your turn now; your next turn starts with ${wait.decision !== undefined ? "its answer" : "the release"}.`;
    }
    this.releaseWaits();
    return reply;
  }

  private releaseWaits(): void {
    for (const op of this.live.values()) {
      const wait = op.reports.waiting;
      if (wait?.task === undefined) continue;
      const target = this.live.get(wait.task);
      if (this.settled.has(wait.task)) op.reports.release(`The wait is over: task ${wait.task} has settled. Continue this task.`);
      else if (target && wait.until === "heavy-done" && target.heavyDone > op.waitBaseline) op.reports.release(`The wait is over: task ${wait.task} posted heavy done. Continue this task.`);
    }
    const waiters = [...this.live.values()].filter(op => op.reports.waiting?.heavy && !op.heavyClaim).sort((a, b) => a.waitSince - b.waitSince);
    for (const op of waiters) {
      if (!this.heavyFree(op.taskId)) break;
      op.heavyClaim = true;
      op.reports.release("The wait is over: a heavy slot is free. Check in heavy start, then run your heavy work.");
    }
  }

  private activity(taskId: string, operationId: string | null): Pick<TaskControlRow, "waitingFor" | "heavy" | "lastEntryAt" | "runningTool"> {
    const op = this.live.get(taskId);
    if (!op || op.operationId !== operationId) return {};
    const slot = this.sessions.liveRuntime(op.sessionId);
    const entries = slot?.canonicalSessionEntries() ?? [];
    const span = homeTaskOperationSpan(entries, op.operationId);
    const last = span.run.at(-1) ?? (span.index < 0 ? undefined : entries[span.index]);
    const tool = slot ? [...slot.toolExecutions.values()].filter(call => call.status === "running").at(-1) : undefined;
    const waitingFor = op.reports.waiting;
    return { ...(waitingFor ? { waitingFor: structuredClone(waitingFor) } : {}), ...(op.heavy ? { heavy: true as const } : {}),
      ...(last ? { lastEntryAt: last.timestamp } : {}),
      ...(tool ? { runningTool: { name: tool.toolName, startedAt: tool.startedAt } } : {}) };
  }

  async sweepStalls(now = Date.now()): Promise<void> {
    for (const op of [...this.live.values()]) {
      const parked = this.sessions.liveRuntime(op.sessionId)?.ownedTurns.waitingTask;
      if (op.reports.waiting || (parked && parked.wakeOperationId === undefined)) {
        delete op.stalledSince;
        if (op.reports.waitReleased && parked && parked.wakeOperationId === undefined) op.reports.parked();
        continue;
      }
      const activity = this.activity(op.taskId, op.operationId);
      const tool = [...this.sessions.liveRuntime(op.sessionId)?.toolExecutions.values() ?? []].filter(call => call.status === "running")
        .map(call => `${call.toolCallId}:${call.progressSequence}`).join(",");
      const idleSince = this.liveness.silentSince(op.operationId,
        { entry: activity.lastEntryAt, toolOutput: tool, checkins: op.checkins, cpuSeconds: this.commands.reading()?.cpuSeconds.get(op.taskId) }, now);
      if (!idleSince || op.stalledSince === idleSince) continue;
      const runningTool = activity.runningTool?.name ?? null;
      const saved = await this.store.update(op.taskId, current => current.lifecycle !== "active" || current.operationId !== op.operationId
        || (current.stall && !["acknowledged", "blocked", "outcome-unknown"].includes(current.stall.wake.state)) ? current
        : { ...current, stall: { operationId: op.operationId, idleSince, runningTool,
          wake: taskStallWake(current, op.operationId, idleSince, new Date(now).toISOString()) } });
      if (saved.stall?.idleSince === idleSince && saved.stall.operationId === op.operationId) {
        op.stalledSince = idleSince;
        this.diagnostic?.({ event: "home.task.stall", taskHash: hash(op.taskId), operationHash: hash(op.operationId), idleMs: now - Date.parse(idleSince) });
        await this.inbox.publishStall(op.taskId).catch(() => {});
      }
    }
  }

  disposeTimers(): void {
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = undefined;
  }

  workers(): { running: number } {
    return { running: this.running.size };
  }

  hostPressure() { return this.pressure.sample(); }

  hostReading(): TaskHostReading {
    const reading = this.commands.reading();
    if (!reading) return "unavailable";
    const known = <T>(value: T | undefined): T | "unavailable" => value ?? "unavailable";
    return { sampledAt: reading.sampledAt, cpuBusyPercent: known(reading.cpuBusy === undefined ? undefined : Math.round(reading.cpuBusy * 100)),
      memoryFreePercent: known(reading.memoryFreePercent), simulatorsBooted: known(reading.simulatorsBooted),
      heavy: Object.fromEntries([...this.running].sort().map(taskId => [taskId, known(reading.heavy.get(taskId))])) };
  }

  async validateWorkerMarker(sessionId: string, marker: unknown): Promise<void> {
    await this.assertAvailable();
    await this.validateMarkerEvidence(sessionId, marker);
  }

  private async validateMarkerEvidence(sessionId: string, marker: unknown): Promise<void> {
    const value = marker as Record<string, unknown>;
    const parentKeys = this.store.parentSessionId === undefined ? ["generation", "homeId"] : ["parentSessionId"];
    if (!value || Object.keys(value).sort().join(",") !== [...parentKeys, "operationId", "receiptId", "sessionId", "taskId", "version"].sort().join(",")
      || value.version !== 1 || typeof value.taskId !== "string" || value.sessionId !== sessionId) throw new GatewayError("conflict", "Invalid task marker");
    const task = await this.store.read(value.taskId);
    if (!task || task.sessionId !== sessionId || task.operationId !== value.operationId
      || !sameWorkerParent(task, value) || value.receiptId !== `task:${task.operationId}`) throw new GatewayError("conflict", "Referenced task is missing or contradictory");
  }

  async permissions() {
    await this.assertAvailable();
    const state = await this.authorization.list();
    const epoch = await this.store.restoreEpoch();
    return { ...state, needsReconfirmation: state.scopes.some(scope => scope.active && scope.restoreEpoch !== epoch) };
  }
  async revokeScope(scopeId: string) { await this.assertAvailable(); await this.authorization.revokeScope(scopeId); }
  async revokeGrant(grantId: string) { await this.assertAvailable(); await this.authorization.revokeGrant(grantId); }
  private async decideGrant(requestId: string, input: { decisionId: string; approved: boolean; expiresAt: number }) {
    await this.assertAvailable();
    return this.setup.run(async () => {
      const restoreEpoch = await this.store.restoreEpoch();
      const result = await this.authorization.recordDecisionAndGrant(requestId, { ...input, restoreEpoch }).catch(error => {
        if (error instanceof TaskAuthorizationError) throw new GatewayError("conflict", error.code);
        throw error;
      });
      if (restoreEpoch !== await this.store.restoreEpoch()) throw new GatewayError("conflict", "Task namespace changed during decision");
      return result;
    });
  }

  async reconfirmPermissions(): Promise<void> {
    await this.assertAvailable();
    await this.setup.run(async () => {
      const epoch = await this.store.restoreEpoch();
      await this.authorization.reconfirmPermissions(epoch);
      if (epoch !== await this.store.restoreEpoch()) throw new GatewayError("conflict", "Task namespace changed during reconfirmation");
    });
  }

  workerTask(sessionId: string): string | undefined {
    return [...this.live.values()].find(op => op.sessionId === sessionId && this.running.has(op.taskId))?.taskId;
  }

  async decisionWaiters(): Promise<Map<string, { taskId: string; title: string; since: string }>> {
    const waiters = new Map<string, { taskId: string; title: string; since: string }>();
    for (const op of [...this.live.values()]) {
      const decision = op.reports.waiting?.decision;
      if (decision === undefined || op.reports.waitReleased) continue;
      const task = await this.store.read(op.taskId);
      if (task?.lifecycle !== "active") continue;
      waiters.set(decision, { taskId: op.taskId, title: (await this.display(task)).title, since: new Date(op.waitSince).toISOString() });
    }
    return waiters;
  }

  async deliverToTask(taskId: string, text: string, from: "tron-home" | "maintainer" | "gateway" | "worker", title: string): Promise<boolean> {
    const live = this.live.get(taskId);
    if (!live || !this.running.has(taskId)) return false;
    try { await this.sessions.delegation.steerWorker(live.sessionId, { taskId, operationId: live.operationId }, text, from, title); return true; }
    catch { return false; }
  }

  async steer(control: TaskWorkerControl & { text: string }, from: "tron-home" | "maintainer" | "parent"): Promise<void> {
    await this.refusingControl("steer", control, async () => {
      const task = await this.activeControl(control);
      if (!this.running.has(task.taskId)) throw new GatewayError("conflict", "Task has no live worker; stop settles it");
      if (typeof control.text !== "string" || !control.text.trim() || Buffer.byteLength(control.text) > 65536) throw new GatewayError("invalid_request", "Invalid task steering text");
      await (from === "parent" ? this.sessions.delegation.steerWorker(task.sessionId!, control, control.text, "worker", "Parent steering", "task")
        : this.sessions.delegation.steerWorker(task.sessionId!, control, control.text, from, steeringTitle(from)));
    });
  }

  async interrupt(control: TaskWorkerControl & { text?: string }): Promise<{ interrupted: string[] }> {
    const interrupted = await this.refusingControl("interrupt", control, async () => {
      const task = await this.activeControl(control);
      if (!this.running.has(task.taskId)) throw new GatewayError("conflict", "Task has no live worker; stop settles it");
      if (control.text !== undefined && (typeof control.text !== "string" || !control.text.trim() || Buffer.byteLength(control.text) > 65536)) {
        throw new GatewayError("invalid_request", "Invalid task steering text");
      }
      return { taskId: task.taskId, interrupted: await this.sessions.delegation.interruptWorker(task.sessionId!, control, control.text) };
    });
    this.diagnostic?.({ event: "home.task.control", taskHash: hash(interrupted.taskId), operationHash: hash(control.operationId), action: "interrupt", disposition: "accepted", calls: interrupted.interrupted.length });
    return { interrupted: interrupted.interrupted };
  }

  async rename(task: TaskRecord<P>, title: string): Promise<{ title: string; previousTitle: string }> {
    const control = { taskId: task.taskId, ...(task.operationId === null ? {} : { operationId: task.operationId }) };
    const previousTitle = await (async () => {
      const name = title.replace(/[\r\n]+/g, " ").trim();
      if (!name || [...name].length > TASK_TITLE_CHARACTERS) {
        throw new GatewayError("invalid_request", `"title" must be 1 to ${TASK_TITLE_CHARACTERS} characters on one line`);
      }
      if (!task.sessionId) throw new GatewayError("conflict", "The task has not started a worker session yet; retry when status shows its sessionId", true);
      const previous = (await this.display(task)).title;
      await (await this.sessions.acquire(task.sessionId)).rename(name);
      return previous;
    })().catch(error => {
      if (error instanceof GatewayError) throw this.controlRefusal("rename", control, error);
      throw error;
    });
    this.diagnostic?.({ event: "home.task.control", taskHash: hash(task.taskId), operationHash: task.operationId === null ? null : hash(task.operationId), action: "rename", disposition: "accepted" });
    return { title: (await this.display(task)).title, previousTitle };
  }

  controlRefusal(action: "steer" | "interrupt" | "stop" | "rename", control: { taskId: string; operationId?: string }, error: GatewayError,
    reason: TaskControlRefusalReason = CONTROL_REFUSAL_REASONS.get(error.message) ?? error.code): GatewayError {
    this.diagnostic?.({ event: "home.task.control", taskHash: hash(control.taskId),
      ...(control.operationId === undefined ? {} : { operationHash: hash(control.operationId) }), action, disposition: "refused", reason });
    return error;
  }

  private async refusingControl<T>(action: "steer" | "interrupt" | "stop", control: TaskWorkerControl, admit: () => Promise<T>): Promise<T> {
    try {
      return await admit();
    } catch (error) {
      if (error instanceof GatewayError) throw this.controlRefusal(action, control, error);
      throw error;
    }
  }

  async releaseDrained(identity: P, text: string): Promise<{ released: string[]; refused: string[] }> {
    await this.assertAvailable();
    const parked: TaskRecord<P>[] = [];
    for await (const task of this.store.records()) {
      if (parentOf(task) === parentOf(identity) && task.lifecycle === "terminal" && task.terminalEvidence?.reason === "wait-drained" && task.sessionId && task.operationId) parked.push(task);
    }
    const released: string[] = [], refused: string[] = [];
    for (const task of parked) {
      if ((await this.latestTaskForSession(task.sessionId!))?.taskId !== task.taskId) continue;
      try { released.push((await this.resume(identity, { taskId: task.taskId, operationId: task.operationId!, text })).taskId); }
      catch { refused.push(task.taskId); }
    }
    return { released, refused };
  }

  async latestTaskForSession(sessionId: string): Promise<TaskRecord<P> | undefined> {
    await this.assertAvailable();
    let latest: TaskRecord<P> | undefined;
    for await (const task of this.store.records()) {
      if (task.sessionId !== sessionId) continue;
      if (!latest || task.createdAt > latest.createdAt || (task.createdAt === latest.createdAt && task.resumes?.taskId === latest.taskId)) latest = task;
    }
    return latest;
  }

  async stop(control: TaskWorkerControl): Promise<void> {
    const task = await this.refusingControl("stop", control, () => this.activeControl(control));
    if (!this.running.has(task.taskId)) {
      const stopped = await this.refusingControl("stop", control, () => this.store.update(task.taskId, current => {
        if (current.lifecycle !== "active" || current.operationId !== control.operationId) throw new GatewayError("conflict", "Task operation changed before Stop");
        return current.stopIntent ? current : { ...current, stopIntent: { operationId: control.operationId, requestedAt: new Date().toISOString() } };
      }));
      this.diagnostic?.({ event: "home.task.control", taskHash: hash(task.taskId), operationHash: hash(control.operationId), action: "stop", disposition: "persisted" });
      await this.reconcile(stopped, "live");
      return;
    }
    await this.refusingControl("stop", control, () => this.sessions.delegation.stopWorker(task.sessionId!, control));
  }

  async controlRow(task: TaskRecord<P>, continuedAs?: string): Promise<TaskControlRow> {
    const state: TaskControlRow["state"] = task.lifecycle === "active" ? "running" : task.lifecycle === "terminal" ? "settled" : "starting";
    const evidence = task.terminalEvidence;
    const activity = state === "running" ? this.activity(task.taskId, task.operationId) : {};
    return { taskId: task.taskId, title: (await this.display(task)).title, state, outcome: evidence?.outcome ?? null,
      ...(evidence ? { reason: evidence.reason } : {}), ...(evidence?.failureCause ? { failureCause: evidence.failureCause } : {}), ...(evidence?.detail ? { detail: evidence.detail } : {}),
      sessionId: task.sessionId, operationId: task.operationId, checkins: currentCheckins(task),
      ...activity,
      ...(task.resumes ? { resumes: task.resumes.taskId } : {}),
      ...(continuedAs ? { continuedAs } : {}), updatedAt: new Date(rowUpdatedAt(task, activity.lastEntryAt)).toISOString() };
  }

  async controlCatalog(limit: number): Promise<{ tasks: TaskControlRow[]; counts: HomeTaskCounts; more: boolean }> {
    await this.assertAvailable();
    const page = await this.store.page({ limit });
    const newestBySession = new Map<string, string>();
    const tasks: TaskControlRow[] = [];
    for (const { task } of page.items) {
      const newer = task.sessionId ? newestBySession.get(task.sessionId) : undefined;
      if (task.sessionId && !newer) newestBySession.set(task.sessionId, task.taskId);
      tasks.push(await this.controlRow(task, newer));
    }
    return { tasks, counts: page.counts, more: page.nextCursor !== undefined };
  }

  async similarTaskIds(taskId: string): Promise<string[]> {
    const wanted = taskId.toLowerCase();
    const scored: Array<{ taskId: string; createdAt: number; score: number }> = [];
    for await (const task of this.store.records()) {
      const id = task.taskId.toLowerCase();
      const score = id.includes(wanted) || wanted.includes(id) ? 0 : editDistance(id, wanted);
      if (score <= Math.max(2, Math.floor(Math.max(id.length, wanted.length) / 3))) scored.push({ taskId: task.taskId, createdAt: task.createdAt, score });
    }
    return scored.sort((a, b) => a.score - b.score || b.createdAt - a.createdAt).slice(0, 5).map(item => item.taskId);
  }

  private async activeControl(control: TaskWorkerControl): Promise<TaskRecord<P>> {
    await this.assertAvailable();
    const task = await this.store.read(control.taskId);
    if (!task || task.lifecycle !== "active" || !task.sessionId || task.operationId !== control.operationId) throw new GatewayError("conflict", "Stale or terminal task operation");
    return task;
  }

  async status(taskId: string): Promise<TaskStatus<P>> {
    const task = await this.result(taskId);
    const workerModel = task.sessionId ? await this.sessions.taskWorkerModel(task.sessionId) ?? null : null;
    const status = { ...task, checkins: currentCheckins(task), ...await this.display(task), workerModel, subagents: await this.subagents(task),
      subagentRuns: await this.liveSubagentRuns(task), ownerSettlement: await this.ownerSettlement(task) };
    if (task.lifecycle === "terminal" && task.terminalEvidence?.reason === "no-report") {
      const current = await this.store.read(taskId);
      if (!current || current.taskId !== task.taskId || current.sessionId !== task.sessionId
        || current.operationId !== task.operationId || !sameWorkerParent(current, workerParent(task))
        || current.lifecycle !== task.lifecycle || JSON.stringify(current.terminalEvidence) !== JSON.stringify(task.terminalEvidence)) {
        throw new GatewayError("conflict", "Task identity or lifecycle changed during status inspection");
      }
    }
    return status;
  }

  private async ownerSettlement(task: TaskRecord<P>): Promise<TaskOwnerSettlement | null> {
    if (task.lifecycle !== "terminal" || task.terminalEvidence?.outcome !== "unknown"
      || task.terminalEvidence.reason !== "no-report" || !task.sessionId || !task.operationId
      || task.terminalEvidence.sessionId !== task.sessionId) return null;
    try {
      const entries = await this.sessions.readTaskEvidence(task.sessionId, { appendStable: true });
      const span = homeTaskOperationSpan(entries, task.operationId);
      if (span.index < 0) return null;
      const operation = [entries[span.index]!, ...span.run];
      const markers = operation.filter(entry => entry.type === "custom" && entry.customType === HOME_TASK_MARKER);
      const terminals = operation.filter(entry => entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE
        && (entry.data as { receiptKind?: unknown } | null)?.receiptKind === "terminal");
      const settlements = operation.filter(entry => entry.type === "custom" && entry.customType === HOME_TASK_SUBAGENTS);
      if (markers.length !== 1 || terminals.length !== 1 || settlements.length !== 1) return null;
      const marker = markers[0]!, terminal = terminals[0]!, settlement = settlements[0]!;
      if (marker.type !== "custom" || terminal.type !== "custom" || settlement.type !== "custom") return null;
      await this.validateMarkerEvidence(task.sessionId, marker.data);
      const binding = marker.data as { taskId: string; operationId: string } & Record<string, unknown>;
      if (binding.taskId !== task.taskId || binding.operationId !== task.operationId || !sameWorkerParent(task, binding)) return null;
      const receipt = parseInvocationReceipt(terminal.data);
      if (!receipt || receipt.receiptKind !== "terminal" || receipt.operationId !== task.operationId
        || receipt.sessionId !== task.sessionId || receipt.source !== "plain" || receipt.lifecycle === "outcomeUnknown"
        || receipt.receiptId !== `terminal:${receipt.invocationId}` || receipt.origin?.kind !== "gateway"
        || receipt.origin.ownerId !== task.taskId || receipt.origin.confidence !== "boundary") return null;
      const starts = operation.filter(entry => entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE
        && (entry.data as { receiptKind?: unknown } | null)?.receiptKind === "start");
      if (starts.length !== 1 || starts[0]?.type !== "custom") return null;
      const start = parseInvocationReceipt(starts[0].data);
      if (!start || start.receiptKind !== "start" || start.invocationId !== receipt.invocationId
        || start.operationId !== task.operationId || start.sessionId !== task.sessionId || start.source !== "plain"
        || start.origin.kind !== receipt.origin.kind || start.origin.ownerId !== receipt.origin.ownerId
        || start.origin.confidence !== receipt.origin.confidence || start.origin.title !== receipt.origin.title) return null;
      const fact = parseHomeTaskSubagentsEntry(settlement.data, task.operationId);
      if (fact.stoppedAtEnd === null || entries.indexOf(marker) >= entries.indexOf(terminal)
        || entries.indexOf(starts[0]) >= entries.indexOf(terminal) || entries.indexOf(terminal) >= entries.indexOf(settlement)
        || operation.at(-1)?.id !== settlement.id) return null;
      const counts = homeTaskSubagentsProjection(entries, task.operationId);
      if (fact.stoppedAtEnd > counts.started) return null;
      return { taskId: task.taskId, sessionId: task.sessionId, operationId: task.operationId,
        markerEntryId: marker.id, terminalEntryId: terminal.id, settlementEntryId: settlement.id, stoppedAtEnd: fact.stoppedAtEnd };
    } catch {
      return null;
    }
  }

  async list(input: { limit?: number; cursor?: string; filter?: "all" | "open" | "finished"; since?: number }, signal?: AbortSignal): Promise<HomeTaskPage> {
    const key = JSON.stringify([input.limit ?? null, input.cursor ?? null, input.filter ?? "all", input.since ?? null]);
    let flight = this.listFlights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const created: ListFlight = { readers: 0, controller, result: this.readList(input, controller.signal)
        .finally(() => { if (this.listFlights.get(key) === created) this.listFlights.delete(key); }) };
      this.listFlights.set(key, created);
      flight = created;
    }
    const joined = flight;
    joined.readers += 1;
    try {
      return await abortableRead(signal, () => joined.result);
    } finally {
      joined.readers -= 1;
      if (joined.readers === 0 && signal?.aborted) {
        if (this.listFlights.get(key) === joined) this.listFlights.delete(key);
        joined.controller.abort(signal.reason);
      }
    }
  }

  activeTargets(): Promise<string[]> {
    return this.store.activeTargets();
  }

  private async readList(input: { limit?: number; cursor?: string; filter?: "all" | "open" | "finished"; since?: number }, signal: AbortSignal): Promise<HomeTaskPage> {
    const page = await this.store.page({ ...input, lineages: true }, signal);
    const items: HomeTaskSummary[] = [];
    for (const { task, pendingGrant } of page.items) {
      const { waitingFor, lastEntryAt } = task.lifecycle === "active" ? this.activity(task.taskId, task.operationId) : {};
      items.push({
        taskId: task.taskId, createdAt: task.createdAt, updatedAt: rowUpdatedAt(task, lastEntryAt), sessionId: task.sessionId, target: task.target,
        lifecycle: task.lifecycle, outcome: task.terminalEvidence?.outcome ?? null, spend: task.spend,
        checkins: currentCheckins(task), pendingGrant, ...await this.display(task),
        ...(waitingFor ? { waitingFor } : {}),
      });
    }
    return { items, counts: page.counts, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  }

  async history(input: { taskId: string; limit?: number; cursor?: string }, signal?: AbortSignal) {
    await this.assertAvailable();
    return readTaskHistory(this.store, this.sessions, input, signal,
      summary => this.diagnostic?.({ event: "home.task.history-summary", ...summary }));
  }

  async display(task: TaskRecord<P>): Promise<HomeTaskDisplay> {
    const title = task.title ?? homeTaskTitle(task.intent.text, task.sessionId ? await this.sessions.taskWorkerName(task.sessionId) : undefined);
    return { title, project: basename(task.target) };
  }

  async liveSubagentRuns(task: TaskRecord<P>): Promise<HomeTaskSubagentRuns> {
    if (task.lifecycle !== "active" || !task.sessionId) return { total: 0, runs: [] };
    const runs = await (await this.sessions.acquire(task.sessionId)).ownedTurns.liveSubagentRuns();
    const newestFirst = [...runs].sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    return { total: runs.length, runs: newestFirst.slice(0, HOME_TASK_STATUS_RUN_LIMIT) };
  }

  async subagents(task: TaskRecord<P>): Promise<HomeTaskSubagents> {
    if (task.sessionId && task.operationId) {
      const sessionId = task.sessionId;
      const operationId = task.operationId;
      return homeTaskSubagentsProjection(await this.sessions.readTaskWorkerEntries(sessionId), operationId);
    }
    return { started: 0, stoppedAtEnd: 0 };
  }

  async resultText(task: TaskRecord<P>): Promise<string> {
    if (!task.sessionId) return "";
    const entries = await this.sessions.readTaskEvidence(task.sessionId, { appendStable: true });
    if (!task.operationId) return assistantText(entries.find(entry => entry.id === task.terminalEvidence?.entryIds[0]));
    const report = task.reportRef && entries.find(entry => entry.id === task.reportRef!.entryId);
    if (report?.type === "custom") return parseHomeTaskReport(report.data).text;
    return assistantText(homeTaskOperationSpan(entries, task.operationId).run
      .findLast(entry => entry.type === "message" && entry.message.role === "assistant"));
  }

  async whenSettled(taskId: string, signal?: AbortSignal): Promise<TaskRecord<P>> {
    for (;;) {
      let wake!: () => void;
      const changed = new Promise<void>(resolve => { wake = resolve; });
      const waiters = this.settledWaiters.get(taskId) ?? new Set();
      this.settledWaiters.set(taskId, waiters.add(wake));
      try {
        const task = await this.result(taskId);
        if (task.lifecycle === "terminal") return task;
        await abortableRead(signal, () => changed);
      } finally {
        waiters.delete(wake);
        if (waiters.size === 0 && this.settledWaiters.get(taskId) === waiters) this.settledWaiters.delete(taskId);
      }
    }
  }

  async spendTotal(): Promise<{ tasks: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number }> {
    await this.assertAvailable();
    const total = { tasks: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    for await (const record of this.store.records()) {
      const spend = spendCounters((record.lifecycle === "active" ? await this.result(record.taskId) : record).spend);
      total.tasks += 1;
      total.inputTokens += spend.inputTokens;
      total.cacheReadTokens += spend.cacheReadTokens;
      total.cacheWriteTokens += spend.cacheWriteTokens;
      total.outputTokens += spend.outputTokens;
    }
    return total;
  }

  async result(taskId: string): Promise<TaskRecord<P>> {
    await this.assertAvailable();
    let task = await this.store.read(taskId).catch(error => {
      if (error instanceof TaskStoreError && error.code === "not-initialized") return undefined;
      throw error;
    });
    if (!task) throw new GatewayError("not_found", "No task with this id");
    if (task.lifecycle === "active" && task.sessionId && task.operationId) {
      const slot = await this.sessions.acquire(task.sessionId);
      task = await this.store.update(taskId, current => {
        if (current.lifecycle !== "active") return current;
        const spend = taskSpend(homeTaskOperationSpan(slot.canonicalSessionEntries(), current.operationId!).run);
        return JSON.stringify(current.spend) === JSON.stringify(spend) ? current : { ...current, spend };
      });
      this.diagnostic?.({ event: "home.task.spend", taskHash: hash(task.taskId), spendReference: `${hash(task.taskId)}:${task.revision}`,
        ...spendCounters(task.spend) });
    }
    if (task.reportRef) {
      if (!task.sessionId || !task.operationId) throw new GatewayError("conflict", "Task evidence is missing");
      const entries = await this.sessions.readTaskEvidence(task.sessionId, { appendStable: true });
      const evidence = await this.reportEvidence(task, entries);
      const ref = task.reportRef;
      if (!evidence || evidence.entryId !== ref.entryId || evidence.report.resultId !== ref.resultId
        || evidence.report.sessionId !== ref.sessionId || reportDigest(evidence.report) !== ref.digest) throw new GatewayError("conflict", "Task report reference is missing or contradictory");
    }
    return task;
  }
  private transition(task: TaskRecord<P>, reason: string, errorCode?: string): void {
    this.diagnostic?.({ event: "home.task.transition", taskHash: hash(task.taskId), revision: task.revision,
      transition: task.lifecycle, reason, operationHash: task.operationId ? hash(task.operationId) : null, ...(errorCode ? { errorCode } : {}),
      ...(task.terminalEvidence?.failureCause ? { failureCause: task.terminalEvidence.failureCause } : {}) });
    if (task.sessionId && this.store.parentSessionId === undefined) this.sessions.recordTaskWorkers([[task.sessionId, task.taskId]]);
    if (task.lifecycle === "terminal") {
      this.settled.add(task.taskId);
      this.releaseWaits();
      for (const wake of this.settledWaiters.get(task.taskId) ?? []) wake();
      this.settledWaiters.delete(task.taskId);
    }
    if (task.lifecycle === "terminal" && task.sessionId && this.store.parentSessionId === undefined) {
      const sessionId = task.sessionId;
      void Promise.resolve().then(() => this.sessions.taskWorkerSettled(sessionId, task.taskId)).catch(() => {});
    }
  }
}

function spendCounters(spend: TaskSpend | null): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number } {
  return { inputTokens: spend?.inputTokens ?? 0, cacheReadTokens: spend?.cacheReadTokens ?? 0,
    cacheWriteTokens: spend?.cacheWriteTokens ?? 0, outputTokens: spend?.outputTokens ?? 0 };
}
