import { Type } from "../pi/ai.js";
import type { FileEntry, ToolDefinition } from "../pi/coding-agent.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { HOME_TASK_CHECKIN_PARAMETERS, parseHomeTaskCheckinRequest } from "./task-checkin.js";
import type { HomeTaskCheckin, HomeTaskCheckinRequest, HomeTaskWaitFor } from "../../protocol/types.js";

export const HOME_TASK_MARKER = "tron-home-task";
export const HOME_TASK_REPORT = "tron-home-task-report";
export function homeTaskOperationSpan<T extends FileEntry>(entries: readonly T[], operationId: string): { index: number; run: T[] } {
  const isMarker = (entry: T) => entry.type === "custom" && entry.customType === HOME_TASK_MARKER;
  const index = entries.findIndex(entry => isMarker(entry) && (entry as { data?: { operationId?: unknown } }).data?.operationId === operationId);
  if (index < 0) return { index, run: [] };
  const next = entries.findIndex((entry, position) => position > index && isMarker(entry));
  return { index, run: entries.slice(index + 1, next < 0 ? undefined : next) };
}

export function pendingShell(entries: readonly FileEntry[]): Map<string, string> {
  const pending = new Map<string, string>();
  const active = new Map<string, { ref: string; command: string }>();
  let started = false;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === HOME_TASK_MARKER) {
      for (const { ref, command } of active.values()) pending.set(ref, command);
      active.clear();
      started = true;
    }
    if (!started || entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error") {
      message.content.forEach((part, index) => {
        if (part.type === "toolCall" && part.name === "bash" && typeof part.arguments.command === "string")
          active.set(part.id, { ref: `${entry.id}.${index}`, command: part.arguments.command });
      });
    } else if (message.role === "toolResult") {
      const details = message.details as { shellInterrupted?: boolean; reconciled?: string } | undefined;
      if (message.toolName === "bash" && !details?.shellInterrupted) active.delete(message.toolCallId);
      if (message.toolName === "checkin" && !message.isError && details?.reconciled) pending.delete(details.reconciled);
    }
  }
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
}, { additionalProperties: false });

function admit(value: unknown, outcomes: readonly string[] = ["progress", "final"]): HomeTaskReportRequest {
  const request = value as HomeTaskReportRequest;
  if (!request || typeof request !== "object" || Object.keys(request).sort().join(",") !== "evidence,outcome,resultId,text"
    || typeof request.resultId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(request.resultId)
    || !outcomes.includes(request.outcome)
    || typeof request.text !== "string" || request.text.length === 0 || request.text.includes("\0") || Buffer.byteLength(request.text) > 65536
    || !Array.isArray(request.evidence) || request.evidence.length > 64
    || request.evidence.some(item => typeof item !== "string" || item.length === 0 || item.includes("\0") || Buffer.byteLength(item) > 4096)
    || Buffer.byteLength(JSON.stringify(request)) > 128 * 1024) throw new Error("Invalid task report");
  return { resultId: request.resultId, outcome: request.outcome, text: request.text, evidence: [...request.evidence] };
}

export function parseHomeTaskReport(value: unknown): HomeTaskReport {
  const report = value as HomeTaskReport;
  const identityKeys = ["version", "taskId", "homeId", "generation", "operationId", "receiptId", "sessionId", "acceptedAt"];
  if (!report || typeof report !== "object" || Array.isArray(report)
    || Object.keys(report).sort().join(",") !== [...identityKeys, "resultId", "outcome", "text", "evidence"].sort().join(",")
    || report.version !== 1
    || !Number.isSafeInteger(report.generation) || report.generation < 1
    || [report.taskId, report.homeId, report.operationId, report.sessionId].some(id => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(id))
    || report.receiptId !== `report:${report.operationId}` || typeof report.acceptedAt !== "string" || !Number.isFinite(Date.parse(report.acceptedAt))) throw new Error("Invalid canonical task report");
  admit({ resultId: report.resultId, outcome: report.outcome as HomeTaskReportRequest["outcome"], text: report.text, evidence: report.evidence }, ["progress", "needs-input", "final"]);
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

  checkinTool(sessionId: () => string, operationId: () => string | undefined): ToolDefinition {
    return { name: "checkin", label: "Check in", annotations: { openWorldHint: false },
      description: "Send Home a short durable progress check-in at milestones: step, done, next, optional blocker and branch/commit/issue refs. Check-ins never wake Home; a blocker that needs an answer is a decision (decision post). heavy: start before a heavy run and done when it ends. waitFor parks this task in place instead of settling it: {decision: id} parks until that decision is answered, withdrawn or expires; {task, until: settled|heavy-done} or {heavy: true} is released by the Gateway when it holds. After a waitFor check-in, end your turn; your next turn starts with the answer or release.",
      parameters: HOME_TASK_CHECKIN_PARAMETERS, executionMode: "sequential",
      execute: async (_id, value, _signal, _update, ctx) => {
        const { reconcile, ...fields } = value as Record<string, unknown>;
        const request = parseHomeTaskCheckinRequest(fields);
        let resolution;
        if (reconcile !== undefined) {
          const entries = ctx.sessionManager.getBranch();
          const turn = entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
          const last = entries.findLast(entry => (entry.type === "message" && entry.message.role === "toolResult")
            || (entry.type === "custom" && entry.customType === HOME_TASK_MARKER));
          if (typeof reconcile !== "string" || !pendingShell(entries).has(reconcile)
            || turn?.type !== "message" || turn.message.role !== "assistant"
            || turn.message.content.filter(part => part.type === "toolCall").length !== 1
            || last?.type !== "message" || last.message.role !== "toolResult" || last.message.isError
            || !["read", "bash"].includes(last.message.toolName)) throw new Error("Reconciliation refused: send checkin alone with the pending reference immediately after a successful independent read or bash inspection.");
          resolution = { reconciled: reconcile, observedBy: last.id };
        }
        const { checkin, reply } = await this.mutex.run(async () => {
          if (operationId() !== this.identity.operationId || !this.acceptsSteering || this.signal.aborted || !this.checkin) throw new Error("Check-in refused: task operation is stale, stopping or sealed");
          return this.checkin(sessionId(), request);
        });
        return { content: [{ type: "text", text: reply }], details: { checkin, ...resolution } };
      },
    };
  }

  tool(sessionId: () => string, operationId: () => string | undefined,
    append: (report: HomeTaskReport) => Promise<string>): ToolDefinition {
    return { name: "report", label: "Report", annotations: { openWorldHint: false }, description: "Seal the task's explicit immutable result with acceptance evidence. Ends this task immediately; do no work afterwards. Refused while a child this task started is still running: wait for it or stop it first.",
      parameters: PARAMETERS, executionMode: "sequential",
      execute: async (_id, request) => {
        const entryId = await this.accept(sessionId(), operationId(), request, append);
        return { content: [{ type: "text", text: "Task report sealed." }], details: { entryId }, terminate: true };
      },
    };
  }
}
