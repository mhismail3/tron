import { randomUUID } from "node:crypto";
import { GatewayError } from "../../errors.js";
import { injectedText, projectInjectedMessages } from "../../kernel/host/injected-text.js";
import { inputMessageOrigin, type InputDelivery, type InputEnvelope, type InputMessage, type InputTrigger, type InputTriggerInbox, type InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { estimateTokens } from "../../kernel/pi/coding-agent.js";
import { INPUT_TRIGGER_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import { decodeDeviceEvent } from "../../protocol/types.js";

interface Held { id: string; message: InputMessage; operationId?: string; appended?: boolean }

const MAXIMUM_PENDING = 50;
const MAXIMUM_EVENT_BYTES = 256;
const MAXIMUM_PAYLOAD_BYTES = 4 * 1024;

export class DeviceEventInbox implements InputTriggerInbox {
  private held: Held[] = [];

  constructor(private readonly route: () => InputTriggerRoute | undefined, private readonly wake: () => void) {}

  accept(params: Record<string, unknown>): { accepted: true; eventId: string } {
    const { commandId: _commandId, ...body } = params;
    const event = decodeDeviceEvent(body);
    const title = event.event.trim();
    if (!title || Buffer.byteLength(title) > MAXIMUM_EVENT_BYTES || Buffer.byteLength(event.payload ?? "") > MAXIMUM_PAYLOAD_BYTES) {
      throw new GatewayError("invalid_request", "Device event is out of bounds");
    }
    if (!this.route()?.enabled) throw new GatewayError("conflict", "Tron Home is not enabled; nothing received this event");
    if (this.held.length >= MAXIMUM_PENDING) throw new GatewayError("busy", "Home has too many undelivered iPhone events", true);
    const id = randomUUID();
    const body_ = event.payload ? `iPhone · ${title}\n\n${event.payload}` : `iPhone · ${title}`;
    this.held.push({ id, message: { customType: INPUT_TRIGGER_MESSAGE, display: true, content: injectedText(body_, "gateway", "trigger", "none"),
      details: { eventId: `device:${id}`, trigger: { kind: "device", sourceId: "iphone", eventId: id, title } } } });
    this.wake();
    return { accepted: true, eventId: id };
  }

  pending(route: InputTriggerRoute): boolean {
    return route.enabled && this.held.some(item => item.operationId === undefined);
  }

  async admit(_route: InputTriggerRoute, operationId: string, delivery: InputDelivery,
    append: (message: InputMessage) => Promise<void>, prepare: () => Promise<InputEnvelope>): Promise<InputTrigger | undefined> {
    const envelope = await prepare();
    let { tokens, bytes, entries } = envelope;
    const selected: Held[] = [];
    for (const item of this.held) {
      if (item.operationId !== undefined) continue;
      const cost = estimateTokens(projectInjectedMessages([{ role: "custom", ...item.message, timestamp: Date.now() }], undefined)[0]!);
      const size = Buffer.byteLength(JSON.stringify(item.message)) + Buffer.byteLength(JSON.stringify(inputMessageOrigin(item.message))) + 4096;
      if (tokens < cost || bytes < size || entries < 2) continue;
      tokens -= cost; bytes -= size; entries -= 2;
      item.operationId = operationId;
      selected.push(item);
    }
    const trigger = delivery === "wake" ? selected.pop() : undefined;
    for (const item of selected) {
      envelope.signal.throwIfAborted();
      await append(item.message);
      item.appended = true;
    }
    return trigger ? { message: trigger.message } : undefined;
  }

  async release(_eventId: string, operationId: string): Promise<void> {
    this.held = this.held.filter(item => item.operationId !== operationId || !item.appended);
    for (const item of this.held) if (item.operationId === operationId) delete item.operationId;
  }

  async committed(_sessionId: string, operationId: string): Promise<void> {
    this.held = this.held.filter(item => item.operationId !== operationId);
  }
}
