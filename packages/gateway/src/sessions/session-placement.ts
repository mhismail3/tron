import type { SessionCreationOrigin } from "../protocol/types.js";
import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../kernel/receipts/invocation-receipts.js";
import { boundedSummaryText } from "../util/bounded-text.js";

export const LAST_REPLY_BYTES = 280;

export interface SessionPlacementFacts {
  maintainerTyped: boolean;
  lastReply: string | undefined;
}

export function applySessionPlacementEntry(target: SessionPlacementFacts, entry: Record<string, unknown>): void {
  if (entry.type === "custom" && entry.customType === INVOCATION_RECEIPT_TYPE) {
    const receipt = parseInvocationReceipt(entry.data);
    if (receipt?.receiptKind === "start" && receipt.origin.kind === "user") target.maintainerTyped = true;
    return;
  }
  const message = entry.type === "message" && entry.message && typeof entry.message === "object" && !Array.isArray(entry.message)
    ? entry.message as Record<string, unknown> : undefined;
  if (message?.role !== "assistant") return;
  const content = message.content;
  const text = (typeof content === "string" ? content : Array.isArray(content) ? content
    .filter((part): part is Record<string, unknown> => !!part && typeof part === "object" && !Array.isArray(part))
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string).join(" ") : "").replace(/\s+/gu, " ").trim();
  if (text) target.lastReply = boundedSummaryText(text, LAST_REPLY_BYTES);
}

export function isBackgroundSession(creationOrigin: SessionCreationOrigin | undefined, maintainerTyped: boolean): boolean {
  return creationOrigin !== undefined && !maintainerTyped;
}
