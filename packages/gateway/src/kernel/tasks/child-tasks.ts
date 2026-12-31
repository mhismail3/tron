import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { sep } from "node:path";
import { GatewayError } from "../../errors.js";
import type { HostMemory } from "../../foundation/host-memory.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { abortableRead } from "../../util/abortable-read.js";
import { injectedText } from "../host/injected-text.js";
import type { AssistantMessage, Context, ImageContent, ModelThinkingLevel } from "../pi/ai.js";
import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../receipts/invocation-receipts.js";
import type { SessionOperations } from "../session/runtime-registry.js";
import { HOME_TASK_MARKER } from "../delegation/task-report.js";
import type { TaskWorkerControl } from "../delegation/worker-contract.js";
import { TaskAuthorization } from "./task-authorization.js";
import { TaskOperations, type TaskHandle, type TaskResultInbox } from "./task-operations.js";
import type { InboundEvent } from "../../protocol/types.js";
import { inboundSummary } from "../../protocol/inbound-envelope.js";
import { TaskStore, taskTitle, type SessionParent, type TaskNamespaceWorkspace, type TaskRecord, type TaskWakeEvent } from "./task-store.js";

const CHILD_TASK_LIMIT = 8;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const PARENT_ONLY_TOOLS = new Set(["child", "checkin", "report"]);
const SUBAGENT_QUEUE = "model.queue[role=subagent]";

interface ChildTaskRequest { taskId: string; intent: string; tools: "read-only" | "inherit"; folder?: string; title?: string; model?: ModelRef }
type ModelRef = { provider: string; id: string };
interface ChildTaskResumeRequest extends TaskWorkerControl { text?: string; images?: ImageContent[]; exceptWorkToken?: string }
interface ChildTaskResult { task: TaskRecord<SessionParent>; text: string; model: string | null }
interface ChildTaskStarted { taskId: string; sessionId: string; operationId: string }
interface Trust { inspect(path: string): Promise<{ cwd: string; projectDir: string; effectiveDecision: boolean | null }> }
type Task = TaskRecord<SessionParent>;
interface Owner { tasks: TaskOperations<SessionParent>; inbox: ChildResultInbox; held: Map<string, number>; running: Map<string, Promise<Task>>; cascaded: Set<string>; stopped: Set<string>; changed: () => void }

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ranOn = async (sessions: SessionOperations, task: Task) => {
  const model = task.sessionId ? await sessions.taskWorkerModel(task.sessionId) : undefined;
  return model ? `${model.provider}/${model.id}` : null;
};
export const childEnded = (task: Task, model: string | null) =>
  `(${task.terminalEvidence?.outcome ?? "unknown"}: ${task.terminalEvidence?.reason ?? "unknown"})${model ? ` on ${model}` : ""}.`;

export class ChildTasks {
  private readonly owners = new Map<string, Owner>();
  private readonly admitting = new Map<string, Set<AbortController>>();

  constructor(private readonly options: {
    tronHome: string; workspace: TaskNamespaceWorkspace; sessions: SessionOperations; trust: Trust; hostMemory: () => Promise<HostMemory>;
    review: (sessionId: string, queue: readonly string[], request: () => { context: Context }, signal: AbortSignal) => Promise<{ message: AssistantMessage; model: ModelRef }>;
    subagentModel: (queue: readonly string[]) => Promise<ModelRef | undefined>;
    admitModel: (model: ModelRef | undefined, signal?: AbortSignal) => Promise<void>;
  }) {}

  start(parentSessionId: string, request: ChildTaskRequest & { wake: true }): Promise<ChildTaskStarted>;
  start(parentSessionId: string, request: ChildTaskRequest, signal?: AbortSignal): Promise<ChildTaskResult>;
  start(parentSessionId: string, request: ChildTaskRequest & { wake?: true }, signal?: AbortSignal): Promise<ChildTaskResult | ChildTaskStarted> {
    return this.admitted(parentSessionId, admission => this.startAdmitted(parentSessionId, request, admission, signal));
  }

  private async parentQueue(parentSessionId: string) {
    const parent = await this.options.sessions.acquire(parentSessionId);
    if (parent.ownedTurns.worker?.child || parent.canonicalTaskEvidence().some(entry => entry.type === "custom"
      && entry.customType === HOME_TASK_MARKER && (entry.data as { parentSessionId?: unknown } | null)?.parentSessionId !== undefined)) {
      throw new GatewayError("conflict", "A child task cannot start children");
    }
    const selected = parent.settingsSessionLayer().fixed?.[SUBAGENT_QUEUE]?.value as readonly string[] | undefined;
    return { parent, queue: [...selected ?? await this.options.sessions.modelQueueOf("subagent")] };
  }

  async review(parentSessionId: string, intent: string, signal?: AbortSignal, pinned?: string) {
    if (typeof intent !== "string" || !intent.trim() || intent.length > 65536) throw new GatewayError("invalid_request", "Invalid review packet");
    return this.admitted(parentSessionId, async admission => {
      const stop = signal ? AbortSignal.any([signal, admission]) : admission;
      stop.throwIfAborted();
      const { parent, queue: configured } = await this.parentQueue(parentSessionId);
      if ((await this.options.trust.inspect(parent.cwd)).effectiveDecision !== true) throw new GatewayError("trust_required", "Review needs a trusted project");
      const queue = pinned ? [pinned] : configured;
      if (!queue.length) {
        const model = parent.snapshot().model;
        if (model) queue.push(`${model.provider}/${model.id}`);
      }
      stop.throwIfAborted();
      const { message, model } = await this.options.review(parentSessionId, queue, () => ({ context: {
        systemPrompt: "Review only the supplied material. Return findings as text.",
        messages: [{ role: "user", content: intent, timestamp: 0 }],
      } }), stop);
      stop.throwIfAborted();
      const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
      if (message.stopReason !== "stop" || message.content.some(part => part.type !== "text" && part.type !== "thinking") || !text.trim()) {
        throw new GatewayError("conflict", "Review did not return a complete text answer");
      }
      return { text, model: `${model.provider}/${model.id}` };
    });
  }

  private async startAdmitted(parentSessionId: string, request: ChildTaskRequest & { wake?: true }, admission: AbortSignal,
    signal: AbortSignal | undefined): Promise<ChildTaskResult | ChildTaskStarted> {
    const { parent, queue } = await this.parentQueue(parentSessionId);
    const tools = request.tools === "read-only" ? READ_ONLY_TOOLS
      : parent.runtime.session.getActiveToolNames().filter(name => !PARENT_ONLY_TOOLS.has(name));
    const { model: parentModel, thinkingLevel } = parent.snapshot();
    const model = request.model ?? await this.options.subagentModel(queue) ?? parentModel;
    const owner = await this.owner(parentSessionId);
    const wake = request.wake === true;
    return this.follow(owner, admission, request.taskId, wake, signal, () => owner.tasks.start({ parent: { sessionId: parentSessionId } }, {
      taskId: request.taskId, intent: request.intent, target: request.folder ?? parent.cwd, tools, modelQueues: { worker: queue, subagent: [] },
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
      ...(model && thinkingLevel ? { thinking: thinkingLevel as ModelThinkingLevel } : {}),
    }, wake ? undefined : signal));
  }

  resume(parentSessionId: string, request: ChildTaskResumeRequest & { wake: true }): Promise<ChildTaskStarted>;
  resume(parentSessionId: string, request: ChildTaskResumeRequest, signal?: AbortSignal): Promise<ChildTaskResult>;
  resume(parentSessionId: string, request: ChildTaskResumeRequest & { wake?: true }, signal?: AbortSignal): Promise<ChildTaskResult | ChildTaskStarted> {
    return this.admitted(parentSessionId, async admission => {
      const owner = await this.owner(parentSessionId);
      const wake = request.wake === true;
      return this.follow(owner, admission, request.taskId, wake, signal, async () => {
        const handle = await owner.tasks.resume({ parent: { sessionId: parentSessionId } },
          { taskId: request.taskId, operationId: request.operationId, ...(request.text === undefined ? {} : { text: request.text }) },
          { ...(wake || !signal ? {} : { signal }), ...(request.images ? { images: request.images } : {}),
            ...(request.exceptWorkToken ? { exceptWorkToken: request.exceptWorkToken } : {}) });
        await acknowledge(owner.tasks.store, request.taskId, parentSessionId, "").catch(() => {});
        return handle;
      });
    });
  }

  async existing(parentSessionId: string): Promise<TaskOperations<SessionParent> | undefined> {
    if (!this.owners.has(parentSessionId)) {
      try { new TaskStore<SessionParent>(this.options.tronHome, this.options.workspace, `session:${parentSessionId}`); }
      catch { throw new GatewayError("invalid_request", "Invalid task owner session"); }
      if (!existsSync(tronHomePath(this.options.tronHome, "state/session-tasks", parentSessionId))) return undefined;
    }
    return (await this.owner(parentSessionId)).tasks;
  }

  async wait(parentSessionId: string, taskIds: readonly string[] | "all", signal?: AbortSignal): Promise<ChildTaskResult[]> {
    const owner = await this.owner(parentSessionId);
    const ids: string[] = [];
    if (taskIds === "all") {
      for await (const task of owner.tasks.store.records()) {
        if (task.lifecycle === "active" || task.wake?.state === "pending") ids.push(task.taskId);
      }
    } else ids.push(...taskIds);
    for (const id of ids) hold(owner, id);
    try {
      const settled = await abortableRead(signal, () => Promise.all(ids.map(async id => {
        const task = await owner.tasks.result(id);
        if (task.lifecycle === "terminal") return task;
        const running = owner.running.get(id);
        if (!running) throw new GatewayError("conflict", `Child task ${id} is still starting; wait again`, true);
        return running.catch(() => owner.tasks.result(id));
      })));
      const results: ChildTaskResult[] = [];
      for (const task of settled) {
        const text = await owner.tasks.resultText(task);
        await acknowledge(owner.tasks.store, task.taskId, parentSessionId, text);
        forget(owner, task.taskId);
        results.push({ task: (await owner.tasks.store.read(task.taskId))!, text, model: await ranOn(this.options.sessions, task) });
      }
      return results;
    } finally { release(owner, ids); }
  }

  async record(parentSessionId: string, taskId: string): Promise<Task> {
    const tasks = await this.existing(parentSessionId);
    if (!tasks) throw new GatewayError("not_found", "No child with this id");
    return tasks.result(taskId);
  }

  async records(parentSessionId: string): Promise<Task[]> {
    const tasks = await this.existing(parentSessionId);
    const records: Task[] = [];
    if (tasks) for await (const record of tasks.store.records()) records.push(record);
    return records.sort((a, b) => b.createdAt - a.createdAt);
  }

  async unread(parentSessionId: string): Promise<Task[]> {
    return (await this.records(parentSessionId)).filter(task => task.lifecycle === "terminal" && task.wake?.state === "pending"
      && task.terminalEvidence!.reason !== "task-stop" && !task.terminalEvidence!.reason.startsWith("admission-"));
  }

  liveCount(parentSessionId: string): number {
    return this.owners.get(parentSessionId)?.running.size ?? 0;
  }

  async steer(parentSessionId: string, control: TaskWorkerControl & { text: string }): Promise<void> {
    await (await this.owner(parentSessionId)).tasks.steer(control, "parent");
  }

  async stop(parentSessionId: string, control: TaskWorkerControl): Promise<void> {
    const owner = await this.owner(parentSessionId);
    owner.stopped.add(control.taskId);
    await owner.tasks.stop(control);
  }

  async stopChildren(parentSessionId: string): Promise<string[]> {
    if (this.options.sessions.administrativeWorkRegistry.isCancellationRequested) return [];
    for (const admission of this.admitting.get(parentSessionId) ?? []) admission.abort();
    const tasks = await this.existing(parentSessionId);
    if (!tasks) return [];
    const { cascaded } = this.owners.get(parentSessionId)!;
    const active: Array<{ taskId: string; operationId: string }> = [];
    for await (const record of tasks.store.records()) {
      if (record.lifecycle === "active" && record.operationId) active.push({ taskId: record.taskId, operationId: record.operationId });
    }
    for (const control of active) cascaded.add(control.taskId);
    const stopped = await Promise.allSettled(active.map(control => tasks.stop(control)));
    const failed: string[] = [];
    for (const [index, control] of active.entries()) {
      if (stopped[index]!.status === "rejected" && (await tasks.store.read(control.taskId))?.lifecycle !== "terminal") failed.push(control.taskId);
    }
    if (failed.length) throw new GatewayError("conflict", `Could not stop child tasks ${failed.join(", ")}`);
    return active.map(control => control.taskId);
  }

  async validateMarker(sessionId: string, marker: unknown): Promise<void> {
    const parentSessionId = (marker as { parentSessionId?: unknown } | null)?.parentSessionId;
    if (typeof parentSessionId !== "string") throw new GatewayError("conflict", "Invalid task marker");
    await (await this.owner(parentSessionId)).tasks.validateWorkerMarker(sessionId, marker);
  }

  async recover(): Promise<{ parents: number; refused: string[] }> {
    const parents = await readdir(tronHomePath(this.options.tronHome, "state/session-tasks")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const refused: string[] = [];
    for (const parentSessionId of parents) {
      try { await this.owner(parentSessionId); } catch { refused.push(parentSessionId); }
    }
    return { parents: parents.length, refused };
  }

  private async admitted<T>(parentSessionId: string, run: (admission: AbortSignal) => Promise<T>): Promise<T> {
    const admission = new AbortController();
    const admitting = this.admitting.get(parentSessionId) ?? new Set<AbortController>();
    this.admitting.set(parentSessionId, admitting.add(admission));
    try { return await run(admission.signal); }
    finally {
      admitting.delete(admission);
      if (!admitting.size) this.admitting.delete(parentSessionId);
    }
  }

  private async follow(owner: Owner, admission: AbortSignal, held: string, wake: boolean, signal: AbortSignal | undefined,
    launch: () => Promise<TaskHandle<SessionParent>>): Promise<ChildTaskResult | ChildTaskStarted> {
    if (!wake) hold(owner, held);
    let handle: TaskHandle<SessionParent>;
    try { handle = await launch(); }
    catch (error) { if (!wake) release(owner, [held]); throw error; }
    const { taskId, sessionId, operationId, completion } = handle;
    owner.running.set(taskId, completion);
    owner.changed();
    void completion.catch(() => {}).finally(() => {
      if (owner.running.get(taskId) === completion) { owner.running.delete(taskId); owner.changed(); }
      if (owner.stopped.has(taskId)) void owner.inbox.publish(taskId);
    });
    const stop = () => void owner.tasks.stop({ taskId, operationId }).catch(() => {});
    if (admission.aborted) { owner.cascaded.add(taskId); stop(); }
    if (wake) return { taskId, sessionId, operationId };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    try {
      const task = await completion;
      const text = await owner.tasks.resultText(task);
      await acknowledge(owner.tasks.store, taskId, task.parent.sessionId, text);
      forget(owner, taskId);
      return { task: (await owner.tasks.store.read(taskId))!, text, model: await ranOn(this.options.sessions, task) };
    } finally {
      signal?.removeEventListener("abort", stop);
      release(owner, [held]);
      await owner.inbox.publish(taskId);
    }
  }

  private async owner(parentSessionId: string): Promise<Owner> {
    let owner = this.owners.get(parentSessionId);
    if (!owner) {
      const { tronHome, workspace, sessions, trust } = this.options;
      const store = new TaskStore<SessionParent>(tronHome, workspace, `session:${parentSessionId}`);
      const authorization = new TaskAuthorization({ store: store.authorization,
        resolveTrustedTarget: async target => {
          const inspection = await trust.inspect(target);
          return inspection.effectiveDecision === true ? inspection.cwd : undefined;
        } });
      const held = new Map<string, number>();
      const cascaded = new Set<string>(), stopped = new Set<string>(), running = new Map<string, Promise<Task>>();
      const inbox = new ChildResultInbox(parentSessionId, store, sessions, { cascaded, stopped, live: taskId => running.has(taskId) },
        task => held.has(task.taskId) || (task.resumes !== undefined && held.has(task.resumes.taskId)),
        task => tasks.resultText(task).catch(() => ""));
      const tasks = new TaskOperations<SessionParent>(store, authorization, sessions, undefined, inbox, {
        runningLimit: CHILD_TASK_LIMIT,
        canonicalTarget: async target => {
          const root = await trust.inspect((await sessions.acquire(parentSessionId)).cwd);
          const inspection = await trust.inspect(target);
          if (root.effectiveDecision !== true || inspection.effectiveDecision !== true
            || (inspection.cwd !== root.projectDir && !inspection.cwd.startsWith(root.projectDir + sep))) {
            throw new GatewayError("trust_required", "A child task's folder must sit inside its parent's trusted folder");
          }
          return inspection.cwd;
        },
        hostMemory: this.options.hostMemory,
        modelQueues: async () => ({ worker: await sessions.modelQueueOf("worker"), subagent: await sessions.modelQueueOf("subagent") }),
        admitChoice: async choice => {
          if (choice.model) await this.options.admitModel(choice.model);
          return { ...(choice.model ? { model: choice.model } : {}), ...(choice.thinking === undefined ? {} : { thinking: choice.thinking }) };
        },
        admitModel: this.options.admitModel,
      });
      owner = { tasks, inbox, held, running, cascaded, stopped, changed: () => sessions.childTasksChanged(parentSessionId) };
      this.owners.set(parentSessionId, owner);
    }
    const status = await owner.tasks.recover();
    if (!status.available) throw new GatewayError("conflict", "Child task records are unavailable", false, { reason: status.reason });
    return owner;
  }
}

function forget(owner: Owner, taskId: string): void {
  owner.cascaded.delete(taskId);
  owner.stopped.delete(taskId);
}

function hold(owner: Owner, taskId: string): void {
  owner.held.set(taskId, (owner.held.get(taskId) ?? 0) + 1);
}

function release(owner: Owner, taskIds: readonly string[]): void {
  for (const taskId of taskIds) {
    const count = (owner.held.get(taskId) ?? 1) - 1;
    if (count > 0) { owner.held.set(taskId, count); continue; }
    owner.held.delete(taskId);
    void owner.inbox.publish(taskId);
  }
}

function delivered(wake: TaskWakeEvent, state: "claimed" | "acknowledged", sessionId: string, operationId: string, text: string): TaskWakeEvent {
  return { ...wake, state, delivery: wake.delivery ?? { sessionId, operationId, generation: 1, routeGeneration: wake.routeGeneration, messageDigest: hash(text) },
    ...(state === "acknowledged" ? { acknowledgedAt: new Date().toISOString() } : {}) };
}

async function acknowledge(store: TaskStore<SessionParent>, taskId: string, parentSessionId: string, text: string): Promise<void> {
  await store.updateWake(taskId, wake => wake.state === "pending"
    ? delivered(wake, "acknowledged", parentSessionId, `child-wait-${hash(taskId).slice(0, 32)}`, text) : wake);
}

class ChildResultInbox implements TaskResultInbox {
  private readonly queue = new AsyncMutex();

  constructor(private readonly parentSessionId: string, private readonly store: TaskStore<SessionParent>, private readonly sessions: SessionOperations,
    private readonly stops: { cascaded: Set<string>; stopped: Set<string>; live: (taskId: string) => boolean },
    private readonly held: (task: Task) => boolean, private readonly text: (task: Task) => Promise<string>) {}

  async publishStall(): Promise<void> {}

  async publish(taskId: string): Promise<void> {
    void this.queue.run(() => this.deliver(taskId)).catch(() => {});
  }

  private async deliver(taskId: string): Promise<void> {
    const operationId = `child-result-${hash(taskId).slice(0, 32)}`;
    for (;;) {
      const task = await this.store.read(taskId);
      if (!task?.wake || (task.wake.state !== "pending" && task.wake.state !== "claimed")) return;
      if (task.wake.state === "claimed") { await this.settleClaim(taskId, operationId); continue; }
      if (this.held(task)) return;
      const evidence = task.terminalEvidence!;
      const slot = await this.sessions.acquire(this.parentSessionId);
      const changed = slot.waitForStateChange();
      const worker = slot.ownedTurns.worker;
      const own = evidence.reason === "task-stop" && this.stops.stopped.has(taskId);
      if (own && worker && this.stops.live(taskId)) return;
      const parked = worker && slot.ownedTurns.waitingTask && slot.ownedTurns.waitingTask.wakeOperationId === undefined;
      if (evidence.reason.startsWith("admission-") || this.stops.cascaded.has(taskId) || (evidence.reason === "task-stop" && (!worker || (own && !parked)))) {
        await this.mark(taskId, "acknowledged", operationId, ""); return;
      }
      if (!worker && slot.canonicalTaskEvidence().some(entry => entry.type === "custom" && entry.customType === HOME_TASK_MARKER)) return;
      if (worker && !worker.acceptsSteering) { await this.mark(taskId, "acknowledged", operationId, ""); return; }
      if (worker ? !parked && !(slot.hasActiveAgentRun && worker.acceptsSteering) : slot.isBusy) { await changed; continue; }
      const text = await this.text(task);
      if (this.held(task)) return;
      const resume = task.sessionId && task.operationId ? ` To continue it, call child resume with taskId ${task.taskId}.` : "";
      const model = await ranOn(this.sessions, task);
      const content = injectedText(`Child task ${task.taskId} settled ${childEnded(task, model)}${resume}${text ? `\n\n${text}` : ""}`,
        "worker", "task-result", "none", `child session ${task.sessionId}`);
      await this.mark(taskId, "claimed", operationId, content);
      const inbound: InboundEvent = { kind: "child-result", taskId: task.taskId, title: task.title ?? taskTitle(task.intent.text),
        outcome: evidence.outcome, reason: evidence.reason, ...(model ? { model } : {}), ...(text ? { excerpt: [...text].slice(0, 1200).join("") } : {}) };
      const origin = { kind: "gateway" as const, ownerId: task.taskId, title: inboundSummary(inbound), confidence: "boundary" as const };
      try {
        if (worker) {
          await slot.prompt(content, [], "steer", undefined, undefined, { kind: "subagentWake", operationId, origin, expandPromptTemplates: false });
        } else {
          const lease = await this.sessions.acquireOwnedSessionLease(this.parentSessionId);
          let released = false;
          const done = () => { if (!released) { released = true; lease.release(); } };
          try { await lease.slot.prompt(content, [], undefined, undefined, undefined, { operationId, origin, inbound, onTerminal: done }); }
          catch (error) { done(); throw error; }
        }
      } catch (error) {
        await this.settleClaim(taskId, operationId);
        if (!(error instanceof GatewayError && (error.retryable || error.code === "busy" || (worker && error.code === "conflict")))) return;
        await changed;
        continue;
      }
      await this.mark(taskId, "acknowledged", operationId, content);
      return;
    }
  }

  private async settleClaim(taskId: string, operationId: string): Promise<void> {
    const entries = await this.sessions.readTaskEvidence(this.parentSessionId);
    const admitted = entries.some(entry => entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE
      && parseInvocationReceipt(entry.data)?.receiptKind === "start" && parseInvocationReceipt(entry.data)?.operationId === operationId);
    await this.store.updateWake(taskId, wake => wake.state !== "claimed" ? wake
      : admitted ? { ...wake, state: "acknowledged", acknowledgedAt: new Date().toISOString() } : { ...wake, state: "pending", delivery: null });
  }

  private async mark(taskId: string, state: "claimed" | "acknowledged", operationId: string, text: string): Promise<void> {
    await this.store.updateWake(taskId, wake => delivered(wake, state, this.parentSessionId, operationId, text));
    if (state === "acknowledged") { this.stops.cascaded.delete(taskId); this.stops.stopped.delete(taskId); }
  }
}
