import type { Env, PushRoute } from "./contracts";
import { base64Url, concatBytes, constantTimeEqual, decodeBase64Url, hexBytes, hmacHex, randomOpaqueId } from "./crypto";
import { installationIdFor } from "./installation-registry";
import { json } from "./response";
import { isCanonicalKeyId, validateChallengeRequest, validateRegistration } from "./validation";

const CHALLENGE_TTL_SECONDS = 5 * 60;
const CHALLENGE = /^[A-Za-z0-9_-]{48}$/;

export async function issueChallenge(env: Env, body: Uint8Array): Promise<Response> {
  if (!env.CHALLENGE_SECRET) return json({ error: "service_not_configured" }, 503);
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

export async function registerInstallation(env: Env, body: Uint8Array): Promise<Response> {
  if (!env.CHALLENGE_SECRET || !env.APPLE_TEAM_ID) return json({ error: "service_not_configured" }, 503);
  const parsed = validateRegistration(parseJson(body));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const registration = parsed.value;
  if (!isCanonicalKeyId(registration.keyId)) return json({ error: "invalid_registration" }, 400);
  const expiresAt = await verifiedChallengeExpiry(env.CHALLENGE_SECRET, registration);
  if (expiresAt === undefined) return json({ error: "invalid_attestation" }, 401);
  const installationId = await installationIdFor(registration.keyId);
  try {
    const shard = env.INSTALLATION_REGISTRY.get(env.INSTALLATION_REGISTRY.idFromName(installationId));
    const outcome = await shard.register(registration, installationId, expiresAt);
    return outcome.ok ? json(outcome.result, 201) : json({ error: outcome.error }, outcome.status);
  } catch {
    return json({ error: "temporarily_unavailable" }, 503);
  }
}

async function verifiedChallengeExpiry(secret: string, claim: { challengeId: string; route: PushRoute; keyId: string; challenge: string }): Promise<number | undefined> {
  if (!CHALLENGE.test(claim.challenge)) return undefined;
  const bytes = decodeBase64Url(claim.challenge);
  const expiresAt = new DataView(bytes.buffer).getUint32(0);
  if (expiresAt < Math.floor(Date.now() / 1000)) return undefined;
  const expected = await challengeMac(secret, claim, expiresAt);
  return constantTimeEqual(expected, bytes.subarray(4)) ? expiresAt : undefined;
}

async function challengeMac(secret: string, claim: { challengeId: string; route: PushRoute; keyId: string }, expiresAt: number): Promise<Uint8Array> {
  return hexBytes(await hmacHex(secret, `tron-challenge-v4\n${claim.challengeId}\n${claim.route}\n${claim.keyId}\n${expiresAt}`));
}

function parseJson(body: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder().decode(body)); } catch { return undefined; }
}
