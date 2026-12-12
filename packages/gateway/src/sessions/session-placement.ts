import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../kernel/receipts/invocation-receipts.js";

export interface SessionPlacementFacts {
  maintainerTyped: boolean;
}

export function applySessionPlacementEntry(target: SessionPlacementFacts, entry: Record<string, unknown>): void {
  if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) return;
  const receipt = parseInvocationReceipt(entry.data);
  if (receipt?.receiptKind === "start" && receipt.origin.kind === "user") target.maintainerTyped = true;
}

export function isBackgroundSession(machineCreated: boolean, maintainerTyped: boolean): boolean {
  return machineCreated && !maintainerTyped;
}
