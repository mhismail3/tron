import type { HomeTaskReportOwner } from "./task-report.js";
import type { OwnedTurnOwner } from "./owned-turn-owner.js";
import type { TaskWorkerControl } from "./worker-contract.js";
import type { InboundEvent } from "../../protocol/types.js";
import { interruptTaskWorker, stopTaskWorker, taskWorkerSteeringInput } from "./worker-control.js";
import { randomUUID } from "node:crypto";
import { GatewayError, isUncertainOutcome } from "../../errors.js";
import { INVOCATION_RECEIPT_TYPE } from "../receipts/invocation-receipts.js";

export const OWNED_OPERATION_DEADLINE_MS = 24 * 60 * 60 * 1_000;
export const HOME_STEER_DEADLINE_MS = 5_000;
const EXPIRED = Symbol("home-steer-expired");
export const steerNotSent = () => new GatewayError("busy", "The worker is still admitting an earlier input, so this steer was not sent; retry shortly", true);

type OwnedLease<Session> = { slot: Session; release: () => void };
type OwnedSession = {
  retainLease(): () => void;
  readonly ownedTurns: Pick<OwnedTurnOwner, "worker" | "bindWorker" | "releaseUnadmittedWorker">;
  prompt(...input: ReturnType<typeof taskWorkerSteeringInput>): Promise<unknown>;
  promptHoldingLane(...input: ReturnType<typeof taskWorkerSteeringInput>): Promise<unknown>;
  canonicalSessionEntries(): ReadonlyArray<{ type: string; customType?: string; data?: unknown }>;
  readonly lane: { run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> };
};
type InterruptWorkerTools<Session> = (slot: Session, before?: () => Promise<void>) => Promise<string[]>;
export interface OwnedSessions<Session extends OwnedSession> {
  acquire(sessionId: string, signal?: AbortSignal): Promise<Session>;
  create(cwd: string, profile: "ordinary", report: HomeTaskReportOwner): Promise<Session>;
  acquireOwnedSessionLease(sessionId: string): Promise<OwnedLease<Session>>;
  clearOwnedOperationMarker(sessionId: string, operationId: string): Promise<void>;
}
type OperationHandle<T> = {
  operationId: string;
  completion: Promise<T>;
  cancel: (reason?: string) => Promise<void>;
};
export interface OwnedOperationDeadline { readonly signal: AbortSignal; readonly armedAt: number; disarm: () => void }

export class DelegationOperations<Session extends OwnedSession> {
  private readonly workerAttribution = new Map<string, string>();
  private readonly liveHomeSteers = new Map<string, string>();

  liveHomeSteer(sessionId: string): string | undefined { return this.liveHomeSteers.get(sessionId); }

  hasWorkerAttribution(sessionId: string): boolean { return this.workerAttribution.has(sessionId); }
  workerTaskId(sessionId: string): string | undefined { return this.workerAttribution.get(sessionId); }

  registerWorkerAttribution(sessionId: string, taskId: string): boolean {
    if (this.workerAttribution.has(sessionId)) return false;
    this.workerAttribution.set(sessionId, taskId);
    return true;
  }

  constructor(private readonly sessions: OwnedSessions<Session>,
    private readonly interruptTools: InterruptWorkerTools<Session>) {}

  async steerWorker(sessionId: string, control: TaskWorkerControl, text: string, from: "tron-home" | "maintainer" | "gateway" | "worker", inbound: InboundEvent, authority?: "task", signal?: AbortSignal): Promise<void> {
    const slot = await this.sessions.acquire(sessionId);
    await slot.prompt(...taskWorkerSteeringInput(control, text, from, inbound, authority, signal));
  }

  async steerHome(sessionId: string, control: TaskWorkerControl, text: string, signal: AbortSignal | undefined, deadline: AbortSignal): Promise<void> {
    const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const refused = () => signal?.aborted ? signal.reason : steerNotSent();
    if (stop.aborted) throw refused();
    const slot = await this.sessions.acquire(sessionId, stop).catch(error => { throw stop.aborted ? refused() : error; });
    if (stop.aborted) throw refused();
    const steerOperationId = randomUUID();
    let entered = false;
    const work = slot.lane.run(async () => {
      if (stop.aborted) throw refused();
      entered = true;
      this.liveHomeSteers.set(sessionId, steerOperationId);
      try {
        await slot.promptHoldingLane(...taskWorkerSteeringInput(control, text, "tron-home", { kind: "steer", by: "home" }, undefined, signal, steerOperationId));
      } finally {
        if (this.liveHomeSteers.get(sessionId) === steerOperationId) this.liveHomeSteers.delete(sessionId);
      }
    }, stop);
    work.catch(() => {});
    try { await Promise.race([work, expiry(deadline)]); }
    catch (error) {
      if (!entered) throw stop.aborted ? refused() : error;
      if (error !== EXPIRED && !isUncertainOutcome(error)) throw error;
      const started = slot.canonicalSessionEntries().some(entry => entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE
        && (entry.data as { receiptKind?: unknown; operationId?: unknown } | undefined)?.receiptKind === "start"
        && (entry.data as { operationId?: unknown }).operationId === steerOperationId);
      const cause = error === EXPIRED ? "The worker took this steer but had not admitted it in time" : `The worker took this steer but its admission ended uncertainly (${(error as Error).message})`;
      throw new GatewayError("conflict", `${cause}; it is unresolved and may still be delivered. Do not send it again. task status lists steer ${steerOperationId} while it is pending or started and after it settles; if status is readable and does not list it while fewer than five newer steers have settled, it was not delivered.`,
        false, { outcomeUnknown: true, taskId: control.taskId, workerSessionId: sessionId, steerOperationId, phase: started ? "started" : "preStart" });
    }
  }

  async interruptWorker(sessionId: string, control: TaskWorkerControl, text?: string): Promise<string[]> {
    const slot = await this.sessions.acquire(sessionId);
    return await interruptTaskWorker(slot.ownedTurns.worker, control,
      () => this.interruptTools(slot,
        text === undefined ? undefined : async () => { await slot.prompt(...taskWorkerSteeringInput(control, text, "tron-home", { kind: "steer", by: "home" })); }));
  }

  async stopWorker(sessionId: string, control: TaskWorkerControl): Promise<void> {
    await stopTaskWorker((await this.sessions.acquire(sessionId)).ownedTurns.worker, control);
  }

  async createWorker(cwd: string, report: HomeTaskReportOwner): Promise<OwnedLease<Session>> {
    const slot = await this.sessions.create(cwd, "ordinary", report);
    return { slot, release: slot.retainLease() };
  }

  async resumeWorker(sessionId: string, report: HomeTaskReportOwner, exceptWorkToken?: string): Promise<OwnedLease<Session>> {
    const lease = await this.sessions.acquireOwnedSessionLease(sessionId);
    try {
      await lease.slot.ownedTurns.bindWorker(report, exceptWorkToken);
      return lease;
    } catch (error) { lease.release(); throw error; }
  }

  async abandonWorker(lease: OwnedLease<Session>, report: HomeTaskReportOwner): Promise<void> {
    try { await lease.slot.ownedTurns.releaseUnadmittedWorker(report); }
    finally { lease.release(); }
  }

  async acknowledge(sessionId: string, operationId: string, lease: OwnedLease<Session>): Promise<void> {
    await this.sessions.clearOwnedOperationMarker(sessionId, operationId);
    lease.release();
  }

  armDeadline(): OwnedOperationDeadline {
    const controller = new AbortController();
    const armedAt = Date.now();
    const timer = setTimeout(() => controller.abort(), OWNED_OPERATION_DEADLINE_MS);
    return {
      signal: controller.signal,
      armedAt,
      disarm: () => clearTimeout(timer),
    };
  }

  async enforceDeadline<T>(handle: OperationHandle<T>, deadline: OwnedOperationDeadline): Promise<
    | { state: "terminal"; terminal: T }
    | { state: "deadline-stopped"; terminal: T; elapsedMs: number }
    | { state: "deadline-stop-failed"; elapsedMs: number }
  > {
    const expired = new Promise<"deadline">((resolve) => {
      if (deadline.signal.aborted) resolve("deadline");
      else deadline.signal.addEventListener("abort", () => resolve("deadline"), { once: true });
    });
    const first = await Promise.race([
      handle.completion.then((terminal) => ({ kind: "terminal" as const, terminal })),
      expired,
    ]);
    if (first !== "deadline") return { state: "terminal", terminal: first.terminal };
    try {
      await handle.cancel("deadline");
      const terminal = await handle.completion;
      return { state: "deadline-stopped", terminal, elapsedMs: Math.max(0, Date.now() - deadline.armedAt) };
    } catch {
      return { state: "deadline-stop-failed", elapsedMs: Math.max(0, Date.now() - deadline.armedAt) };
    }
  }
}

function expiry(deadline: AbortSignal): Promise<never> {
  const expired = new Promise<never>((_, reject) => {
    if (deadline.aborted) reject(EXPIRED);
    else deadline.addEventListener("abort", () => reject(EXPIRED), { once: true });
  });
  expired.catch(() => {});
  return expired;
}
