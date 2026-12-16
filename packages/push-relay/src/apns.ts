import type { ApnsEnvironment, Env, NotificationKind, NotificationRequest, RelayResult, SealedNotificationRequest } from "./contracts";
import { readBoundedStream, stableProviderId, utf8 } from "./crypto";
import { PROVIDER_TOKEN_NAME, type IssuedProviderToken } from "./provider-token";

const MAX_APNS_PAYLOAD_BYTES = 4096;
const MAX_APNS_RESPONSE_BYTES = 2048;
const TRON_NOTIFICATION_SOUND = "tron-notification.caf";
const GENERIC_ALERT = "Tron has an update. Open Tron to view it.";
const FALLBACK_ALERTS: Readonly<Record<NotificationKind, string>> = {
  ask: "Input needed",
  agent_finished: "A chat finished",
  explicit: GENERIC_ALERT,
  waiting: GENERIC_ALERT,
};

let cachedProviderToken: IssuedProviderToken | undefined;

export async function sendToApns(
  env: Env,
  request: NotificationRequest | SealedNotificationRequest,
  target: { deviceToken: string; topic: string; environment: ApnsEnvironment },
): Promise<RelayResult> {
  if (!env.APNS_KEY_P8 || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) {
    return { status: "permanent_failure", reason: "provider_not_configured" };
  }
  const payload = buildApnsPayload(request);
  if (utf8(payload).byteLength > MAX_APNS_PAYLOAD_BYTES) {
    return { status: "permanent_failure", reason: "payload_too_large" };
  }
  let token: string;
  try {
    token = await providerToken(env);
  } catch {
    return { status: "retryable", reason: "provider_token_error", retryAfterSeconds: 30 };
  }
  const host = target.environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const apnsId = await stableProviderId(request.requestId);
  const expiration = Math.max(0, Math.floor(Date.parse(request.expiresAt) / 1000));
  let response: Response;
  try {
    response = await fetch(`https://${host}/3/device/${target.deviceToken}`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `bearer ${token}`,
        "apns-id": apnsId,
        "apns-topic": target.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(expiration),
        "apns-collapse-id": request.requestId.slice(0, 64),
        "content-type": "application/json",
      },
      body: payload,
    });
  } catch {
    return { status: "retryable", reason: "apns_transport_error", retryAfterSeconds: 30 };
  }
  const responseApnsId = response.headers.get("apns-id") ?? apnsId;
  if (response.ok) return { status: "accepted_by_apns", apnsId: responseApnsId };
  const reason = await sanitizedApnsReason(response);
  if (response.status === 403 && (reason === "InvalidProviderToken" || reason === "ExpiredProviderToken")) {
    cachedProviderToken = undefined;
    try { await env.PROVIDER_TOKEN.getByName(PROVIDER_TOKEN_NAME).invalidate(token); } catch {}
    return { status: "retryable", reason, retryAfterSeconds: 1 };
  }
  if (response.status === 429 || response.status >= 500) {
    const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
    return { status: "retryable", reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic" || reason === "Unregistered" || reason === "ExpiredToken") {
    return { status: "invalid_token", reason };
  }
  return { status: "permanent_failure", reason };
}

function buildApnsPayload(request: NotificationRequest | SealedNotificationRequest): string {
  const interruptionLevel = request.interruptionLevel ? { "interruption-level": request.interruptionLevel }
    : request.notificationKind === "waiting" ? { "interruption-level": "passive" } : {};
  if (request.version === 2) {
    return JSON.stringify({
      aps: {
        alert: { title: "Tron", body: FALLBACK_ALERTS[request.notificationKind] },
        sound: TRON_NOTIFICATION_SOUND,
        "mutable-content": 1,
        ...interruptionLevel,
      },
      tron: {
        requestId: request.requestId,
        kid: request.kid,
        kind: request.notificationKind,
        level: request.interruptionLevel ?? "",
        expiresAt: request.expiresAt,
        sealed: request.sealed,
      },
    });
  }
  return JSON.stringify({
    aps: {
      alert: { title: request.title ?? "Tron", body: request.message },
      sound: TRON_NOTIFICATION_SOUND,
      ...interruptionLevel,
      ...(request.sessionId ? { "thread-id": request.sessionId } : {}),
    },
    tron: { kind: "agent_notification", requestId: request.requestId },
    ...(request.sessionId && request.machineId
      ? { sessionId: request.sessionId, machineId: request.machineId }
      : {}),
    ...(request.decisions ? { decisions: request.decisions } : {}),
  });
}

async function providerToken(env: Env): Promise<string> {
  if (cachedProviderToken && cachedProviderToken.expiresAt > Date.now()) return cachedProviderToken.token;
  cachedProviderToken = await env.PROVIDER_TOKEN.getByName(PROVIDER_TOKEN_NAME).current();
  return cachedProviderToken.token;
}

async function sanitizedApnsReason(response: Response): Promise<string> {
  try {
    const read = await readBoundedStream(response.body, MAX_APNS_RESPONSE_BYTES);
    if (!read.ok) return `http_${response.status}`;
    const value = JSON.parse(new TextDecoder().decode(read.bytes)) as { reason?: unknown };
    return typeof value.reason === "string" ? sanitizeReason(value.reason) : `http_${response.status}`;
  } catch {
    return `http_${response.status}`;
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, 900) : undefined;
}

function sanitizeReason(value: string): string {
  return [...value].filter((character) => /[A-Za-z0-9_-]/.test(character)).slice(0, 96).join("") || "provider_failure";
}
