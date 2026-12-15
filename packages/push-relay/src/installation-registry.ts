import { DurableObject } from "cloudflare:workers";
import { AttestationRejected, verifyAssertion, verifyAttestation } from "./app-attest";
import { ROUTES, type Env, type InstallationRegistration, type PushRoute, type RegistrationResult } from "./contracts";
import { base64Url, canonicalRegistration, randomOpaqueId, sha256, utf8 } from "./crypto";

const MAX_GRANTS_PER_INSTALLATION = 8;

export type RegistrationOutcome =
  | { ok: true; result: RegistrationResult }
  | { ok: false; status: 401 | 409 | 503; error: string };

interface StoredInstallation extends Record<string, SqlStorageValue> {
  route: PushRoute;
  public_key_spki: string;
  assertion_counter: number;
}

interface StoredGrant extends Record<string, SqlStorageValue> {
  grant_id: string;
  secret: string;
}

export async function installationIdFor(keyId: string): Promise<string> {
  return base64Url(await sha256(utf8(`tron-installation-v1${keyId}`)));
}

export class InstallationRegistry extends DurableObject<Env> {
  async register(registration: InstallationRegistration, installationId: string, challengeExpiresAt: number): Promise<RegistrationOutcome> {
    if (this.consumed(registration.challengeId)) return refused(401, "invalid_attestation");
    const route = ROUTES[registration.route];
    const appId = `${this.env.APPLE_TEAM_ID}.${route.bundleId}`;
    const clientDataHash = await sha256(canonicalRegistration(registration));
    const existing = this.installation();
    let publicKeySpki: string;
    let counter: number;
    try {
      if (registration.proof === "attestation") {
        if (existing) throw new AttestationRejected("key_already_attested");
        ({ publicKeySpki, counter } = await verifyAttestation({
          attestationObject: registration.attestationObject,
          keyId: registration.keyId,
          clientDataHash,
          appId,
          environment: route.attestationEnvironment,
        }));
      } else {
        if (!existing || existing.route !== registration.route) throw new AttestationRejected("unknown_attestation_key");
        publicKeySpki = existing.public_key_spki;
        counter = await verifyAssertion({
          assertionObject: registration.assertionObject,
          publicKeySpki,
          clientDataHash,
          appId,
          previousCounter: Number(existing.assertion_counter),
        });
      }
    } catch (error) {
      if (error instanceof AttestationRejected) return refused(401, "invalid_attestation");
      throw error;
    }

    return this.ctx.storage.transactionSync((): RegistrationOutcome => {
      const now = Math.floor(Date.now() / 1000);
      const current = this.installation();
      const superseded = registration.proof === "attestation"
        ? current !== undefined
        : !current || current.route !== registration.route || Number(current.assertion_counter) >= counter;
      if (challengeExpiresAt < now || this.consumed(registration.challengeId) || superseded) {
        return refused(409, "registration_conflict");
      }
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS installation (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          route TEXT NOT NULL,
          public_key_spki TEXT NOT NULL,
          apns_token TEXT NOT NULL,
          assertion_counter INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS grants (
          grant_id TEXT PRIMARY KEY,
          binding_hash TEXT NOT NULL UNIQUE,
          secret TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS consumed_challenges (
          challenge_id TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
      let grant = this.ctx.storage.sql.exec<StoredGrant>(
        "SELECT grant_id, secret FROM grants WHERE binding_hash = ?", registration.bindingHash,
      ).toArray()[0];
      const grantCount = this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM grants").one().count;
      if (!grant && Number(grantCount) >= MAX_GRANTS_PER_INSTALLATION) return refused(503, "temporarily_unavailable");

      this.ctx.storage.sql.exec("DELETE FROM consumed_challenges WHERE expires_at < ?", now);
      this.ctx.storage.sql.exec(
        "INSERT INTO consumed_challenges (challenge_id, expires_at) VALUES (?, ?)", registration.challengeId, challengeExpiresAt,
      );
      if (registration.proof === "attestation") {
        this.ctx.storage.sql.exec(
          "INSERT INTO installation (singleton, route, public_key_spki, apns_token, assertion_counter) VALUES (1, ?, ?, ?, ?)",
          registration.route, publicKeySpki, registration.apnsToken, counter,
        );
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE installation SET apns_token = ?, assertion_counter = ? WHERE singleton = 1", registration.apnsToken, counter,
        );
      }
      if (!grant) {
        grant = { grant_id: `${installationId}${randomOpaqueId(32)}`, secret: randomOpaqueId(32) };
        this.ctx.storage.sql.exec(
          "INSERT INTO grants (grant_id, binding_hash, secret) VALUES (?, ?, ?)", grant.grant_id, registration.bindingHash, grant.secret,
        );
      }
      return {
        ok: true,
        result: { version: 1, installationId, grantId: grant.grant_id, grantSecret: grant.secret, route: registration.route },
      };
    });
  }

  private installation(): StoredInstallation | undefined {
    if (!this.created()) return undefined;
    return this.ctx.storage.sql.exec<StoredInstallation>(
      "SELECT route, public_key_spki, assertion_counter FROM installation WHERE singleton = 1",
    ).toArray()[0];
  }

  private consumed(challengeId: string): boolean {
    return this.created()
      && this.ctx.storage.sql.exec("SELECT 1 FROM consumed_challenges WHERE challenge_id = ?", challengeId).toArray().length > 0;
  }

  private created(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'installation'").toArray().length > 0;
  }
}

function refused(status: 401 | 409 | 503, error: string): RegistrationOutcome {
  return { ok: false, status, error };
}
