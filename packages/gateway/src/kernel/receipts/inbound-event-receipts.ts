import type { SessionEntry } from "../pi/coding-agent.js";
import { decodeInboundEvent, type InboundEvent, type JsonValue } from "../../protocol/types.js";
import { validText } from "./receipt-fields.js";

export const INBOUND_EVENT_RECEIPT_TYPE = "tron.inbound-event.v1";

export function inboundEventReceipt(invocationId: string, event: InboundEvent): JsonValue {
  return { writer: "gateway", version: 1, receiptId: `inbound:${invocationId}`, invocationId, event } as unknown as JsonValue;
}

export function inboundEvents(entries: readonly SessionEntry[]): Map<string, InboundEvent> {
  const events = new Map<string, InboundEvent>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== INBOUND_EVENT_RECEIPT_TYPE) continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (data?.writer !== "gateway" || data.version !== 1 || !validText(data.invocationId, 256)) continue;
    try { events.set(data.invocationId, decodeInboundEvent(data.event)); } catch { continue; }
  }
  return events;
}
