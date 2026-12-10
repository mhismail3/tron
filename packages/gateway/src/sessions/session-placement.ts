import type { SessionCreationOrigin } from "../protocol/types.js";
import type { parseInvocationReceipt } from "../kernel/receipts/invocation-receipts.js";

export function isMaintainerTyped(receipt: ReturnType<typeof parseInvocationReceipt>): boolean {
  return receipt?.receiptKind === "start" && receipt.origin.kind === "user";
}

export function isBackgroundSession(creationOrigin: SessionCreationOrigin | undefined, maintainerTyped: boolean): boolean {
  return creationOrigin !== undefined && !maintainerTyped;
}
