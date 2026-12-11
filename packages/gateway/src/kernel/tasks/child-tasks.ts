import { sep } from "node:path";
import { GatewayError } from "../../errors.js";
import { sampleHostMemory, type HostMemory } from "../../foundation/host-memory.js";
import type { ModelThinkingLevel } from "../pi/ai.js";
import type { SessionOperations } from "../session/runtime-registry.js";
import { HOME_TASK_MARKER, homeTaskOperationSpan } from "../delegation/task-report.js";
import { TaskAuthorization } from "./task-authorization.js";
import { TaskOperations, type TaskDiagnostic } from "./task-operations.js";
import { TaskStore, type SessionParent, type TaskNamespaceWorkspace, type TaskRecord } from "./task-store.js";

export const CHILD_TASK_LIMIT = 8;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const PARENT_ONLY_TOOLS = new Set(["subagent", "subagent_supervisor", "bg_wait", "checkin", "report"]);

export interface ChildTaskRequest { taskId: string; intent: string; tools: "read-only" | "inherit"; folder?: string; title?: string }
export interface ChildTaskResult { task: TaskRecord<SessionParent>; text: string }
export interface ChildSpend { children: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number }
interface Trust { inspect(path: string): Promise<{ cwd: string; projectDir: string; effectiveDecision: boolean | null }> }

export class ChildTasks {
  private readonly owners = new Map<string, TaskOperations<SessionParent>>();

  constructor(private readonly options: {
    tronHome: string; workspace: TaskNamespaceWorkspace; sessions: SessionOperations; trust: Trust;
    hostMemory?: () => Promise<HostMemory>; diagnostic?: (record: TaskDiagnostic) => void;
  }) {}

  async start(parentSessionId: string, request: ChildTaskRequest, signal?: AbortSignal): Promise<ChildTaskResult> {
    const parent = await this.options.sessions.acquire(parentSessionId);
    if (parent.ownedTurns.worker?.child || parent.canonicalTaskEvidence().some(entry => entry.type === "custom"
      && entry.customType === HOME_TASK_MARKER && (entry.data as { parentSessionId?: unknown } | null)?.parentSessionId !== undefined)) {
      throw new GatewayError("conflict", "A child task cannot start children");
    }
    const tools = request.tools === "read-only" ? READ_ONLY_TOOLS
      : parent.runtime.session.getActiveToolNames().filter(name => !PARENT_ONLY_TOOLS.has(name));
    const { model, thinkingLevel } = parent.snapshot();
    const tasks = await this.owner(parentSessionId);
    const handle = await tasks.start({ parent: { sessionId: parentSessionId } }, {
      taskId: request.taskId, intent: request.intent, target: request.folder ?? parent.cwd, tools,
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
      ...(model && thinkingLevel ? { thinking: thinkingLevel as ModelThinkingLevel } : {}),
    }, signal);
    const stop = () => void tasks.stop({ taskId: handle.taskId, operationId: handle.operationId }).catch(() => {});
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const task = await handle.completion;
      const entries = await this.options.sessions.readTaskEvidence(handle.sessionId, { appendStable: true });
      const last = homeTaskOperationSpan(entries, handle.operationId).run
        .findLast(entry => entry.type === "message" && entry.message.role === "assistant");
      const text = last?.type === "message" && last.message.role === "assistant"
        ? last.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("") : "";
      return { task, text };
    } finally { signal?.removeEventListener("abort", stop); }
  }

  async spend(parentSessionId: string): Promise<ChildSpend> {
    const tasks = await this.owner(parentSessionId);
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
    const tasks = await this.owner(parentSessionId);
    const active: Array<{ taskId: string; operationId: string }> = [];
    for await (const record of tasks.store.records()) {
      if (record.lifecycle === "active" && record.operationId) active.push({ taskId: record.taskId, operationId: record.operationId });
    }
    const stopped = await Promise.allSettled(active.map(control => tasks.stop(control)));
    return active.filter((_control, index) => stopped[index]!.status === "fulfilled").map(control => control.taskId);
  }

  private async owner(parentSessionId: string): Promise<TaskOperations<SessionParent>> {
    let tasks = this.owners.get(parentSessionId);
    if (!tasks) {
      const { tronHome, workspace, sessions, trust, diagnostic } = this.options;
      const store = new TaskStore<SessionParent>(tronHome, workspace, `session:${parentSessionId}`, diagnostic ? { diagnostic } : {});
      const authorization = new TaskAuthorization({ store: store.authorization, ...(diagnostic ? { diagnostic } : {}),
        resolveTrustedTarget: async target => {
          const inspection = await trust.inspect(target);
          return inspection.effectiveDecision === true ? inspection.cwd : undefined;
        } });
      tasks = new TaskOperations<SessionParent>(store, authorization, sessions, diagnostic, { publish: async () => {}, publishStall: async () => {} }, {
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
        hostMemory: this.options.hostMemory ?? sampleHostMemory,
        modelQueues: async () => ({ worker: await sessions.modelQueueOf("worker"), subagent: await sessions.modelQueueOf("subagent") }),
        admitChoice: async choice => ({ ...(choice.model ? { model: choice.model } : {}), ...(choice.thinking === undefined ? {} : { thinking: choice.thinking }) }),
      });
      this.owners.set(parentSessionId, tasks);
    }
    const status = await tasks.recover(false);
    if (!status.available) throw new GatewayError("conflict", "Child task records are unavailable", false, { reason: status.reason });
    return tasks;
  }
}
