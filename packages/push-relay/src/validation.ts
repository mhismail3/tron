import {
  NOTIFICATION_KINDS,
  ROUTES,
  type InstallationRegistration,
  type PushRoute,
  type SealedNotificationRequest,
} from "./contracts";
import { base64Url, decodeBase64Url } from "./crypto";

const OPAQUE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const HASH = /^[0-9a-f]{64}$/;
const APNS_TOKEN = /^(?:[0-9a-f]{2}){1,256}$/;
const BASE64URL = /^[A-Za-z0-9_-]{16,16384}$/;
const KID_LENGTH = 11;
const SEALED_LENGTH = 1_771;

export function validateRegistration(value: unknown):
  | { ok: true; value: InstallationRegistration }
  | { ok: false; error: string } {
  if (!isRecord(value) || (value.proof !== "attestation" && value.proof !== "assertion")) {
    return { ok: false, error: "invalid_proof" };
  }
  const proofField = value.proof === "attestation" ? "attestationObject" : "assertionObject";
  const allowed = [
    "version", "proof", "challengeId", "challenge", "keyId", "apnsToken", "route", "bindingHash", proofField,
  ];
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    return { ok: false, error: "unknown_field" };
  }
  if (
    value.version !== 1 ||
    !isOpaqueId(value.challengeId) ||
    typeof value.challenge !== "string" || !BASE64URL.test(value.challenge) ||
    !isCanonicalKeyId(value.keyId) ||
    typeof value.apnsToken !== "string" || !APNS_TOKEN.test(value.apnsToken) ||
    !isPushRoute(value.route) ||
    typeof value.bindingHash !== "string" || !HASH.test(value.bindingHash) ||
    typeof value[proofField] !== "string" || !BASE64URL.test(value[proofField])
  ) {
    return { ok: false, error: "invalid_registration" };
  }
  return { ok: true, value: value as unknown as InstallationRegistration };
}

export function validateChallengeRequest(value: unknown):
  | { ok: true; value: { keyId: string; route: PushRoute } }
  | { ok: false; error: string } {
  if (!isRecord(value) || Object.keys(value).some((key) => !["version", "keyId", "route"].includes(key))) {
    return { ok: false, error: "invalid_request" };
  }
  if (value.version !== 1 || !isCanonicalKeyId(value.keyId) || !isPushRoute(value.route)) return { ok: false, error: "invalid_request" };
  return { ok: true, value: { keyId: value.keyId, route: value.route } };
}

function isCanonicalKeyId(value: unknown): value is string {
  return isCanonicalBase64Url(value, 43);
}

function isCanonicalBase64Url(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length && /^[A-Za-z0-9_-]+$/.test(value)
    && base64Url(decodeBase64Url(value)) === value;
}

export function validateSealedNotification(value: unknown, now = Date.now()):
  | { ok: true; value: SealedNotificationRequest }
  | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "invalid_request" };
  const allowed = ["version", "notificationKind", "interruptionLevel", "requestId", "kid", "sealed", "expiresAt"];
  if (Object.keys(value).some((key) => !allowed.includes(key))) return { ok: false, error: "unknown_field" };
  if (
    value.version !== 2 || !isNotificationKind(value.notificationKind)
    || (value.interruptionLevel !== undefined && value.interruptionLevel !== "time-sensitive")
    || !isOpaqueId(value.requestId)
    || !isCanonicalBase64Url(value.kid, KID_LENGTH)
    || !isCanonicalBase64Url(value.sealed, SEALED_LENGTH)
    || !isExpiry(value.expiresAt, now)
  ) {
    return { ok: false, error: "invalid_request" };
  }
  return { ok: true, value: value as unknown as SealedNotificationRequest };
}

function isNotificationKind(value: unknown): boolean {
  return (NOTIFICATION_KINDS as readonly unknown[]).includes(value);
}

function isExpiry(value: unknown, now: number): boolean {
  const expiration = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(expiration) && expiration >= now - 60_000 && expiration <= now + 24 * 60 * 60 * 1000;
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID.test(value);
}

function isPushRoute(value: unknown): value is PushRoute {
  return typeof value === "string" && Object.hasOwn(ROUTES, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
