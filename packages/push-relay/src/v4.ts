import { V4_GRANT_PATH_PREFIX, type Env, type PushRoute, type SignedRequest } from "./contracts";
import { base64Url, concatBytes, constantTimeEqual, decodeBase64Url, hexBytes, hmacHex, randomOpaqueId } from "./crypto";
import { installationIdFor, type ShardReply } from "./installation-registry";
import { json } from "./response";
import { isCanonicalKeyId, isOpaqueId, validateChallengeRequest, validateRegistration, validateSealedNotification } from "./validation";

const CHALLENGE_TTL_SECONDS = 5 * 60;
const CHALLENGE = /^[A-Za-z0-9_-]{48}$/;
const GRANT_ID = /^[A-Za-z0-9_-]{86}$/;
const INSTALLATION_ID_LENGTH = 43;

export async function issueChallenge(env: Env, request: Request, body: Uint8Array): Promise<Response> {
  if (!env.CHALLENGE_SECRET) return json({ error: "service_not_configured" }, 503);
  const caller = request.headers.get("cf-connecting-ip") ?? "";
  if (!(await env.CHALLENGE_LIMITER.limit({ key: caller })).success) return json({ error: "rate_limited" }, 429);
  const parsed = validateChallengeRequest(parseJson(body));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const challengeId = randomOpaqueId();
  const expiresAt = Math.floor(Date.now() / 1000) + CHALLENGE_TTL_SECONDS;
  const expiry = new Uint8Array(4);
  new DataView(expiry.buffer).setUint32(0, expiresAt);
  const mac = await challengeMac(env.CHALLENGE_SECRET, { challengeId, ...parsed.value }, expiresAt);
  return json({
    version: 1,
    challengeId,
    challenge: base64Url(concatBytes(expiry, mac)),
    expiresAt: new Date(expiresAt * 1000).toISOString(),
  });
}

export async function registerInstallation(env: Env, request: Request, body: Uint8Array): Promise<Response> {
  if (!env.CHALLENGE_SECRET || !env.APPLE_TEAM_ID) return json({ error: "service_not_configured" }, 503);
  const parsed = validateRegistration(parseJson(body));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const registration = parsed.value;
  if (!isCanonicalKeyId(registration.keyId)) return json({ error: "invalid_registration" }, 400);
  const expiresAt = await verifiedChallengeExpiry(env.CHALLENGE_SECRET, registration);
  if (typeof expiresAt === "string") return json({ error: "invalid_attestation", reason: expiresAt }, 401);
  const installationId = await installationIdFor(registration.keyId);
  try {
    const shard = env.INSTALLATION_REGISTRY.get(env.INSTALLATION_REGISTRY.idFromName(installationId));
    const outcome = await shard.register(registration, installationId, expiresAt);
    if (outcome.ok) return json(outcome.result, 201);
    const caller = request.headers.get("cf-connecting-ip") ?? "";
    if (outcome.reason && (await env.CHALLENGE_LIMITER.limit({ key: `registration-refused:${caller}` })).success) {
      env.RELAY_METRICS.writeDataPoint({ blobs: ["registration_refused", outcome.reason, registration.route, "v4"], doubles: [1] });
    }
    return json({ error: outcome.error, ...(outcome.reason ? { reason: outcome.reason } : {}) }, outcome.status);
  } catch {
    return json({ error: "temporarily_unavailable" }, 503);
  }
}

export async function dispatchNotification(env: Env, request: Request, body: Uint8Array): Promise<Response> {
  const parsed = validateSealedNotification(parseJson(body));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const signed = {
    grantId: request.headers.get("x-tron-grant-id") ?? "",
    timestamp: request.headers.get("x-tron-timestamp") ?? "",
    requestId: request.headers.get("x-tron-request-id") ?? "",
    signature: request.headers.get("x-tron-signature") ?? "",
  } satisfies SignedRequest;
  if (!signed.grantId || !signed.timestamp || !signed.signature || !isOpaqueId(signed.requestId) || signed.requestId !== parsed.value.requestId) {
    return json({ error: "invalid_authentication_headers" }, 401);
  }
  if (!GRANT_ID.test(signed.grantId)) return json({ error: "invalid_signature" }, 401);
  return shardReply(() => shardOf(env, signed.grantId).dispatch(signed, body, parsed.value));
}

export async function revokeGrant(env: Env, request: Request, path: string): Promise<Response> {
  const grantId = path.slice(V4_GRANT_PATH_PREFIX.length);
  const signed = {
    timestamp: request.headers.get("x-tron-timestamp") ?? "",
    requestId: request.headers.get("x-tron-request-id") ?? "",
    signature: request.headers.get("x-tron-signature") ?? "",
  };
  if (!signed.timestamp || !signed.signature || !isOpaqueId(signed.requestId)) return json({ error: "invalid_authentication_headers" }, 401);
  return shardReply(() => shardOf(env, grantId).revoke(grantId, signed));
}

export function isV4GrantPath(path: string): boolean {
  return path.startsWith(V4_GRANT_PATH_PREFIX) && GRANT_ID.test(path.slice(V4_GRANT_PATH_PREFIX.length));
}

function shardOf(env: Env, grantId: string) {
  return env.INSTALLATION_REGISTRY.get(env.INSTALLATION_REGISTRY.idFromName(grantId.slice(0, INSTALLATION_ID_LENGTH)));
}

async function shardReply(call: () => Promise<ShardReply>): Promise<Response> {
  try {
    const reply = await call();
    return json(reply.body, reply.status);
  } catch {
    return json({ error: "temporarily_unavailable" }, 503);
  }
}

async function verifiedChallengeExpiry(secret: string, claim: { challengeId: string; route: PushRoute; keyId: string; challenge: string }): Promise<number | "challenge_mismatch" | "challenge_expired"> {
  if (!CHALLENGE.test(claim.challenge)) return "challenge_mismatch";
  const bytes = decodeBase64Url(claim.challenge);
  const expiresAt = new DataView(bytes.buffer).getUint32(0);
  const expected = await challengeMac(secret, claim, expiresAt);
  if (!constantTimeEqual(expected, bytes.subarray(4))) return "challenge_mismatch";
  return expiresAt < Math.floor(Date.now() / 1000) ? "challenge_expired" : expiresAt;
}

async function challengeMac(secret: string, claim: { challengeId: string; route: PushRoute; keyId: string }, expiresAt: number): Promise<Uint8Array> {
  return hexBytes(await hmacHex(secret, `tron-challenge-v4\n${claim.challengeId}\n${claim.route}\n${claim.keyId}\n${expiresAt}`));
}

function parseJson(body: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder().decode(body)); } catch { return undefined; }
}
