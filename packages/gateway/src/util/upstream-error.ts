import { redact, redactCredentials, redactCredentialField } from "./credential-redaction.js";

export const HANDOFF_EXPIRED = "No one took over within 5 minutes. I stopped. Ask me to offer again.";

export interface UpstreamErrorInfo {
  message: string;
  providerMessage: string;
  category: "overloaded" | "rate-limit" | "usage-limit" | "authentication" | "entitlement" | "forbidden" | "unavailable" | "network" | "timeout" | "aborted" | "not-found" | "unknown";
  type?: string;
  requestId?: string;
  httpStatus?: number;
}

const UPSTREAM_QUOTA = /GoUsageLimitError|FreeUsageLimitError|usage.?limit|insufficient_quota|quota exceeded|out of budget|out of extra usage|subscription_sharing_usage_limit_exceeded|available balance/iu;
const UPSTREAM_RATE_LIMIT = /\b429\b|rate.?limit|too many requests/iu;

export interface UpstreamLimit { kind: "quota" | "rate-limit"; until?: number }

export function isUsageLimitError(text: string | undefined): boolean {
  return typeof text === "string" && upstreamLimit(text, 0) !== undefined;
}

export function upstreamLimit(raw: string, now: number): UpstreamLimit | undefined {
  const kind = limitKind(raw);
  if (!kind) return undefined;
  const until = limitEnd(raw, now);
  return until === undefined ? { kind } : { kind, until };
}

function limitKind(text: string): UpstreamLimit["kind"] | undefined {
  const quota = UPSTREAM_QUOTA.test(text);
  if (!quota && !UPSTREAM_RATE_LIMIT.test(text)) return undefined;
  return quota || /quota/iu.test(text) ? "quota" : "rate-limit";
}

function limitEnd(raw: string, now: number): number | undefined {
  const reset = raw.match(/\bresets?_?at"?\s*[:=]\s*"?([^",}\s]+)/iu)?.[1];
  if (reset) {
    const value = Number(reset);
    const at = Number.isFinite(value) ? (value < 1e12 ? value * 1_000 : value) : Date.parse(reset);
    if (Number.isFinite(at)) return at;
  }
  const header = raw.match(/\bretry[-_]after([-_]ms)?"?\s*[:=]?\s*"?(\d+(?:\.\d+)?)/iu);
  if (header) return now + Number(header[2]) * (header[1] ? 1 : 1_000);
  const phrase = raw.match(/\b(?:server requested|try again|retry)(?:\s+(?:in|after))?\s*~?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/iu);
  if (!phrase) return undefined;
  const unit = phrase[2]!.toLowerCase();
  return now + Number(phrase[1]) * (unit === "ms" || unit.startsWith("milli") ? 1 : { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit[0]!]!);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function redactedUpstreamError(raw: string): string {
  const start = raw.indexOf("{");
  if (start >= 0) {
    try {
      const value: unknown = JSON.parse(raw.slice(start));
      const clean = JSON.stringify(value, redactCredentialField);
      return redactCredentials(raw.slice(0, start)) + clean;
    } catch { }
  }
  return redactCredentials(redact(raw));
}

export function upstreamAccountRefusal(body: unknown): "entitlement" | "credential" | undefined {
  const type = object(object(body)?.error)?.type;
  if (type === "EntitlementError") return "entitlement";
  if (type === "AuthError") return "credential";
  return undefined;
}

export function upstreamErrorInfo(raw: string, provider: string): UpstreamErrorInfo {
  const safe = redactedUpstreamError(raw);
  let root: Record<string, unknown> | undefined;
  try { root = object(JSON.parse(safe.slice(Math.max(0, safe.indexOf("{"))))); } catch { }
  const error = object(root?.error) ?? root;
  const type = string(error?.type) ?? string(error?.code);
  const message = string(error?.message) ?? string(root?.message) ?? string(root?.error) ?? safe;
  const requestId = string(root?.request_id) ?? string(root?.requestId) ?? string(error?.request_id);
  const statusValue = root?.status ?? root?.statusCode ?? error?.status ?? error?.status_code;
  const numericStatus = typeof statusValue === "number" ? statusValue : typeof statusValue === "string" ? Number(statusValue) : undefined;
  const httpStatus = numericStatus !== undefined && Number.isSafeInteger(numericStatus) && numericStatus >= 400 && numericStatus <= 599 ? numericStatus
    : Number(safe.match(/(?:^|\bHTTP(?:\/\d(?:\.\d)?)?\s*|\bstatus(?:\s+code)?\s*[:=]?\s*)([45]\d\d)\b/iu)?.[1]) || undefined;
  const text = `${type ?? ""} ${message}`;
  const accountRefusal = upstreamAccountRefusal({ error });
  const name = ({ anthropic: "Anthropic", openai: "OpenAI", "openai-codex": "OpenAI", "opencode-go": "OpenCode Go", opencode: "OpenCode" } as Record<string, string>)[provider] ?? (provider || "The provider");
  let category: UpstreamErrorInfo["category"] = "unknown";
  let friendly = message;
  if (accountRefusal === "entitlement") { category = "entitlement"; friendly = `${name} requires an active subscription`; }
  else if (accountRefusal === "credential" || httpStatus === 401 || /authentication_error|invalid_api_key|unauthorized/iu.test(text)) { category = "authentication"; friendly = `Authentication failed for ${name}`; }
  else if (httpStatus === 403 || /permission_error|permission denied|forbidden/iu.test(text)) { category = "forbidden"; friendly = `Access denied by ${name}`; }
  else if (/overload|engine_overloaded/iu.test(text) || httpStatus === 529) { category = "overloaded"; friendly = `${name} is overloaded`; }
  else if (raw === HANDOFF_EXPIRED) category = "aborted";
  else if (/abort|cancelled|canceled/iu.test(text)) { category = "aborted"; friendly = "Request cancelled"; }
  else if (/timeout|timed?\s*out|ETIMEDOUT/iu.test(text)) { category = "timeout"; friendly = `The connection to ${name} timed out`; }
  else if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|network|connection (?:reset|closed|failed)|socket hang up/iu.test(text)) { category = "network"; friendly = `Could not connect to ${name}`; }
  else if (limitKind(text) || httpStatus === 429) {
    category = limitKind(text) === "quota" || /quota|subscription_sharing/iu.test(text) ? "usage-limit" : "rate-limit";
    friendly = category === "usage-limit" ? `Usage limit reached for ${name}` : `Rate limited by ${name}`;
  }
  else if (httpStatus && httpStatus >= 500) { category = "unavailable"; friendly = `${name} is temporarily unavailable`; }
  else if (httpStatus === 404 || /^(?:error\s*:?\s*)?not found\s*:?$/iu.test(message.trim())) { category = "not-found"; friendly = `The selected model was not found by ${name}`; }
  return { message: friendly.slice(0, 512), providerMessage: message.slice(0, 2_048), category, ...(type ? { type: type.slice(0, 256) } : {}), ...(requestId ? { requestId: requestId.slice(0, 256) } : {}), ...(httpStatus ? { httpStatus } : {}) };
}
