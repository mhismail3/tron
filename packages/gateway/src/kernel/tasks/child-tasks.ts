import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { sep } from "node:path";
import { GatewayError } from "../../errors.js";
import type { HostMemory } from "../../foundation/host-memory.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { abortableRead } from "../../util/abortable-read.js";
import { injectedText } from "../host/injected-text.js";
import type { ModelThinkingLevel } from "../pi/ai.js";
import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../receipts/invocation-receipts.js";
import type { SessionOperations } from "../session/runtime-registry.js";
import { HOME_TASK_MARKER, homeTaskOperationSpan } from "../delegation/task-report.js";
import type { TaskWorkerControl } from "../delegation/worker-contract.js";
import { TaskAuthorization } from "./task-authorization.js";
import { TaskOperations, type TaskHandle, type TaskResultInbox } from "./task-operations.js";
import { TaskStore, type SessionParent, type TaskNamespaceWorkspace, type TaskRecord, type TaskWakeEvent } from "./task-store.js";

const CHILD_TASK_LIMIT = 8;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const PARENT_ONLY_TOOLS = new Set(["subagent", "subagent_supervisor", "bg_wait", "checkin", "report"]);

interface ChildTaskRequest { taskId: string; intent: string; tools: "read-only" | "inherit"; folder?: string; title?: string }
interface ChildTaskResumeRequest extends TaskWorkerControl { text?: string }
interface ChildTaskResult { task: TaskRecord<SessionParent>; text: string }
interface ChildTaskStarted { taskId: string; sessionId: string; operationId: string }
interface ChildSpend { children: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number }
interface Trust { inspect(path: string): Promise<{ cwd: string; projectDir: string; effectiveDecision: boolean | null }> }
type Task = TaskRecord<SessionParent>;
interface Owner { tasks: TaskOperations<SessionParent>; inbox: ChildResultInbox; held: Map<string, number>; running: Map<string, Promise<Task>> }

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export class ChildTasks {
  private readonly owners = new Map<string, Owner>();

  constructor(private readonly options: {
    tronHome: string; workspace: TaskNamespaceWorkspace; sessions: SessionOperations; trust: Trust; hostMemory: () => Promise<HostMemory>;
  }) {}

  start(parentSessionId: string, request: ChildTaskRequest & { wake: true }): Promise<ChildTaskStarted>;
  start(parentSessionId: string, request: ChildTaskRequest, signal?: AbortSignal): Promise<ChildTaskResult>;
  async start(parentSessionId: string, request: ChildTaskRequest & { wake?: true }, signal?: AbortSignal): Promise<ChildTaskResult | ChildTaskStarted> {
    const parent = await this.options.sessions.acquire(parentSessionId);
    if (parent.ownedTurns.worker?.child || parent.canonicalTaskEvidence().some(entry => entry.type === "custom"
      && entry.customType === HOME_TASK_MARKER && (entry.data as { parentSessionId?: unknown } | null)?.parentSessionId !== undefined)) {
      throw new GatewayError("conflict", "A child task cannot start children");
    }
    const tools = request.tools === "read-only" ? READ_ONLY_TOOLS
      : parent.runtime.session.getActiveToolNames().filter(name => !PARENT_ONLY_TOOLS.has(name));
    const { model, thinkingLevel } = parent.snapshot();
    const owner = await this.owner(parentSessionId);
    const wake = request.wake === true;
    return this.follow(owner, request.taskId, wake, signal, () => owner.tasks.start({ parent: { sessionId: parentSessionId } }, {
      taskId: request.taskId, intent: request.intent, target: request.folder ?? parent.cwd, tools,
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
      ...(model && thinkingLevel ? { thinking: thinkingLevel as ModelThinkingLevel } : {}),
    }, wake ? undefined : signal));
  }

  resume(parentSessionId: string, request: ChildTaskResumeRequest & { wake: true }): Promise<ChildTaskStarted>;
  resume(parentSessionId: string, request: ChildTaskResumeRequest, signal?: AbortSignal): Promise<ChildTaskResult>;
  async resume(parentSessionId: string, request: ChildTaskResumeRequest & { wake?: true }, signal?: AbortSignal): Promise<ChildTaskResult | ChildTaskStarted> {
    const owner = await this.owner(parentSessionId);
    const wake = request.wake === true;
    return this.follow(owner, request.taskId, wake, signal, async () => {
      const handle = await owner.tasks.resume({ parent: { sessionId: parentSessionId } },
        { taskId: request.taskId, operationId: request.operationId, ...(request.text === undefined ? {} : { text: request.text }) }, wake || !signal ? {} : { signal });
      await acknowledge(owner.tasks.store, request.taskId, parentSessionId, "").catch(() => {});
      return handle;
    });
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
        const text = await this.lastText(task);
        await acknowledge(owner.tasks.store, task.taskId, parentSessionId, text);
        results.push({ task: (await owner.tasks.store.read(task.taskId))!, text });
      }
      return results;
    } finally { release(owner, ids); }
  }

  async steer(parentSessionId: string, control: TaskWorkerControl & { text: string }): Promise<void> {
    await (await this.owner(parentSessionId)).tasks.steer(control, "parent");
  }

  async stop(parentSessionId: string, control: TaskWorkerControl): Promise<void> {
    await (await this.owner(parentSessionId)).tasks.stop(control);
  }

  async spend(parentSessionId: string): Promise<ChildSpend> {
    const { tasks } = await this.owner(parentSessionId);
    const total: ChildSpend = { children: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    for await (const record of tasks.store.records()) {
      const spend = (record.lifecycle === "active" ? await tasks.result(record.taskId) : record).spend;
      total.children += 1;
      total.inputTokens += spend?.inputTokens ?? 0;
      total.cacheReadTokens += spend?.cacheReadTokens ?? 0;
      total.cacheWriteTokens += spend?.cacheWriteTokens ?? 0;
      total.outputTokens += spend?.outputTokens ?? 0;
    }
    return total;
  }

  async stopChildren(parentSessionId: string): Promise<string[]> {
    const { tasks } = await this.owner(parentSessionId);
    const active: Array<{ taskId: string; operationId: string }> = [];
    for await (const record of tasks.store.records()) {
      if (record.lifecycle === "active" && record.operationId) active.push({ taskId: record.taskId, operationId: record.operationId });
    }
    const stopped = await Promise.allSettled(active.map(control => tasks.stop(control)));
    return active.filter((_control, index) => stopped[index]!.status === "fulfilled").map(control => control.taskId);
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
      try {
        const { tasks } = await this.owner(parentSessionId);
        for await (const task of tasks.store.records()) {
          if (task.lifecycle === "terminal" && task.sessionId) await tasks.commands.settle(task.sessionId, task.taskId);
        }
      } catch { refused.push(parentSessionId); }
    }
    return { parents: parents.length, refused };
  }

  private async follow(owner: Owner, held: string, wake: boolean, signal: AbortSignal | undefined,
    launch: () => Promise<TaskHandle<SessionParent>>): Promise<ChildTaskResult | ChildTaskStarted> {
    if (!wake) hold(owner, held);
    let handle: TaskHandle<SessionParent>;
    try { handle = await launch(); }
    catch (error) { if (!wake) release(owner, [held]); throw error; }
    const { taskId, sessionId, operationId, completion } = handle;
    owner.running.set(taskId, completion);
    void completion.catch(() => {}).finally(() => { if (owner.running.get(taskId) === completion) owner.running.delete(taskId); });
    if (wake) return { taskId, sessionId, operationId };
    const stop = () => void owner.tasks.stop({ taskId, operationId }).catch(() => {});
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    try {
      const task = await completion;
      const text = await this.lastText(task);
      await acknowledge(owner.tasks.store, taskId, task.parent.sessionId, text);
      return { task: (await owner.tasks.store.read(taskId))!, text };
    } finally {
      signal?.removeEventListener("abort", stop);
      release(owner, [held]);
      await owner.inbox.publish(taskId);
    }
  }

  private async lastText(task: Task): Promise<string> {
    if (!task.sessionId || !task.operationId) return "";
    const entries = await this.options.sessions.readTaskEvidence(task.sessionId, { appendStable: true });
    const last = homeTaskOperationSpan(entries, task.operationId).run
      .findLast(entry => entry.type === "message" && entry.message.role === "assistant");
    return last?.type === "message" && last.message.role === "assistant"
      ? last.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("") : "";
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
      const inbox = new ChildResultInbox(parentSessionId, store, sessions,
        task => held.has(task.taskId) || (task.resumes !== undefined && held.has(task.resumes.taskId)),
        task => this.lastText(task).catch(() => ""));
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
        admitChoice: async choice => ({ ...(choice.model ? { model: choice.model } : {}), ...(choice.thinking === undefined ? {} : { thinking: choice.thinking }) }),
      });
      owner = { tasks, inbox, held, running: new Map() };
      this.owners.set(parentSessionId, owner);
    }
    const status = await owner.tasks.recover();
    if (!status.available) throw new GatewayError("conflict", "Child task records are unavailable", false, { reason: status.reason });
    return owner;
  }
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
      if (evidence.reason.startsWith("admission-")) { await this.mark(taskId, "acknowledged", operationId, ""); return; }
      const slot = await this.sessions.acquire(this.parentSessionId);
      const changed = slot.waitForStateChange();
      if (slot.isBusy) { await changed; continue; }
      const text = await this.text(task);
      if (this.held(task)) return;
      const resume = task.sessionId && task.operationId ? ` To continue it, resume taskId ${task.taskId} with operationId ${task.operationId}.` : "";
      const content = injectedText(`Child task ${task.taskId} settled (${evidence.outcome}: ${evidence.reason}).${resume}${text ? `\n\n${text}` : ""}`,
        "worker", "task-result", "none", `child session ${task.sessionId}`);
      await this.mark(taskId, "claimed", operationId, content);
      try {
        const lease = await this.sessions.acquireOwnedSessionLease(this.parentSessionId);
        let released = false;
        const done = () => { if (!released) { released = true; lease.release(); } };
        try {
          await lease.slot.prompt(content, [], undefined, undefined, undefined, { operationId,
            origin: { kind: "gateway", ownerId: task.taskId, title: "Child task", confidence: "boundary" }, onTerminal: done });
        } catch (error) { done(); throw error; }
      } catch (error) {
        await this.settleClaim(taskId, operationId);
        if (!(error instanceof GatewayError && (error.retryable || error.code === "busy"))) return;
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
  }
}
