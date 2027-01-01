import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { piPath } from "../pi/adapters.js";
import { Type } from "../pi/ai.js";
import type { FileEntry, SessionManager, ToolDefinition } from "../pi/coding-agent.js";
import { canonicalJSON } from "../receipts/invocation-receipts.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { HOME_TASK_CHECKIN_PARAMETERS, parseHomeTaskCheckinRequest } from "./task-checkin.js";
import type { HomeTaskCheckin, HomeTaskCheckinRequest, HomeTaskWaitFor } from "../../protocol/types.js";

export const HOME_TASK_MARKER = "tron-home-task";
export const HOME_TASK_REPORT = "tron-home-task-report";
export const NESTED_FILE = "tron-home-task-file";
export const NESTED_BASH = "tron-home-task-bash";
const EXTERNAL = "tron-home-task-tool";
export function homeTaskOperationSpan<T extends FileEntry>(entries: readonly T[], operationId: string): { index: number; run: T[] } {
  const isMarker = (entry: T) => entry.type === "custom" && entry.customType === HOME_TASK_MARKER;
  const index = entries.findIndex(entry => isMarker(entry) && (entry as { data?: { operationId?: unknown } }).data?.operationId === operationId);
  if (index < 0) return { index, run: [] };
  const next = entries.findIndex((entry, position) => position > index && isMarker(entry));
  return { index, run: entries.slice(index + 1, next < 0 ? undefined : next) };
}

interface Action { ref: string; kind: "shell" | "file" | "external"; target: string; parent?: string; unconfirmed?: true }
export function actionWarning(action?: Action): string {
  if (!action) return "Nothing pending.";
  if (action.kind === "external" || action.unconfirmed) return `Unknown effect ${action.ref}: no retry/final. Report progress with finding.`;
  const inspect = action.kind === "shell" ? "independent read or bash inspection"
    : `read its target ${Buffer.byteLength(action.target) > 4096 ? `(a ${Buffer.byteLength(action.target)}-byte path)` : JSON.stringify(action.target)} (no limit; follow offsets)`;
  return `Interrupted ${action.kind} ${action.ref}: ${inspect}, then checkin alone (reconcile: "${action.ref}", done: finding) before retry/final. No new authority. Unsure? Report progress.`;
}

export function shellTarget(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

export function fileTarget(cwd: string, path: unknown): string | undefined {
  if (typeof path !== "string") return;
  try { return resolve(cwd, piPath(path)); } catch { return; }
}

export async function fileVersion(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    if (info.isFile()) return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
  }
}

export function pendingActions(entries: readonly FileEntry[], cwd: string, throughReport?: string): Map<string, Action> {
  const pending = new Map<string, Action>();
  const promote = (action: Action) => pending.set(action.ref,
    action.kind === "shell" ? { ...action, target: shellTarget(action.target) } : action);
  const active = new Map<string, Action>();
  const recorded = new Map<string, Action>();
  const refused = new Set<string>();
  const unanswered = new Set<string>();
  let calls = new Map<string, Map<string, { refs: string[]; results: number; interrupted: boolean }>>();
  let batch: FileEntry | undefined;
  let started = false;
  for (const entry of entries) {
    if (entry.type === "custom" && (entry.customType === HOME_TASK_MARKER || entry.customType === HOME_TASK_REPORT)) {
      if (entry.customType === HOME_TASK_REPORT && batch?.type === "message" && batch.message.role === "assistant") {
        const calls = batch.message.content;
        const seal = calls.findIndex(part => part.type === "toolCall" && part.name === "report" && !refused.has(part.id)
          && part.arguments.resultId === (entry.data as HomeTaskReport | null)?.resultId);
        if (seal >= 0) for (let i = seal + 1; i < calls.length; i++) {
          const part = calls[i]!;
          if (part.type === "toolCall") active.delete(`${batch.id}.${i}`);
        }
      }
      batch = undefined;
      const cut = (action: Action, open: boolean) => entry.customType === HOME_TASK_MARKER && action.kind === "shell" && open
        ? { ...action, unconfirmed: true as const } : action;
      for (const action of active.values()) promote(cut(action, true));
      for (const action of recorded.values()) pending.set(action.ref, cut(action, action.parent !== undefined && unanswered.has(action.parent)));
      unanswered.clear();
      if (entry.id === throughReport) break;
      active.clear();
      recorded.clear();
      started = true;
    }
    if (!started) continue;
    if (entry.type === "custom" && (entry.customType === NESTED_FILE || entry.customType === NESTED_BASH || entry.customType === EXTERNAL)) {
      const data = entry.data as { target: string; parent?: string } | { completed: string };
      if ("completed" in data) recorded.delete(data.completed);
      else {
        const kind = entry.customType === NESTED_BASH ? "shell" : entry.customType === NESTED_FILE ? "file" : "external";
        recorded.set(entry.id, { ref: entry.id, kind, target: data.target, ...(typeof data.parent === "string" ? { parent: `${batch?.id}:${data.parent}` } : {}) });
      }
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error") {
      batch = entry;
      refused.clear();
      calls = new Map();
      message.content.forEach((part, index) => {
        if (part.type !== "toolCall") return;
        unanswered.add(`${entry.id}:${part.id}`);
        const ref = `${entry.id}.${index}`;
        const named = calls.get(part.id) ?? new Map();
        calls.set(part.id, named.set(part.name, { refs: [...named.get(part.name)?.refs ?? [], ref], results: 0, interrupted: false }));
        if (part.name === "bash" && typeof part.arguments.command === "string")
          active.set(ref, { ref, kind: "shell", target: part.arguments.command });
        if (part.name === "write" || part.name === "edit") {
          const target = fileTarget(cwd, part.arguments.path);
          if (target) active.set(ref, { ref, kind: "file", target });
        }
      });
    } else if (message.role === "toolResult") {
      const details = message.details as { shellInterrupted?: boolean; fileInterrupted?: boolean; reconciled?: string } | undefined;
      const named = calls.get(message.toolCallId);
      const call = named?.get(message.toolName);
      if (call) {
        call.results++;
        call.interrupted ||= details?.shellInterrupted === true || details?.fileInterrupted === true;
        if (details?.shellInterrupted) for (const ref of call.refs) { const action = active.get(ref); if (action?.kind === "shell") promote(action); }
        if (call.results >= call.refs.length && (!call.interrupted || call.refs.length === 1) && !details?.fileInterrupted)
          for (const ref of call.refs) active.delete(ref);
        if ([...named!.values()].every(group => group.results >= group.refs.length)) unanswered.delete(`${batch?.id}:${message.toolCallId}`);
      }
      if (message.toolName === "report" && message.isError) refused.add(message.toolCallId);
      if (message.toolName === "checkin" && !message.isError && details?.reconciled) {
        pending.delete(details.reconciled);
        recorded.delete(details.reconciled);
        active.delete(details.reconciled);
      }
    }
  }
  for (const action of recorded.values()) if (action.kind !== "file") pending.set(action.ref, action);
  return pending;
}

interface HomeTaskWorkerIdentity {
  taskId: string;
  homeId: string;
  generation: number;
  operationId: string;
}
type TaskWorkerIdentity = HomeTaskWorkerIdentity | { taskId: string; parentSessionId: string; operationId: string };
interface HomeTaskReportRequest {
  resultId: string;
  outcome: "progress" | "final";
  text: string;
  evidence: string[];
  findings?: string[];
}
export interface HomeTaskReport extends HomeTaskWorkerIdentity, Omit<HomeTaskReportRequest, "outcome"> {
  outcome: HomeTaskReportRequest["outcome"] | "needs-input";
  version: 1;
  receiptId: string;
  sessionId: string;
  acceptedAt: string;
}
const PARAMETERS = Type.Object({
  resultId: Type.String({ minLength: 1, maxLength: 160 }),
  outcome: Type.Union([Type.Literal("progress"), Type.Literal("final")]),
  text: Type.String({ minLength: 1, maxLength: 65536 }),
  evidence: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 64 }),
  findings: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { maxItems: 8, description: "Outstanding actions; [] if none. Omission requires review." })),
}, { additionalProperties: false });

function admit(value: unknown, outcomes: readonly string[] = ["progress", "final"]): HomeTaskReportRequest {
  const request = value as HomeTaskReportRequest;
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !Object.hasOwn(PARAMETERS.properties, key))
    || (request.findings !== undefined && (!Array.isArray(request.findings) || request.findings.length > 8
      || request.findings.some(item => typeof item !== "string" || !item.trim() || item.includes("\0") || [...item].length > 240)))
    || typeof request.resultId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(request.resultId)
    || !outcomes.includes(request.outcome)
    || typeof request.text !== "string" || request.text.length === 0 || request.text.includes("\0") || Buffer.byteLength(request.text) > 65536
    || !Array.isArray(request.evidence) || request.evidence.length > 64
    || request.evidence.some(item => typeof item !== "string" || item.length === 0 || item.includes("\0") || Buffer.byteLength(item) > 4096)
    || Buffer.byteLength(JSON.stringify(request)) > 128 * 1024) throw new Error("Invalid task report");
  return { resultId: request.resultId, outcome: request.outcome, text: request.text, evidence: [...request.evidence],
    ...(request.findings ? { findings: [...request.findings] } : {}) };
}

export function parseHomeTaskReport(value: unknown): HomeTaskReport {
  const report = value as HomeTaskReport;
  if (!report || typeof report !== "object" || Array.isArray(report)
    || report.version !== 1
    || !Number.isSafeInteger(report.generation) || report.generation < 1
    || [report.taskId, report.homeId, report.operationId, report.sessionId].some(id => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(id))
    || report.receiptId !== `report:${report.operationId}` || typeof report.acceptedAt !== "string" || !Number.isFinite(Date.parse(report.acceptedAt))) throw new Error("Invalid canonical task report");
  const { version, taskId, homeId, generation, operationId, receiptId, sessionId, acceptedAt, ...payload } = report;
  admit(payload, ["progress", "needs-input", "final"]);
  return report;
}

export function reportLiveRunsRefusal(count: number): string {
  const runs = count === 1 ? "1 child this task started is" : `${count} children this task started are`;
  const pronoun = count === 1 ? "it" : "them";
  return `Report refused: ${runs} still running. Wait for ${pronoun} (child wait) or stop ${pronoun} (child stop), then report.`;
}

export class HomeTaskReportOwner {
  private readonly mutex = new AsyncMutex();
  private sealed: { request: string; report: HomeTaskReport; entryId: string } | undefined;
  private stopping: Promise<void> | undefined;
  private readonly cancellation = new AbortController();
  get signal(): AbortSignal { return this.cancellation.signal; }
  cancel(): void { this.cancellation.abort(); }
  requestStop(stop: () => Promise<void>): void {
    if (!this.stopping) {
      this.stopping = stop();
      void this.stopping.catch(() => {});
    }
  }
  async joinStop(): Promise<void> { await this.stopping; }
  readonly identity: Readonly<TaskWorkerIdentity>;
  get child(): boolean { return "parentSessionId" in this.identity; }
  childTools: readonly string[] = [];
  private admission: { interrupt: () => Promise<void> } | undefined;
  constructor(identity: TaskWorkerIdentity, interrupt: () => Promise<void>,
    private readonly checkin?: (sessionId: string, request: HomeTaskCheckinRequest) => Promise<{ checkin: HomeTaskCheckin; reply: string }>,
    private readonly deliverRelease?: (text: string) => Promise<boolean>,
    private readonly decisionWaitChanged?: (decisionId: string) => void) {
    this.identity = Object.freeze({ ...identity });
    this.admission = { interrupt };
  }

  private wait: { request: HomeTaskWaitFor; release?: string; parked?: true; delivered?: true; opened?: true } | undefined;
  get waiting(): HomeTaskWaitFor | undefined { return this.wait?.request; }
  get waitReleased(): boolean { return this.wait?.release !== undefined; }
  openWait(request: HomeTaskWaitFor): string | undefined {
    const pending = this.wait?.release;
    this.setWait(pending === undefined ? { request, opened: true } : undefined);
    return pending;
  }
  takeOpenedWait(): boolean {
    const opened = this.wait?.opened === true;
    if (this.wait) delete this.wait.opened;
    return opened;
  }
  endWait(): void { this.setWait(undefined); }
  private setWait(next: HomeTaskReportOwner["wait"]): void {
    const ended = this.wait?.request.decision;
    this.wait = next;
    if (ended !== undefined) this.decisionWaitChanged?.(ended);
    if (next?.request.decision !== undefined && next.request.decision !== ended) this.decisionWaitChanged?.(next.request.decision);
  }
  release(text: string): void {
    const wait = this.wait;
    if (!wait || wait.release !== undefined) return;
    wait.release = text;
    if (wait.parked) this.deliver(wait);
  }
  woken(): void { if (this.wait) delete this.wait.parked; }
  parked(): void {
    const wait = this.wait;
    if (!wait) return;
    wait.parked = true;
    if (wait.release !== undefined) this.deliver(wait);
  }
  takeReleaseInTurn(): string | undefined {
    const text = this.wait?.release;
    if (text !== undefined) this.setWait(undefined);
    return text;
  }
  private deliver(wait: NonNullable<HomeTaskReportOwner["wait"]>): void {
    if (wait.delivered || !this.deliverRelease) return;
    wait.delivered = true;
    void this.deliverRelease(wait.release!).then(delivered => { if (!delivered) delete wait.delivered; }, () => {});
  }

  private reportReminderSent = false;
  takeReportReminder(): boolean {
    if (this.child || this.reportReminderSent || !this.acceptsSteering || this.signal.aborted) return false;
    this.reportReminderSent = true;
    return true;
  }

  get controlsActive(): boolean { return this.admission !== undefined; }
  get reportSealed(): boolean { return this.sealed !== undefined; }
  get acceptsSteering(): boolean { return !!this.admission && !this.sealed && !this.stopping; }
  retire(): void { this.admission = undefined; this.cancel(); }

  async stop(): Promise<void> {
    if (!this.admission) throw new Error("Task control is unavailable");
    this.requestStop(this.admission.interrupt);
    await this.joinStop();
  }

  async accept(sessionId: string, operationId: string | undefined, value: unknown,
    append: (report: HomeTaskReport) => Promise<string>): Promise<string> {
    const request = admit(value);
    if (operationId !== this.identity.operationId) throw new Error("Stale task operation");
    if (!("homeId" in this.identity)) throw new Error("Invalid task report");
    const identity = this.identity;
    return this.mutex.run(async () => {
      if (!this.admission) throw new Error("Task operation is retired");
      const payload = JSON.stringify(request);
      if (this.sealed) {
        if (payload !== this.sealed.request || this.sealed.report.sessionId !== sessionId) throw new Error("Conflicting task report");
        return this.sealed.entryId;
      }
      if (this.stopping) throw new Error("Task operation is stopping");
      const report: HomeTaskReport = { version: 1, ...identity, ...request,
        receiptId: `report:${this.identity.operationId}`, sessionId, acceptedAt: new Date().toISOString() };
      const entryId = await append(report);
      this.sealed = { request: payload, report, entryId };
      return entryId;
    });
  }

  beginTool(manager: SessionManager, owner: string, name: string, input: unknown): (() => void) | undefined {
    if (this.child || (name === "write" || name === "edit") && fileTarget(manager.getCwd(), (input as { path?: unknown }).path)) return;
    if (!this.acceptsSteering || this.signal.aborted) throw new Error("Worker stopped");
    const target = createHash("sha256").update(canonicalJSON([owner, name, input])).digest("hex");
    for (const action of pendingActions(manager.getBranch(), manager.getCwd()).values())
      if (action.kind === "external" && action.target === target) throw new Error(actionWarning(action));
    const completed = manager.appendCustomEntry(EXTERNAL, { target });
    return () => {
      if (this.acceptsSteering && !this.signal.aborted) manager.appendCustomEntry(EXTERNAL, { completed });
    };
  }

  checkinTool(sessionId: () => string, operationId: () => string | undefined): ToolDefinition {
    return { name: "checkin", label: "Check in", annotations: { openWorldHint: false },
      description: "Send Home durable milestones (no wake). Post decisions for answers. Mark heavy start/done. waitFor parks until decision answer/withdrawal/expiry, task settlement/heavy-done or heavy capacity. End your turn when parked; release starts the next.",
      parameters: HOME_TASK_CHECKIN_PARAMETERS, executionMode: "sequential",
      execute: async (id, value, _signal, _update, ctx) => {
        const { reconcile, ...fields } = value as Record<string, unknown>;
        const request = parseHomeTaskCheckinRequest(fields);
        if (reconcile !== undefined) {
          const entries = ctx.sessionManager.getBranch();
          const pending = pendingActions(entries, ctx.cwd);
          const action = typeof reconcile === "string" ? pending.get(reconcile) : undefined;
          const turn = entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
          const calls = turn?.type === "message" && turn.message.role === "assistant" ? turn.message.content.filter(part => part.type === "toolCall") : [];
          const last = entries.findLast(entry => (entry.type === "message" && entry.message.role === "toolResult")
            || (entry.type === "custom" && entry.customType === HOME_TASK_MARKER));
          const result = last?.type === "message" && last.message.role === "toolResult" ? last.message : undefined;
          const read = (result?.details as { fileInspection?: { ref: string; version: string } } | undefined)?.fileInspection;
          if (!action || action.kind === "external" || action.unconfirmed || calls.length !== 1 || calls[0]?.id !== id || !result || (action.kind === "shell"
            ? result.isError || !["read", "bash"].includes(result.toolName)
            : result.toolName !== "read" || read?.ref !== action.ref || read.version !== await fileVersion(action.target)))
            throw new Error(actionWarning(action ?? pending.values().next().value));
        }
        const { checkin, reply } = await this.mutex.run(async () => {
          if (operationId() !== this.identity.operationId || !this.acceptsSteering || this.signal.aborted || !this.checkin) throw new Error("Check-in refused: task operation is stale, stopping or sealed");
          return this.checkin(sessionId(), request);
        });
        return { content: [{ type: "text", text: reply }], details: { checkin, reconciled: reconcile } };
      },
    };
  }

  tool(sessionId: () => string, operationId: () => string | undefined,
    append: (report: HomeTaskReport) => Promise<string>): ToolDefinition {
    return { name: "report", label: "Report", annotations: { openWorldHint: false }, description: "Seal immutable result with evidence. Ends this task immediately; do no work afterwards. Refused with running children: wait for or stop them first.",
      parameters: PARAMETERS, executionMode: "sequential",
      execute: async (_id, request) => {
        const entryId = await this.accept(sessionId(), operationId(), request, append);
        return { content: [{ type: "text", text: "Task report sealed." }], details: { entryId }, terminate: true };
      },
    };
  }
}
