import { createHash } from "node:crypto";
import { GatewayError } from "../errors.js";
import { injectedText, projectInjectedMessages } from "../kernel/host/injected-text.js";
import type { InputDelivery, InputEnvelope, InputMessage, InputTrigger, InputTriggerInbox, InputTriggerRoute } from "../kernel/host/input-admission.js";
import { CONTEXT_DELIVERY_RECEIPT_TYPE, INPUT_TRIGGER_MESSAGE, INPUT_TRIGGER_RESUME_MESSAGE } from "../kernel/receipts/delivery-tags.js";
import { inputMessageOrigin } from "../kernel/host/input-admission.js";
import { visitCanonicalSessionEntries } from "../kernel/session/canonical-reader.js";
import { estimateTokens } from "../kernel/pi/coding-agent.js";
import { AutomationStore } from "./automation-store.js";
import { automationExpired, AUTOMATION_HOME_COOLDOWN_MS, type AutomationRecord, type AutomationRun } from "./types.js";

const runs = (record: AutomationRecord) => [...(record.currentRun ? [record.currentRun] : []), ...record.pendingHomeRuns ?? []];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const eligible = (record: AutomationRecord, run: AutomationRun) => record.activation !== "blocked"
  && !automationExpired(record)
  && (run.manual || record.activation === "enabled");
const stale = (run: AutomationRun, route: InputTriggerRoute | undefined) => run.homeDelivery && route && run.targetSnapshot.kind === "home"
  && (run.targetSnapshot.homeId !== route.homeId || run.targetSnapshot.routeGeneration !== route.routeGeneration || run.executionSessionId !== route.sessionId);

function cost(message: InputMessage) {
  return {
    tokens: estimateTokens(projectInjectedMessages([{ role: "custom", ...message, timestamp: Date.now() }], undefined)[0]!),
    bytes: Buffer.byteLength(JSON.stringify(message)) + Buffer.byteLength(JSON.stringify(inputMessageOrigin(message))) + 4096,
  };
}

export class AutomationHomeTrigger implements InputTriggerInbox {
  private wake?: { operationId: string; route: InputTriggerRoute; refs: string[]; count: number; failed: boolean };
  private ready = false;

  constructor(private readonly store: AutomationStore, private readonly sessionFile: (id: string) => Promise<string | undefined>,
    private readonly currentRoute: () => InputTriggerRoute | undefined) {}

  async initialize(): Promise<void> {
    if (this.ready) return;
    for (const record of this.store.snapshot()) for (const run of runs(record)) {
      if (!run.homeDelivery) continue;
      const proof = await this.proof(record, run);
      if (proof === "delivered") await this.finish(record.id, run, run.homeDelivery === "wake");
      else if (proof === "absent") await this.unclaim(record.id, run);
      else if (stale(run, this.currentRoute())) await this.retireUncertain(record.id, run);
    }
    this.ready = true;
  }

  private notice(route: InputTriggerRoute, delivery: InputDelivery) {
    const wake = this.wake;
    return delivery === "wake" && wake?.failed && wake.route.sessionId === route.sessionId
      && wake.route.homeId === route.homeId && wake.route.generation === route.generation
      && wake.route.routeGeneration === route.routeGeneration ? wake : undefined;
  }

  pending(route: InputTriggerRoute, delivery: InputDelivery): boolean {
    if (this.notice(route, delivery)) return true;
    return this.ready && this.store.snapshot().some(record => runs(record).some(run => stale(run, route))
      || runs(record).some(run => eligible(record, run) && run.targetSnapshot.kind === "home"
        && run.targetSnapshot.homeId === route.homeId && run.targetSnapshot.routeGeneration === route.routeGeneration
        && (!run.homeDelivery || run.executionSessionId === route.sessionId))
        && (delivery === "user" || !record.homeWakeAt || Date.parse(record.homeWakeAt) + AUTOMATION_HOME_COOLDOWN_MS <= Date.now()));
  }

  private message(record: AutomationRecord, run: AutomationRun): InputMessage {
    if (run.actionSnapshot.kind !== "sessionPrompt") throw new GatewayError("conflict", "Home trigger has no message");
    const title = `Automation · ${run.homeName}`;
    return { customType: INPUT_TRIGGER_MESSAGE, display: true,
      content: injectedText(`${title}\n\n${run.actionSnapshot.text}`, "automation", "trigger", "task"),
      details: { eventId: `automation:${run.runId}`,
        fullTextReference: `schedule ${JSON.stringify({ action: "show", automationId: record.id, runId: run.runId, offset: 0, limit: 4096 })}`, trigger: { kind: "automation", sourceId: record.id, eventId: run.runId, title: run.homeName! },
        inbound: { kind: "automation", automationId: record.id, name: run.homeName! } } };
  }

  private resumeMessage(message: InputMessage, operationId: string): InputMessage {
    return { customType: INPUT_TRIGGER_RESUME_MESSAGE, display: false,
      content: injectedText("Respond to the attributed trigger messages delivered with this activation.", "gateway", "reminder", "task"),
      details: { eventId: `automation-resume:${operationId}`, trigger: message.details.trigger! } };
  }

  async admit(route: InputTriggerRoute, operationId: string, delivery: InputDelivery,
    append: (message: InputMessage) => Promise<void>, prepare: () => Promise<InputEnvelope>): Promise<InputTrigger | undefined> {
    if (!this.ready) throw new GatewayError("busy", "Home automation delivery is recovering", true);
    try {
      const wake = this.notice(route, delivery);
      if (wake) {
        delete this.wake;
        const envelope = await prepare();
        envelope.signal.throwIfAborted();
        const message: InputMessage = { customType: INPUT_TRIGGER_MESSAGE, display: true,
          content: injectedText(`Scheduled Home turn failed after delivery. Effects unknown. Inspect only; do not repeat actions. Firings: ${wake.count}. ${wake.count > wake.refs.length ? "First four " : ""}automationId/runId: ${wake.refs.join(", ")}`, "gateway", "trigger", "none"),
          details: { eventId: `automation-failure:${wake.operationId}`,
            trigger: { kind: "gateway", sourceId: "automations", eventId: wake.operationId, title: "Scheduled turn failed" } } };
        const size = cost(message);
        if (envelope.tokens >= size.tokens && envelope.bytes >= size.bytes && envelope.entries >= 2) return { message };
        return undefined;
      }
      const candidates: Array<{ record: AutomationRecord; run: AutomationRun; message: InputMessage; persisted: boolean }> = [];
      for (const record of this.store.snapshot()) for (const run of runs(record)) {
        if (!run.homeDelivery) continue;
        const proof = await this.proof(record, run);
        if (proof === "delivered") await this.finish(record.id, run, run.homeDelivery === "wake");
        else if (proof === "absent") await this.unclaim(record.id, run);
        else if (stale(run, route)) await this.retireUncertain(record.id, run);
        else candidates.push({ record, run, message: this.message(record, run), persisted: true });
      }
      const envelope = await prepare();
      for (const record of this.store.snapshot()) {
        if (delivery === "wake" && record.homeWakeAt && Date.parse(record.homeWakeAt) + AUTOMATION_HOME_COOLDOWN_MS > Date.now()) continue;
        for (const run of runs(record)) {
          if (!eligible(record, run) || run.homeDelivery || run.targetSnapshot.kind !== "home"
            || run.targetSnapshot.homeId !== route.homeId || run.targetSnapshot.routeGeneration !== route.routeGeneration) continue;
          candidates.push({ record, run, message: this.message(record, run), persisted: false });
        }
      }
      const selected: typeof candidates = [];
      let tokens = envelope.tokens, bytes = envelope.bytes, entries = envelope.entries;
      for (const item of candidates) {
        envelope.signal.throwIfAborted();
        const input = item.persisted ? this.resumeMessage(item.message, operationId) : item.message;
        const size = cost(input);
        const count = item.persisted ? 3 : 2;
        if (tokens < size.tokens || bytes < size.bytes || entries < count) continue;
        const claimed = await this.claim(item.record.id, item.run, route, operationId, delivery, envelope.signal);
        if (!claimed) continue;
        tokens -= size.tokens; bytes -= size.bytes; entries -= count;
        selected.push({ ...item, run: claimed });
      }
      const trigger = delivery === "wake" ? selected.pop() : undefined;
      if (trigger) this.wake = { operationId, route, refs: [], count: 0, failed: false };
      for (const item of selected) { envelope.signal.throwIfAborted(); await append(item.message); }
      envelope.signal.throwIfAborted();
      return trigger ? trigger.persisted
        ? { message: this.resumeMessage(trigger.message, operationId), deliveryMessage: trigger.message }
        : { message: trigger.message } : undefined;
    } catch (error) {
      await this.releaseOperation(operationId);
      throw error;
    }
  }

  private async claim(id: string, snapshot: AutomationRun, route: InputTriggerRoute, operationId: string,
    delivery: InputDelivery, signal: AbortSignal): Promise<AutomationRun | undefined> {
    let claimed: AutomationRun | undefined;
    await this.store.mutateState(id, current => {
      signal.throwIfAborted();
      const run = runs(current).find(run => run.runId === snapshot.runId);
      if (!run || run.homeDelivery !== snapshot.homeDelivery || run.operationId !== snapshot.operationId
        || !run.homeDelivery && !eligible(current, run) || run.targetSnapshot.kind !== "home"
        || run.targetSnapshot.homeId !== route.homeId || run.targetSnapshot.routeGeneration !== route.routeGeneration
        || run.homeDelivery && run.executionSessionId !== route.sessionId) return current;
      claimed = { ...run, state: "admitting", executionSessionId: route.sessionId, operationId, homeDelivery: delivery };
      const bind = (candidate: AutomationRun) => candidate.runId === run.runId ? claimed! : candidate;
      return { ...current, ...(current.currentRun ? { currentRun: bind(current.currentRun) } : {}), pendingHomeRuns: current.pendingHomeRuns?.map(bind) ?? [] };
    });
    return claimed;
  }

  async release(eventId: string, operationId: string): Promise<void> {
    if (!this.ready || !this.store.snapshot().some(record => runs(record).some(run => `automation:${run.runId}` === eventId && run.operationId === operationId))) return;
    await this.releaseOperation(operationId);
  }

  private async releaseOperation(operationId: string): Promise<void> {
    for (const record of this.store.snapshot()) for (const run of runs(record)) {
      if (!run.homeDelivery || run.operationId !== operationId) continue;
      const proof = await this.proof(record, run);
      if (proof === "delivered") await this.finish(record.id, run, run.homeDelivery === "wake");
      else if (proof === "absent") await this.unclaim(record.id, run);
    }
  }

  private async unclaim(id: string, claimed: AutomationRun): Promise<void> {
    await this.store.mutateState(id, current => {
      const release = (run: AutomationRun): AutomationRun => {
        if (run.runId !== claimed.runId || run.operationId !== claimed.operationId || !run.homeDelivery) return run;
        const next = { ...run, state: "queued" as const };
        delete next.homeDelivery; delete next.operationId; delete next.executionSessionId;
        return next;
      };
      return { ...current, ...(current.currentRun ? { currentRun: release(current.currentRun) } : {}), pendingHomeRuns: current.pendingHomeRuns?.map(release) ?? [] };
    });
  }

  async reconcileStale(id: string, runId: string): Promise<void> {
    const record = this.store.get(id);
    const run = runs(record).find(run => run.runId === runId);
    if (!run || !stale(run, this.currentRoute())) return;
    const proof = await this.proof(record, run);
    if (proof === "delivered") await this.finish(id, run, run.homeDelivery === "wake");
    else if (proof === "message") await this.retireUncertain(id, run);
    else await this.unclaim(id, run);
  }

  private async retireUncertain(id: string, run: AutomationRun): Promise<void> {
    await this.store.mutateState(id, current => {
      const claimed = runs(current).find(candidate => candidate.runId === run.runId && candidate.operationId === run.operationId);
      if (!claimed) return current;
      const terminal = { ...claimed, state: "outcomeUnknown" as const, reason: "stale-home-delivery", terminalAt: new Date().toISOString() };
      const remaining = runs(current).filter(candidate => candidate.runId !== run.runId);
      const next = { ...current, activation: "blocked" as const, blockedReason: "stale-home-delivery",
        lastRun: terminal, history: [...current.history, terminal], pendingHomeRuns: remaining.slice(1) };
      if (remaining[0]) next.currentRun = remaining[0]; else delete next.currentRun;
      delete next.homeWakeAfter;
      return next;
    });
  }

  async committed(sessionId: string, operationId: string, failedWake?: boolean): Promise<void> {
    if (!this.ready) return;
    for (const record of this.store.snapshot()) for (const run of runs(record)) {
      if (!run.homeDelivery || run.executionSessionId !== sessionId || run.operationId !== operationId) continue;
      if (await this.proof(record, run) !== "delivered") continue;
      await this.finish(record.id, run, run.homeDelivery === "wake");
      if (this.wake?.operationId !== operationId || run.homeDelivery !== "wake") continue;
      this.wake.count++;
      if (this.wake.refs.length < 4) this.wake.refs.push(`${record.id}/${run.runId}`);
    }
    const wake = this.wake;
    if (failedWake && wake?.operationId === operationId && wake.count > 0) wake.failed = true;
  }

  private async proof(record: AutomationRecord, run: AutomationRun): Promise<"absent" | "message" | "delivered"> {
    if (!run.homeDelivery || !run.executionSessionId) return "absent";
    const path = await this.sessionFile(run.executionSessionId);
    if (!path) return "absent";
    const expected = this.message(record, run);
    let messageId: string | undefined, attributed = false;
    try {
      await visitCanonicalSessionEntries({ path, sessionId: run.executionSessionId, durable: true, visit: entry => {
        const raw = entry.raw as Record<string, any>;
        if (entry.type === "custom_message" && raw.details?.eventId === expected.details.eventId) {
          if (messageId || raw.customType !== expected.customType || digest(raw.content) !== digest(expected.content)
            || JSON.stringify(raw.details.trigger) !== JSON.stringify(expected.details.trigger)) throw new GatewayError("conflict", "Home trigger canonical evidence is contradictory");
          messageId = entry.id;
        }
        if (messageId && entry.type === "custom" && raw.customType === CONTEXT_DELIVERY_RECEIPT_TYPE
          && raw.data?.targetEntryId === messageId && raw.data?.writer === "gateway" && raw.data?.version === 4
          && JSON.stringify(raw.data?.origin) === JSON.stringify(inputMessageOrigin(expected))) attributed = true;
      } });
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent"; throw error; }
    return attributed ? "delivered" : messageId ? "message" : "absent";
  }

  private async finish(id: string, run: AutomationRun, wake: boolean): Promise<void> {
    await this.store.mutateState(id, current => {
      if (!runs(current).some(candidate => candidate.runId === run.runId)) return current;
      const terminal = { ...run, state: "succeeded" as const, terminalAt: new Date().toISOString() };
      const remaining = runs(current).filter(candidate => candidate.runId !== run.runId);
      const next = { ...current, lastRun: terminal, history: [...current.history, terminal], pendingHomeRuns: remaining.slice(1),
        ...(wake ? { homeWakeAt: new Date(Date.now()).toISOString() } : {}) };
      if (remaining[0]) next.currentRun = remaining[0]; else delete next.currentRun;
      if (remaining.length > 0 && wake) next.homeWakeAfter = new Date(Date.parse(next.homeWakeAt!) + AUTOMATION_HOME_COOLDOWN_MS).toISOString();
      else delete next.homeWakeAfter;
      if (!next.currentRun && next.activation === "enabled" && next.trigger.kind === "once" && !run.manual) next.activation = "completed";
      return next;
    });
  }
}
