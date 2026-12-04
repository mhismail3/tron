import type { ExtensionContext } from "../pi/coding-agent.js";
import type { ConfirmChange } from "../settings/tool-contract.js";

export type NativeChangeRequest = <T>(input: {
  review: import("../../protocol/types.js").ChangeReview;
  apply: (acceptance: import("../../protocol/types.js").NativeChangeAcceptance, secret?: string) => Promise<T>;
  signal?: AbortSignal;
  decision?: ChangeDecision;
}) => Promise<T | undefined>;
export interface ChangeDecision { pattern: string; why: string; summary?: string }

export function nativeChangeConfirmer(context: Pick<ExtensionContext, "hasUI">, request: NativeChangeRequest, signal?: AbortSignal, decision?: ChangeDecision): ConfirmChange | undefined {
  return context.hasUI ? (review, apply) => request({ review, apply, ...(signal ? { signal } : {}), ...(decision ? { decision } : {}) }) : undefined;
}
