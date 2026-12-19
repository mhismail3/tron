import { DurableObject } from "cloudflare:workers";
import { sendToApns } from "./apns";
import { AttestationRejected, verifyAssertion, verifyAttestation } from "./app-attest";
import { verifyGrantSignature } from "./authentication";
import {
  ACTIVE_PROVIDER_ATTEMPT_SECONDS,
  ALERT_CONDITIONS,
  DAILY_LIMIT,
  DISABLED_RETENTION_SECONDS,
  HOURLY_LIMIT,
  IDLE_RETENTION_SECONDS,
  INSTALLATION_DAILY_LIMIT,
  INSTALLATION_HOURLY_LIMIT,
  MAX_GRANTS_PER_INSTALLATION,
  OUTBOX_RETRY_SECONDS,
  RECEIPT_RETENTION_SECONDS,
  REGISTRATION_HOURLY_LIMIT,
  ROUTES,
  V4_GRANT_PATH_PREFIX,
  V4_NOTIFICATIONS_PATH,
  type AlertCondition,
  type Env,
  type InstallationRegistration,
  type PushRoute,
  type RegistrationResult,
  type RelayResult,
  type SealedNotificationRequest,
  type SignedRequest,
} from "./contracts";
import { base64Url, canonicalRegistration, randomOpaqueId, sha256, utf8 } from "./crypto";
import { tokenIndexName } from "./token-index";

const DAY_SECONDS = 24 * 60 * 60;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS installation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    installation_id TEXT NOT NULL,
    route TEXT NOT NULL,
    public_key_spki TEXT NOT NULL,
    apns_token TEXT NOT NULL,
    assertion_counter INTEGER NOT NULL,
    registered_at INTEGER NOT NULL,
    claim_pending INTEGER NOT NULL DEFAULT 1,
    registration_window INTEGER NOT NULL DEFAULT 0,
    registration_count INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL,
    disabled_at INTEGER,
    hourly_window INTEGER NOT NULL DEFAULT 0,
    hourly_count INTEGER NOT NULL DEFAULT 0,
    daily_window INTEGER NOT NULL DEFAULT 0,
    daily_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS grants (
    grant_id TEXT PRIMARY KEY,
    binding_hash TEXT NOT NULL UNIQUE,
    secret TEXT NOT NULL,
    disabled_at INTEGER,
    hourly_window INTEGER NOT NULL DEFAULT 0,
    hourly_count INTEGER NOT NULL DEFAULT 0,
    daily_window INTEGER NOT NULL DEFAULT 0,
    daily_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS consumed_challenges (
    challenge_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS relay_requests (
    request_id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    response_json TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS relay_requests_updated_idx ON relay_requests(updated_at);
`;

export type RegistrationOutcome =
  | { ok: true; result: RegistrationResult }
  | { ok: false; status: 401 | 409 | 429 | 503; error: string; reason?: string };

export interface ShardReply {
  status: number;
  body: unknown;
}

type Admission =
  | { refused: ShardReply }
  | { settled: RelayResult; route: PushRoute }
  | { send: { route: PushRoute; apnsToken: string } };

interface StoredInstallation extends Record<string, SqlStorageValue> {
  installation_id: string;
  route: PushRoute;
  public_key_spki: string;
  apns_token: string;
  assertion_counter: number;
  registered_at: number;
  claim_pending: number;
  registration_window: number;
  registration_count: number;
  last_used_at: number;
  disabled_at: number | null;
  hourly_window: number;
  hourly_count: number;
  daily_window: number;
  daily_count: number;
}

interface StoredGrant extends Record<string, SqlStorageValue> {
  grant_id: string;
  secret: string;
  disabled_at: number | null;
  hourly_window: number;
  hourly_count: number;
  daily_window: number;
  daily_count: number;
}

interface Receipt extends Record<string, SqlStorageValue> {
  grant_id: string;
  body_hash: string;
  state: string;
  response_json: string | null;
  updated_at: number;
}

export async function installationIdFor(keyId: string): Promise<string> {
  return base64Url(await sha256(utf8(`tron-installation-v1${keyId}`)));
}

export class InstallationRegistry extends DurableObject<Env> {
  async register(registration: InstallationRegistration, installationId: string, challengeExpiresAt: number): Promise<RegistrationOutcome> {
    if (this.consumed(registration.challengeId)) return refused(401, "invalid_attestation", "challenge_replayed");
    const existing = this.installation();
    if (existing && !this.admitRegistration(existing)) return refused(429, "rate_limited");
    const route = ROUTES[registration.route];
    const appId = `${this.env.APPLE_TEAM_ID}.${route.bundleId}`;
    const clientDataHash = await sha256(canonicalRegistration(registration));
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
        if (!existing || existing.route !== registration.route || existing.disabled_at !== null) {
          throw new AttestationRejected("unknown_attestation_key");
        }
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
      if (error instanceof AttestationRejected) return refused(401, "invalid_attestation", error.message);
      throw error;
    }

    const now = epochSeconds();
    const outcome = this.ctx.storage.transactionSync((): RegistrationOutcome => {
      const current = this.installation();
      const superseded = registration.proof === "attestation"
        ? current !== undefined
        : !current || current.route !== registration.route || current.disabled_at !== null
          || Number(current.assertion_counter) >= counter;
      if (challengeExpiresAt < now || this.consumed(registration.challengeId) || superseded) {
        return refused(409, "registration_conflict");
      }
      const sql = this.ctx.storage.sql;
      sql.exec(SCHEMA);
      const grant = sql.exec<StoredGrant>(
        "SELECT grant_id, secret, disabled_at FROM grants WHERE binding_hash = ?", registration.bindingHash,
      ).toArray()[0];
      const grantCount = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM grants").one().count;
      if (!grant && Number(grantCount) >= MAX_GRANTS_PER_INSTALLATION) return refused(503, "temporarily_unavailable");

      sql.exec("DELETE FROM consumed_challenges WHERE expires_at < ?", now);
      sql.exec("INSERT INTO consumed_challenges (challenge_id, expires_at) VALUES (?, ?)", registration.challengeId, challengeExpiresAt);
      if (registration.proof === "attestation") {
        sql.exec(
          `INSERT INTO installation (singleton, installation_id, route, public_key_spki, apns_token, assertion_counter, registered_at,
           registration_window, registration_count, last_used_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          installationId, registration.route, publicKeySpki, registration.apnsToken, counter, Date.now(),
          Math.floor(now / 3600) * 3600, now,
        );
      } else {
        sql.exec(
          "UPDATE installation SET apns_token = ?, assertion_counter = ?, registered_at = ?, claim_pending = 1, last_used_at = ? WHERE singleton = 1",
          registration.apnsToken, counter, Date.now(), now,
        );
      }
      let grantId = grant?.grant_id;
      let grantSecret = grant?.secret;
      if (!grant || grant.disabled_at !== null) {
        grantId = `${installationId}${randomOpaqueId(32)}`;
        grantSecret = randomOpaqueId(32);
        if (grant) {
          sql.exec(
            `UPDATE grants SET grant_id = ?, secret = ?, disabled_at = NULL,
             hourly_window = 0, hourly_count = 0, daily_window = 0, daily_count = 0 WHERE grant_id = ?`,
            grantId, grantSecret, grant.grant_id,
          );
        } else {
          sql.exec("INSERT INTO grants (grant_id, binding_hash, secret) VALUES (?, ?, ?)", grantId, registration.bindingHash, grantSecret);
        }
      }
      return {
        ok: true,
        result: { version: 1, installationId, grantId: grantId!, grantSecret: grantSecret!, route: registration.route },
      };
    });
    if (outcome.ok) {
      await this.armBy(now + IDLE_RETENTION_SECONDS);
      if (!(await this.claimToken())) await this.armBy(epochSeconds() + OUTBOX_RETRY_SECONDS);
    }
    return outcome;
  }

  async dispatch(signed: SignedRequest, body: Uint8Array, notification: SealedNotificationRequest): Promise<ShardReply> {
    const grant = this.grant(signed.grantId);
    const authentication = grant && grant.disabled_at === null
      ? await verifyGrantSignature({
        secret: grant.secret, method: "POST", path: V4_NOTIFICATIONS_PATH,
        timestamp: signed.timestamp, requestId: signed.requestId, body, provided: signed.signature,
      })
      : undefined;
    if (!authentication) return { status: 401, body: { error: "invalid_signature" } };
    const admission = this.ctx.storage.transactionSync(() =>
      this.admit(signed.requestId, signed.grantId, authentication.bodyHash, notification));
    if ("refused" in admission) return admission.refused;
    await this.armBy(epochSeconds() + RECEIPT_RETENTION_SECONDS);
    if ("settled" in admission) return { status: 200, body: this.recorded(admission.route, admission.settled) };

    const { route, apnsToken } = admission.send;
    let result: RelayResult;
    try {
      result = await sendToApns(this.env, notification, {
        deviceToken: apnsToken, topic: ROUTES[route].topic, environment: ROUTES[route].apnsEnvironment,
      });
    } catch {
      result = { status: "retryable", reason: "relay_transport_error", retryAfterSeconds: 30 };
    }
    const outcome = this.ctx.storage.transactionSync(() => this.finish(signed.requestId, apnsToken, result));
    if (outcome.status === "invalid_token") await this.armBy(epochSeconds() + DISABLED_RETENTION_SECONDS);
    return { status: 200, body: this.recorded(route, outcome) };
  }

  async revoke(grantId: string, signed: Omit<SignedRequest, "grantId">): Promise<ShardReply> {
    const grant = this.grant(grantId);
    if (!grant) return { status: 404, body: { error: "not_found" } };
    const authentication = await verifyGrantSignature({
      secret: grant.secret, method: "DELETE", path: `${V4_GRANT_PATH_PREFIX}${grantId}`,
      timestamp: signed.timestamp, requestId: signed.requestId, body: new Uint8Array(), provided: signed.signature,
    });
    if (!authentication) return { status: 401, body: { error: "invalid_signature" } };
    const now = epochSeconds();
    this.ctx.storage.sql.exec("UPDATE grants SET disabled_at = ? WHERE grant_id = ? AND disabled_at IS NULL", now, grantId);
    await this.armBy(now + DISABLED_RETENTION_SECONDS);
    return { status: 200, body: { version: 1, revoked: true } };
  }

  async alertOperator(condition: AlertCondition): Promise<number> {
    if (!ALERT_CONDITIONS.includes(condition)) return 400;
    const installation = this.installation();
    if (!installation || installation.disabled_at !== null) return 404;
    const key = `operator-alert:${condition}`;
    const now = epochSeconds();
    const last = this.ctx.storage.kv.get<number>(key);
    if (last !== undefined && now - last < 3600) return 200;
    const route = ROUTES[installation.route];
    const result = await sendToApns(this.env, {
      condition, requestId: randomOpaqueId(), expiresAt: new Date((now + 3600) * 1000).toISOString(),
    }, { deviceToken: installation.apns_token, topic: route.topic, environment: route.apnsEnvironment });
    if (result.status !== "accepted_by_apns") return 502;
    this.ctx.storage.kv.put(key, now);
    return 200;
  }

  async disableToken(tokenName: string, displacedAt: number): Promise<void> {
    const installation = this.installation();
    if (!installation || installation.disabled_at !== null || await tokenIndexName(installation.apns_token) !== tokenName) return;
    const now = epochSeconds();
    const disabled = this.ctx.storage.transactionSync(() => {
      const current = this.installation();
      if (!current || current.disabled_at !== null || current.apns_token !== installation.apns_token
        || Number(current.registered_at) > displacedAt) return false;
      this.ctx.storage.sql.exec("UPDATE installation SET disabled_at = ?", now);
      this.ctx.storage.sql.exec("UPDATE grants SET disabled_at = ? WHERE disabled_at IS NULL", now);
      return true;
    });
    if (disabled) await this.armBy(now + DISABLED_RETENTION_SECONDS);
  }

  async holdsToken(tokenName: string): Promise<boolean> {
    const installation = this.installation();
    return installation !== undefined && installation.disabled_at === null && await tokenIndexName(installation.apns_token) === tokenName;
  }

  async alarm(): Promise<void> {
    const claimed = await this.claimToken();
    const installation = this.installation();
    if (!installation) return;
    const now = epochSeconds();
    const expiresAt = installation.disabled_at === null
      ? Number(installation.last_used_at) + IDLE_RETENTION_SECONDS
      : Number(installation.disabled_at) + DISABLED_RETENTION_SECONDS;
    if (expiresAt <= now) {
      await this.ctx.storage.deleteAll();
      return;
    }
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM relay_requests WHERE updated_at <= ?", now - RECEIPT_RETENTION_SECONDS);
    sql.exec("DELETE FROM grants WHERE disabled_at <= ?", now - DISABLED_RETENTION_SECONDS);
    const oldestReceipt = sql.exec<{ at: number | null }>("SELECT MIN(updated_at) AS at FROM relay_requests").one().at;
    const oldestRevocation = sql.exec<{ at: number | null }>("SELECT MIN(disabled_at) AS at FROM grants").one().at;
    const next = Math.min(
      expiresAt,
      oldestReceipt === null ? Infinity : Number(oldestReceipt) + RECEIPT_RETENTION_SECONDS,
      oldestRevocation === null ? Infinity : Number(oldestRevocation) + DISABLED_RETENTION_SECONDS,
    );
    await this.ctx.storage.setAlarm(Math.min(Math.max(next, now + DAY_SECONDS), claimed ? Infinity : now + OUTBOX_RETRY_SECONDS) * 1000);
  }

  private admitRegistration(installation: StoredInstallation): boolean {
    const hour = Math.floor(epochSeconds() / 3600) * 3600;
    const count = Number(installation.registration_window) === hour ? Number(installation.registration_count) : 0;
    if (count >= REGISTRATION_HOURLY_LIMIT) return false;
    this.ctx.storage.sql.exec("UPDATE installation SET registration_window = ?, registration_count = ? WHERE singleton = 1", hour, count + 1);
    return true;
  }

  private async claimToken(): Promise<boolean> {
    const installation = this.installation();
    if (!installation || Number(installation.claim_pending) === 0 || installation.disabled_at !== null) return true;
    const tokenName = await tokenIndexName(installation.apns_token);
    try {
      const index = this.env.TOKEN_INDEX.get(this.env.TOKEN_INDEX.idFromName(tokenName));
      await index.claim(tokenName, installation.installation_id, Number(installation.registered_at));
    } catch {
      return false;
    }
    if (this.created()) {
      this.ctx.storage.sql.exec(
        "UPDATE installation SET claim_pending = 0 WHERE registered_at = ? AND apns_token = ?", installation.registered_at, installation.apns_token,
      );
    }
    return true;
  }

  private admit(requestId: string, grantId: string, bodyHash: string, notification: SealedNotificationRequest): Admission {
    const grant = this.grant(grantId);
    if (!grant || grant.disabled_at !== null) return { refused: { status: 401, body: { error: "invalid_signature" } } };
    const installation = this.installation();
    if (!installation || installation.disabled_at !== null) {
      return { refused: { status: 410, body: { error: "installation_unavailable" } } };
    }
    const route = installation.route;
    const sql = this.ctx.storage.sql;
    const now = epochSeconds();
    sql.exec("UPDATE installation SET last_used_at = ? WHERE last_used_at <= ?", now, now - DAY_SECONDS);
    sql.exec("DELETE FROM relay_requests WHERE updated_at <= ?", now - RECEIPT_RETENTION_SECONDS);
    const existing = sql.exec<Receipt>(
      "SELECT grant_id, body_hash, state, response_json, updated_at FROM relay_requests WHERE request_id = ?", requestId,
    ).toArray()[0];
    if (existing) {
      if (existing.grant_id !== grantId || existing.body_hash !== bodyHash) {
        return { settled: { status: "permanent_failure", reason: "request_id_conflict" }, route };
      }
      if (existing.state === "in_progress") {
        return {
          settled: Math.max(0, now - Number(existing.updated_at)) <= ACTIVE_PROVIDER_ATTEMPT_SECONDS
            ? { status: "in_progress", reason: "provider_request_in_progress" }
            : { status: "ambiguous", reason: "provider_outcome_unknown" },
          route,
        };
      }
      if (existing.state === "terminal" && existing.response_json) {
        try { return { settled: JSON.parse(existing.response_json) as RelayResult, route }; }
        catch { return { settled: { status: "ambiguous", reason: "ledger_result_invalid" }, route }; }
      }
      sql.exec("UPDATE relay_requests SET state = 'in_progress', response_json = NULL, updated_at = ? WHERE request_id = ?", now, requestId);
      return { send: { route, apnsToken: installation.apns_token } };
    }

    const hour = Math.floor(now / 3600) * 3600;
    const day = Math.floor(now / 86400) * 86400;
    const window = (row: StoredGrant | StoredInstallation) => ({
      hourly: Number(row.hourly_window) === hour ? Number(row.hourly_count) : 0,
      daily: Number(row.daily_window) === day ? Number(row.daily_count) : 0,
    });
    const grantUse = window(grant);
    const installationUse = window(installation);
    const dailyExempt = notification.notificationKind === "ask" || notification.notificationKind === "explicit";
    const hourlyLimited = grantUse.hourly >= HOURLY_LIMIT || installationUse.hourly >= INSTALLATION_HOURLY_LIMIT;
    const dailyLimited = !dailyExempt && (grantUse.daily >= DAILY_LIMIT || installationUse.daily >= INSTALLATION_DAILY_LIMIT);
    if (hourlyLimited || dailyLimited) {
      const result: RelayResult = {
        status: "rate_limited",
        reason: hourlyLimited ? "hourly_limit" : "daily_limit",
        retryAfterSeconds: hourlyLimited ? Math.max(1, hour + 3600 - now) : Math.max(1, day + 86400 - now),
      };
      sql.exec(
        "INSERT INTO relay_requests (request_id, grant_id, body_hash, state, response_json, updated_at) VALUES (?, ?, ?, 'terminal', ?, ?)",
        requestId, grantId, bodyHash, JSON.stringify(result), now,
      );
      return { settled: result, route };
    }
    const charge = dailyExempt ? 0 : 1;
    sql.exec(
      "UPDATE grants SET hourly_window = ?, hourly_count = ?, daily_window = ?, daily_count = ? WHERE grant_id = ?",
      hour, grantUse.hourly + 1, day, grantUse.daily + charge, grantId,
    );
    sql.exec(
      "UPDATE installation SET hourly_window = ?, hourly_count = ?, daily_window = ?, daily_count = ? WHERE singleton = 1",
      hour, installationUse.hourly + 1, day, installationUse.daily + charge,
    );
    sql.exec(
      "INSERT INTO relay_requests (request_id, grant_id, body_hash, state, response_json, updated_at) VALUES (?, ?, ?, 'in_progress', NULL, ?)",
      requestId, grantId, bodyHash, now,
    );
    return { send: { route, apnsToken: installation.apns_token } };
  }

  private finish(requestId: string, apnsToken: string, result: RelayResult): RelayResult {
    const sql = this.ctx.storage.sql;
    const now = epochSeconds();
    let outcome = result;
    if (result.status === "invalid_token") {
      const current = this.installation();
      if (current?.disabled_at === null && current.apns_token !== apnsToken) {
        outcome = { status: "retryable", reason: "apns_token_changed", retryAfterSeconds: 30 };
      } else {
        sql.exec("UPDATE installation SET disabled_at = ? WHERE disabled_at IS NULL", now);
        sql.exec("UPDATE grants SET disabled_at = ? WHERE disabled_at IS NULL", now);
      }
    }
    const terminal = outcome.status === "accepted_by_apns" || outcome.status === "permanent_failure" || outcome.status === "invalid_token";
    sql.exec(
      "UPDATE relay_requests SET state = ?, response_json = ?, updated_at = ? WHERE request_id = ?",
      terminal ? "terminal" : "retryable", JSON.stringify(outcome), now, requestId,
    );
    return outcome;
  }

  private recorded(route: PushRoute, result: RelayResult): RelayResult {
    this.env.RELAY_METRICS.writeDataPoint({ blobs: [result.status, result.reason ?? "", route, "v4"], doubles: [1] });
    return result;
  }

  private async armBy(seconds: number): Promise<void> {
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || scheduled > seconds * 1000) await this.ctx.storage.setAlarm(seconds * 1000);
  }

  private installation(): StoredInstallation | undefined {
    if (!this.created()) return undefined;
    return this.ctx.storage.sql.exec<StoredInstallation>("SELECT * FROM installation WHERE singleton = 1").toArray()[0];
  }

  private grant(grantId: string): StoredGrant | undefined {
    if (!this.created()) return undefined;
    return this.ctx.storage.sql.exec<StoredGrant>("SELECT * FROM grants WHERE grant_id = ?", grantId).toArray()[0];
  }

  private consumed(challengeId: string): boolean {
    return this.created()
      && this.ctx.storage.sql.exec("SELECT 1 FROM consumed_challenges WHERE challenge_id = ?", challengeId).toArray().length > 0;
  }

  private created(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'installation'").toArray().length > 0;
  }
}

function epochSeconds(): number { return Math.floor(Date.now() / 1000); }

function refused(status: 401 | 409 | 429 | 503, error: string, reason?: string): RegistrationOutcome {
  return { ok: false, status, error, ...(reason ? { reason } : {}) };
}
