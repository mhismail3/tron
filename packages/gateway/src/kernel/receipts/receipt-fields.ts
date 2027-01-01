import type { ChatOrigin } from "../../protocol/types.js";
import { CONTROL_CHARACTER, CONTROL_CHARACTER_EXCEPT_LINE_BREAKS } from "../../foundation/control-characters.js";

export const MAX_ID_BYTES = 256;
export const MAX_NAME_BYTES = 512;
const ORIGIN_KINDS = new Set(["user", "subagent", "extension", "process", "gateway", "assistant", "unknown"] as const);
const ORIGIN_CONFIDENCE = new Set(["boundary", "receipt", "adapter", "unknown"] as const);

export function validText(value: unknown, bytes: number, allowNewlines = false): value is string {
  const controls = allowNewlines ? CONTROL_CHARACTER_EXCEPT_LINE_BREAKS : CONTROL_CHARACTER;
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= bytes
    && !controls.test(value);
}

const UTC_MILLISECONDS = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
const COMMON_YEAR_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function validTimestamp(value: unknown): value is string {
  if (!validText(value, 64)) return false;
  if (UTC_MILLISECONDS.test(value)
      && Number(value.slice(8, 10)) <= COMMON_YEAR_DAYS[Number(value.slice(5, 7)) - 1]!) return true;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function validOrigin(value: unknown): value is ChatOrigin {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const origin = value as Record<string, unknown>;
  return ORIGIN_KINDS.has(origin.kind as ChatOrigin["kind"])
    && ORIGIN_CONFIDENCE.has(origin.confidence as ChatOrigin["confidence"])
    && (origin.ownerId === undefined || validText(origin.ownerId, MAX_ID_BYTES))
    && (origin.title === undefined || validText(origin.title, MAX_NAME_BYTES))
    && Object.keys(origin).every(key => ["kind", "confidence", "ownerId", "title"].includes(key));
}
