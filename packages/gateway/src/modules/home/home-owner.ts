import type { TaskWorkerControl, TaskControlRefusalReason } from "../../kernel/delegation/worker-contract.js";
import type { InputEnvelope, InputDelivery, InputTrigger, InputMessage, InputTriggerInbox } from "../../kernel/host/input-admission.js";
import type { ImageContent } from "../../kernel/pi/ai.js";
import { utf8Page } from "../../kernel/host/utf8-page.js";
import { isWakeEvidence, WakeInboxOwner, type WakeInboxOptions, type HomeWakeDiagnostic, type HomeWakeEvidence, type HomeWakeEvidenceScope, type HomeWakeRoute, type HomeWakeTrigger } from "./home-wake-inbox.js";
import { readCanonicalSession, visitCanonicalSessionEntries } from "../../kernel/session/canonical-reader.js";
import { canonicalItems, homeRecentBudget, selectRecentWindow, type RecentItem } from "./home-recent-window.js";
import { historyEvent, type HistoryStore } from "../../history/history-store.js";
import { createHash } from "node:crypto";
import { core as wakePush, type Attempt } from "../../core/home/wake-push/facade.js";
import type { NotificationService } from "../../notifications/notification-service.js";
import { randomUUID } from "node:crypto";
import type { SessionOperations } from "../../kernel/session/runtime-registry.js";
import { HOME_OUTCOME, openOutcomes, outcomeReceipt, outcomeRows, outcomeView, outstanding, pendingFindings, type Findings } from "./home-outcome.js";
import { HomeChapterMaterializer } from "./home-chapter-materialization.js";
import { TaskStore, TaskStoreError, type TaskRecord } from "../../kernel/tasks/task-store.js";
import { readHomeTaskMetrics } from "./home-task-metrics.js";
import { TaskAuthorization } from "../../kernel/tasks/task-authorization.js";
import { TaskOperations, successorTaskId, type TaskControlRow, type TaskDiagnostic, type TaskPolicy, type TaskDispatchRequest, type TaskGrantApproval, type TaskResumeRequest } from "../../kernel/tasks/task-operations.js";
import type { ConfirmChange } from "../../kernel/settings/tool-contract.js";
import { HomeChapterContentsReader } from "./home-chapter-contents.js";
import { taskCommandScopeState } from "../../kernel/run/task-command-scope.js";
import type { HomeTaskPort } from "../../kernel/tasks/task-owners.js";
import { chmod, lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HomeChapterEvents, HomeChapterTranscript, HomeHistoryContext, HomeHistorySearchPage, HomeHistorySourceKind, HomeChapterList, HomeHistory, HomeProfileList, HomeChapterSummary, HomeContextProjection, HomeDesignation, HomeOpen, HomeStatus, ModelRef } from "../../protocol/types.js";
import { readHomeProfileIndex } from "./home-profile.js";
import { GatewayError, isUncertainOutcome } from "../../errors.js";
import { ModelQueueExhausted, type ModelQueueOwner } from "../../providers/model-queue.js";
import type { TrustService } from "../../kernel/resources/trust-service.js";

import type { TronWorkspace } from "../../workspace/tron-workspace.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { stage } from "../../util/request-span.js";
import { durablePublishBoundedJson, isDurablePublicationUncertain, syncDurably } from "../../foundation/durable-json.js";
import { boundedString, boundedTimestamp } from "../../foundation/json.js";
import { readSecureJson, SecureJsonFileError } from "../../foundation/secure-json.js";
import { HomeMemoryRefusal, HomeRequestPolicy, type HomeRequestRecord, type HomeSystemPrompt } from "./home-request-policy.js";
import { HOME_HARD_BYTES, HOME_HARD_ENTRIES, HOME_SOFT_BYTES, HOME_SOFT_ENTRIES, unsealedHomeChapterState, type HomeChapterState } from "./home-chapter-state.js";
import type { HomeDiagnostic, HomeDiagnosticRecord } from "./home-diagnostic.js";
import { admitHomeTaskToolRequest, homeSystemPrompt } from "./tron-home-extension.js";
import { rowActions, type HomeTaskRowAction } from "./home-task-actions.js";
import { ContextFiles, contextHead } from "../../kernel/resources/context-files.js";
import { approvalsDigest, approvalsOnDisk, pinApprovals, pinnedApprovals } from "../../kernel/resources/approvals-pin.js";
import { changeReview } from "../../kernel/settings/settings-types.js";
import { HOME_TASK_THINKING_LEVELS } from "./home-task-worker-choice.js";
import type { ProfileStore } from "./profile-store.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { HomeInterruptedAttempts } from "./home-interrupted-attempts.js";
import { inboundEvents } from "../../kernel/receipts/inbound-event-receipts.js";
import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../../kernel/receipts/invocation-receipts.js";
import type { SessionEntry } from "../../kernel/pi/coding-agent.js";
import { HOME_STEER_DEADLINE_MS, steerNotSent } from "../../kernel/delegation/delegation-operations.js";
const VERSION = 2;
const MAXIMUM_RECORD_BYTES = 16 * 1_024 * 1_024;
const HOME_MAX_CHAPTERS = 100_000;
const HOME_POLICY_REVISION = 3;

export interface HomeChapter {
  sessionId: string;
  ordinal: number;
  state: "active" | "sealed" | "reserved" | "materializing";
  createdAt: string;
  activationStarted: boolean;
  sealedAt?: string;
  sizeAtSeal?: number;
  entriesAtSeal?: number;
  attemptId?: string;
  expectedPath?: string;
}

export interface HomeRecord {
  version: 2;
  homeId: string;
  chapters: HomeChapter[];
  bindingRevision: number;
  generation: number;
  routeGeneration: number;
  policyRevision: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  memory?: { paused?: true };
}

type HomeSessionProfile = "home" | "ordinary" | "unnamed";

export interface HomeSessionPort {
  createHomeSession(cwd: string): Promise<string>;
  homeModel(): Promise<ModelRef | undefined>;
  chooseHomeModel(sessionId: string, model: ModelRef): Promise<void>;
  chapterMetrics(sessionId: string): Promise<{ bytes: number; entries: number; quiescent: boolean }>;
  hasConversation(sessionId: string, expectedPath: string): Promise<boolean>;
  retireHomeRuntimes(): Promise<void>;
  wakeHome(sessionId: string): () => Promise<{ delivered: boolean }>;
}

export type HomeTaskDiagnostic = TaskDiagnostic | HomeWakeDiagnostic
  | { event: "home.inbox.admission-slow"; delivery: "user" | "wake" | "steer"; durationMs: number };

export interface HomeOwnerOptions {
  steerDeadlineMs?: number;
  tronHome: string;
  agentDir: string;
  trust: TrustService;
  sessions: HomeSessionPort;
  modelQueue?: ModelQueueOwner | undefined;
  runtimes: SessionOperations;
  diagnostic?: HomeDiagnostic;
  workspace: TronWorkspace;
  requestDiagnostic?: (record: HomeRequestRecord) => void;
  taskPolicy: TaskPolicy;
  providers?(refs: string[] | undefined, queue: string[], home: ModelRef | null, signal?: AbortSignal): Promise<unknown>;
  notifications?: NotificationService;
  machineId?: string;
  taskDiagnostic?: (record: HomeTaskDiagnostic) => void;
  knowledge: () => ProfileStore | undefined;
  triggerSources?: () => readonly InputTriggerInbox[];
  decisionWait?: (decisionId: string, sessionId: string) => "open" | "closed" | "foreign";
  decisionWaitChanged?: (decisionId: string) => void;
  delivery?: HomeDelivery;
  history?: () => HistoryStore | undefined;
  unreadChildren?: WakeInboxOptions["unreadChildren"];
  openDecisions?: () => { maintainer: number; expiring: number; proceeding: number; home: number } | undefined;
}

export interface HomeDeliveryPlan { startable?: boolean; path: string; reason: string; revision: string; running?: string; migrations?: string[]; iphoneBuild?: { id: string; page: string } | null }
export interface HomeDelivery { plan(): Promise<HomeDeliveryPlan>; start(expected: { revision: string; migrations: string[] }, checkpoint: HomeDesignation): Promise<unknown> }

type HomeTaskControlRow = TaskControlRow & { actions: Array<"status" | "report" | HomeTaskRowAction> };

function withRowActions(row: TaskControlRow): HomeTaskControlRow {
  const actions: HomeTaskControlRow["actions"] = row.continuedAs ? ["status", "report"]
    : ["status", ...(row.state === "settled" ? ["report" as const] : []), ...rowActions(row.state === "running" ? ["running"] : row.state === "settled" && row.sessionId ? ["settled with a session"] : [])];
  return { ...row, actions };
}

export function homeWorkspaceDirectory(tronHome: string): string {
  return tronHomePath(tronHome, "state/home/workspace");
}

export class HomeOwner {
  private readonly directory: string;
  private readonly recordPath: string;
  private workspacePath: string;
  private readonly mutex = new AsyncMutex();
  private readonly recordMutex = new AsyncMutex();
  private readonly policies = new Map<string, HomeRequestPolicy>();
  private readonly chapterContents = new HomeChapterContentsReader();
  private designating = false;
  private record: HomeRecord | undefined;
  private unavailable: string | undefined;
  publicationUncertain = false;
  private readonly tasks: TaskOperations;
  readonly materializer: HomeChapterMaterializer;
  private readonly inbox: WakeInboxOwner;
  private wakeRequested = false;
  private wakeReset: NodeJS.Timeout | undefined;
  private cancelCapacity: (() => void) | undefined;
  private restoreLimits = true;
  private wakeDrain: Promise<void> | undefined;
  private disposed = false;
  private sealedItems: { sessionId: string; items: RecentItem[] } | undefined;
  private lastWakeDelivered = false;
  private readonly interrupted = new HomeInterruptedAttempts({
    chapters: () => this.record?.chapters ?? [],
    sessionFile: sessionId => this.options.runtimes.sessionFile(sessionId),
    lookup: async (taskId): Promise<"present" | "absent" | "unknown"> => {
      try { return await this.tasks.keyed(taskId) ? "present" : "absent"; } catch { return "unknown"; }
    },
    unreadable: () => this.options.diagnostic?.({ outcome: "interrupted-attempts", reason: "unreadable" }),
  });
  readonly rules: ContextFiles;
  private approvalsReview: Promise<void> | undefined;
  private approvalsAsked: string | undefined;

  constructor(private readonly options: HomeOwnerOptions) {
    this.directory = tronHomePath(options.tronHome, "state/home");
    this.recordPath = join(this.directory, "home.json");
    this.workspacePath = homeWorkspaceDirectory(options.tronHome);
    const store = new TaskStore(options.tronHome, options.workspace, "home", options.taskDiagnostic ? { diagnostic: options.taskDiagnostic } : {});
    const authorization = new TaskAuthorization({ store: store.authorization,
      ...(options.taskDiagnostic ? { diagnostic: options.taskDiagnostic } : {}),
      resolveTrustedTarget: async target => {
        const inspection = await options.trust.inspect(target);
        return inspection.effectiveDecision === true ? inspection.cwd : undefined;
      } });
    this.inbox = new WakeInboxOwner(store, {
      notify: input => options.notifications?.enqueue(input) ?? Promise.resolve("unavailable"),
      pushSession: homeId => this.openableChapterSession(homeId),
      ...(options.machineId ? { machineId: options.machineId } : {}),
      ...(options.taskDiagnostic ? { diagnostic: options.taskDiagnostic } : {}),
      result: taskId => this.immutableTaskReport(taskId),
      ...(options.unreadChildren ? { unreadChildren: options.unreadChildren } : {}),
      evidence: scope => this.inboxEvidence(scope),
      wakeAvailable: homeId => this.wakeAvailable(homeId),
      wake: () => this.requestWake(),
    });
    this.rules = new ContextFiles(options.tronHome, (file, reason) => options.diagnostic?.({ outcome: "rules-unreadable", file, reason }));
    this.materializer = new HomeChapterMaterializer(this, options.runtimes, options.trust, options.diagnostic);
    this.tasks = new TaskOperations(store, authorization, options.runtimes, options.taskDiagnostic, this.inbox, options.taskPolicy,
      (decisionId, sessionId) => options.decisionWait?.(decisionId, sessionId) ?? "foreign", decisionId => options.decisionWaitChanged?.(decisionId));
  }

  async dispatchTask(sessionId: string, request: TaskDispatchRequest, signal?: AbortSignal, confirm?: ConfirmChange) {
    await this.taskOwner();
    const record = this.record;
    if (this.unavailable || !record?.enabled || homeSessionId(record) !== sessionId) {
      throw new GatewayError("conflict", "Task dispatch is unavailable for this Home");
    }
    await this.rules.read("home/task.md");
    const choice = request.model || request.provenance ? request : { ...request, ...await this.currentChatChoice(sessionId),
      ...(request.thinking === undefined ? {} : { thinking: request.thinking }) };
    if (this.record !== record) throw new GatewayError("conflict", "Home changed during task admission");
    return this.tasks.start({ homeId: record.homeId, generation: record.generation, routeGeneration: record.routeGeneration }, choice, signal, confirm ? { confirm } : undefined);
  }

  private async currentChatChoice(sessionId: string) {
    const snapshot = (await this.options.runtimes.acquire(sessionId)).snapshot();
    const thinking = HOME_TASK_THINKING_LEVELS.find(level => level === snapshot.thinkingLevel);
    if (!snapshot.model || thinking === undefined) throw new GatewayError("conflict", "Home chat model is unavailable");
    return { model: { provider: snapshot.model.provider, id: snapshot.model.id }, thinking };
  }

  interruptedCarry(sessionId: string, predecessor: string): Promise<Record<string, unknown>> {
    return this.interrupted.record(sessionId, predecessor);
  }

  async recoverTasks(): Promise<void> {
    await this.tasks.recover();
    await this.interrupted.scan().catch(() => this.options.diagnostic?.({ outcome: "interrupted-attempts", reason: "unreadable" }));
    this.requestWake();
  }

  private triggers(): readonly InputTriggerInbox[] {
    return [...this.options.triggerSources?.() ?? [], this.interrupted];
  }

  private async taskOwner(): Promise<TaskOperations> {
    await this.tasks.assertAvailable();
    return this.tasks;
  }

  async taskPermissions() {
    const owner = await this.taskOwner();
    try { return await owner.permissions(); }
    catch (error) {
      if (error instanceof TaskStoreError) throw new GatewayError("conflict", "Home task permissions refused", false, { reason: error.code });
      throw error;
    }
  }
  async revokeTaskScope(scopeId: string): Promise<{ accepted: true }> {
    await (await this.taskOwner()).revokeScope(scopeId); return { accepted: true };
  }
  async revokeTaskGrant(grantId: string): Promise<{ accepted: true }> {
    await (await this.taskOwner()).revokeGrant(grantId); return { accepted: true };
  }

  async reconfirmTaskPermissions(): Promise<{ reconfirmed: true }> {
    await (await this.taskOwner()).reconfirmPermissions();
    return { reconfirmed: true };
  }

  private async homeSteers(workerSessionId: string | null): Promise<Array<{ steerOperationId: string; state: string }> | { unavailable: true }> {
    if (!workerSessionId) return [];
    const before = this.tasks.liveHomeSteer(workerSessionId);
    const entries = await this.options.runtimes.readTaskEvidence(workerSessionId).catch(() => undefined);
    if (!entries) return { unavailable: true };
    const live = this.tasks.liveHomeSteer(workerSessionId);
    const sampled = [...new Set([before, live].filter((id): id is string => id !== undefined))];
    const steers = new Set([...inboundEvents(entries as SessionEntry[])].flatMap(([invocationId, event]) => event.kind === "steer" && event.by === "home" ? [invocationId] : []));
    const attempts = new Map<string, { steerOperationId: string; state: string }>();
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) continue;
      const receipt = parseInvocationReceipt(entry.data);
      if (!receipt || !steers.has(receipt.invocationId) || !("lifecycle" in receipt)) continue;
      attempts.set(receipt.invocationId, { steerOperationId: receipt.operationId,
        state: receipt.receiptKind !== "start" ? receipt.lifecycle : sampled.includes(receipt.operationId) ? "started" : "outcomeUnknown" });
    }
    const listed = [...attempts.values()];
    for (const id of sampled) if (!listed.some(attempt => attempt.steerOperationId === id)) listed.push({ steerOperationId: id, state: "pending" });
    const open = (attempt: { state: string }) => attempt.state === "started" || attempt.state === "pending" || attempt.state === "outcomeUnknown";
    const settled = listed.filter(attempt => !open(attempt)).slice(-5);
    return listed.filter(attempt => open(attempt) || settled.includes(attempt));
  }

  async steerTask(sessionId: string, control: TaskWorkerControl & { text: string }, signal?: AbortSignal, deadline?: AbortSignal): Promise<void> {
    const expired = () => { if (deadline?.aborted) throw this.tasks.controlRefusal("steer", control, steerNotSent()); };
    expired();
    await this.taskOwner().catch(error => {
      if (error instanceof GatewayError) throw this.tasks.controlRefusal("steer", control, error);
      throw error;
    });
    const record = this.record;
    if (this.unavailable || !record?.enabled || homeSessionId(record) !== sessionId) throw this.tasks.controlRefusal("steer", control, new GatewayError("conflict", "Home task steering is unavailable"));
    const task = await this.tasks.store.read(control.taskId);
    expired();
    if (!task || task.homeId !== record.homeId || task.generation !== record.generation) throw this.tasks.controlRefusal("steer", control, new GatewayError("conflict", "Home task generation changed"), "home-generation-changed");
    await this.tasks.steer(control, "tron-home", signal, deadline);
  }

  async handoff<T extends { taskId: string }>(sessionId: string, parent: string, signal: AbortSignal | undefined,
    start: () => Promise<T>): Promise<T & { outcomeRef?: string }> {
    if (parent === "standalone") return start();
    const slot = this.options.runtimes.liveRuntime(sessionId);
    const open = openOutcomes(slot?.canonicalSessionEntries() ?? []);
    const item = open.find(entry => entry.receiptId === parent);
    const returned = pendingFindings(item);
    if (!slot || !item || item.disposition === "hold" || await this.outcomeWaiting(item, returned))
      throw new GatewayError("conflict", "Use a ready outcomeRef as parent, or standalone for a self-contained job");
    signal?.throwIfAborted();
    const handle = await start();
    const transfer = outcomeReceipt(openOutcomes(slot.canonicalSessionEntries()), { action: "outcome", outcomeRef: parent, disposition: "transfer", taskId: handle.taskId, text: item.text }, sessionId, returned);
    await slot.persistCanonicalCustomEntry(HOME_OUTCOME, transfer, transfer.receiptId);
    return { ...handle, outcomeRef: transfer.receiptId };
  }

  async taskTool(sessionId: string, input: unknown, confirm?: ConfirmChange, signal?: AbortSignal): Promise<unknown> {
    const steerDeadline = AbortSignal.timeout(this.options.steerDeadlineMs ?? HOME_STEER_DEADLINE_MS);
    const request = admitHomeTaskToolRequest(input);
    const refuse = (error: GatewayError, reason?: TaskControlRefusalReason): GatewayError => {
      if ((request.action === "steer" || request.action === "interrupt" || request.action === "stop" || request.action === "rename") && request.taskId !== undefined) {
        this.tasks.controlRefusal(request.action, { taskId: request.taskId, ...(request.operationId === undefined ? {} : { operationId: request.operationId }) }, error, reason);
      }
      return error;
    };
    const owner = await this.taskOwner().catch(error => {
      if (error instanceof GatewayError) throw refuse(error);
      throw error;
    });
    const record = this.record;
    if (this.unavailable || !record?.enabled || homeSessionId(record) !== sessionId) throw refuse(new GatewayError("conflict", "Home task control is unavailable"));
    const { action } = request;
    if (action === "providers") {
      if (!this.options.providers) throw new GatewayError("unsupported", "Worker catalog unavailable");
      const queue = await this.options.runtimes.modelQueueOf("worker", "home");
      return this.options.providers(request.refs, queue, this.options.runtimes.liveRuntime(sessionId)?.snapshot().model ?? null, signal);
    }
    if (action === "metrics") return readHomeTaskMetrics(this.tasks.store, record.homeId, request);
    if (action === "checkpoint") return this.replaceCheckpoint(sessionId, confirm, signal);
    if (action === "outcomes") {
      const slot = this.options.runtimes.liveRuntime(sessionId);
      if (!slot) throw new GatewayError("conflict", "Home runtime unavailable");
      const ranked = await outcomeRows(openOutcomes(slot.canonicalSessionEntries()), (item, returned) => this.outcomeStatus(item, returned)
        .catch(error => { if (error instanceof TaskStoreError) return { pending: undefined }; throw error; }));
      const offset = request.offset ?? 0, limit = Math.min(request.limit ?? 10, 20);
      const items = ranked.slice(offset, offset + limit).map(({ row, findings }) => ({ ...row, ...outstanding(findings) }));
      return { items, total: ranked.length, nextOffset: offset + items.length < ranked.length ? offset + items.length : null };
    }
    if (action === "outcome") {
      const slot = this.options.runtimes.liveRuntime(sessionId);
      if (!slot) throw new GatewayError("conflict", "Home runtime unavailable");
      const open = openOutcomes(slot.canonicalSessionEntries());
      const previous = open.find(item => item.receiptId === request.outcomeRef);
      const returned = pendingFindings(previous);
      if (previous?.taskId && await this.outcomeWaiting(previous, returned))
        throw new GatewayError("conflict", "Transferred worker is still active. Wait for its report before changing this outcome.");
      const item = outcomeReceipt(open, request, sessionId, returned);
      if (item.taskId) {
        const worker = await this.outcomeWorker(item.taskId);
        if (worker?.lifecycle !== "active") throw new GatewayError("conflict", "Outcome requires a live Home worker");
        item.taskId = worker.taskId;
      }
      if (item.decisionId && !await this.outcomeWaiting(item))
        throw new GatewayError("conflict", "Outcome requires an open decision posted by Home");
      signal?.throwIfAborted();
      await slot.persistCanonicalCustomEntry(HOME_OUTCOME, item, item.receiptId);
      return { finish: item.finish, disposition: item.disposition, ...(item.disposition === "done" ? {} : { outcomeRef: item.receiptId, ...outstanding(item.findings) }) };
    }
    if (action === "list" || (action === "status" && request.taskId === undefined)) {
      const catalog = await owner.controlCatalog(request.limit ?? 20).catch(error => {
        if (error instanceof TaskStoreError && error.code === "not-initialized") return { tasks: [], counts: { active: 0, finished: 0 }, more: false };
        throw error;
      });
      return { ...catalog, tasks: catalog.tasks.map(withRowActions), workers: owner.workers(), host: owner.hostReading() };
    }
    const taskId = request.taskId!;
    const named = await this.tasks.store.read(taskId).catch(error => {
      if (error instanceof TaskStoreError && error.code === "not-initialized") return undefined;
      throw error;
    });
    if (!named) {
      const similar = await owner.similarTaskIds(taskId).catch(() => []);
      throw refuse(new GatewayError("not_found", `task ${action}: no task "${taskId}". `
        + (similar.length ? `Close matches: ${similar.map(id => JSON.stringify(id)).join(", ")}. ` : "")
        + "Call {\"action\":\"list\"} for your tasks.", false, { taskId, similar }));
    }
    if (named.homeId !== record.homeId) throw refuse(new GatewayError("conflict", `task ${action}: "${taskId}" belongs to another Home`), "home-generation-changed");
    if (action === "status") return { control: withRowActions(await owner.controlRow(named, (await this.continuation(named))?.taskId)), ...await this.taskStatus(taskId), homeSteers: await this.homeSteers(named.sessionId), host: owner.hostReading() };
    if (action === "transcript") {
      if (!named.sessionId) throw new GatewayError("not_found", "Task has no worker session");
      const binding = this.routeBinding();
      const { sessionId: source, ...page } = await this.options.runtimes.taskWorkerTranscriptPage(named.sessionId, request.offset, request.limit);
      this.assertRouteBinding(binding);
      return { taskId: named.taskId, sessionId: source, untrusted: true, thinking: "excluded", ...page };
    }
    if (action === "report") {
      if (named.lifecycle !== "terminal") return { taskId: named.taskId, settled: false, control: withRowActions(await owner.controlRow(named)) };
      const { text } = await this.immutableTaskReport(taskId);
      return { taskId: named.taskId, ...utf8Page(text, "task report", request.offset, request.limit) };
    }
    const task = await this.continuation(named) ?? named;
    const row = withRowActions(await owner.controlRow(task));
    const resolved = task.taskId === named.taskId ? {} : { resolvedFrom: named.taskId };
    const state = `"${task.taskId}" is ${row.state}${row.outcome ? ` (${row.outcome}${row.reason ? `: ${row.reason}` : ""}${row.detail ? `, ${row.detail}` : ""})` : ""}`;
    if (!row.actions.includes(action)) {
      const hint = row.state === "running" ? "Use steer to message it, interrupt to cancel its current command, or stop to end it."
        : row.state === "settled" ? (row.actions.includes("resume") ? "Use resume to continue it in place." : "It never started a worker, so it cannot be resumed; delegate it again with a new taskId.")
        : "It is still starting; retry in a moment.";
      throw refuse(new GatewayError("conflict", `task ${action}: ${state}, so ${action} does not apply. ${hint}`, false, { ...row, ...resolved }), "action-unavailable");
    }
    if (request.operationId !== undefined && request.operationId !== row.operationId) {
      throw refuse(new GatewayError("conflict", `task ${action}: operationId guard ${JSON.stringify(request.operationId)} does not match ${state} with operation ${JSON.stringify(row.operationId)}. Omit operationId to act on the current operation.`, false, { ...row, ...resolved }), "operation-guard-mismatch");
    }
    if (action === "resume" && task !== named && request.operationId === undefined)
      throw new GatewayError("conflict", `Already resumed; use current taskId "${task.taskId}" to resume again`);
    const operationId = row.operationId!;
    try {
      if (action === "resume") {
        const resumed = await this.handoff(sessionId, request.parent!, signal, () =>
          this.resumeTask({ taskId: task.taskId, operationId, ...(request.text === undefined ? {} : { text: request.text }) }, sessionId, undefined, [], confirm ? { confirm } : undefined, signal));
        return { accepted: true, action, taskId: resumed.taskId, sessionId: resumed.sessionId, operationId: resumed.operationId,
          resumes: task.taskId, ...(resumed.outcomeRef ? { outcomeRef: resumed.outcomeRef } : {}), ...resolved };
      }
      if (task.generation !== record.generation) throw refuse(new GatewayError("conflict", "Home was re-designated after this task started; its controls belong to the earlier Home generation"), "home-generation-changed");
      if (action === "rename") {
        const renamed = await this.tasks.rename(task, request.title!);
        return { accepted: true, action, taskId: task.taskId, sessionId: task.sessionId, state: row.state, ...renamed, ...resolved };
      }
      if (action === "steer") await this.steerTask(sessionId, { taskId: task.taskId, operationId, text: request.text! }, signal, steerDeadline);
      else if (action === "interrupt") {
        const { interrupted } = await this.tasks.interrupt({ taskId: task.taskId, operationId, ...(request.text === undefined ? {} : { text: request.text }) });
        return { accepted: true, action, taskId: task.taskId, sessionId: task.sessionId, operationId, interrupted, ...resolved };
      }
      else if (action === "stop") await this.stopTask({ taskId: task.taskId, operationId });
      else return action satisfies never;
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      const after = await this.tasks.store.read(task.taskId).catch(() => undefined);
      const now = after ? withRowActions(await owner.controlRow(after)) : row;
      const state = `The task is now ${now.state}${now.reason ? ` (${now.reason})` : ""}.`;
      if (action === "steer" && isUncertainOutcome(error)) {
        throw new GatewayError(error.code, `task steer "${task.taskId}" unresolved: ${error.message} ${state}`, false, { ...now, ...resolved, ...error.details as object });
      }
      throw new GatewayError(error.code, `task ${action} "${task.taskId}" refused (${error.code}): ${error.message}. ${state}`, error.retryable, { ...now, ...resolved });
    }
    return { accepted: true, action, taskId: task.taskId, sessionId: task.sessionId, operationId, ...resolved };
  }

  async taskSettingsTarget(sessionId: string, taskId: string, purpose: "resolve" | "change"): Promise<{
    taskId: string; sessionId: string; operationId: string | null; state: string; resolvedFrom?: string;
  }> {
    await this.taskOwner();
    const record = this.record;
    if (this.unavailable || !record?.enabled || homeSessionId(record) !== sessionId) {
      throw new GatewayError("invalid_request", "settings: taskId targets a delegated worker and is available only in Tron Home");
    }
    const named = await this.tasks.store.read(taskId).catch(error => {
      if (error instanceof TaskStoreError && error.code === "not-initialized") return undefined;
      throw error;
    });
    if (!named) {
      const similar = await this.tasks.similarTaskIds(taskId).catch(() => []);
      throw new GatewayError("not_found", `settings: no task "${taskId}". `
        + (similar.length ? `Close matches: ${similar.map(id => JSON.stringify(id)).join(", ")}. ` : "")
        + "Call task {\"action\":\"list\"} for your tasks.", false, { taskId, similar });
    }
    if (named.homeId !== record.homeId) throw new GatewayError("conflict", `settings: task "${taskId}" belongs to another Home`);
    const task = await this.continuation(named) ?? named;
    if (purpose === "change" && task.generation !== record.generation) {
      throw new GatewayError("conflict", "settings: Home was re-designated after this task started; its worker belongs to the earlier Home generation");
    }
    if (!task.sessionId) throw new GatewayError("conflict", `settings: task "${task.taskId}" has not started a worker session yet; retry when task status shows its sessionId`, true);
    const row = await this.tasks.controlRow(task);
    return { taskId: task.taskId, sessionId: task.sessionId, operationId: task.operationId, state: row.state,
      ...(task.taskId === named.taskId ? {} : { resolvedFrom: named.taskId }) };
  }

  private async outcomeWaiting(item: { taskId?: string; decisionId?: string; poster?: string }, returned?: Findings): Promise<boolean> {
    return (await this.outcomeStatus(item, returned)).pending;
  }

  private async outcomeStatus(item: { taskId?: string; decisionId?: string; poster?: string }, returned?: Findings): Promise<{ pending: boolean; taskId?: string }> {
    if (item.decisionId && item.poster) return { pending: this.options.decisionWait?.(item.decisionId, item.poster) === "open" };
    if (!item.taskId) return { pending: false };
    const worker = await this.outcomeWorker(item.taskId, returned);
    return worker ? { pending: worker.lifecycle !== "terminal", taskId: worker.taskId } : { pending: false };
  }

  private async outcomeWorker(taskId: string, returned?: Findings) {
    const task = await this.tasks.store.read(taskId);
    if (!task || task.homeId !== this.record?.homeId) return undefined;
    return task.lifecycle === "terminal" ? await this.continuation(task, returned) ?? task : task;
  }

  private async collectFindings(task: TaskRecord, returned: Findings): Promise<void> {
    if (task.lifecycle !== "terminal" || !task.sessionId) return;
    const recovery = task.sessionId + "#!";
    const add = (id: string, text: string) => returned.set(id, { id, text });
    const cleanup = task.sessionId + "#~";
    const scope = taskCommandScopeState(task.sessionId);
    if (scope.present && (scope.settled === undefined || scope.settled === task.taskId)) add(cleanup, `Commands from ${task.taskId} are not confirmed stopped. Wait for cleanup or verify at the destination.`);
    else if (!scope.present) returned.delete(cleanup);
    if (!task.reportRef) {
      add(recovery, `No report for ${task.taskId}. Verify effects or document supersession.`);
      return;
    }
    const result = await this.tasks.resultWithReport(task.taskId).catch(() => undefined);
    if (!result?.report) {
      add(task.taskId + "#?", "Report unverifiable. Recover its findings or document supersession.");
      return;
    }
    const findings = result.report.findings ?? ["Review task report for outstanding work"];
    if (result.pendingAction) add(recovery, `Verify unknown effects in task ${task.taskId} (check task transcript) or document supersession.`);
    else if (result.report.outcome === "final" && task.terminalEvidence?.outcome === "final") returned.delete(recovery);
    else if (!findings.length) add(recovery, `Incomplete result for ${task.taskId}. Verify or document supersession.`);
    findings.forEach((text, i) => add(task.taskId + "#" + (i + 1), text));
  }

  private async continuation(task: TaskRecord, returned?: Findings): Promise<TaskRecord | undefined> {
    let current: TaskRecord | undefined;
    if (returned) await this.collectFindings(task, returned);
    for (let id = task.taskId; ;) {
      let next: string;
      try { next = successorTaskId(id); } catch { break; }
      const successor = await this.tasks.store.read(next);
      if (!successor?.resumes || successor.homeId !== task.homeId) break;
      if (returned) await this.collectFindings(successor, returned);
      if (successor.lifecycle !== "terminal" || successor.operationId !== null) current = successor;
      id = next;
    }
    return current;
  }

  async resumeTask(request: TaskResumeRequest, sessionId?: string, workToken?: string, images: ImageContent[] = [], approval?: TaskGrantApproval, signal?: AbortSignal) {
    await this.taskOwner();
    const record = this.record;
    if (this.unavailable || !record?.enabled || (sessionId !== undefined && homeSessionId(record) !== sessionId)) {
      throw new GatewayError("conflict", "Task resume is unavailable for this Home");
    }
    await this.rules.read("home/task.md");
    return this.tasks.resume({ homeId: record.homeId, generation: record.generation, routeGeneration: record.routeGeneration }, request, { ...(signal ? { signal } : {}), ...(workToken ? { exceptWorkToken: workToken } : {}), images, ...(approval ? { approval } : {}) });
  }

  async resumeWorkerSession(workerSessionId: string, text: string, workToken?: string, images: ImageContent[] = [], maintainerCommand?: string) {
    const task = await (await this.taskOwner()).latestTaskForSession(workerSessionId);
    if (!task) throw new GatewayError("conflict", "This session runs no Home task");
    if (task.lifecycle !== "terminal" || !task.operationId) {
      throw new GatewayError("busy", "The worker's task is still settling; send the message again in a moment", true);
    }
    return this.resumeTask({ taskId: task.taskId, operationId: task.operationId, text }, undefined, workToken, images, maintainerCommand ? { maintainerCommand } : undefined);
  }

  async releaseParkedWorkers(change: { from: string; to: string; migrations: readonly string[] }): Promise<{ released: string[]; refused: string[] }> {
    const owner = await this.taskOwner();
    const record = this.record;
    if (this.unavailable || !record?.enabled) return { released: [], refused: [] };
    const migrations = change.migrations.length ? ` after migrations ${change.migrations.join(", ")}` : "";
    return owner.releaseDrained({ homeId: record.homeId, generation: record.generation, routeGeneration: record.routeGeneration },
      `Tron was updated from ${change.from} to ${change.to}${migrations}. The update ended the wait this task parked on; continue the task in place.`);
  }

  private async replaceCheckpoint(sessionId: string, confirm?: ConfirmChange, signal?: AbortSignal): Promise<unknown> {
    const delivery = this.options.delivery;
    if (!delivery) throw new GatewayError("unsupported", "This Gateway cannot replace the Mac app");
    const checkpoint = designation(await this.requireEnabled());
    const plan = await delivery.plan();
    const revision = plan.revision.slice(0, 9);
    const migrations = plan.migrations ?? [];
    const check = async () => {
      let parked = 0;
      const running: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await this.tasks.list({ filter: "open", limit: 50, ...(cursor ? { cursor } : {}) }).catch(error => {
          if (error instanceof TaskStoreError && error.code === "not-initialized") return { items: [], nextCursor: undefined };
          throw error;
        });
        for (const row of page.items) {
          if (row.lifecycle !== "active") continue;
          if (row.waitingFor) parked++;
          else running.push(row.taskId);
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const blockers = [
        ...(running.length ? [`workers still running: ${running.join(", ")}`] : []),
        ...(plan.startable === false ? ["this Gateway cannot start a Replace"] : []),
        ...(plan.path === "none" ? [plan.reason] : []),
        ...(plan.iphoneBuild ? [] : [`no iPhone build of ${revision} is published`]),
      ];
      if (blockers.length) return { ready: false, blockers, plan };
      const activation = this.policies.get(sessionId)?.contextEvidence();
      const entries = this.options.runtimes.liveRuntime(sessionId)?.canonicalSessionEntries();
      if (!activation?.activationOpen || !entries) throw new GatewayError("conflict", "Home checkpoint needs an active turn");
      const boundary = activation.activationStartEntryId;
      const index = boundary === null ? -1 : entries.findIndex(entry => entry.id === boundary);
      if (boundary !== null && index < 0) throw new GatewayError("conflict", "Home checkpoint lost its activation boundary");
      const updated = new Set(openOutcomes(entries.slice(index + 1)).map(item => item.receiptId));
      const missing = [];
      for (const item of openOutcomes(entries)) {
        if (item.disposition === "hold" || (item.disposition === "direct" && updated.has(item.receiptId))) continue;
        if (!await this.outcomeWaiting(item)) missing.push(item.receiptId);
      }
      signal?.throwIfAborted();
      if (missing.length) return { ready: false, blockers: [`Use task outcome for each ready outcomeRef before checkpoint (direct if Replace is next): ${missing.join(", ")}`], plan };
      return { parked };
    };
    const initial = await check();
    if ("blockers" in initial) return initial;
    const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
    const text = `Ready to update Tron to ${revision}: ${count(initial.parked, "worker")} parked, iPhone build ready, ${count(migrations.length, "migration")} (backup first). Replace now?`;
    await this.options.notifications?.enqueue({ sessionId, sourceId: `replace-ready:${plan.revision}`, kind: "explicit", message: text,
      ...(this.options.machineId ? { route: { sessionId, machineId: this.options.machineId } } : {}) });
    if (!confirm) return { ready: true, started: false, text, card: "unavailable" };
    const review = { digest: createHash("sha256").update(JSON.stringify(["replace-ready", plan.revision, migrations, plan.iphoneBuild?.id])).digest("hex"),
      title: "Replace Tron", requiresTap: true, reason: text, items: [{ label: "Tron", before: (plan.running ?? "").slice(0, 9) || "Installed", after: revision,
        detail: `${plan.reason}. Migrations, each backed up first and run at start after the state snapshot: ${migrations.join(", ") || "none"}. iPhone build ${plan.iphoneBuild!.id} (${plan.iphoneBuild!.page}) stays your install.` }] };
    return await confirm(review, async () => {
      const current = await check();
      if ("blockers" in current) return current;
      if (checkpoint.sessionId !== sessionId || !this.ownsCheckpoint(checkpoint)) throw new GatewayError("conflict", "Home changed during approval");
      const operation = await delivery.start({ revision: plan.revision, migrations }, checkpoint);
      return { ready: true, started: operation !== undefined, text, ...(operation === undefined ? {} : { operation }) };
    }) ?? { ready: true, started: false, text };
  }

  async assertTaskWorkersKnown(): Promise<void> {
    const status = await this.tasks.recoveryStatus();
    if (status.available) return;
    const refuse = (reason: string) => new GatewayError("conflict", "Home task records are unavailable, so worker sessions can't be told apart", false, { reason });
    const present = await this.tasks.store.present().catch(error => { throw error instanceof TaskStoreError ? refuse(error.code) : error; });
    if (!present) return;
    if (status.reason === "not-started") throw new GatewayError("busy", "Home is still loading its tasks; try again in a moment", true);
    throw refuse(status.reason);
  }

  async latestWorkerTask(sessionId: string): Promise<{ taskId: string; lifecycle: string; operationId: string | null } | undefined> {
    const task = await (await this.taskOwner()).latestTaskForSession(sessionId);
    return task ? { taskId: task.taskId, lifecycle: task.lifecycle, operationId: task.operationId } : undefined;
  }

  taskPort(): HomeTaskPort {
    return { tasks: () => this.taskOwner(), list: (input, signal) => this.taskList(input, signal),
      resume: async control => { const { taskId, sessionId, operationId } = await this.resumeTask(control); return { taskId, sessionId, operationId }; } };
  }

  async stopTask(control: TaskWorkerControl): Promise<void> {
    await this.tasks.stop(control);
  }

  async validateTaskMarker(sessionId: string, marker: unknown): Promise<void> {
    await (await this.taskOwner()).validateWorkerMarker(sessionId, marker);
  }

  private async immutableTaskReport(taskId: string): Promise<{ task: TaskRecord; title: string; text: string }> {
    const { task, report } = await this.tasks.resultWithReport(taskId);
    return { task, title: (await this.tasks.display(task)).title,
      text: JSON.stringify(report ?? { evidence: task.terminalEvidence, spend: task.spend }) };
  }

  async taskList(input: { limit?: number; cursor?: string; filter?: "all" | "open" | "finished"; since?: number }, signal?: AbortSignal) {
    const owner = await this.taskOwner();
    if (this.unavailable) throw new GatewayError("conflict", "Home is unavailable", false, { reason: this.unavailable });
    try { return await owner.list(input, signal); }
    catch (error) {
      if (error instanceof TaskStoreError) throw new GatewayError("conflict", "Home task list refused", false, { reason: error.code });
      throw error;
    }
  }

  async activeTaskTargets(): Promise<string[]> {
    const owner = await this.taskOwner();
    if (this.unavailable) throw new GatewayError("conflict", "Home is unavailable", false, { reason: this.unavailable });
    try { return await owner.activeTargets(); }
    catch (error) {
      if (error instanceof TaskStoreError) throw new GatewayError("conflict", "Home task list refused", false, { reason: error.code });
      throw error;
    }
  }

  async taskHistory(input: { taskId: string; limit?: number; cursor?: string }, signal?: AbortSignal) {
    return (await this.taskOwner()).history(input, signal);
  }

  async taskResult(taskId: string) {
    return (await this.taskOwner()).result(taskId);
  }

  async taskStatus(taskId: string) {
    return (await this.taskOwner()).status(taskId);
  }

  private wakeRoute(sessionId?: string): HomeWakeRoute | undefined {
    const record = this.record;
    if (this.unavailable || !record || (sessionId && homeSessionId(record) !== sessionId)) return undefined;
    return { homeId: record.homeId, routeGeneration: record.routeGeneration, generation: record.generation,
      enabled: record.enabled, sessionId: homeSessionId(record) };
  }

  private async inboxAvailable(): Promise<boolean> {
    return (await this.tasks.recoveryStatus()).available;
  }

  triggerRoute() { return this.wakeRoute(); }

  ownsCheckpoint(owner: HomeDesignation): boolean {
    const route = this.wakeRoute();
    return !!route?.enabled && route.homeId === owner.homeId && route.generation === owner.generation;
  }

  async owesCheckpoint(owner: HomeDesignation, eventId: string, phase: "offer" | "admit"): Promise<boolean> {
    const record = this.record;
    if (!record || !this.ownsCheckpoint(owner)) return false;
    const first = record.chapters.findIndex(chapter => chapter.sessionId === owner.sessionId);
    if (first < 0) return false;
    for (const chapter of record.chapters.slice(first)) {
      if (chapter.state === "reserved" || (chapter.state === "materializing" && (phase === "admit" || !chapter.activationStarted))) continue;
      const path = await this.options.runtimes.sessionFile(chapter.sessionId);
      if (!path) return false;
      let delivered = false;
      await visitCanonicalSessionEntries({ path, sessionId: chapter.sessionId, visit: entry => {
        if (entry.type === "custom_message" && (entry.raw.details as { eventId?: unknown } | undefined)?.eventId === eventId) delivered = true;
      } });
      if (delivered) return false;
    }
    return this.ownsCheckpoint(owner);
  }
  workerTask(sessionId: string): string | undefined { return this.tasks.workerTask(sessionId); }
  async taskTitle(taskId: string): Promise<string | undefined> { return this.unavailable ? undefined : this.tasks.taskTitle(taskId); }
  async decisionWaiters() { return this.unavailable ? new Map<string, { taskId: string; title: string; since: string }>() : this.tasks.decisionWaiters(); }
  async deliverToTask(...args: Parameters<TaskOperations["deliverToTask"]>): Promise<boolean> {
    return !this.unavailable && this.tasks.deliverToTask(...args);
  }
  notifyTrigger(): void { this.requestWake(); }
  async commitTriggerSources(sessionId: string, operationId: string, failedWake = false): Promise<void> {
    for (const source of this.triggers()) await source.committed(sessionId, operationId, failedWake);
  }

  async admitTaskResults(sessionId: string, operationId: string, delivery: InputDelivery, append: (message: InputMessage) => Promise<void>, envelope: () => Promise<InputEnvelope>): Promise<HomeWakeTrigger | InputTrigger | undefined> {
    const route = this.wakeRoute(sessionId);
    if (!route?.enabled) return undefined;
    let trigger: HomeWakeTrigger | undefined;
    if (await this.inboxAvailable()) {
      await this.inbox.recover(route);
      trigger = await this.inbox.admit(route, operationId, delivery, append, envelope);
    }
    if (trigger) return trigger;
    for (const source of this.triggers()) {
      if (!source.pending(route, delivery)) continue;
      const external = await source.admit(route, operationId, delivery, append, envelope);
      if (external) return external;
    }
    return undefined;
  }

  async steerTaskResults(sessionId: string, operationId: string, append: (message: InputMessage) => Promise<void>, envelope: () => Promise<InputEnvelope>): Promise<void> {
    const route = this.wakeRoute(sessionId);
    if (!route?.enabled) return;
    if (await this.inboxAvailable()) await this.inbox.admit(route, operationId, "steer", append, envelope);
    for (const source of this.triggers()) {
      if (source.pending(route, "user")) await source.admit(route, operationId, "user", append, envelope);
    }
  }

  async releaseWakeTrigger(taskId: string, operationId: string, eventId: string): Promise<void> {
    for (const source of this.triggers()) await source.release(eventId, operationId);
    await this.inbox.releaseTrigger(taskId, operationId, eventId);
  }

  async settleTaskResults(sessionId: string, operationId: string, failedWake?: boolean): Promise<void> {
    await this.commitTriggerSources(sessionId, operationId, failedWake);
    const route = this.wakeRoute(sessionId);
    if (route && await this.inboxAvailable()) await this.inbox.settle(route, operationId);
  }

  noteHomeIdle(sessionId: string, by: "user" | "wake"): void {
    if (!this.wakeRoute(sessionId)?.enabled) return;
    if (wakePush.Rewake(by === "user", this.lastWakeDelivered)) this.requestWake();
  }

  private scheduleWakeReset(at?: number): void {
    this.cancelCapacity?.();
    this.cancelCapacity = undefined;
    clearTimeout(this.wakeReset);
    this.wakeReset = undefined;
    if (this.disposed || at === undefined) return;
    this.wakeReset = setTimeout(() => {
      if (Date.now() < at) this.scheduleWakeReset(at);
      else this.requestWake();
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now()))).unref();
  }

  private requestWake(): void {
    if (this.disposed) return;
    this.wakeRequested = true;
    this.wakeDrain ??= this.drainWakes().catch(() => {
      this.wakeRequested = false;
      this.options.diagnostic?.({ outcome: "wake", decision: "refused", reason: "failed" });
    });
  }

  private async drainWakes(): Promise<void> {
    try {
      while (this.wakeRequested && !this.disposed) {
        this.wakeRequested = false;
        if (await this.wakeOnce() === "busy") return;
      }
    } finally {
      this.wakeDrain = undefined;
    }
  }

  private async wakeOnce(): Promise<"busy" | "done"> {
    const record = this.record;
    if (this.unavailable || !record) return "done";
    const sessionId = homeSessionId(record);
    const wake = this.options.sessions.wakeHome(sessionId);
    const cancellation = this.requestPolicyFor(sessionId)?.inputCancellation;
    const epoch = cancellation?.epoch;
    const ready = await this.inboxAvailable();
    const pending = ready ? await this.inbox.pendingTasks(record.homeId) : [];
    if (ready && this.restoreLimits && this.options.modelQueue) {
      this.restoreLimits = false;
      for (const task of pending) {
        if (task.terminalEvidence?.failureCause !== "provider-usage-limit" || !task.sessionId) continue;
        const id = task.terminalEvidence.entryIds.at(-1);
        const entries = await this.options.runtimes.readTaskEvidence(task.sessionId).catch(() => []);
        const last = entries.find(entry => entry.id === id);
        if (last?.type === "message" && last.message.role === "assistant" && last.message.stopReason === "error") {
          this.options.modelQueue.restoreUsageLimit(last.message, Date.parse(last.timestamp));
        }
      }
    }
    const tasks = pending.length > 0;
    const route = this.wakeRoute();
    const triggers = route && this.triggers().some(source => source.pending(route, "wake"));
    const refusal = !tasks && !triggers ? "eligible"
      : this.reservedChapter(sessionId) === undefined && !(await this.options.runtimes.sessionPresent(sessionId)) ? "unavailable" : await this.homeRefusal(record) ?? "eligible";
    const start = wakePush.WakeStart(tasks, !!triggers, refusal);
    this.scheduleWakeReset();
    if (start.$ !== "attempt") {
      this.lastWakeDelivered = false;
      if (start.$ === "idle" || refusal === "eligible") return "done";
      this.options.diagnostic?.({ outcome: "wake", decision: "refused", reason: refusal });
      if (start.pushResults) await this.inbox.pushPending(record.homeId, "task");
      return "done";
    }
    let attempt: Attempt;
    try {
      if (this.reservedChapter(sessionId)) { await this.materializer.materialize(sessionId); await this.materializer.assertAttempt(sessionId); }
      attempt = (await wake()).delivered ? "delivered" : "undelivered";
    } catch (error) {
      if (error instanceof ModelQueueExhausted && error.role === "home" && cancellation && !this.disposed) {
        this.scheduleWakeReset(error.retryAt);
        this.cancelCapacity = this.options.modelQueue?.onHomeCapacity(error.models, () => {
          if (cancellation.epoch === epoch && this.wakeRoute(sessionId)?.enabled && !this.record?.memory?.paused) this.requestWake();
        });
      }
      attempt = error instanceof GatewayError && error.code === "busy" ? "busy" : "failed";
    }
    const end = wakePush.WakeEnd(attempt, tasks);
    if (end.$ === "deferred") {
      this.options.diagnostic?.({ outcome: "wake", decision: "deferred", reason: "busy" });
      return "busy";
    }
    this.lastWakeDelivered = end.woke;
    this.options.diagnostic?.({ outcome: "wake", decision: end.woke ? "admitted" : "refused",
      reason: attempt === "delivered" ? "delivered" : attempt === "failed" ? "failed" : "nothing-deliverable" });
    if (end.pushWaiting) await this.inbox.pushPending(record.homeId, "waiting");
    return "done";
  }

  private async homeRefusal(record: HomeRecord): Promise<"disabled" | "paused" | undefined> {
    if (!record.enabled) return "disabled";
    return record.memory?.paused ? "paused" : undefined;
  }

  private async wakeAvailable(homeId: string): Promise<boolean> {
    const record = this.record;
    return !this.unavailable && record?.homeId === homeId && (await this.homeRefusal(record)) === undefined;
  }

  async redeliverTaskResult(taskId: string, expected: { homeId: string; routeGeneration: number }): Promise<{ accepted: true }> {
    await this.taskOwner();
    return this.recordMutex.run(async () => {
      const route = this.wakeRoute();
      if (!route || expected.homeId !== route.homeId || expected.routeGeneration !== route.routeGeneration) throw new GatewayError("conflict", "Home inbox route is unavailable or stale");
      await this.inbox.redeliver(taskId, route);
      return { accepted: true };
    });
  }

  private async inboxEvidence(scope: HomeWakeEvidenceScope): Promise<HomeWakeEvidence[]> {
    if (!this.record?.chapters.some(chapter => chapter.sessionId === scope.sessionId)) return [];
    const path = await this.options.runtimes.sessionFile(scope.sessionId);
    if (!path) return [];
    for (const durablePath of [path, dirname(path)]) {
      const handle = await open(durablePath, "r");
      try { await syncDurably(handle); } finally { await handle.close(); }
    }
    const entries: HomeWakeEvidence[] = [];
    await visitCanonicalSessionEntries({ path, sessionId: scope.sessionId, visit: entry => {
      const evidence = { ...entry.raw, type: entry.type, id: entry.id, sessionId: scope.sessionId } as HomeWakeEvidence;
      if (isWakeEvidence(scope, evidence)) entries.push(evidence);
    } });
    return entries;
  }

  async initialize(): Promise<void> {
    try {
      this.workspacePath = await realpath(this.workspacePath);
    } catch {
      try { this.workspacePath = join(await realpath(this.directory), "workspace"); } catch { }
    }
    await this.load();
  }

  async status(): Promise<HomeStatus> {
    const taskRecovery = await this.tasks.recoveryStatus();
    const hostPressure = this.tasks.hostPressure();
    const workers = this.tasks.workers();
    const activation = this.contextStatus();
    if (this.unavailable) {
      return {
        taskRecovery, hostPressure, workers, phase: "unavailable", activation, readiness: { ready: false, gaps: ["record-unavailable"] },
        recovery: { action: "inspect-record", reason: this.unavailable },
        available: false, reason: this.unavailable, enabled: false, live: false, sessionPresent: false, paused: false,
      };
    }
    const record = this.record;
    if (!record) return {
      taskRecovery, hostPressure, workers, phase: "undesignated", activation, readiness: { ready: false, gaps: ["not-designated"] },
      recovery: { action: "designate" },
      available: true, enabled: false, live: false, sessionPresent: false, paused: false,
    };
    const sessionId = homeSessionId(record);
    const currentChapter = record.chapters.at(-1)!;
    const live = this.options.runtimes.liveRuntime(sessionId) !== undefined;
    const sessionPresent = await this.options.runtimes.sessionPresent(sessionId);
    const openable = openableChapter(record);
    const openSessionPresent = openable === undefined ? false
      : openable === currentChapter ? sessionPresent : await this.options.runtimes.sessionPresent(openable.sessionId);
    const openSessionId = openable !== undefined && openSessionPresent ? openable.sessionId : undefined;
    const activeMetrics = sessionPresent && currentChapter.state === "active"
      ? await this.options.sessions.chapterMetrics(currentChapter.sessionId)
      : undefined;
    const previous = record.enabled && activeMetrics ? record.chapters.at(-2) : undefined;
    const previousUnavailable = previous !== undefined && !await this.options.runtimes.sessionFile(previous.sessionId)
      .then(path => path ? lstat(path) : undefined)
      .then(info => info?.isFile() && info.size > 0, () => false);
    const gaps: string[] = [];
    if (previousUnavailable) gaps.push("previous-chapter-unavailable");
    if (!record.enabled) gaps.push("disabled");
    if (!sessionPresent) gaps.push("session-missing");
    const paused = Boolean(record.memory?.paused);
    if (paused) gaps.push("memory-paused");
    const recovery: HomeStatus["recovery"] = !record.enabled || !sessionPresent
      ? { action: "designate", ...(!sessionPresent ? { reason: "Home session is missing" } : {}) }
      : previousUnavailable ? { action: "inspect-record", reason: "The previous Home chapter is unavailable" }
        : paused ? { action: "resume-memory", reason: "memory-paused" } : { action: "none" };
    const ready = gaps.length === 0;
    const phase: HomeStatus["phase"] = !record.enabled ? "disabled"
      : currentChapter.state === "reserved" || currentChapter.state === "materializing" ? "rollover-pending"
        : !sessionPresent ? "missing-session"
          : previousUnavailable ? "unavailable"
            : activation.available && activation.activationOpen ? "active" : paused ? "paused" : "ready";
    return {
      taskRecovery, hostPressure, workers, phase, activation, readiness: { ready, gaps }, recovery,
      available: true,
      enabled: record.enabled,
      homeId: record.homeId,
      sessionId,
      ...(openSessionId === undefined ? {} : { openSessionId }),
      bindingRevision: record.bindingRevision,
      generation: record.generation,
      routeGeneration: record.routeGeneration,
      live,
      sessionPresent,
      waitingForUser: openSessionId !== undefined && (this.options.runtimes.liveRuntime(openSessionId)?.catalogWaitingForUser ?? false),
      paused,
      chapter: {
        count: record.chapters.length,
        ...((activeMetrics?.bytes ?? currentChapter.sizeAtSeal) === undefined ? {} : { currentBytes: activeMetrics?.bytes ?? currentChapter.sizeAtSeal }),
        ...((activeMetrics?.entries ?? currentChapter.entriesAtSeal) === undefined ? {} : { currentEntries: activeMetrics?.entries ?? currentChapter.entriesAtSeal }),
        recoveryDecision: currentChapter.state === "reserved" ? "reserved"
          : currentChapter.state === "materializing" ? "materializing" : "none",
      },
    };
  }

  async profileList(): Promise<HomeProfileList> {
    const knowledge = this.options.knowledge();
    if (!knowledge) throw new GatewayError("unsupported", "Profile is not available on this Gateway");
    const read = await readHomeProfileIndex(knowledge);
    return {
      items: read.items,
      unclassified: read.unclassified,
    };
  }

  async chapterList(): Promise<HomeChapterList> {
    this.assertAvailable();
    const record = this.record;
    if (!record) throw new GatewayError("not_found", "Tron Home is not designated");
    const chapters: HomeChapterSummary[] = [];
    for (const chapter of record.chapters) {
      const sessionPresent = await this.options.runtimes.sessionPresent(chapter.sessionId);
      let bytes = chapter.sizeAtSeal;
      let entries = chapter.entriesAtSeal;
      if (chapter.state === "active" && sessionPresent) {
        const metrics = await this.options.sessions.chapterMetrics(chapter.sessionId);
        bytes = metrics.bytes;
        entries = metrics.entries;
      }
      const path = await this.options.runtimes.sessionFile(chapter.sessionId);
      const counts = await stage("home.chapterList.contents", () => this.chapterContents.counts(chapter.sessionId, path, chapter.state === "reserved"));
      chapters.push({
        sessionId: chapter.sessionId,
        ordinal: chapter.ordinal,
        state: chapter.state,
        createdAt: chapter.createdAt,
        activationStarted: chapter.activationStarted,
        sessionPresent,
        ...(chapter.sealedAt === undefined ? {} : { sealedAt: chapter.sealedAt }),
        ...(bytes === undefined ? {} : { bytes }),
        ...(entries === undefined ? {} : { entries }),
        ...(counts === undefined ? {} : { contents: counts }),
      });
    }
    return {
      homeId: record.homeId,
      generation: record.generation,
      enabled: record.enabled,
      limits: { softBytes: HOME_SOFT_BYTES, softEntries: HOME_SOFT_ENTRIES, hardBytes: HOME_HARD_BYTES, hardEntries: HOME_HARD_ENTRIES },
      chapters,
    };
  }

  isHomeChapter(sessionId: string): boolean {
    return this.record?.chapters.some(chapter => chapter.sessionId === sessionId) ?? false;
  }

  settingsPredecessor(sessionId: string): string | undefined {
    this.assertAvailable();
    const chapter = this.record?.chapters.find(candidate => candidate.sessionId === sessionId);
    if (!chapter || chapter.state !== "materializing") throw new GatewayError("conflict", "Home chapter is not materializing");
    if (chapter.ordinal === 1) return undefined;
    const previous = this.record?.chapters.find(candidate => candidate.ordinal === chapter.ordinal - 1);
    if (!previous || previous.state !== "sealed") throw new GatewayError("conflict", "Home settings predecessor is unavailable");
    return previous.sessionId;
  }

  chapterStateFor(sessionId: string): HomeChapterState {
    const chapter = this.record?.chapters.find(candidate => candidate.sessionId === sessionId);
    if (chapter?.state === "materializing") return {
      sessionId, sealed: true, materializing: true, homeId: this.record!.homeId,
      ordinal: chapter.ordinal,
      ...(chapter.attemptId ? { attemptId: chapter.attemptId } : {}),
      ...(chapter.expectedPath ? { expectedPath: chapter.expectedPath } : {}),
    };
    if (chapter?.state === "sealed" || chapter?.state === "reserved") {
      return { sessionId, sealed: true, homeId: this.record!.homeId, ordinal: chapter.ordinal };
    }
    return chapter
      ? { sessionId, sealed: false, homeId: this.record!.homeId, ordinal: chapter.ordinal }
      : unsealedHomeChapterState(sessionId);
  }

  noteRouteBound(category: Extract<HomeDiagnosticRecord, { outcome: "route-bound" }>["category"]): void {
    this.options.diagnostic?.({ outcome: "route-bound", category });
  }

  assertChapterAdmission(sessionId: string, metrics: { bytes: number; entries: number }): void {
    const chapter = this.record?.chapters.find(candidate => candidate.sessionId === sessionId);
    if (!chapter) return;
    const reason = metrics.bytes >= HOME_HARD_BYTES ? "hard-bytes"
      : metrics.entries >= HOME_HARD_ENTRIES ? "hard-entries" : undefined;
    if (!reason) return;
    this.options.diagnostic?.({ outcome: "chapter-refused", chapterOrdinal: chapter.ordinal, reason });
    throw new GatewayError("conflict", "This Home chapter has reached its hard limit; continue through Home", true, { reason });
  }

  async ensureChapterBelowHardLimit(): Promise<void> {
    const chapter = this.record?.chapters.at(-1);
    if (!chapter || chapter.state !== "active") return;
    const metrics = await this.options.sessions.chapterMetrics(chapter.sessionId);
    try { this.assertChapterAdmission(chapter.sessionId, metrics); }
    catch (error) {
      if (!(error instanceof GatewayError) || error.code !== "conflict") throw error;
      if (!metrics.quiescent) {
        throw new GatewayError("busy", "Tron Home is stopping an activation at the chapter limit; retry after it settles", true);
      }
      await this.chapterQuiescent(chapter.sessionId);
    }
  }

  open(): HomeOpen {
    const binding = this.routeBinding();
    const record = this.record!;
    return {
      logicalSessionId: "home",
      homeId: binding.homeId,
      bindingRevision: binding.bindingRevision,
      sessionId: binding.physicalSessionId,
      generation: record.generation,
      chapterState: record.chapters.at(-1)!.state,
    };
  }

  routeBinding(): { homeId: string; bindingRevision: number; physicalSessionId: string } {
    this.assertAvailable();
    const record = this.record;
    if (!record || !record.enabled) throw new GatewayError("not_found", "Tron Home is not enabled");
    const chapter = record.chapters.at(-1)!;
    return {
      homeId: record.homeId,
      bindingRevision: chapter.state === "active" ? record.bindingRevision : record.bindingRevision + 1,
      physicalSessionId: chapter.sessionId,
    };
  }

  assertRouteBinding(binding: { homeId: string; bindingRevision: number; physicalSessionId: string }): void {
    const current = this.routeBinding();
    if (current.homeId !== binding.homeId || current.bindingRevision !== binding.bindingRevision
      || current.physicalSessionId !== binding.physicalSessionId) {
      throw new GatewayError("conflict", "The Home route binding is stale; open Home again before sending", false, {
        reason: "binding-stale", bindingRevision: binding.bindingRevision,
      });
    }
  }

  async assertReservedChapterAttempt(sessionId: string, attemptId: string, expectedPath: string): Promise<void> {
    await this.recordMutex.run(async () => {
      const chapter = this.record?.chapters.find(candidate => candidate.sessionId === sessionId);
      if (!chapter
        || (chapter.state !== "materializing" && chapter.state !== "active")
        || (chapter.state === "materializing" && (chapter.attemptId !== attemptId || chapter.expectedPath !== expectedPath))) {
        this.options.diagnostic?.({ outcome: "chapter-refused", reason: "ownership-changed" });
        throw new GatewayError("conflict", "Home materialization attempt no longer owns its reservation", true);
      }
      if (chapter.state === "active" && !(await this.options.sessions.hasConversation(sessionId, expectedPath))) {
        this.options.diagnostic?.({ outcome: "chapter-refused", reason: "missing-conversation-evidence" });
        throw new GatewayError("conflict", "Published Home chapter lacks durable conversation evidence", true);
      }
    });
  }

  async assertPublishedHomeChapter(sessionId: string, expectedPath: string): Promise<void> {
    await this.recordMutex.run(async () => {
      const chapter = this.record?.chapters.find(candidate => candidate.sessionId === sessionId);
      if (chapter?.state !== "active" || !(await this.options.sessions.hasConversation(sessionId, expectedPath))) {
        this.options.diagnostic?.({ outcome: "chapter-refused", reason: "published-evidence-missing" });
        throw new GatewayError("conflict", "Active Home chapter lacks durable conversation evidence", true);
      }
    });
  }

  async claimReservedChapter(sessionId: string, attemptId: string): Promise<HomeChapter> {
    return this.recordMutex.run(async () => {
      const current = this.record;
      const chapter = current?.chapters.find(candidate => candidate.sessionId === sessionId);
      if (!current || !chapter || (chapter.state !== "reserved" && chapter.state !== "materializing")) {
        throw new GatewayError("conflict", "Home chapter is not reserved for materialization");
      }
      const claimed: HomeChapter = { ...chapter, state: "materializing", attemptId };
      await this.writeLocked({
        ...current,
        chapters: current.chapters.map(candidate => candidate.sessionId === sessionId ? claimed : candidate),
        updatedAt: new Date().toISOString(),
      });
      return { ...claimed };
    });
  }

  async recordReservedChapterPath(sessionId: string, attemptId: string, expectedPath: string): Promise<void> {
    await this.recordMutex.run(async () => {
      const current = this.record;
      const chapter = current?.chapters.find(candidate => candidate.sessionId === sessionId);
      if (!current || !chapter || chapter.state !== "materializing" || chapter.attemptId !== attemptId) {
        throw new GatewayError("conflict", "Home materialization attempt no longer owns its reservation");
      }
      await this.writeLocked({
        ...current,
        chapters: current.chapters.map(candidate => candidate.sessionId === sessionId
          ? { ...candidate, expectedPath }
          : candidate),
        updatedAt: new Date().toISOString(),
      });
    });
  }

  reservedChapter(sessionId: string): HomeChapter | undefined {
    const chapter = this.record?.chapters.find(candidate => candidate.sessionId === sessionId);
    return chapter && (chapter.state === "reserved" || chapter.state === "materializing") ? { ...chapter } : undefined;
  }

  homeWorkspacePath(): string { return this.workspacePath; }

  private openableChapterSession(homeId: string): string | undefined {
    const record = this.record;
    return record?.homeId === homeId ? openableChapter(record)?.sessionId : undefined;
  }

  profileFor(sessionId: string, cwd?: string): HomeSessionProfile {
    const record = this.record;
    if (this.unavailable && cwd === this.workspacePath) {
      throw new GatewayError("conflict", `Tron Home is unavailable: ${this.unavailable}`);
    }
    if (!record || !record.chapters.some(chapter => chapter.sessionId === sessionId)) return "unnamed";
    return record.enabled ? "home" : "ordinary";
  }

  requestPolicyFor(sessionId: string): HomeRequestPolicy | undefined {
    const record = this.record;
    const designated = record !== undefined && record.enabled && record.chapters.some(chapter => chapter.sessionId === sessionId && (chapter.state === "active" || chapter.state === "materializing" || (chapter.state === "reserved" && chapter === record.chapters.at(-1))));
    if (!designated && !this.designating) return undefined;
    let policy = this.policies.get(sessionId);
    if (!policy) {
      policy = new HomeRequestPolicy({
        outcomes: () => outcomeView(openOutcomes(this.options.runtimes.liveRuntime(sessionId)?.canonicalSessionEntries() ?? []),
          (item, returned) => this.outcomeStatus(item, returned).catch(error => {
            if (error instanceof TaskStoreError) return { pending: undefined };
            throw error;
          })),
        prepareEarlier: (signal: AbortSignal | undefined) => this.earlierTurns(signal),
        prepareSystemPrompt: (activation) => {
          this.reviewApprovals(sessionId);
          return this.systemPrompt(activation);
        },
        previewSystemPrompt: (activation) => this.systemPrompt(activation),
        rulesPath: tronHomePath(this.options.tronHome, "context", "home/rules.md"),
        ...(this.options.requestDiagnostic ? { onRecord: this.options.requestDiagnostic } : {}),
      });
      this.policies.set(sessionId, policy);
    }
    return policy;
  }

  private async systemPrompt(activation: "user" | "wake"): Promise<HomeSystemPrompt> {
    const sha = await contextHead(this.options.tronHome);
    const prompt = await homeSystemPrompt(this.options.knowledge, activation, () => this.rules.read("home/rules.md", sha));
    const open = this.options.openDecisions?.();
    const decisions = open ? `Decision Center: ${open.maintainer} open for the maintainer (${open.expiring} expire unanswered), ${open.proceeding} proceeding, ${open.home} for Home; decision list shows them.`
      : "Decision Center: unavailable, open count unknown; decision list may show them.";
    return { ...prompt, turn: `${prompt.turn}${sha ? `\nContext: ${sha.slice(0, 12)}.` : ""}\n${decisions}` };
  }

  private reviewApprovals(sessionId: string): void {
    this.approvalsReview ??= this.askApprovals(sessionId)
      .catch(error => this.options.diagnostic?.({ outcome: "approvals-unreviewed", reason: error instanceof GatewayError ? error.code : "failed" }))
      .finally(() => { this.approvalsReview = undefined; });
  }

  private async askApprovals(sessionId: string): Promise<void> {
    const tronHome = this.options.tronHome;
    const [pin, text] = await Promise.all([pinnedApprovals(tronHome), approvalsOnDisk(tronHome)]);
    if (text === undefined || (pin?.approved.by === "maintainer" && pin.text === text)) return;
    const sha256 = approvalsDigest(text);
    if (this.approvalsAsked === sha256) return;
    const review = changeReview({ subject: "context.approvals", sha256 }, { title: "Approve the Approvals list", requiresTap: true,
      reason: "context/APPROVALS.md loads into every session only at the text you approve.",
      items: [{ label: "context/APPROVALS.md", before: pin?.text ?? "Not approved", after: text, detail: `SHA-256 ${sha256}` }] });
    await (await this.options.runtimes.acquire(sessionId)).requestChange({ review, apply: async acceptance => {
      if (await approvalsOnDisk(tronHome) !== text) throw new GatewayError("conflict", "context/APPROVALS.md changed after this card was shown; nothing was approved");
      await pinApprovals(tronHome, text, { by: "maintainer", deviceId: acceptance.deviceId, commandId: acceptance.commandId, at: new Date().toISOString() });
    } });
    this.approvalsAsked = sha256;
  }

  noteEntriesCommitted(sessionId: string): void {
    const record = this.record;
    const chapter = record?.chapters.find(candidate => candidate.sessionId === sessionId);
    if (!record || !record.enabled || !chapter || (chapter.state !== "active" && chapter.state !== "materializing")) return;
    if (chapter.state === "materializing" && chapter.attemptId && chapter.expectedPath) {
      void this.publishObservedMaterialization(sessionId, chapter.attemptId, chapter.expectedPath).catch(() => {
        this.options.diagnostic?.({ outcome: "chapter-refused", reason: "publication-failed" });
      });
    }
  }

  async chapterQuiescent(sessionId: string): Promise<void> {
    const record = this.record;
    const chapter = record?.chapters.find(candidate => candidate.sessionId === sessionId);
    if (!record || !record.enabled || !chapter) return;
    if (chapter.state === "materializing" && chapter.attemptId && chapter.expectedPath) {
      const published = await this.publishObservedMaterialization(sessionId, chapter.attemptId, chapter.expectedPath);
      if (!published) this.options.diagnostic?.({ outcome: "chapter-refused", reason: "conversation-not-durable" });
      return;
    }
    if (chapter.state !== "active") return;
    const rolled = await this.options.runtimes.serializeSessionMutation(sessionId, async () => {
      const metrics = await this.options.sessions.chapterMetrics(sessionId);
      if (!metrics.quiescent || (metrics.bytes < HOME_SOFT_BYTES && metrics.entries < HOME_SOFT_ENTRIES
        && metrics.bytes < HOME_HARD_BYTES && metrics.entries < HOME_HARD_ENTRIES)) return undefined;
      const sealed = await this.recordMutex.run(async () => {
        const current = this.record;
        const active = current?.chapters.find(candidate => candidate.sessionId === sessionId);
        if (!current || !active || active.state !== "active") return false;
        const now = new Date().toISOString();
        const successor: HomeChapter = {
          sessionId: randomUUID(), ordinal: active.ordinal + 1, state: "reserved", createdAt: now, activationStarted: false,
        };
        await this.writeLocked({
          ...current,
          chapters: current.chapters.map(candidate => candidate.sessionId === sessionId
            ? { ...candidate, state: "sealed" as const, sealedAt: now, sizeAtSeal: metrics.bytes, entriesAtSeal: metrics.entries }
            : candidate).concat(successor),
          updatedAt: now,
        });
        return true;
      });
      return sealed ? metrics : undefined;
    });
    if (rolled) {
      this.options.diagnostic?.({
        outcome: "chapter-rollover", chapterOrdinal: chapter.ordinal,
        reason: rolled.bytes >= HOME_HARD_BYTES ? "hard-byte-limit"
          : rolled.entries >= HOME_HARD_ENTRIES ? "hard-entry-limit"
            : rolled.bytes >= HOME_SOFT_BYTES ? "soft-byte-limit" : "soft-entry-limit",
      });
      this.requestWake();
    }
  }

  async publishObservedMaterialization(sessionId: string, attemptId: string, expectedPath: string): Promise<boolean> {
    return this.recordMutex.run(async () => {
      const current = this.record;
      const chapter = current?.chapters.find(candidate => candidate.sessionId === sessionId);
      if (!current || !current.enabled || chapter?.state !== "materializing"
        || chapter.attemptId !== attemptId || chapter.expectedPath !== expectedPath) return false;
      const currentPath = await this.options.runtimes.sessionFile(sessionId);
      const observed = currentPath === expectedPath && await this.options.sessions.hasConversation(sessionId, expectedPath);
      if (!currentPath || currentPath !== expectedPath || !observed) return false;
      const now = new Date().toISOString();
      await this.writeLocked({
        ...current,
        chapters: current.chapters.map(candidate => candidate.sessionId === sessionId
          ? { sessionId, ordinal: candidate.ordinal, state: "active", createdAt: candidate.createdAt, activationStarted: candidate.activationStarted }
          : candidate),
        bindingRevision: current.bindingRevision + 1,
        updatedAt: now,
      });
      this.options.diagnostic?.({ outcome: "chapter-recovery", reason: "conversation-published" });
      return true;
    });
  }

  async historyView(): Promise<HomeHistory> {
    this.assertAvailable();
    const record = this.record;
    if (!record) throw new GatewayError("not_found", "Tron Home is not designated");
    const chapter = record.chapters.at(-1)!;
    const previous = record.chapters.find(candidate => candidate.ordinal === chapter.ordinal - 1 && candidate.state === "sealed");
    const path = await this.options.runtimes.sessionFile(chapter.sessionId);
    let items: RecentItem[];
    const sessionOf = new Map<string, string>();
    try {
      const current = path && await stat(path).then(() => true, () => false)
        ? canonicalItems((await readCanonicalSession({ path, sessionId: chapter.sessionId })).branch) : [];
      const earlier = previous ? await this.sealedChapterItems(previous.sessionId) : [];
      for (const item of earlier) sessionOf.set(item.id, previous!.sessionId);
      for (const item of current) sessionOf.set(item.id, chapter.sessionId);
      items = [...earlier, ...current];
    } catch (error) {
      throw new GatewayError("conflict", `Home history cannot be read: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    const live = this.options.runtimes.liveRuntime(chapter.sessionId)?.snapshot();
    const contextWindow = live && (live.contextWindowPolicy?.effective ?? live.contextUsage?.contextWindow);
    const budget = homeRecentBudget(contextWindow);
    const window = selectRecentWindow(items, this.policies.get(homeSessionId(record))?.recentWindowStart, budget);
    const store = this.options.history?.();
    return {
      window: { ...(contextWindow ? { budget } : {}), tokens: window.tokens, turns: window.turns, items: window.items.map(item =>
        historyEvent(`${sessionOf.get(item.id) ?? chapter.sessionId}:${item.id}`, Number.isFinite(item.at) ? new Date(item.at).toISOString() : undefined,
          item.speaker === "maintainer" ? "you" : item.speaker === "home" ? "home" : "gateway",
          item.speaker === "maintainer" ? "user" : item.speaker === "home" ? "assistant" : "custom", item.text)) },
      search: store ? { status: store.built ? "ready" : "building", sources: await store.stats() } : { status: "unavailable", sources: [] },
    };
  }

  private async historyIndex(): Promise<HistoryStore> {
    this.assertAvailable();
    const store = this.options.history?.();
    if (!store) throw new GatewayError("unsupported", "History search is unavailable on this Gateway");
    void store.refresh().catch(() => undefined);
    if (!store.built) throw new GatewayError("busy", "History search is still building its index", true);
    return store;
  }

  private chapterSession(ordinal: number): string {
    const chapter = this.record?.chapters.find(candidate => candidate.ordinal === ordinal);
    if (!chapter) throw new GatewayError("not_found", `Home has no chapter ${ordinal}`);
    return chapter.sessionId;
  }

  async historySearch(query: string, options: { source?: HomeHistorySourceKind; offset?: number }): Promise<HomeHistorySearchPage> {
    return (await this.historyIndex()).search(query, options);
  }

  async historyRead(id: string): Promise<HomeHistoryContext> {
    const context = await (await this.historyIndex()).context(id);
    if (!context) throw new GatewayError("not_found", "That message is not in the history index");
    return context;
  }

  async chapterEvents(ordinal: number, before?: number): Promise<HomeChapterEvents> {
    const store = await this.historyIndex();
    const page = await store.chapterEvents(this.chapterSession(ordinal), ordinal, before);
    if (!page) throw new GatewayError("not_found", `Chapter ${ordinal} is not in the history index`);
    return page;
  }

  async chapterTranscript(ordinal: number, before?: number): Promise<HomeChapterTranscript> {
    const store = await this.historyIndex();
    const page = await store.chapterTranscript(this.chapterSession(ordinal), before);
    if (!page) throw new GatewayError("not_found", `Chapter ${ordinal} is not in the history index`);
    return page;
  }

  contextStatus(): HomeContextProjection {
    const record = this.record;
    if (!record) return { available: false };
    const evidence = this.policies.get(homeSessionId(record))?.contextEvidence();
    if (!evidence) return { available: false };
    const step = evidence.step;
    return {
      available: true,
      activationStartEntryId: evidence.activationStartEntryId,
      activationOpen: evidence.activationOpen,
      ...(step ? {
        viewLines: step.viewLines,
        viewBytes: step.viewBytes,
        effectiveTokens: step.effectiveTokens,
        contextWindow: step.contextWindow,
        breakdown: {
          activation: { state: evidence.activationOpen ? "running" : "settled", kind: evidence.kind, startedAt: evidence.startedAt },
          contextWindow: step.contextWindow,
          effectiveTokens: step.effectiveTokens,
          sections: step.sections.map(section => ({ ...section })),
        },
      } : {}),
      ...(evidence.refusal ? { lastRefusalReason: evidence.refusal.reason, lastRefusalDetail: evidence.refusal.detail } : {}),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.scheduleWakeReset();
    this.policies.clear();
    this.tasks.disposeTimers();
    await this.tasks.commands.dispose();
    await this.wakeDrain;
  }

  async pauseMemory(): Promise<{ paused: boolean }> {
    return this.clientControl("pauseMemory", () => this.mutex.run(async () => {
      await this.commitMemoryPause(await this.requireEnabled(), true);
      return { paused: true };
    }));
  }

  async resumeMemory(): Promise<{ paused: boolean }> {
    return this.clientControl("resumeMemory", () => this.mutex.run(async () => {
      const record = await this.requireEnabled();
      if (!record.memory?.paused) throw new GatewayError("conflict", "Home is not paused");
      await this.commitMemoryPause(record, false);
      this.requestWake();
      return { paused: false };
    }));
  }

  private async requireEnabled(): Promise<HomeRecord> {
    if (this.disposed) throw new GatewayError("conflict", "Tron Home was disposed");
    this.assertAvailable();
    const record = this.record;
    if (!record) throw new GatewayError("not_found", "Tron Home is not designated");
    if (!record.enabled) throw new GatewayError("conflict", "Tron Home is disabled: designate it before pausing or resuming it");
    return record;
  }

  private async commitMemoryPause(record: HomeRecord, paused: boolean): Promise<void> {
    await this.options.runtimes.serializeSessionMutation(homeSessionId(record), () => this.recordMutex.run(async () => {
      const current = await this.requireEnabled();
      if (current.homeId !== record.homeId) throw new GatewayError("conflict", "Tron Home changed during its pause");
      if (Boolean(current.memory?.paused) === paused) return;
      await this.writeLocked({ ...current, memory: paused ? { paused: true } : {}, updatedAt: new Date().toISOString() });
    }));
  }

  private async clientControl<T>(operation: "pauseMemory" | "resumeMemory", run: () => Promise<T>): Promise<T> {
    try {
      const result = await run();
      this.options.diagnostic?.({ outcome: "client-control", operation, reason: "completed" });
      return result;
    } catch (error) {
      this.options.diagnostic?.({ outcome: "client-control", operation, reason: error instanceof GatewayError ? error.code : "failed" });
      throw error;
    }
  }

  private async earlierTurns(signal: AbortSignal | undefined): Promise<RecentItem[]> {
    const record = this.record;
    if (!record || !record.enabled) throw new HomeMemoryRefusal("memory-unavailable", "Tron Home is not enabled");
    if (record.memory?.paused) throw new HomeMemoryRefusal("memory-paused", "Home is paused; resume it before sending another input");
    const chapter = record.chapters.at(-1)!;
    const path = await this.options.runtimes.sessionFile(chapter.sessionId);
    const info = path ? await stat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }) : undefined;
    if (!info && chapter.activationStarted) throw new HomeMemoryRefusal("memory-unavailable", "A started Home chapter has lost its canonical file");
    if (info && !await canonicalHeaderNames(path!, chapter.sessionId)) throw new HomeMemoryRefusal("memory-unavailable", "The Home chapter's canonical file lost its session header");
    const previous = record.chapters.find(candidate => candidate.ordinal === chapter.ordinal - 1 && candidate.state === "sealed");
    const earlier = previous ? await this.sealedChapterItems(previous.sessionId) : [];
    signal?.throwIfAborted();
    if (!chapter.activationStarted) await this.recordMutex.run(async () => {
      const current = this.record;
      if (!current || current.generation !== record.generation || current.chapters.at(-1)?.sessionId !== chapter.sessionId) throw new HomeMemoryRefusal("memory-unavailable", "Home chapter changed during activation admission");
      if (!current.chapters.at(-1)!.activationStarted) await this.writeLocked({ ...current,
        chapters: current.chapters.map(candidate => candidate.sessionId === chapter.sessionId ? { ...candidate, activationStarted: true } : candidate), updatedAt: new Date().toISOString() });
    });
    return earlier;
  }

  private async sealedChapterItems(sessionId: string): Promise<RecentItem[]> {
    if (this.sealedItems?.sessionId === sessionId) return this.sealedItems.items;
    const path = await this.options.runtimes.sessionFile(sessionId);
    if (!path) throw new HomeMemoryRefusal("memory-unavailable", `Sealed Home chapter ${sessionId} has no catalog path`);
    try {
      const items = canonicalItems((await readCanonicalSession({ path, sessionId })).branch);
      this.sealedItems = { sessionId, items };
      return items;
    } catch (error) {
      throw new HomeMemoryRefusal("memory-unavailable", `Sealed Home chapter ${sessionId} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async designate(input: { model?: ModelRef }, defaultModel: () => ModelRef): Promise<HomeDesignation> {
    return this.mutex.run(async () => {
      this.assertAvailable();
      const existing = this.record;
      const pendingChapter = existing?.chapters.find(chapter => chapter.state === "reserved" || chapter.state === "materializing");
      if (pendingChapter && existing?.enabled) {
        throw new GatewayError("conflict", "Tron Home has an unresolved chapter reservation; recover that chapter before designation");
      }
      const existingSessionId = existing ? homeSessionId(existing) : undefined;
      if (existing && existingSessionId && (
        (pendingChapter !== undefined && !existing.enabled)
        || await this.options.runtimes.sessionPresent(existingSessionId)
      )) {
        if (existing.enabled) {
          const current = input.model ? await this.options.sessions.homeModel() : undefined;
          if (input.model && current && (input.model.provider !== current.provider || input.model.id !== current.id)) {
            this.options.diagnostic?.({ outcome: "refused", reason: "model-change-requires-session-set-model" });
            throw new GatewayError("conflict", "Tron Home is already enabled with a different model; change its model through settings.change");
          }
          return designation(existing);
        }
        if (input.model) await this.options.sessions.chooseHomeModel(existingSessionId!, input.model);
        let next: HomeRecord | undefined;
        await this.commitProfileChange(existingSessionId!, current => {
          next = {
            ...current,
            enabled: true,
            generation: current.generation + 1,
            policyRevision: HOME_POLICY_REVISION,
            updatedAt: new Date().toISOString(),
          };
          return next;
        });
        if (!next) throw new Error("Home re-enable did not commit its record");
        this.options.diagnostic?.({ outcome: "enabled" });
        return designation(next);
      }

      const cwd = await this.ensureWorkspace();
      await this.options.trust.set(cwd, false);
      let sessionId: string;
      this.designating = true;
      try {
        sessionId = await this.options.sessions.createHomeSession(cwd);
      } finally {
        this.designating = false;
      }
      try {
        const startupModel = this.options.runtimes.liveRuntime(sessionId)?.snapshot().model ?? null;
        if (input.model || !startupModel) await this.options.sessions.chooseHomeModel(sessionId, input.model ?? defaultModel());
        const now = new Date().toISOString();
        const record: HomeRecord = {
          version: VERSION,
          homeId: existing?.homeId ?? randomUUID(),
          chapters: [
            ...(existing?.chapters.map(chapter => chapter.state === "active" ? { ...chapter, state: "sealed" as const, sealedAt: now } : chapter) ?? []),
            { sessionId, ordinal: (existing?.chapters.at(-1)?.ordinal ?? 0) + 1, state: "active", createdAt: now, activationStarted: false },
          ],
          bindingRevision: (existing?.bindingRevision ?? 0) + 1,
          generation: existing ? existing.generation + 1 : 1,
          routeGeneration: existing ? existing.routeGeneration + 1 : 1,
          policyRevision: HOME_POLICY_REVISION,
          enabled: true,
          ...(existing?.memory ? { memory: { ...existing.memory } } : {}),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        await this.write(record);
        this.options.diagnostic?.({ outcome: "designated" });
        return designation(record);
      } catch (error) {
        await this.options.runtimes.replaceRuntimeForProfile(sessionId, async () => {}).catch(() => {});
        throw error;
      }
    });
  }

  async disable(): Promise<HomeDesignation> {
    return this.mutex.run(async () => {
      this.assertAvailable();
      const existing = this.record;
      if (!existing) throw new GatewayError("not_found", "Tron Home is not designated");
      if (!existing.enabled) return designation(existing);
      let next: HomeRecord | undefined;
      const update = (current: HomeRecord): HomeRecord => {
        next = { ...current, enabled: false, generation: current.generation + 1, updatedAt: new Date().toISOString() };
        return next;
      };
      await this.commitProfileChange(homeSessionId(existing), update);
      if (!next) throw new Error("Home disable did not commit its record");
      this.options.diagnostic?.({ outcome: "disabled" });
      return designation(next);
    });
  }

  private assertAvailable(): void {
    if (!this.unavailable) return;
    this.options.diagnostic?.({ outcome: "unavailable", reason: "owner-fenced" });
    throw new GatewayError("conflict", `Tron Home is unavailable: ${this.unavailable}. The existing record was preserved.`);
  }

  private async commitProfileChange(sessionId: string, update: (current: HomeRecord) => HomeRecord): Promise<void> {
    try {
      await this.options.runtimes.replaceRuntimeForProfile(sessionId, async () => {
        await this.recordMutex.run(async () => {
          const current = this.record;
          if (!current || homeSessionId(current) !== sessionId) throw new GatewayError("conflict", "Tron Home changed during profile update");
          await this.writeLocked(update(current));
        });
      });
    } catch (error) {
      if (error instanceof GatewayError && error.code === "busy") {
        this.options.diagnostic?.({ outcome: "refused", reason: "session-busy" });
      }
      throw error;
    }
  }

  private async ensureWorkspace(): Promise<string> {
    await mkdir(this.workspacePath, { recursive: true, mode: 0o700 });
    await chmod(this.workspacePath, 0o700);
    this.workspacePath = await this.options.trust.canonicalDirectory(this.workspacePath);
    return this.workspacePath;
  }

  private async write(record: HomeRecord): Promise<void> {
    await this.recordMutex.run(() => this.writeLocked(record));
  }

  private async writeLocked(record: HomeRecord): Promise<void> {
    this.assertAvailable();
    if (!admitHomeRecord(record)) throw new GatewayError("conflict", "The Home record is invalid or exceeds its chapter bounds");
    const chaptersBefore = chapterIdentities(this.record);
    try {
      await durablePublishBoundedJson(this.recordPath, record, MAXIMUM_RECORD_BYTES);
    } catch (error) {
      if (isDurablePublicationUncertain(error)) {
        this.unavailable = "Home ledger publication is being reconciled";
        this.publicationUncertain = true;
        const reloaded = await this.load(false);
        this.options.runtimes.noteSessionListChanged();
        const retirement = Promise.resolve()
          .then(() => this.options.sessions.retireHomeRuntimes())
          .then(() => {
            this.publicationUncertain = !reloaded;
            if (reloaded) { this.unavailable = undefined; this.requestWake(); }
          })
          .catch(error => {
            this.unavailable = "Home runtime retirement failed after ledger publication uncertainty";
            this.options.diagnostic?.({ outcome: "unavailable", reason: "publication-retirement-failed" });
            throw error;
          });
        void retirement.catch(() => {});
      }
      if (error instanceof Error && error.message === "JSON document exceeds its byte limit") {
        throw new GatewayError("conflict", "The Home chapter ledger exceeds its persisted size limit");
      }
      throw error;
    }
    this.record = record;
    if (chapterIdentities(record) !== chaptersBefore) this.options.runtimes.noteSessionListChanged();
  }

  private async load(clearAvailability = true): Promise<boolean> {
    let loaded: unknown;
    try {
      const read = await readSecureJson<unknown>(this.recordPath, MAXIMUM_RECORD_BYTES);
      if (!read.present) {
        this.record = undefined;
        if (clearAvailability) this.unavailable = undefined;
        return true;
      }
      loaded = read.value;
    } catch (error) {
      if (clearAvailability) this.record = undefined;
      this.unavailable = error instanceof SecureJsonFileError && error.kind === "invalid"
        ? "The Home record is malformed"
        : "The Home record is not a bounded owner-only regular file";
      this.options.diagnostic?.({ outcome: "unavailable", reason: "unreadable" });
      return false;
    }
    const admitted = admitHomeRecord(loaded);
    if (!admitted) {
      if (clearAvailability) this.record = undefined;
      this.unavailable = "The Home record has an unsupported shape or version";
      this.options.diagnostic?.({ outcome: "unavailable", reason: "unsupported-record" });
      return false;
    }
    this.record = admitted;
    if (clearAvailability) this.unavailable = undefined;
    return true;
  }
}

function openableChapter(record: HomeRecord): HomeChapter | undefined {
  const current = record.chapters.at(-1);
  return current?.state === "reserved" || current?.state === "materializing" ? record.chapters.at(-2) : current;
}

function chapterIdentities(record: HomeRecord | undefined): string {
  return record?.chapters.map(chapter => chapter.sessionId).join("\n") ?? "";
}

function homeSessionId(record: HomeRecord): string {
  return record.chapters.find(chapter => chapter.state === "active")?.sessionId
    ?? record.chapters.at(-1)!.sessionId;
}

function designation(record: HomeRecord): HomeDesignation {
  return { homeId: record.homeId, sessionId: homeSessionId(record), generation: record.generation };
}

function admitHomeRecord(value: unknown): HomeRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  if (!hasOnlyKeys(root, ["version", "homeId", "chapters", "bindingRevision", "generation", "routeGeneration", "policyRevision", "enabled", "createdAt", "updatedAt", "memory"])
    || root.version !== VERSION
    || !boundedString(root.homeId, 200)
    || !Number.isSafeInteger(root.bindingRevision) || (root.bindingRevision as number) < 1
    || !Number.isSafeInteger(root.generation) || (root.generation as number) < 1
    || !Number.isSafeInteger(root.routeGeneration) || (root.routeGeneration as number) < 1
    || !Number.isSafeInteger(root.policyRevision) || (root.policyRevision as number) < 1
    || typeof root.enabled !== "boolean"
    || !boundedTimestamp(root.createdAt)
    || !boundedTimestamp(root.updatedAt)
    || !Array.isArray(root.chapters) || root.chapters.length === 0 || root.chapters.length > HOME_MAX_CHAPTERS) return undefined;
  const chapters = admitChapters(root.chapters);
  if (!chapters) return undefined;
  const memory = admitMemory(root.memory);
  if (memory === null) return undefined;
  return {
    version: VERSION,
    homeId: root.homeId,
    chapters,
    bindingRevision: root.bindingRevision as number,
    generation: root.generation as number,
    routeGeneration: root.routeGeneration as number,
    policyRevision: root.policyRevision as number,
    enabled: root.enabled,
    createdAt: root.createdAt,
    updatedAt: root.updatedAt,
    ...(memory ? { memory } : {}),
  };
}

function admitMemory(value: unknown): HomeRecord["memory"] | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!hasOnlyKeys(record, ["paused"]) || (record.paused !== undefined && record.paused !== true)) return null;
  return record.paused === true ? { paused: true } : {};
}

function admitChapters(value: unknown[]): HomeChapter[] | undefined {
  const chapters: HomeChapter[] = [];
  const sessionIds = new Set<string>();
  let activeCount = 0;
  for (let index = 0; index < value.length; index += 1) {
    const candidate = value[index];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const chapter = candidate as Record<string, unknown>;
    if (typeof chapter.activationStarted !== "boolean" || !hasOnlyKeys(chapter, ["sessionId", "ordinal", "state", "createdAt", "activationStarted", "sealedAt", "sizeAtSeal", "entriesAtSeal", "attemptId", "expectedPath"])
      || !boundedString(chapter.sessionId, 200)
      || sessionIds.has(chapter.sessionId)
      || chapter.ordinal !== index + 1
      || !["active", "sealed", "reserved", "materializing"].includes(String(chapter.state))
      || !boundedTimestamp(chapter.createdAt)) return undefined;
    const state = chapter.state as HomeChapter["state"];
    if (state === "active") activeCount += 1;
    if (state === "sealed" && !boundedTimestamp(chapter.sealedAt)) return undefined;
    if (chapter.sealedAt !== undefined && !boundedTimestamp(chapter.sealedAt)) return undefined;
    for (const field of ["sizeAtSeal", "entriesAtSeal"] as const) {
      const amount = chapter[field];
      if (amount !== undefined && (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0)) return undefined;
    }
    if (state === "materializing" && !boundedString(chapter.attemptId, 200)) return undefined;
    if (chapter.attemptId !== undefined && !boundedString(chapter.attemptId, 200)) return undefined;
    if (chapter.expectedPath !== undefined && !boundedString(chapter.expectedPath, 4_096)) return undefined;
    if (state !== "sealed" && (chapter.sealedAt !== undefined || chapter.sizeAtSeal !== undefined || chapter.entriesAtSeal !== undefined)) return undefined;
    if (state !== "materializing" && (chapter.attemptId !== undefined || chapter.expectedPath !== undefined)) return undefined;
    sessionIds.add(chapter.sessionId);
    chapters.push({
      sessionId: chapter.sessionId, ordinal: chapter.ordinal as number, state,
      createdAt: chapter.createdAt as string, activationStarted: chapter.activationStarted as boolean,
      ...(chapter.sealedAt === undefined ? {} : { sealedAt: chapter.sealedAt as string }),
      ...(chapter.sizeAtSeal === undefined ? {} : { sizeAtSeal: chapter.sizeAtSeal as number }),
      ...(chapter.entriesAtSeal === undefined ? {} : { entriesAtSeal: chapter.entriesAtSeal as number }),
      ...(chapter.attemptId === undefined ? {} : { attemptId: chapter.attemptId as string }),
      ...(chapter.expectedPath === undefined ? {} : { expectedPath: chapter.expectedPath as string }),
    });
  }
  if (activeCount > 1) return undefined;
  const materializing = chapters.filter(chapter => chapter.state === "materializing");
  const reserved = chapters.filter(chapter => chapter.state === "reserved");
  if (materializing.length > 1 || reserved.length > 1 || (materializing.length > 0 && reserved.length > 0)) return undefined;
  if (activeCount === 1 && chapters.at(-1)?.state !== "active") return undefined;
  if (activeCount === 0 && chapters.at(-1)?.state !== "reserved" && chapters.at(-1)?.state !== "materializing") return undefined;
  if (chapters.slice(0, -1).some(chapter => chapter.state !== "sealed")) return undefined;
  return chapters;
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every(key => keys.includes(key));
}

async function canonicalHeaderNames(path: string, sessionId: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(4_096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0]!;
    try { return parseEntryHeader(line, sessionId); } catch { return false; }
  } finally { await handle.close(); }
}

function parseEntryHeader(line: string, sessionId: string): boolean {
  const header = JSON.parse(line) as { type?: unknown; id?: unknown };
  return header.type === "session" && header.id === sessionId;
}
