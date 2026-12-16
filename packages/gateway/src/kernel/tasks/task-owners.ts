import { GatewayError } from "../../errors.js";
import type { ImageContent } from "../pi/ai.js";
import { encodeTaskStatusResult, type HomeTaskPage, type TaskSpendTotal, type TaskStarted, type TaskStatusResult, type TaskTextPage, type TaskWaitResult } from "../../protocol/types.js";
import type { TaskWorkerControl } from "../delegation/worker-contract.js";
import { utf8Page } from "../host/utf8-page.js";
import { parseEntry } from "../session/canonical-reader.js";
import type { SessionOperations } from "../session/runtime-registry.js";
import type { ChildTasks } from "./child-tasks.js";
import type { TaskOperations } from "./task-operations.js";
import { TaskStoreError, type TaskParent } from "./task-store.js";
import { projectTranscript } from "./task-transcript-projection.js";

export type TaskOwnerId = "home" | `session:${string}`;
type ListInput = { limit?: number; cursor?: string; filter?: "all" | "open" | "finished"; since?: number };
type Page = { offset?: number; limit?: number };
type Tasks = TaskOperations<TaskParent>;

export interface HomeTaskPort {
  tasks(): Promise<TaskOperations>;
  list(input: ListInput, signal?: AbortSignal): Promise<HomeTaskPage>;
  resume(control: TaskWorkerControl & { text?: string }): Promise<TaskStarted>;
}

export function taskOwnerId(value: string): TaskOwnerId {
  if (value === "home" || value.startsWith("session:")) return value as TaskOwnerId;
  throw new GatewayError("invalid_request", "owner is \"home\" or \"session:<sessionId>\"");
}

export class TaskOwners {
  constructor(private readonly options: { home: () => HomeTaskPort; children: () => ChildTasks; sessions: SessionOperations }) {}

  async list(owner: TaskOwnerId, input: ListInput, signal?: AbortSignal): Promise<HomeTaskPage> {
    if (owner === "home") return this.options.home().list(input, signal);
    const tasks = await this.operations(owner);
    return tasks ? refusing(() => tasks.list(input, signal))
      : { items: [], counts: { active: 0, finished: 0, ...(input.since === undefined ? {} : { since: 0 }) } };
  }

  async status(owner: TaskOwnerId, taskId: string): Promise<TaskStatusResult> {
    const tasks = await this.required(owner);
    return statusResult(owner, await refusing(() => tasks.status(taskId)));
  }

  async wait(owner: TaskOwnerId, taskIds: readonly string[], signal?: AbortSignal): Promise<TaskWaitResult> {
    const tasks = await this.required(owner);
    const waits = new AbortController();
    const stop = () => waits.abort(signal?.reason);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    try { await refusing(() => Promise.all(taskIds.map(taskId => tasks.whenSettled(taskId, waits.signal)))); }
    finally { signal?.removeEventListener("abort", stop); waits.abort(); }
    return { tasks: await Promise.all(taskIds.map(async taskId => statusResult(owner, await refusing(() => tasks.status(taskId))))) };
  }

  async report(owner: TaskOwnerId, taskId: string, page: Page): Promise<TaskTextPage> {
    const tasks = await this.required(owner);
    const task = await refusing(() => tasks.result(taskId));
    if (task.lifecycle !== "terminal") return { taskId, settled: false, offset: 0, bytes: 0, text: "", nextOffset: null };
    return { taskId, settled: true, ...utf8Page(await tasks.resultText(task), "task report", page.offset, page.limit) };
  }

  async transcript(owner: TaskOwnerId, taskId: string, page: Page): Promise<TaskTextPage> {
    const tasks = await this.required(owner);
    const task = await refusing(() => tasks.result(taskId));
    if (!task.sessionId) throw new GatewayError("not_found", "Task has no worker session");
    const source = await this.options.sessions.readTaskWorkerTranscript(task.sessionId);
    const text = projectTranscript(source.entries.map(entry => parseEntry(JSON.stringify(entry))))
      .map(message => `entry=${message.entryId} kind=${message.kind}\n${message.text}`).join("\n\n");
    return { taskId, settled: task.lifecycle === "terminal", ...utf8Page(text, "task transcript", page.offset, page.limit) };
  }

  async steer(owner: TaskOwnerId, control: TaskWorkerControl & { text: string }): Promise<void> {
    await (await this.required(owner)).steer(control, "maintainer");
  }

  async stop(owner: TaskOwnerId, control: TaskWorkerControl): Promise<void> {
    await (await this.required(owner)).stop(control);
  }

  async resume(owner: TaskOwnerId, control: TaskWorkerControl & { text?: string }): Promise<TaskStarted> {
    if (owner === "home") return this.options.home().resume(control);
    await this.required(owner);
    const { taskId, sessionId, operationId } = await this.options.children().resume(parentOf(owner), { ...control, wake: true });
    return { taskId, sessionId, operationId };
  }

  async resumeChildSession(parentSessionId: string, sessionId: string, text: string, workToken: string | undefined, images: ImageContent[]): Promise<TaskStarted> {
    const parent = await this.options.sessions.acquire(parentSessionId).catch((error: unknown) => {
      if (error instanceof GatewayError && error.code === "not_found") return undefined;
      throw error;
    });
    if (!parent || parent.homeTaskWorkerState === "settled") {
      throw new GatewayError("conflict", `This child task belongs to session ${parentSessionId}, which has ended and can't receive its result; continue that session instead`);
    }
    const task = await refusing(async () => (await this.required(`session:${parentSessionId}`)).latestTaskForSession(sessionId));
    if (!task) throw new GatewayError("conflict", "This session runs no child task");
    if (task.lifecycle !== "terminal" || !task.operationId) {
      throw new GatewayError("busy", "The child task is still settling; send the message again in a moment", true);
    }
    const { taskId, operationId } = await this.options.children().resume(parentSessionId,
      { taskId: task.taskId, operationId: task.operationId, text, images, ...(workToken ? { exceptWorkToken: workToken } : {}), wake: true });
    return { taskId, sessionId, operationId };
  }

  async spend(owner: TaskOwnerId): Promise<TaskSpendTotal> {
    const tasks = await this.operations(owner);
    return tasks ? refusing(() => tasks.spendTotal()) : { tasks: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  }

  private async operations(owner: TaskOwnerId): Promise<Tasks | undefined> {
    return refusing(async () => owner === "home" ? await this.options.home().tasks() as unknown as Tasks
      : await this.options.children().existing(parentOf(owner)) as unknown as Tasks | undefined);
  }

  private async required(owner: TaskOwnerId): Promise<Tasks> {
    const tasks = await this.operations(owner);
    if (!tasks) throw new GatewayError("not_found", "No task with this id");
    return tasks;
  }
}

const parentOf = (owner: `session:${string}`) => owner.slice("session:".length);

function statusResult(owner: TaskOwnerId, status: Awaited<ReturnType<Tasks["status"]>>): TaskStatusResult {
  return JSON.parse(encodeTaskStatusResult({ ...status, owner })) as TaskStatusResult;
}

async function refusing<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (error instanceof TaskStoreError) {
      throw error.code === "invalid-record" ? new GatewayError("invalid_request", "Invalid task owner or task id")
        : new GatewayError("conflict", "Task records are unavailable", false, { reason: error.code });
    }
    throw error;
  }
}
