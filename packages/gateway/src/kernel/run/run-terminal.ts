import type { RunOperations } from "./run-operations.js";
import type { AgentMessage } from "../pi/agent-core.js";
import type { AgentTerminalOutcome, RunTerminalInput } from "../host/module-host.js";
import { core as wakePush } from "../../core/home/wake-push/facade.js";
import { redactProcessText } from "../projection/process-activity.js";

type AgentTerminalFacts = Pick<RunTerminalInput, "finalText" | "automationId">;

interface OperationObservation {
  cursor?: { entryIndex: number };
  observedCompletionId?: string;
  pendingCompletionId?: string;
}

const MAX_COMPLETION_DISPOSITIONS = 16;

export class RunTerminalOwner {
  notificationRun: { assistant?: AgentMessage } | undefined;
  waitingNotificationEpisode: string | undefined;
  private readonly completionDispositions = new Map<string, boolean>();

  constructor(private readonly operations: RunOperations<unknown>) {}

  readonly operationObservations = new Map<string, OperationObservation>();

  observationFor(operationId: string): OperationObservation {
    let observation = this.operationObservations.get(operationId);
    if (!observation) {
      observation = {};
      this.operationObservations.set(operationId, observation);
    }
    return observation;
  }

  retireOperationObservation(operationId: string | undefined): void {
    if (operationId) this.operationObservations.delete(operationId);
  }

  completionOperationId(completionId: string): string | undefined {
    for (const [operationId, observation] of this.operationObservations) {
      if (observation.pendingCompletionId === completionId) return operationId;
    }
    return undefined;
  }

  completionObserved(completionId: string): boolean {
    const existing = this.completionDispositions.get(completionId);
    if (existing !== undefined) return existing;
    const observed = wakePush.Observed(this.operations.dependencies.sessionPresence(this.operations.id, "completion"));
    this.completionDispositions.set(completionId, observed);
    while (this.completionDispositions.size > MAX_COMPLETION_DISPOSITIONS) {
      const oldest = this.completionDispositions.keys().next().value;
      if (oldest === undefined) break;
      this.completionDispositions.delete(oldest);
    }
    return observed;
  }

  async notifyAgentTerminal(sourceId: string, outcome: AgentTerminalOutcome, facts: AgentTerminalFacts = {}): Promise<void> {
    if (this.operations.ownedTurns.worker) return;
    const runTerminal = this.operations.dependencies.modules.policy("runTerminal")?.();
    if (!runTerminal) return;
    const previousEpisode = this.waitingNotificationEpisode;
    let claimedEpisode: string | undefined;
    try {
      const pendingBackgroundProcesses = this.operations.pendingBackgroundProcesses();
      const waitingEpisode = pendingBackgroundProcesses.join("\0");
      claimedEpisode = waitingEpisode || undefined;
      this.waitingNotificationEpisode = claimedEpisode;
      await runTerminal({
        sessionId: this.operations.id,
        sourceId,
        outcome,
        sessionTitle: this.operations.notificationTitle(),
        ...facts,
        observed: this.completionObserved(sourceId),
        pendingBackgroundWork: pendingBackgroundProcesses.length,
        waitingEpisode: waitingEpisode !== "" && waitingEpisode === previousEpisode,
      });
    } catch {
      if (this.waitingNotificationEpisode === claimedEpisode) this.waitingNotificationEpisode = previousEpisode;
      this.operations.emit("session.diagnostic", { code: "terminal-notification-failed" });
    }
  }

  takeAgentTerminal(operationId: string | undefined): { sourceId: string; outcome: AgentTerminalOutcome; facts: AgentTerminalFacts } | undefined {
    const run = this.notificationRun;
    this.notificationRun = undefined;
    if (!run || !operationId) return;
    const { assistant } = run;
    const entry = assistant && this.operations.sessionManager.getBranch().findLast((candidate) =>
      candidate.type === "message" && candidate.message === assistant);
    const invocation = this.operations.runInvocations.invocationForOperation(operationId);
    const sourceId = entry?.id ?? (invocation ? `terminal:${invocation.invocationId}` : operationId);
    const reason = assistant?.role === "assistant" ? assistant.stopReason : undefined;
    const worker = this.operations.ownedTurns.worker;
    const taskTurnEnded = reason === "toolUse" && worker !== undefined && (worker.reportSealed || worker.waiting !== undefined)
      && this.operations.ownedTurns.taskTurnOperationId(operationId) === worker.identity.operationId;
    const outcome: AgentTerminalOutcome = this.operations.runAbort.abortedOperations.has(operationId) || reason === "aborted" ? "stopped"
      : reason === "error" ? "failed"
      : reason === "length" ? "limited"
      : reason === "stop" || taskTurnEnded ? "completed"
      : "unknown";
    this.completionObserved(sourceId);
    const text = assistant?.role !== "assistant" || outcome === "stopped" ? undefined : outcome === "failed" ? assistant.errorMessage && redactProcessText(assistant.errorMessage)
      : assistant.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    const automationId = operationId.startsWith("automation:") ? invocation?.origin.ownerId : undefined;
    return { sourceId, outcome, facts: { ...(text ? { finalText: text.slice(0, 4096) } : {}), ...(automationId ? { automationId } : {}) } };
  }

}
