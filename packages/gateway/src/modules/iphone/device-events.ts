import { randomUUID } from "node:crypto";
import { GatewayError } from "../../errors.js";
import { injectedText, projectInjectedMessages } from "../../kernel/host/injected-text.js";
import { inputMessageOrigin, type InputDelivery, type InputEnvelope, type InputMessage, type InputTrigger, type InputTriggerInbox, type InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { estimateTokens } from "../../kernel/pi/coding-agent.js";
import { INPUT_TRIGGER_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import { visitCanonicalSessionEntries } from "../../kernel/session/canonical-reader.js";
import { decodeDeviceEvent, type InboundEvent } from "../../protocol/types.js";


const MAXIMUM_PENDING = 50;
export const DEVICE_EVENT_WAKE_COOLDOWN_MS = 60_000;
const MAXIMUM_EVENT_BYTES = 256;
const MAXIMUM_PAYLOAD_BYTES = 4 * 1024;

export class DeviceEventInbox implements InputTriggerInbox {
  private held: InputMessage[] = [];
  private refusal?: { eventId: string; current: () => Promise<boolean> };
  private readonly handedOut = new Map<string, string>();
  private cooldown: NodeJS.Timeout | undefined;
  private retried = false;
  private stalled = false;

  constructor(private readonly route: () => InputTriggerRoute | undefined, private readonly wake: () => void,
    private readonly sessionFile: (sessionId: string) => Promise<string | undefined>) {}

  accept(params: Record<string, unknown>): { accepted: true; eventId: string } {
    const { commandId: _commandId, ...body } = params;
    const event = decodeDeviceEvent(body);
    const title = event.event.trim();
    if (!title || Buffer.byteLength(title) > MAXIMUM_EVENT_BYTES || Buffer.byteLength(event.payload ?? "") > MAXIMUM_PAYLOAD_BYTES) {
      throw new GatewayError("invalid_request", "Device event is out of bounds");
    }
    return { accepted: true, eventId: this.hold("device", "iphone", title, event.payload ? `iPhone · ${title}\n\n${event.payload}` : `iPhone · ${title}`,
      { kind: "device", event: title, ...(event.payload ? { payload: event.payload } : {}) }) };
  }

  versionChanged(change: { from: string; to: string; migrations: readonly string[]; rolledBack: boolean; released: readonly string[] }): string {
    const title = "gateway.version-changed";
    const body = change.rolledBack
      ? `Tron's update from ${change.from} to ${change.to} failed and was rolled back to ${change.from}. Parked workers stay parked.`
      : `Tron was updated from ${change.from} to ${change.to}. Migrations: ${change.migrations.join(", ") || "none"}. Released parked workers: ${change.released.join(", ") || "none"}.`;
    return this.hold("gateway", "gateway", title, `${title}\n\n${body}`, { kind: "tron-updated", from: change.from, to: change.to, rolledBack: change.rolledBack,
      migrations: [...change.migrations], released: [...change.released] });
  }

  replaceRefused(operationId: string, attempt: number, current: () => Promise<boolean>): void {
    const id = `mac-replace:${operationId}:${attempt}`;
    if (this.refusal) {
      this.handedOut.delete(this.refusal.eventId);
      this.held = this.held.filter(message => message.details.eventId !== this.refusal?.eventId);
    }
    this.hold("gateway", "mac-replace", "gateway.replace-refused",
      `Replace ${operationId}, attempt ${attempt}, refused: Gateway work was still active. Nothing was stopped or swapped. A new checkpoint requires fresh approval.`, undefined, id);
    this.refusal = { eventId: `gateway:${id}`, current };
  }

  private hold(kind: "device" | "gateway", sourceId: string, title: string, text: string, inbound?: InboundEvent, id: string = randomUUID()): string {
    if (!this.route()?.enabled) throw new GatewayError("conflict", "Tron Home is not enabled; nothing received this event");
    if (this.held.length >= MAXIMUM_PENDING) throw new GatewayError("busy", `Home has too many undelivered ${kind === "device" ? "iPhone " : ""}events`, true);
    this.held.push({ customType: INPUT_TRIGGER_MESSAGE, display: true, content: injectedText(text, "gateway", "trigger", "none"),
      details: { eventId: `${kind}:${id}`, trigger: { kind, sourceId, eventId: id, title }, ...(inbound ? { inbound } : {}) } });
    this.changed();
    this.wake();
    return id;
  }

  pending(route: InputTriggerRoute, delivery: InputDelivery): boolean {
    return route.enabled && this.held.length > 0 && (delivery === "user" || (this.cooldown === undefined && !this.stalled));
  }

  async admit(route: InputTriggerRoute, _operationId: string, delivery: InputDelivery,
    append: (message: InputMessage) => Promise<void>, prepare: () => Promise<InputEnvelope>): Promise<InputTrigger | undefined> {
    await this.dropDelivered(route.sessionId);
    if (delivery === "user") this.changed();
    const envelope = await prepare();
    let { tokens, bytes, entries } = envelope;
    const refusal = this.refusal;
    const selected: InputMessage[] = [];
    for (const message of this.held) {
      if (this.handedOut.has(message.details.eventId)) continue;
      const cost = estimateTokens(projectInjectedMessages([{ role: "custom", ...message, timestamp: Date.now() }], undefined)[0]!);
      const size = Buffer.byteLength(JSON.stringify(message)) + Buffer.byteLength(JSON.stringify(inputMessageOrigin(message))) + 4096;
      if (tokens < cost || bytes < size || entries < 2) continue;
      tokens -= cost; bytes -= size; entries -= 2;
      selected.push(message);
    }
    if (refusal) {
      const index = selected.findIndex(message => message.details.eventId === refusal.eventId);
      if (index >= 0) {
        const message = selected.splice(index, 1)[0]!;
        if (await refusal.current() && this.refusal === refusal) selected.unshift(message);
        else this.held = this.held.filter(item => item !== message);
      }
    }
    const trigger = delivery === "wake" ? selected.pop() : undefined;
    if (delivery === "wake" && !trigger && this.held.length > 0) this.coolDown();
    if (trigger) this.handedOut.set(trigger.details.eventId, route.sessionId);
    for (const message of selected) {
      envelope.signal.throwIfAborted();
      this.handedOut.set(message.details.eventId, route.sessionId);
      await append(message);
    }
    return trigger ? { message: trigger } : undefined;
  }

  async release(): Promise<void> {}

  async committed(): Promise<void> {
    await this.dropDelivered(undefined);
  }

  private changed(): void {
    this.retried = false;
    this.stalled = false;
  }

  private coolDown(): void {
    if (this.retried) { this.stalled = true; return; }
    clearTimeout(this.cooldown);
    this.cooldown = setTimeout(() => {
      this.cooldown = undefined;
      this.retried = true;
      if (this.held.length > 0) this.wake();
    }, DEVICE_EVENT_WAKE_COOLDOWN_MS);
    this.cooldown.unref();
  }

  private async dropDelivered(current: string | undefined): Promise<void> {
    const releaseAbsent = current !== undefined;
    for (const sessionId of new Set(this.handedOut.values())) {
      let path: string | undefined;
      try {
        path = await this.sessionFile(sessionId);
      } catch (error) {
        if (error instanceof GatewayError && error.diagnosticReason === "catalog_not_ready") continue;
        throw error;
      }
      if (!path) continue;
      const delivered = new Set<string>();
      try {
        await visitCanonicalSessionEntries({ path, sessionId, visit: entry => {
          const eventId = (entry.raw.details as { eventId?: unknown } | undefined)?.eventId;
          if (entry.type === "custom_message" && typeof eventId === "string") delivered.add(eventId);
        } });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (releaseAbsent && sessionId !== current) for (const [eventId, owner] of this.handedOut) if (owner === sessionId) this.handedOut.delete(eventId);
        continue;
      }
      this.held = this.held.filter(message => !delivered.has(message.details.eventId));
      for (const [eventId, owner] of this.handedOut) if (owner === sessionId && (releaseAbsent || delivered.has(eventId))) this.handedOut.delete(eventId);
    }
  }

}
