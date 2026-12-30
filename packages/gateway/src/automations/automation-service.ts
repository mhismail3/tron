import { INPUT_TRIGGER_MESSAGE } from "../kernel/receipts/delivery-tags.js";
import { INVOCATION_RECEIPT_TYPE, invocationProjection, invocationReceipts, parseInvocationReceipt } from "../kernel/receipts/invocation-receipts.js";
import type { SessionEntry } from "../kernel/pi/coding-agent.js";
import type { InputTriggerRoute } from "../kernel/host/input-admission.js";
import { GatewayError } from "../errors.js";
import { admitAutomationCreateInput, admitAutomationUpdateInput, admitsAutomationTrigger } from "./automation-contract.js";
import { AutomationScheduler } from "./automation-scheduler.js";
import { AutomationHomeTrigger } from "./automation-home-trigger.js";
import { AutomationStore } from "./automation-store.js";
import type { AutomationProvenance, AutomationRecord, AutomationRun, AutomationRunSummary, AutomationSummary, AutomationTarget, AutomationTrigger } from "./types.js";
import { nextAutomationOccurrence } from "./schedule.js";
import { isGatewayTimestamp } from "../util/timestamp.js";

interface AutomationTargetValidator {
  requirePersistedUserSession(sessionId: string): Promise<void>;
  requireResolvedAutomationWorkspace(cwd: string): Promise<string>;
  workspaceForSession(sessionId: string): Promise<string>;
  sessionFile(sessionId: string): Promise<string | undefined>;
  readTaskWorkerTranscript(sessionId: string): Promise<{ entries: SessionEntry[] }>;
}

export interface AutomationPage {
  catalogRevision: number;
  items: AutomationSummary[];
}

type AutomationRecoveryStep = (
  step: "store" | "reconcile-targets" | "scheduler-recover", durationMs: number, detail?: string,
) => void;

export class AutomationService {
  readonly homeTrigger: AutomationHomeTrigger | undefined;
  private deferred = false;
  private draining = false;

  constructor(
    readonly store: AutomationStore,
    readonly scheduler: AutomationScheduler,
    private readonly targets: AutomationTargetValidator,
    private readonly onRecoveryStep: AutomationRecoveryStep = () => {},
    private readonly homeTarget?: () => InputTriggerRoute | undefined,
  ) {
    this.homeTrigger = homeTarget ? new AutomationHomeTrigger(store, id => targets.sessionFile(id), homeTarget) : undefined;
  }

  async initialize(): Promise<void> {
    this.deferred = false;
    try {
      await this.recover();
    } catch (error) {
      this.deferred = !this.draining && error instanceof GatewayError && error.retryable && error.diagnosticReason === "catalog_not_ready";
      throw error;
    }
  }

  async resumeDeferredRecovery(): Promise<boolean> {
    if (!this.deferred) return false;
    await this.initialize();
    return true;
  }

  private async recover(): Promise<void> {
    let startedAt = performance.now();
    await this.store.initialize();
    await this.homeTrigger?.initialize();
    this.onRecoveryStep("store", performance.now() - startedAt);
    startedAt = performance.now();
    const reconciliation = await this.reconcileTargets();
    this.onRecoveryStep("reconcile-targets", performance.now() - startedAt, reconciliation);
    startedAt = performance.now();
    await this.scheduler.recover();
    this.onRecoveryStep("scheduler-recover", performance.now() - startedAt);
    if (!this.draining) this.scheduler.start();
  }

  beginDrain(): void {
    this.draining = true;
    this.deferred = false;
    this.scheduler.beginDrain();
  }
  async requestShutdownCancellation(): Promise<void> { await this.scheduler.cancelActiveForShutdown(); }
  async dispose(): Promise<void> { await this.scheduler.dispose(); }

  status(): ReturnType<AutomationStore["status"]> {
    return this.store.status();
  }

  list(): AutomationPage {
    return { catalogRevision: this.store.status().catalogRevision, items: this.store.list() };
  }

  get(id: string): AutomationRecord { return this.store.get(id); }

  homeRoute(): InputTriggerRoute {
    const route = this.homeTarget?.();
    if (!route) throw new GatewayError("conflict", "Designate Home before creating a Home message automation");
    return route;
  }

  runList(id: string): AutomationRunSummary[] {
    const record = this.store.get(id);
    return [
      ...(record.currentRun ? [record.currentRun] : []),
      ...record.pendingHomeRuns ?? [],
      ...record.history.slice().reverse(),
    ].map((run) => ({
      runId: run.runId,
      state: run.state,
      scheduledFor: run.scheduledFor,
      createdAt: run.createdAt,
      preAdmissionAttemptCount: run.preAdmissionAttemptCount,
      ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
      ...(run.terminalAt === undefined ? {} : { terminalAt: run.terminalAt }),
      ...(run.reason === undefined ? {} : { reason: run.reason }),
      ...(run.executionSessionId === undefined ? {} : { executionSessionId: run.executionSessionId }),
      ...(run.notificationAdmissionStatus === undefined ? {} : { notificationAdmissionStatus: run.notificationAdmissionStatus }),
    }));
  }

  schedulePreview(rawTrigger: unknown, after: string, limit: number): { occurrences: string[] } {
    if (!admitsAutomationTrigger(rawTrigger)) throw new GatewayError("invalid_request", "Automation trigger is invalid");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
      throw new GatewayError("invalid_request", "Preview limit must be between 1 and 20");
    }
    const afterMs = Date.parse(after);
    if (!isGatewayTimestamp(after) || !Number.isFinite(afterMs)) throw new GatewayError("invalid_request", "Preview after must be a Gateway timestamp");
    const trigger = rawTrigger as AutomationTrigger;
    const occurrences: string[] = [];
    let boundary = afterMs;
    while (occurrences.length < limit) {
      const next = nextAutomationOccurrence(trigger, boundary);
      if (next === undefined) break;
      occurrences.push(next);
      const nextMs = Date.parse(next);
      if (!Number.isFinite(nextMs) || nextMs <= boundary) break;
      boundary = nextMs;
    }
    return { occurrences };
  }

  runGet(id: string, runId: string): AutomationRun {
    const record = this.store.get(id);
    const run = [record.currentRun, ...record.pendingHomeRuns ?? [], ...record.history].find((candidate) => candidate?.runId === runId);
    if (!run) throw new GatewayError("not_found", "Automation run was not found");
    return structuredClone(run);
  }

  async homeTurn(run: AutomationRun): Promise<"completed" | "limited" | "failed" | "interrupted" | "unknown"> {
    if (!run.executionSessionId || !run.operationId) return "unknown";
    try {
      const { entries } = await this.targets.readTaskWorkerTranscript(run.executionSessionId);
      const matches = invocationProjection(invocationReceipts(entries, run.executionSessionId)).filter(item => item.operationId === run.operationId);
      const [turn] = matches;
      if (matches.length !== 1 || !turn) return "unknown";
      if (turn.lifecycle === "failed" || turn.lifecycle === "interrupted") return turn.lifecycle;
      if (turn.lifecycle !== "completed" || !turn.canonicalEntryId) return "unknown";
      const trigger = entries.findIndex(entry => entry.type === "custom_message" && entry.customType === INPUT_TRIGGER_MESSAGE
        && (entry.details as { eventId?: string } | undefined)?.eventId === `automation:${run.runId}`);
      const bound = entries.findIndex(entry => entry.id === turn.canonicalEntryId);
      if (trigger < 0 || bound < 0) return "unknown";
      let reason: string | undefined;
      for (let i = Math.max(trigger, bound) + 1; i < entries.length; i++) {
        const entry = entries[i]!;
        if (entry.type === "message" && entry.message.role === "assistant") reason = entry.message.stopReason;
        if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) continue;
        const receipt = parseInvocationReceipt(entry.data);
        if (receipt?.receiptKind === "binding" && receipt.invocationId !== turn.invocationId) return "unknown";
        if (receipt?.receiptKind === "terminal" && receipt.invocationId === turn.invocationId) {
          return reason === "stop" ? "completed" : reason === "length" ? "limited" : "unknown";
        }
      }
    } catch { return "unknown"; }
    return "unknown";
  }

  async create(raw: unknown, provenance: AutomationProvenance): Promise<AutomationRecord> {
    const input = admitAutomationCreateInput(raw, provenance);
    input.target = await this.canonicalizeTarget(input.target);
    const record = await this.store.create(input);
    this.scheduler.wake();
    return record;
  }

  async update(id: string, expectedRevision: number, raw: unknown): Promise<AutomationRecord> {
    const input = admitAutomationUpdateInput(raw);
    input.target = await this.canonicalizeTarget(input.target);
    const record = await this.store.replace(id, expectedRevision, input);
    this.scheduler.wake();
    return record;
  }

  async enable(id: string, expectedRevision: number): Promise<AutomationRecord> {
    const current = this.store.get(id);
    await this.validateTarget(current.target);
    const record = await this.store.setActivation(id, expectedRevision, "enabled");
    this.scheduler.wake();
    return record;
  }

  async pause(id: string, expectedRevision: number): Promise<AutomationRecord> {
    const record = await this.store.setActivation(id, expectedRevision, "paused");
    this.scheduler.wake();
    return record;
  }

  async delete(id: string, expectedRevision: number): Promise<void> {
    await this.store.delete(id, expectedRevision);
    this.scheduler.wake();
  }

  async runNow(id: string, expectedRevision: number): Promise<AutomationRun> {
    const current = this.store.get(id);
    if (current.revision !== expectedRevision) throw new GatewayError("conflict", "Automation changed. Review it before running it.", true);
    await this.validateTarget(current.target);
    return this.scheduler.runNow(id, expectedRevision);
  }

  async cancel(id: string, runId: string): Promise<AutomationRun> {
    return this.scheduler.cancel(id, runId);
  }

  async resolve(
    id: string,
    runId: string,
    expectedRevision: number,
    outcome: "succeeded" | "failed" | "cancelled",
    provenance: AutomationProvenance,
  ): Promise<AutomationRecord> {
    this.scheduler.assertRunRetired(runId);
    await this.homeTrigger?.reconcileStale(id, runId);
    const resolved = await this.store.resolveUnknown(id, expectedRevision, runId, outcome, provenance);
    this.scheduler.wake();
    return resolved;
  }

  async blockSessionTarget(sessionId: string): Promise<void> {
    await this.store.blockTarget(sessionId);
    this.scheduler.wake();
  }

  async rekeySessionTarget(previousSessionId: string, nextSessionId: string): Promise<void> {
    await this.store.rekeyTarget(previousSessionId, nextSessionId);
    this.scheduler.wake();
  }

  async workspaceForSession(sessionId: string): Promise<string> {
    return this.targets.workspaceForSession(sessionId);
  }

  private async canonicalizeTarget(target: AutomationTarget): Promise<AutomationTarget> {
    if (target.kind === "home") { await this.validateTarget(target); return target; }
    if (target.kind === "existingSession") {
      const home = this.homeTarget?.();
      if (home?.sessionId === target.sessionId) return { kind: "home", homeId: home.homeId, routeGeneration: home.routeGeneration };
      await this.targets.requirePersistedUserSession(target.sessionId);
      return target;
    }
    return { ...target, cwd: await this.targets.requireResolvedAutomationWorkspace(target.cwd) };
  }

  private async validateTarget(target: AutomationTarget): Promise<void> {
    if (target.kind === "home") {
      const route = this.homeTarget?.();
      if (!route || target.homeId !== route.homeId || target.routeGeneration !== route.routeGeneration) throw new GatewayError("conflict", "Home automation target is unavailable or stale");
    } else if (target.kind === "existingSession") await this.targets.requirePersistedUserSession(target.sessionId);
    else await this.targets.requireResolvedAutomationWorkspace(target.cwd);
  }

  private async reconcileTargets(): Promise<string> {
    let recordsChecked = 0;
    let slowestTargetDurationMs = 0;
    let slowestTargetKind: "workspace" | "session" | undefined;
    for (const record of this.store.snapshot()) {
      if (record.activation === "completed") continue;
      if (record.target.kind === "home") continue;
      const targetStartedAt = performance.now();
      recordsChecked += 1;
      if (record.target.kind === "workspace") {
        try {
          await this.targets.requireResolvedAutomationWorkspace(record.target.cwd);
        } catch (error) {
          if (error instanceof GatewayError && (error.code === "busy" || error.code === "internal")) throw error;
          await this.store.blockWorkspaceTarget(
            record.id,
            record.target.cwd,
            "target-workspace-unavailable",
          );
        }
        const durationMs = performance.now() - targetStartedAt;
        if (durationMs > slowestTargetDurationMs) {
          slowestTargetDurationMs = durationMs;
          slowestTargetKind = "workspace";
        }
        continue;
      }
      try {
        await this.targets.requirePersistedUserSession(record.target.sessionId);
      } catch (error) {
        if (error instanceof GatewayError && (error.code === "busy" || error.code === "internal")) throw error;
        await this.store.blockTarget(record.target.sessionId, "target-session-unavailable");
      }
      const durationMs = performance.now() - targetStartedAt;
      if (durationMs > slowestTargetDurationMs) {
        slowestTargetDurationMs = durationMs;
        slowestTargetKind = "session";
      }
    }
    return `recordsChecked=${recordsChecked}`
      + (slowestTargetKind === undefined ? "" : ` slowestTargetMs=${Math.round(slowestTargetDurationMs)} slowestTargetKind=${slowestTargetKind}`);
  }
}
