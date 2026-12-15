import { DurableObject } from "cloudflare:workers";
import type { Env } from "./contracts";
import { base64Url, ownedBuffer, pemBytes, sha256, utf8 } from "./crypto";

const TOKEN_LIFETIME_MS = 40 * 60 * 1000;
const STORAGE_KEY = "apns";

export const PROVIDER_TOKEN_NAME = "apns-provider-token";

export interface IssuedProviderToken {
  token: string;
  expiresAt: number;
}

interface StoredProviderToken extends IssuedProviderToken {
  fingerprint: string;
}

export class ProviderToken extends DurableObject<Env> {
  async current(): Promise<IssuedProviderToken> {
    const fingerprint = await keyFingerprint(this.env);
    const fresh = this.fresh(fingerprint);
    if (fresh) return fresh;
    return this.ctx.blockConcurrencyWhile(async () => {
      const raced = this.fresh(fingerprint);
      if (raced) return raced;
      const issuedAt = Date.now();
      const stored: StoredProviderToken = {
        fingerprint,
        token: await signProviderToken(this.env, Math.floor(issuedAt / 1000)),
        expiresAt: issuedAt + TOKEN_LIFETIME_MS,
      };
      this.ctx.storage.kv.put(STORAGE_KEY, stored);
      return { token: stored.token, expiresAt: stored.expiresAt };
    });
  }

  async invalidate(token: string): Promise<void> {
    if (this.ctx.storage.kv.get<StoredProviderToken>(STORAGE_KEY)?.token === token) this.ctx.storage.kv.delete(STORAGE_KEY);
  }

  private fresh(fingerprint: string): IssuedProviderToken | undefined {
    const stored = this.ctx.storage.kv.get<StoredProviderToken>(STORAGE_KEY);
    if (stored?.fingerprint !== fingerprint || stored.expiresAt <= Date.now()) return undefined;
    return { token: stored.token, expiresAt: stored.expiresAt };
  }
}

async function keyFingerprint(env: Env): Promise<string> {
  return base64Url(await sha256(utf8(JSON.stringify([env.APNS_TEAM_ID, env.APNS_KEY_ID, env.APNS_KEY_P8]))));
}

async function signProviderToken(env: Env, issuedAt: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBytes(env.APNS_KEY_P8).buffer as ArrayBuffer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID }));
  const claims = base64Url(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: issuedAt }));
  const signingInput = `${header}.${claims}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    ownedBuffer(utf8(signingInput)),
  ));
  return `${signingInput}.${base64Url(signature)}`;
}
