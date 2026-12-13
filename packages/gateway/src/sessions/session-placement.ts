import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../kernel/receipts/invocation-receipts.js";
import type { SessionIntegration } from "../protocol/types.js";

export const SESSION_INTEGRATION_ENTRY = "tron.session-integration.v1";
export const SESSION_INTEGRATIONS: readonly SessionIntegration[] = ["remarkable"];

export interface SessionPlacementFacts {
  maintainerTyped: boolean;
}

export function applySessionPlacementEntry(target: SessionPlacementFacts, entry: Record<string, unknown>): void {
  if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) return;
  const receipt = parseInvocationReceipt(entry.data);
  if (receipt?.receiptKind === "start" && receipt.origin.kind === "user") target.maintainerTyped = true;
}

export function sessionIntegration(firstEntry: unknown): SessionIntegration | undefined {
  if (!firstEntry || typeof firstEntry !== "object") return undefined;
  const entry = firstEntry as Record<string, unknown>;
  if (entry.type !== "custom" || entry.customType !== SESSION_INTEGRATION_ENTRY) return undefined;
  const data = entry.data as Record<string, unknown> | undefined;
  return data && data.version === 1 && Object.keys(data).length === 2
    && SESSION_INTEGRATIONS.includes(data.integration as SessionIntegration) ? data.integration as SessionIntegration : undefined;
}

export function isBackgroundSession(machineCreated: boolean, maintainerTyped: boolean): boolean {
  return machineCreated && !maintainerTyped;
}
