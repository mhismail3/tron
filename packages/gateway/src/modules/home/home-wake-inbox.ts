import { CONTEXT_DELIVERY_RECEIPT_TYPE } from "../../kernel/receipts/delivery-tags.js";
import { type InputEnvelope, type InputDelivery, type InputMessage } from "../../kernel/host/input-admission.js";
import { estimateTokens } from "../../kernel/pi/coding-agent.js";
import { createHash } from "node:crypto";
import { makeContextDeliveryReceipt } from "../../kernel/receipts/context-delivery-receipts.js";
import { parseHomeTaskReport } from "../../kernel/delegation/task-report.js";
import { HOME_TASK_RESULT_MESSAGE, INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../../kernel/receipts/invocation-receipts.js";
import { GatewayError } from "../../errors.js";
import { injectedText, INJECTED_TEXT_BODY_BYTES } from "../../kernel/host/injected-text.js";
import { EpisodicMemoryError } from "../../errors.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { type SessionParent, type TaskRecord, type TaskStore, type TaskWakeEvent } from "../../kernel/tasks/task-store.js";
import type { InboundEvent } from "../../protocol/types.js";
import { core as wakePush } from "../../core/home/wake-push/facade.js";

export { HOME_TASK_RESULT_MESSAGE };
export const HOME_TASK_PENDING_MESSAGE = "tron.home-task-pending.v1";
const UNREAD_CHILDREN_LISTED = 8;
export interface HomeWakeRoute { homeId: string; routeGeneration: number; generation: number; enabled: boolean; sessionId: string }
export interface HomeWakeMessage {
  customType: typeof HOME_TASK_RESULT_MESSAGE | typeof HOME_TASK_PENDING_MESSAGE;
  content: string;
  display: true;
  details: { eventId: string; taskId: string; taskTitle?: string; resultRef: TaskRecord["reportRef"]; terminalEvidence: TaskRecord["terminalEvidence"]; operationId: string; routeGeneration: number; inbound: InboundEvent };
}
export interface HomeWakeTrigger { taskId: string; message: HomeWakeMessage }
export interface HomeWakeEvidence {
  type: string; id: string; sessionId: string; customType?: string; details?: unknown; data?: unknown; content?: unknown;
}
export interface HomeWakeEvidenceScope { sessionId: string; taskId: string; eventId: string; operationId: string }
export interface HomeWakeDiagnostic { event: "home.task.inbox"; eventHash: string; state: TaskWakeEvent["state"]; reason: string }
export interface WakeInboxOptions {
  notify: (input: { sessionId: string; sourceId: string; kind: "agent_finished" | "waiting"; title: string; message: string; route?: { sessionId: string; machineId: string } }) => Promise<unknown>;
  pushSession: (homeId: string) => string | undefined;
  machineId?: string;
  result: (taskId: string) => Promise<{ task: TaskRecord | undefined; title?: string; text: string }>;
  unreadChildren?: (sessionId: string) => Promise<ReadonlyArray<Pick<TaskRecord<SessionParent>, "taskId" | "sessionId" | "terminalEvidence">>>;
  evidence: (scope: HomeWakeEvidenceScope) => Promise<HomeWakeEvidence[]>;
  wakeAvailable: (homeId: string) => Promise<boolean>;
  wake: (homeId: string) => void;
  diagnostic?: (record: HomeWakeDiagnostic) => void;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export class WakeInboxOwner {
  private readonly mutex = new AsyncMutex();
  private quietProof: { at: number; actionable: Set<string> } | undefined;
  constructor(private readonly store: TaskStore, private readonly options: WakeInboxOptions) {}

  private async *actionable(): AsyncGenerator<TaskRecord> {
    const start = this.store.writeCount;
    const written = this.quietProof && this.store.taskWritesSince(this.quietProof.at);
    const found = new Set<string>();
    const source = written ? this.candidates(new Set([...this.quietProof!.actionable, ...written])) : this.events();
    for await (const task of source) {
      const wake = task.wake;
      if (!wake || wake.state === "acknowledged" || wake.state === "blocked" || (wake.state === "outcome-unknown" && wake.push === "decided")) continue;
      found.add(task.taskId);
      yield task;
    }
    this.quietProof = { at: start, actionable: found };
  }

  private async *events(): AsyncGenerator<TaskRecord> {
    for await (const task of this.store.records()) yield* this.outboxes(task);
  }
  private async *candidates(taskIds: Set<string>): AsyncGenerator<TaskRecord> {
    for (const taskId of taskIds) {
      const task = await this.store.read(taskId);
      if (task) yield* this.outboxes(task);
    }
  }
  private *outboxes(task: TaskRecord): Generator<TaskRecord> {
    if (task.wake) yield task;
    if (task.stall) yield this.sideTask(task, task.stall.wake);
  }
  private sideTask(task: TaskRecord, wake: TaskWakeEvent): TaskRecord {
    return { ...task, wake, reportRef: null, terminalEvidence: null };
  }
  private isStall(task: TaskRecord): boolean { return task.wake?.eventId === task.stall?.wake.eventId; }
  private view(stored: TaskRecord, before: TaskRecord): TaskRecord {
    return this.isStall(before) && stored.stall ? this.sideTask(stored, stored.stall.wake) : stored;
  }
  async publishStall(taskId: string): Promise<void> {
    await this.mutex.run(async () => {
      const task = await this.store.read(taskId);
      const pending = task?.stall?.wake.state === "pending";
      if (wakePush.PublishStall(pending, pending && await this.options.wakeAvailable(task!.homeId))) this.options.wake(task!.homeId);
    });
  }

  async publish(taskId: string): Promise<void> {
    await this.mutex.run(async () => {
      const task = await this.store.read(taskId);
      if (!task?.wake || task.wake.state === "acknowledged") return;
      const decided = task.wake.push === "decided";
      const publish = wakePush.PublishResult(decided, !decided && await this.options.wakeAvailable(task.homeId));
      if (publish === "publishWake") this.options.wake(task.homeId);
      else if (publish === "publishPush") await this.pushTask(task);
    });
  }

  private async pushTask(task: TaskRecord): Promise<void> {
    await this.decide([task], "push-task-finished");
    await this.notify(task.homeId, task.wake!.eventId, "agent_finished",
      `Task finished: ${task.terminalEvidence!.outcome}. Open Home to review the result.`);
  }

  async pendingTasks(homeId: string): Promise<TaskRecord[]> {
    const pending: TaskRecord[] = [];
    for await (const task of this.actionable()) {
      if (task.homeId === homeId && task.wake?.state === "pending") pending.push(task);
    }
    return pending.sort(deliveryOrder);
  }

  async pushPending(homeId: string, mode: "task" | "waiting"): Promise<void> {
    await this.mutex.run(async () => {
      const pending: TaskRecord[] = [];
      for await (const task of this.actionable()) {
        if (task.homeId === homeId && task.wake?.state === "pending" && task.wake.push === "pending") pending.push(task);
      }
      if (mode === "task") { for (const task of pending) await this.pushTask(task); return; }
      if (pending.length === 0) return;
      await this.decide(pending, "push-waiting");
      await this.notify(homeId, `home-waiting:${pending[0]!.wake!.eventId}`, "waiting",
        "Home is waiting for you: finished task results are waiting in Home.");
    });
  }

  async recover(route: HomeWakeRoute): Promise<void> {
    await this.mutex.run(async () => {
      const proven = new Map<string, TaskRecord[]>();
      const unfinished = new Set<string>();
      for await (const task of this.actionable()) {
        if (!task.wake || task.wake.state === "acknowledged") continue;
        if (task.wake.state !== "claimed" && task.wake.delivery) unfinished.add(task.wake.delivery.operationId);
        if (task.wake.state === "claimed") {
          await this.change(task, current => ({ ...current, state: "pending", delivery: null }), "claim-recovered");
        } else if (task.wake.state === "pending" && task.wake.push === "pending") {
          if (wakePush.PublishResult(false, await this.options.wakeAvailable(task.homeId)) === "publishPush") await this.pushTask(task);
        } else if (["admitted", "terminal"].includes(task.wake.state)) {
          const proof = await this.prove(task);
          if (proof === "proven") {
            if (route.enabled && task.homeId === route.homeId && task.wake.routeGeneration === route.routeGeneration) {
              await this.change(task, current => ({ ...current, state: "terminal" }), "canonical-terminal");
              const operation = task.wake.delivery!.operationId;
              proven.set(operation, [...proven.get(operation) ?? [], task]);
            }
          }
          else if (proof !== "deferred") await this.change(task, current => ({ ...current, state: "outcome-unknown" }), `admission-proof-${proof}`);
        }
      }
      for (const operation of unfinished) await this.finishOperation(route, operation, proven.get(operation) ?? []);
    });
  }

  private async decideDrained(tasks: TaskRecord[]): Promise<void> {
    await this.decide(tasks, "push-drained-by-user-activation");
  }

  async admit(route: HomeWakeRoute, operationId: string, delivery: InputDelivery | "steer",
    append: (message: HomeWakeMessage) => Promise<void>, prepareEnvelope: () => Promise<InputEnvelope>): Promise<HomeWakeTrigger | undefined> {
    if (!route.enabled) return undefined;
    return this.mutex.run(async () => {
      const candidates: TaskRecord[] = [];
      for await (const task of this.actionable()) {
        if (task.homeId !== route.homeId || task.wake?.state !== "pending") continue;
        if (task.wake.routeGeneration !== route.routeGeneration) {
          const blocked = await this.change(task, current => ({ ...current, state: "blocked" }), "route-replaced");
          if (blocked.wake!.push !== "decided") await this.pushTask(blocked);
        } else candidates.push(task);
      }
      candidates.sort(deliveryOrder);
      const pending = candidates.length;
      if (!pending) return undefined;
      const envelope = await prepareEnvelope();
      const pendingMessage = (count: number): HomeWakeMessage => ({ customType: HOME_TASK_PENDING_MESSAGE, display: true,
        content: injectedText(`${count} more task results pending.`, "gateway", "pending", "none"), details: { eventId: `pending:${operationId}`, taskId: "inbox",
          resultRef: null, terminalEvidence: null, operationId, routeGeneration: route.routeGeneration, inbound: { kind: "pending-results", count } } });
      const cost = (message: HomeWakeMessage) => estimateTokens({ role: "custom", ...message, timestamp: Date.now() });
      const count = pendingMessage(pending);
      let tokens = envelope.tokens - cost(count);
      let bytes = envelope.bytes - canonicalMessageBytes(count);
      let entries = envelope.entries - 2;
      const selected: Array<{ task: TaskRecord; message: HomeWakeMessage; tokens: number; bytes: number }> = [];
      let remaining = pending;
      for (const task of candidates) {
        if (!(remaining > 0 && tokens > 0 && bytes > 0 && entries >= 2)) break;
        envelope.signal.throwIfAborted();
        const wake = task.wake!;
        const stall = this.isStall(task) ? task.stall! : undefined;
        const side = stall;
        const result = side ? { task, text: JSON.stringify(side) } : await this.options.result(task.taskId);
        if (!result.task || JSON.stringify(result.task.reportRef) !== JSON.stringify(task.reportRef)
          || JSON.stringify(result.task.terminalEvidence) !== JSON.stringify(task.terminalEvidence)) throw new GatewayError("conflict", "Immutable inbox result is unavailable");
        envelope.signal.throwIfAborted();
        const title = [...task.intent.text.split(/\r?\n/u, 1)[0]!.trim()].slice(0, 160).join("");
        const durationMs = Math.max(0, Date.parse(wake.createdAt) - task.createdAt);
        const header = `Home task: ${title || "Untitled"} | outcome: ${task.terminalEvidence?.outcome ?? "running"} | duration: ${durationMs}ms`;
        const canonical = task.reportRef && !side ? parseHomeTaskReport(JSON.parse(result.text) as unknown) : undefined;
        const reportText = canonical
          ? `${canonical.text}\n\nEvidence:\n${canonical.evidence.map(item => `- ${item}`).join("\n")}`
          : `No accepted report. Outcome: ${task.terminalEvidence?.outcome ?? "unknown"} (${task.terminalEvidence?.reason ?? "unknown"}${task.terminalEvidence?.failureCause ? `; ${task.terminalEvidence.failureCause}` : ""}${task.terminalEvidence?.detail ? `: ${task.terminalEvidence.detail}` : ""}).`;
        const orphans = side || !task.sessionId ? "" : await this.unreadChildren(task.sessionId);
        const checkin = stall && [...task.checkins ?? []].reverse().find(item => item.operationId === stall.operationId && item.at === stall.idleSince);
        const unchecked = stall && (checkin || stall.idleSince === new Date(task.createdAt).toISOString());
        let content = unchecked ? `Home worker ${task.taskId} has not checked in for ${Math.floor((Date.parse(wake.createdAt) - Date.parse(stall.idleSince)) / 60_000)} minutes but is still working (not a final report). Last step: ${checkin ? JSON.stringify(checkin.step) : "none; no check-in since it started"}. Worker operation: ${stall.operationId}; running tool: ${stall.runningTool ?? "none"}.\nThe task contract requires a check-in at least every 30 minutes. Inspect task status or transcript; steer, interrupt or stop it if it is off track.`
          : stall ? `Home worker has written nothing since ${stall.idleSince} (not a final report). Task: ${task.taskId}; worker operation: ${stall.operationId}; running tool: ${stall.runningTool ?? "none"}.\nA long command may be legitimate. Inspect task status or transcript; steer, interrupt or stop only if it is stuck.`
          : `${header}\n\n${reportText}${orphans}`;
        const message = (): HomeWakeMessage => ({ customType: HOME_TASK_RESULT_MESSAGE, display: true, content: injectedText(content, "worker", side ? "checkin" : "task-result", "none",
          `task ${JSON.stringify(side ? { action: "status", taskId: task.taskId } : { action: "report", taskId: task.taskId, offset: 0, limit: 4096 })}`),
          details: { eventId: wake.eventId, taskId: task.taskId, taskTitle: result.title ?? title, resultRef: task.reportRef, terminalEvidence: task.terminalEvidence,
            operationId, routeGeneration: route.routeGeneration, inbound: stall
              ? { kind: "task-silent", taskId: task.taskId, title: result.title ?? title, idleSince: stall.idleSince, ...(stall.runningTool ? { runningTool: stall.runningTool } : {}) }
              : { kind: "task-result", taskId: task.taskId, title: result.title ?? title, outcome: task.terminalEvidence?.outcome ?? "unknown", reported: task.reportRef !== null,
                ...(task.terminalEvidence?.reason ? { reason: task.terminalEvidence.reason } : {}), durationMs,
                ...(canonical ? { excerpt: [...canonical.text].slice(0, 1200).join("") } : {}) } } });
        if (Buffer.byteLength(content) > INJECTED_TEXT_BODY_BYTES || cost(message()) > envelope.freshTokens - cost(count)) content = side
          ? `Home worker is silent: ${task.taskId}, worker operation ${side.operationId}.\n[Full text: task ${JSON.stringify({ action: "status", taskId: task.taskId })}.]`
          : `${header}: immutable report, ${Buffer.byteLength(result.text)} bytes.\n[Full text: task ${JSON.stringify({ action: "report", taskId: task.taskId, offset: 0, limit: 4096 })}.]${orphans}`;
        const selectedMessage = message(); const selectedTokens = cost(selectedMessage);
        const selectedBytes = canonicalMessageBytes(selectedMessage);
        if (selectedTokens > tokens || selectedBytes > bytes) break;
        selected.push({ task, message: selectedMessage, tokens: selectedTokens, bytes: selectedBytes });
        tokens -= selectedTokens; bytes -= selectedBytes; entries -= 2; remaining--;
      }
      envelope.signal.throwIfAborted();
      const trigger = delivery === "wake" ? selected.pop() : undefined;
      if (delivery === "wake" && !trigger) return undefined;
      for (const item of selected) {
        await this.deliver(route, operationId, item, envelope);
        await append(item.message);
        if (delivery === "user") await this.decideDrained([item.task]);
      }
      if (delivery !== "steer" && remaining > 0 && envelope.tokens >= cost(count) && envelope.bytes >= canonicalMessageBytes(count) && envelope.entries >= 2) {
        await append(pendingMessage(remaining));
      }
      if (!trigger) return undefined;
      await this.deliver(route, operationId, trigger, envelope);
      return { taskId: trigger.task.taskId, message: trigger.message };
    });
  }

  private async deliver(route: HomeWakeRoute, operationId: string, item: { task: TaskRecord; message: HomeWakeMessage }, envelope: InputEnvelope): Promise<void> {
    const task = item.task;
    const delivery = { sessionId: route.sessionId, operationId, generation: route.generation, routeGeneration: route.routeGeneration,
      messageDigest: hash(item.message.content) };
    await this.change(task, current => ({ ...current, state: "claimed", delivery }), "next-user-message");
    if (envelope.signal.aborted) await this.release(task);
    envelope.signal.throwIfAborted();
    await this.change(task, current => ({ ...current, state: "admitted" }), "canonical-admission");
    if (envelope.signal.aborted) await this.release(task);
    envelope.signal.throwIfAborted();
  }

  private async unreadChildren(sessionId: string): Promise<string> {
    const read = this.options.unreadChildren;
    if (!read) return "";
    const children = await read(sessionId).catch(() => undefined);
    if (!children) return "\n\nThis worker's child task records are unreadable; resume the task and check child list.";
    if (!children.length) return "";
    const more = children.length > UNREAD_CHILDREN_LISTED ? ` and ${children.length - UNREAD_CHILDREN_LISTED} more (child list)` : "";
    return `\n\nThis worker's children settled after it and it has not read them: ${children.slice(0, UNREAD_CHILDREN_LISTED).map(child =>
      `${child.taskId} (${child.terminalEvidence!.outcome}: ${child.terminalEvidence!.reason}; child session ${child.sessionId})`).join(", ")}${more}. `
      + "To act on them, resume this task; the worker reads them with child wait or continues one with child resume.";
  }

  async releaseTrigger(taskId: string, operationId: string, eventId: string): Promise<void> {
    await this.mutex.run(async () => {
      const stored = await this.store.read(taskId);
      if (!stored) return;
      for (const task of this.outboxes(stored)) {
        if (task.wake?.eventId === eventId && task.wake.state === "admitted" && task.wake.delivery?.operationId === operationId) await this.release(task);
      }
    });
  }

  async settle(route: HomeWakeRoute, operationId: string): Promise<void> {
    await this.mutex.run(async () => {
      const proven: TaskRecord[] = [];
      let delivered = false;
      for await (const task of this.actionable()) {
        if (task.wake?.delivery?.operationId === operationId) delivered = true;
        if (task.wake?.delivery?.operationId !== operationId || task.wake.state !== "admitted") continue;
        this.assertRoute(task, route);
        const proof = await this.prove(task);
        if (proof === "deferred") continue;
        if (proof !== "proven") {
          await this.change(task, wake => ({ ...wake, state: "outcome-unknown" }), `terminal-proof-${proof}`); continue;
        }
        await this.change(task, wake => ({ ...wake, state: "terminal" }), "canonical-terminal");
        proven.push(task);
      }
      if (delivered) await this.finishOperation(route, operationId, proven);
    });
  }

  private async finishOperation(route: HomeWakeRoute, operationId: string, proven: TaskRecord[]): Promise<void> {
    const pending: TaskRecord[] = [];
    let replied = false;
    let open = false;
    for await (const task of this.events()) {
      if (task.wake?.delivery?.operationId !== operationId) continue;
      if (task.wake.state === "admitted") open = true;
      if (["terminal", "acknowledged"].includes(task.wake.state)) replied = true;
      if (task.wake.push === "pending" && task.wake.state !== "acknowledged") pending.push(task);
    }
    const finish = wakePush.FinishPush(open, pending.length > 0, replied);
    if (finish === "finishQuiet") await this.decide(pending, "push-wake-reply");
    else if (finish === "finishWaiting") {
      await this.decide(pending, "push-waiting-uncertain");
      await this.notify(route.homeId, `home-waiting:${pending[0]!.wake!.eventId}`, "waiting", "Home is waiting for you: finished task results are waiting in Home.");
    }
    for (const before of proven) {
      const stored = await this.store.read(before.taskId);
      const task = stored && this.view(stored, before);
      if (task?.wake?.eventId === before.wake!.eventId && task.wake.state === "terminal") await this.ack(task, route);
    }
  }

  async redeliver(taskId: string, route: HomeWakeRoute): Promise<void> {
    await this.mutex.run(async () => {
      const task = await this.store.read(taskId);
      if (!route.enabled || !task?.wake || task.homeId !== route.homeId || !["pending", "blocked"].includes(task.wake.state)) throw new GatewayError("conflict", "Inbox event is not eligible for explicit redelivery");
      if (task.wake.state === "pending" && task.wake.routeGeneration === route.routeGeneration) return;
      await this.change(task, wake => ({ ...wake, routeGeneration: route.routeGeneration, state: "pending",
        redeliveries: [...wake.redeliveries, { from: wake.routeGeneration, to: route.routeGeneration }] }), "maintainer-redelivery");
    });
  }

  private async release(task: TaskRecord): Promise<void> {
    await this.change(task, current => ({ ...current, state: "pending", delivery: null }), "admission-aborted");
  }

  private assertRoute(task: TaskRecord, route: HomeWakeRoute): void {
    if (!route.enabled || task.homeId !== route.homeId || task.wake!.routeGeneration !== route.routeGeneration
      || task.wake!.delivery?.routeGeneration !== route.routeGeneration) throw new GatewayError("conflict", "Inbox acknowledgement route is stale");
  }
  private async ack(task: TaskRecord, route: HomeWakeRoute): Promise<void> {
    this.assertRoute(task, route);
    await this.change(task, wake => ({ ...wake, state: "acknowledged", acknowledgedAt: new Date().toISOString() }), "canonical-consumed");
  }

  private async prove(task: TaskRecord): Promise<"proven" | "missing" | "unreadable" | "deferred"> {
    const delivery = task.wake!.delivery!;
    let entries: HomeWakeEvidence[];
    try {
      entries = await this.options.evidence({ sessionId: delivery.sessionId, taskId: task.taskId, eventId: task.wake!.eventId, operationId: delivery.operationId });
    } catch (error) {
      return error instanceof EpisodicMemoryError && error.kind === "source" ? "unreadable" : "deferred";
    }
    return this.proof(task, entries) ? "proven" : "missing";
  }

  private proof(task: TaskRecord, entries: HomeWakeEvidence[]): boolean {
    const wake = task.wake!; const delivery = wake.delivery;
    if (!delivery) return false;
    const messages = entries.filter(entry => entry.type === "custom_message" && entry.customType === HOME_TASK_RESULT_MESSAGE
      && (entry.details as { eventId?: string })?.eventId === wake.eventId);
    if (messages.length !== 1) return false;
    const message = messages[0]!;
    const details = message.details as HomeWakeMessage["details"];
    const terminals = entries.filter(entry => entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE && entry.sessionId === delivery.sessionId)
      .map(entry => parseInvocationReceipt(entry.data)).filter(receipt => receipt?.receiptKind === "terminal" && receipt.operationId === delivery.operationId && receipt.sessionId === delivery.sessionId);
    const attribution = makeContextDeliveryReceipt(message.id, "stored", { source: "gateway:home-task",
      owner: { id: task.taskId, title: "Home task", source: "gateway:home-task" } });
    const attributed = entries.some(entry => entry.type === "custom" && entry.customType === CONTEXT_DELIVERY_RECEIPT_TYPE && entry.sessionId === delivery.sessionId
      && JSON.stringify(entry.data) === JSON.stringify(attribution));
    return attributed && terminals.length === 1 && typeof message.content === "string" && hash(message.content) === delivery.messageDigest
      && message.sessionId === delivery.sessionId && details.taskId === task.taskId && details.operationId === delivery.operationId
      && details.routeGeneration === delivery.routeGeneration && JSON.stringify(details.resultRef) === JSON.stringify(task.reportRef)
      && JSON.stringify(details.terminalEvidence) === JSON.stringify(task.terminalEvidence);
  }

  private async decide(tasks: TaskRecord[], reason: string): Promise<void> {
    for (const task of tasks) await this.change(task, wake => ({ ...wake, push: "decided" }), reason);
  }

  private async notify(homeId: string, sourceId: string, kind: "agent_finished" | "waiting", message: string): Promise<void> {
    const sessionId = this.options.pushSession(homeId);
    if (!sessionId) return;
    try {
      await this.options.notify({ sessionId, sourceId, kind, title: "Home", message,
        ...(this.options.machineId ? { route: { sessionId, machineId: this.options.machineId } } : {}) });
    } catch { }
  }

  private async change(before: TaskRecord, change: (wake: TaskWakeEvent) => TaskWakeEvent, reason: string): Promise<TaskRecord> {
    const stored = await this.store.updateWake(before.taskId, change, before.wake!.eventId);
    const task = this.view(stored, before);
    this.options.diagnostic?.({ event: "home.task.inbox", eventHash: hash(task.wake!.eventId).slice(0, 16), state: task.wake!.state, reason });
    return task;
  }
}

export function isWakeEvidence(scope: HomeWakeEvidenceScope, entry: HomeWakeEvidence): boolean {
  if (entry.sessionId !== scope.sessionId) return false;
  if (entry.type === "custom_message") {
    return entry.customType === HOME_TASK_RESULT_MESSAGE && (entry.details as { eventId?: string } | undefined)?.eventId === scope.eventId;
  }
  if (entry.type !== "custom") return false;
  if (entry.customType === INVOCATION_RECEIPT_TYPE) {
    const receipt = parseInvocationReceipt(entry.data);
    return receipt?.receiptKind === "terminal" && receipt.operationId === scope.operationId;
  }
  if (entry.customType === CONTEXT_DELIVERY_RECEIPT_TYPE) {
    return (entry.data as { origin?: { owner?: { id?: unknown } } } | undefined)?.origin?.owner?.id === scope.taskId;
  }
  return false;
}

function deliveryOrder(a: TaskRecord, b: TaskRecord): number {
  return wakeOrder(a.wake!, b.wake!);
}

function wakeOrder(a: { createdAt: string; eventId: string }, b: { createdAt: string; eventId: string }): number {
  return a.createdAt.localeCompare(b.createdAt) || a.eventId.localeCompare(b.eventId);
}

function canonicalMessageBytes(message: InputMessage): number {
  const identity = "x".repeat(200);
  const framing = { id: identity, parentId: identity, timestamp: new Date().toISOString() };
  return Buffer.byteLength(JSON.stringify({ ...framing, type: "custom_message", ...message })) + 1
    + Buffer.byteLength(JSON.stringify({ ...framing, type: "custom", customType: CONTEXT_DELIVERY_RECEIPT_TYPE,
      data: makeContextDeliveryReceipt(identity, "stored", { source: "gateway:home-task", owner: { id: message.details.taskId!, title: "Home task inbox", source: "gateway:home-task" } }) })) + 1;
}
