import { GatewayError } from "../../errors.js";
import { HOME_TASK_MARKER, type HomeTaskReportOwner } from "./task-report.js";
import { TASK_STOP_WAITING, type OwnedOperationTerminal } from "./owned-operation-terminal.js";
import type { TaskWorkerControl } from "./worker-contract.js";
import type { ExtensionRunActivity } from "../../protocol/types.js";
import { type OwnedTurnRuntime, type ArtifactReceiptOwner } from "./owned-turn-runtime.js";

export class OwnedTurnOwner {
  readonly extensionActivities = new Map<string, ExtensionRunActivity>();
  readonly extensionActivitySequences = new Map<string, number>();
  liveActivityRevision = 0;
  extensionActivityAsOf = new Date().toISOString();
  readonly extensionReceiptWrites = new Map<string, Promise<void>>();
  readonly extensionReceiptOwners = new Map<string, ArtifactReceiptOwner>();

  worker: HomeTaskReportOwner | undefined;
  readonly observers = new Map<string, (terminal: OwnedOperationTerminal) => Promise<void> | void>();
  waitingTask: { observer: (terminal: OwnedOperationTerminal) => Promise<void> | void; terminal: OwnedOperationTerminal; wakeOperationId?: string } | undefined;

  constructor(readonly operations: OwnedTurnRuntime) {}

  async bindWorker(report: HomeTaskReportOwner, exceptWorkToken?: string): Promise<void> {
    await this.operations.lane.run(async () => {
      this.operations.assertUsable();
      this.operations.assertChapterWritable();
      const blocking = this.operations.dependencies.workRegistry.sessionWorkKinds(this.operations.id, exceptWorkToken);
      const drain = this.operations.administrativeDrainBlockers().map(fact => fact.category);
      if (this.operations.runtime.session.isStreaming || blocking.length || drain.length) {
        throw new GatewayError("busy", `The worker session is busy (${[...new Set([...blocking, ...drain])].join(", ") || "streaming"}); resume it when that finishes`, true);
      }
      if (this.operations.liveProfile().chapter || this.operations.dependencies.sessionLineage().state(this.operations.id).lineageId) {
        throw new GatewayError("conflict", "A Home chapter cannot run a task");
      }
      if (this.worker?.controlsActive || this.waitingTask || this.operations.activeOperationId !== undefined || this.operations.operation !== undefined
        || this.operations.isAgentAdmissionSettling) {
        throw new GatewayError("conflict", "The worker session is still running; stop it before resuming");
      }
      const markers = this.operations.canonicalTaskEvidence().filter(entry => entry.type === "custom" && entry.customType === HOME_TASK_MARKER);
      if (!markers.length) throw new GatewayError("conflict", "Only a Home task worker session can resume a task");
      const work = this.operations.dependencies.workRegistry.begin({
        kind: "administrative-provider-package-operation",
        sessionId: this.operations.id,
        hostEpoch: this.operations.ui.hostEpoch,
      });
      try {
        const previous = this.worker;
        this.worker = report;
        try { await this.operations.replaceRuntime(); }
        catch (error) { this.worker = previous; throw error; }
        this.operations.revision += 1;
        this.operations.emit("session.resourcesChanged", {});
        this.operations.publishSnapshot();
      } finally {
        work.settle();
      }
    });
  }

  async releaseUnadmittedWorker(report: HomeTaskReportOwner): Promise<void> {
    report.retire();
    await this.operations.lane.run(async () => {
      if (this.worker !== report) return;
      this.worker = undefined;
      if (this.operations.disposed) return;
      this.operations.assertUsable();
      await this.operations.replaceRuntime();
      this.operations.revision += 1;
      this.operations.emit("session.resourcesChanged", {});
      this.operations.publishSnapshot();
    });
  }

  async notifyOwnedTerminal(terminal: OwnedOperationTerminal): Promise<void> {
    const own = this.observers.get(terminal.operationId);
    const wake = this.waitingTask?.wakeOperationId === terminal.operationId ? this.waitingTask.observer : undefined;
    const observer = wake ?? own;
    if (!observer) return;
    this.observers.delete(terminal.operationId);
    if (wake && own) await own(terminal);
    if (this.worker && (terminal.operationId === this.worker.identity.operationId || this.waitingTask?.wakeOperationId === terminal.operationId)) {
      if (this.taskTurnAwaitsWake(terminal)) {
        this.waitingTask = { observer, terminal };
        this.worker?.parked();
        return;
      }
      this.waitingTask = undefined;
    }
    await observer(terminal);
  }

  sharedTaskSteering(ownership: { readonly taskFence?: TaskWorkerControl } | undefined): boolean {
    if (!this.worker) return false;
    if (!ownership) return true;
    const fence = ownership.taskFence;
    return !!fence && fence.taskId === this.worker.identity.taskId && fence.operationId === this.worker.identity.operationId
      && (fence.waitingDecision === undefined || fence.waitingDecision === this.worker.waiting?.decision);
  }

  taskTurnOperationId(operationId: string): string {
    return this.waitingTask?.wakeOperationId === operationId && this.worker ? this.worker.identity.operationId : operationId;
  }

  liveTaskOperationId(): string | undefined {
    return this.operations.activeOperationId === undefined ? undefined : this.taskTurnOperationId(this.operations.activeOperationId);
  }

  private taskTurnAwaitsWake(terminal: OwnedOperationTerminal): boolean {
    if (terminal.lifecycle !== "completed" || !this.worker?.acceptsSteering) return false;
    const last = this.operations.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant");
    if (last?.type !== "message" || last.message.role !== "assistant") return false;
    const waiting = this.worker.waiting !== undefined && !this.operations.lifecycle.isDraining;
    return (last.message.stopReason === "stop" && (this.operations.hasLiveChildren() || waiting))
      || (last.message.stopReason === "toolUse" && waiting);
  }

  async releaseWaitingTaskForDrain(): Promise<void> {
    if (!this.waitingTask || this.waitingTask.wakeOperationId !== undefined) return;
    const { observer, terminal } = this.waitingTask;
    this.waitingTask = undefined;
    await observer(terminal);
  }

  async cancelHomeTaskOperation(operationId: string, reason: string): Promise<void> {
    if (!this.worker || this.worker.identity.operationId !== operationId) throw new GatewayError("conflict", "Task cancellation owner changed");
    if (this.waitingTask && this.waitingTask.wakeOperationId === undefined) {
      const { observer, terminal } = this.waitingTask;
      this.waitingTask = undefined;
      await observer({ lifecycle: "interrupted", operationId, invocationId: terminal.invocationId, errorCode: TASK_STOP_WAITING });
      return;
    }
    const turnOperationId = this.waitingTask?.wakeOperationId ?? operationId;
    if (this.operations.activeOperationId !== turnOperationId && this.operations.operation?.id !== turnOperationId) return;
    await this.operations.abort("agent", turnOperationId, reason);
  }

  claimExtensionReceiptOwnership(activityId: string): ArtifactReceiptOwner | undefined {
    const existing = this.extensionReceiptOwners.get(activityId);
    if (existing) return existing;
    try {
      const owner = this.operations.dependencies.workRegistry.beginDerived({
        kind: "terminal-receipt-persistence",
        sessionId: this.operations.id,
        hostEpoch: this.operations.ui.hostEpoch,
      });
      this.extensionReceiptOwners.set(activityId, owner);
      return owner;
    } catch {
      return undefined;
    }
  }

  releaseExtensionReceiptOwnership(activityId: string, owner?: ArtifactReceiptOwner): void {
    if (!owner || this.extensionReceiptOwners.get(activityId) !== owner) return;
    this.extensionReceiptOwners.delete(activityId);
    owner.settle();
  }

  async reconcileForDrain(): Promise<void> {
    if (this.operations.runAttention.completionOwnershipQueue.length > 0 && !this.operations.runAttention.attentionBarrier) {
      await this.operations.runAttention.drainCompletionOwnership().catch(() => {
        this.operations.emit("session.diagnostic", {
          code: "canonical-completion-persistence-retrying",
          message: "Canonical completion persistence is retrying",
        });
      });
    }
    await this.operations.runWork.reconcileOrphanedForegroundWorkForDrain();
  }

  resetArtifactBranch(): void {
    this.extensionActivities.clear();
    this.extensionActivitySequences.clear();
  }
}
