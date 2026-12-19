import { createScheduledController, env, listDurableObjectIds, SELF, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { encode } from "cbor-x";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { REGISTRY_NAME, type InstallationRegistration, type SealedNotificationRequest } from "../src/contracts";
import type { InstallationRegistry } from "../src/installation-registry";
import { base64Url, canonicalRegistration, concatBytes, decodeBase64Url, hmacHex, ownedBuffer, sha256, sha256Hex, utf8 } from "../src/crypto";
import worker from "../src/index";
import type { PushRegistry } from "../src/registry";
import { appAttestAuthority, appAttestKey, attest, notification, testGrant } from "./fixtures";

const trust = vi.hoisted(() => ({ rootPem: "" }));
vi.mock("../src/apple-app-attestation-root", () => ({
  get APPLE_APP_ATTESTATION_ROOT_PEM() { return trust.rootPem; },
}));

function rawEcdsaToDer(raw: Uint8Array): Uint8Array {
  function integer(value: Uint8Array): Uint8Array {
    let start = 0;
    while (start < value.byteLength - 1 && value[start] === 0) start += 1;
    let significant: Uint8Array<ArrayBufferLike> = value.slice(start);
    if ((significant[0] & 0x80) !== 0) significant = concatBytes(new Uint8Array([0]), significant);
    return concatBytes(new Uint8Array([0x02, significant.byteLength]), significant);
  }
  const r = integer(raw.slice(0, 32));
  const s = integer(raw.slice(32));
  return concatBytes(new Uint8Array([0x30, r.byteLength + s.byteLength]), r, s);
}

function stub() {
  const id = env.PUSH_REGISTRY.idFromName(REGISTRY_NAME);
  return env.PUSH_REGISTRY.get(id);
}

async function initializeAndSeed(): Promise<void> {
  const response = await SELF.fetch("https://push.test/v3/attestation/challenge", { method: "POST" });
  expect(response.status).toBe(200);
  await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
    const now = Math.floor(Date.now() / 1000);
    state.storage.sql.exec(
      `INSERT INTO installations
       (installation_id, key_id, public_key_spki, route, apns_token, token_hash, assertion_counter, enabled, created_at, updated_at)
       VALUES (?, ?, 'test-spki', 'beta', ?, 'token-hash', 1, 1, ?, ?)`,
      testGrant.installationId, testGrant.keyId, testGrant.deviceToken, now, now,
    );
    state.storage.sql.exec(
      `INSERT INTO grants
       (grant_id, installation_id, binding_hash, secret, enabled, hourly_window, hourly_count, daily_window, daily_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, 0, ?, 0, ?, ?)`,
      testGrant.grantId, testGrant.installationId, testGrant.bindingHash, testGrant.secret,
      Math.floor(now / 3600) * 3600, Math.floor(now / 86400) * 86400, now, now,
    );
  });
}

async function signedNotification(input?: { requestId?: string; message?: string; notificationKind?: "ask" | "explicit" | "agent_finished" | "waiting"; category?: string; decisions?: unknown }): Promise<RequestInit> {
  const requestId = input?.requestId ?? "request-identifier-0001";
  const body = JSON.stringify({
    version: 1,
    kind: "agent_alert",
    notificationKind: input?.notificationKind ?? "agent_finished",
    ...(input?.category !== undefined ? { category: input.category } : {}),
    ...(input?.decisions !== undefined ? { decisions: input.decisions } : {}),
    requestId,
    message: input?.message ?? "Tron needs your input.",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const hash = await sha256Hex(utf8(body));
  const canonical = `POST\n/v3/notifications\n${timestamp}\n${requestId}\n${hash}`;
  const signature = await hmacHex(testGrant.secret, canonical);
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-tron-grant-id": testGrant.grantId,
      "x-tron-timestamp": timestamp,
      "x-tron-request-id": requestId,
      "x-tron-signature": signature,
    },
    body,
  };
}

async function signedRevocation(requestId = "revoke-request-0000001"): Promise<RequestInit> {
  const path = `/v3/grants/${testGrant.grantId}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const bodyHash = await sha256Hex(new Uint8Array());
  const signature = await hmacHex(testGrant.secret, `DELETE\n${path}\n${timestamp}\n${requestId}\n${bodyHash}`);
  return {
    method: "DELETE",
    headers: {
      "x-tron-timestamp": timestamp,
      "x-tron-request-id": requestId,
      "x-tron-signature": signature,
    },
  };
}

async function assertionRegistration(apnsToken = testGrant.deviceToken) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKeySpki = base64Url(new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey)));
  const challengeResponse = await SELF.fetch("https://push.test/v3/attestation/challenge", { method: "POST" });
  const challenge = await challengeResponse.json<{ challengeId: string; challenge: string }>();
  const fields = {
    version: 1 as const,
    challengeId: challenge.challengeId,
    challenge: challenge.challenge,
    keyId: testGrant.keyId,
    apnsToken,
    route: "beta" as const,
    bindingHash: testGrant.bindingHash,
  };
  const clientDataHash = await sha256(canonicalRegistration(fields));
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(await sha256(utf8(`${env.APPLE_TEAM_ID}.com.tron.mobile.beta`)));
  new DataView(authenticatorData.buffer).setUint32(33, 3, false);
  const rawSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keys.privateKey,
    ownedBuffer(concatBytes(authenticatorData, clientDataHash)),
  ));
  const request: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...fields,
      proof: "assertion",
      assertionObject: base64Url(encode({ authenticatorData, signature: rawEcdsaToDer(rawSignature) })),
    }),
  };
  return { publicKeySpki, challenge, fields, request };
}

async function seedAssertionInstallation(
  registration: Awaited<ReturnType<typeof assertionRegistration>>,
): Promise<string> {
  const tokenHash = await sha256Hex(utf8(registration.fields.apnsToken));
  await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
    const now = Math.floor(Date.now() / 1000);
    state.storage.sql.exec(
      `INSERT INTO installations
       (installation_id, key_id, public_key_spki, route, apns_token, token_hash, assertion_counter, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
      "assertion-installation-0001", registration.fields.keyId, registration.publicKeySpki,
      registration.fields.route, registration.fields.apnsToken, tokenHash, now, now,
    );
  });
  return tokenHash;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function seedGrantForAssertion(registration: Awaited<ReturnType<typeof assertionRegistration>>) {
  await initializeAndSeed();
  await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
    state.storage.sql.exec(
      "UPDATE installations SET public_key_spki = ? WHERE installation_id = ?",
      registration.publicKeySpki, testGrant.installationId,
    );
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await reset();
});

describe("v3 Worker boundary", () => {
  test("rejects unknown routes, query strings, wrong methods, and streamed oversize bodies", async () => {
    expect((await SELF.fetch("https://push.test/v2/notification", { method: "POST" })).status).toBe(404);
    expect((await SELF.fetch("https://push.test/v3/notifications", { method: "GET" })).status).toBe(405);
    expect((await SELF.fetch("https://push.test/v3/notifications?target=x", { method: "POST" })).status).toBe(404);
    expect((await SELF.fetch("https://push.test/v3/notifications", { method: "POST", body: "{}" })).status).toBe(415);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(17_000)); controller.close(); } });
    const response = await SELF.fetch("https://push.test/v3/notifications", { method: "POST", body: stream });
    expect(response.status).toBe(413);
  });

  test("does not create a receipt for an unauthenticated notification", async () => {
    await initializeAndSeed();
    const request = await signedNotification({ requestId: "unauthenticated-request-0001" });
    const headers = new Headers(request.headers);
    headers.set("x-tron-signature", "0".repeat(64));
    const response = await SELF.fetch("https://push.test/v3/notifications", { ...request, headers });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_signature" });
    const receipts = await runInDurableObject(stub(), async (_instance: PushRegistry, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM relay_requests").one().count,
    );
    expect(receipts).toBe(0);
  });

  test("replays a terminal APNs outcome without a second provider send", async () => {
    await initializeAndSeed();
    const providerFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200, headers: { "apns-id": "provider-id" } }));
    vi.stubGlobal("fetch", providerFetch);
    const request = await signedNotification();
    const first = await SELF.fetch("https://push.test/v3/notifications", request);
    const second = await SELF.fetch("https://push.test/v3/notifications", request);
    expect(await first.json()).toEqual({ status: "accepted_by_apns", apnsId: "provider-id" });
    expect(await second.json()).toEqual({ status: "accepted_by_apns", apnsId: "provider-id" });
    expect(providerFetch).toHaveBeenCalledTimes(1);
    const providerRequest = providerFetch.mock.calls[0][0] as string;
    const providerInit = providerFetch.mock.calls[0][1];
    expect(providerRequest).toContain("api.sandbox.push.apple.com/3/device/");
    expect(providerRequest).not.toContain(testGrant.grantId);
    expect(providerInit?.redirect).toBeUndefined();
    expect(providerInit?.signal).toBeInstanceOf(AbortSignal);
  });

  test("reports a fresh relay-owned provider attempt as in progress", async () => {
    await initializeAndSeed();
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const requestId = "active-provider-request-0001";
    const request = await signedNotification({ requestId });
    const bodyHash = await sha256Hex(utf8(request.body as string));
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      state.storage.sql.exec(
        `INSERT INTO relay_requests
         (request_id, grant_id, body_hash, state, response_json, quota_charged, updated_at)
         VALUES (?, ?, ?, 'in_progress', NULL, 1, ?)`,
        requestId, testGrant.grantId, bodyHash, Math.floor(Date.now() / 1000),
      );
    });

    const response = await SELF.fetch("https://push.test/v3/notifications", request);
    expect(await response.json()).toEqual({
      status: "in_progress", reason: "provider_request_in_progress",
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("keeps a stale provider attempt terminally ambiguous", async () => {
    await initializeAndSeed();
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const requestId = "stale-provider-request-0001";
    const request = await signedNotification({ requestId });
    const bodyHash = await sha256Hex(utf8(request.body as string));
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      state.storage.sql.exec(
        `INSERT INTO relay_requests
         (request_id, grant_id, body_hash, state, response_json, quota_charged, updated_at)
         VALUES (?, ?, ?, 'in_progress', NULL, 1, ?)`,
        requestId, testGrant.grantId, bodyHash, Math.floor(Date.now() / 1000) - 31,
      );
    });

    const response = await SELF.fetch("https://push.test/v3/notifications", request);
    expect(await response.json()).toEqual({
      status: "ambiguous", reason: "provider_outcome_unknown",
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("rejects request-ID reuse with a different authenticated body", async () => {
    await initializeAndSeed();
    const providerFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const first = await SELF.fetch("https://push.test/v3/notifications", await signedNotification());
    expect((await first.json() as { status: string }).status).toBe("accepted_by_apns");
    const conflict = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ message: "Changed body" }));
    expect(await conflict.json()).toEqual({ status: "permanent_failure", reason: "request_id_conflict" });
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  test.each(["Unregistered", "ExpiredToken"])("disables an installation and all grants after APNs 410 %s", async (reason) => {
    await initializeAndSeed();
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ reason }), { status: 410 })));
    const response = await SELF.fetch("https://push.test/v3/notifications", await signedNotification());
    expect(await response.json()).toEqual({ status: "invalid_token", reason });
    const state = await runInDurableObject(stub(), async (_instance: PushRegistry, durableState) => ({
      installation: durableState.storage.sql.exec<{ enabled: number }>("SELECT enabled FROM installations WHERE installation_id = ?", testGrant.installationId).one().enabled,
      grant: durableState.storage.sql.exec<{ enabled: number }>("SELECT enabled FROM grants WHERE grant_id = ?", testGrant.grantId).one().enabled,
    }));
    expect(state).toEqual({ installation: 0, grant: 0 });
  });

  test("dispatches through different isolates reuse one provider token", async () => {
    const providerFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const target = { deviceToken: testGrant.deviceToken, topic: "com.tron.mobile.beta", environment: "sandbox" as const };
    for (const isolate of ["../src/apns?isolate-a", "../src/apns?isolate-b"]) {
      const { sendToApns }: typeof import("../src/apns") = await import(/* @vite-ignore */ isolate);
      expect((await sendToApns(env, notification, target)).status).toBe("accepted_by_apns");
    }
    const [first, second] = providerFetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"));
    expect(first).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(second).toBe(first);
  });

  test("captures the current APNs token in dispatch admission after concurrent registration", async () => {
    const replacementToken = "cd".repeat(32);
    const registration = await assertionRegistration(replacementToken);
    await seedGrantForAssertion(registration);
    const requestId = "token-capture-request-0001";
    const notification = await signedNotification({ requestId });
    const entered = deferred();
    const release = deferred();
    const providerFetch = vi.fn(async (_url: string | URL | Request) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let frozen = false;
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
      const result = await digest(algorithm, data);
      if (!frozen && new TextDecoder().decode(data) === notification.body) {
        frozen = true;
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    await runInDurableObject(stub(), async (instance: PushRegistry, state) => {
      const pending = instance.fetch(new Request("https://push.test/v3/notifications", notification));
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("Dispatch bypassed body-hash gate"); })]);
        const registered = await instance.fetch(new Request("https://push.test/v3/installations", registration.request));
        expect(registered.status).toBe(201);
        release.resolve();
        expect(await (await pending).json()).toMatchObject({ status: "accepted_by_apns" });
        expect(state.storage.sql.exec<{ body_hash: string }>(
          "SELECT body_hash FROM relay_requests WHERE request_id = ?", requestId,
        ).one().body_hash).toBe(await sha256Hex(utf8(notification.body as string)));
        expect(providerFetch.mock.calls.map(([url]) => url)).toEqual([
          `https://api.sandbox.push.apple.com/3/device/${replacementToken}`,
        ]);
      } finally {
        release.resolve();
        await pending;
      }
    });
  });

  test.each([true, false])("fences a late APNs token rejection after registration (token changed: %s)", async (tokenChanged) => {
    const replacementToken = tokenChanged ? "cd".repeat(32) : testGrant.deviceToken;
    const registration = await assertionRegistration(replacementToken);
    await seedGrantForAssertion(registration);
    const notification = await signedNotification();
    const entered = deferred();
    const release = deferred();
    const providerFetch = vi.fn(async (url: string | URL | Request) => {
      if (url === `https://api.sandbox.push.apple.com/3/device/${testGrant.deviceToken}`) {
        entered.resolve();
        await release.promise;
        return new Response('{"reason":"Unregistered"}', { status: 410 });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", providerFetch);
    await runInDurableObject(stub(), async (instance: PushRegistry, state) => {
      const pending = instance.fetch(new Request("https://push.test/v3/notifications", notification));
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("Dispatch bypassed APNs gate"); })]);
        const registered = await instance.fetch(new Request("https://push.test/v3/installations", registration.request));
        expect(registered.status).toBe(201);
        release.resolve();
        if (!tokenChanged) {
          expect(await (await pending).json()).toEqual({ status: "invalid_token", reason: "Unregistered" });
          expect(state.storage.sql.exec("SELECT enabled, assertion_counter FROM installations WHERE installation_id = ?", testGrant.installationId).one())
            .toMatchObject({ enabled: 0, assertion_counter: 3 });
          expect(state.storage.sql.exec("SELECT enabled FROM grants WHERE grant_id = ?", testGrant.grantId).one())
            .toMatchObject({ enabled: 0 });
          expect(providerFetch).toHaveBeenCalledTimes(1);
          return;
        }
        expect(await (await pending).json()).toEqual({
          status: "retryable", reason: "apns_token_changed", retryAfterSeconds: 30,
        });
        expect(state.storage.sql.exec("SELECT enabled, apns_token FROM installations WHERE installation_id = ?", testGrant.installationId).one())
          .toMatchObject({ enabled: 1, apns_token: replacementToken });
        expect(state.storage.sql.exec("SELECT enabled, hourly_count FROM grants WHERE grant_id = ?", testGrant.grantId).one())
          .toMatchObject({ enabled: 1, hourly_count: 1 });
        const retried = await instance.fetch(new Request("https://push.test/v3/notifications", notification));
        expect(await retried.json()).toMatchObject({ status: "accepted_by_apns" });
        const replayed = await instance.fetch(new Request("https://push.test/v3/notifications", notification));
        expect(await replayed.json()).toMatchObject({ status: "accepted_by_apns" });
        expect(providerFetch.mock.calls.map(([url]) => url)).toEqual([
          `https://api.sandbox.push.apple.com/3/device/${testGrant.deviceToken}`,
          `https://api.sandbox.push.apple.com/3/device/${replacementToken}`,
        ]);
        expect(state.storage.sql.exec("SELECT hourly_count FROM grants WHERE grant_id = ?", testGrant.grantId).one())
          .toMatchObject({ hourly_count: 1 });
      } finally {
        release.resolve();
        await pending;
      }
    });
  });

  test("rejects an assertion whose installation was disabled while proof verification was in flight", async () => {
    const registration = await assertionRegistration();
    await seedGrantForAssertion(registration);
    const notification = await signedNotification();
    const entered = deferred();
    const release = deferred();
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "verify").mockImplementation(async (algorithm, key, signature, data) => {
      const result = await verify(algorithm, key, signature, data);
      entered.resolve();
      await release.promise;
      return result;
    });
    const providerFetch = vi.fn(async () => new Response('{"reason":"Unregistered"}', { status: 410 }));
    vi.stubGlobal("fetch", providerFetch);
    await runInDurableObject(stub(), async (instance: PushRegistry, state) => {
      const pending = instance.fetch(new Request("https://push.test/v3/installations", registration.request));
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("Registration bypassed proof gate"); })]);
        const rejectedToken = await instance.fetch(new Request("https://push.test/v3/notifications", notification));
        expect(await rejectedToken.json()).toEqual({ status: "invalid_token", reason: "Unregistered" });
        release.resolve();
        const response = await pending;
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "registration_conflict" });
        expect(providerFetch).toHaveBeenCalledTimes(1);
        expect(state.storage.sql.exec("SELECT enabled, assertion_counter FROM installations WHERE installation_id = ?", testGrant.installationId).one())
          .toMatchObject({ enabled: 0, assertion_counter: 1 });
        expect(state.storage.sql.exec("SELECT grant_id, enabled FROM grants WHERE installation_id = ?", testGrant.installationId).toArray())
          .toEqual([expect.objectContaining({ grant_id: testGrant.grantId, enabled: 0 })]);
      } finally {
        release.resolve();
        await pending;
      }
    });
  });

  test("re-admission rotates a disabled grant so an old revoke cannot disable new authority", async () => {
    const registration = await assertionRegistration();
    await seedGrantForAssertion(registration);
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      state.storage.sql.exec("UPDATE grants SET enabled = 0 WHERE grant_id = ?", testGrant.grantId);
    });
    const response = await SELF.fetch("https://push.test/v3/installations", registration.request);
    expect(response.status).toBe(201);
    const replacement = await response.json<{ grantId: string; grantSecret: string }>();
    expect(replacement.grantId).not.toBe(testGrant.grantId);
    expect(replacement.grantSecret).not.toBe(testGrant.secret);

    const staleRevoke = await SELF.fetch(`https://push.test/v3/grants/${testGrant.grantId}`, await signedRevocation());
    expect(staleRevoke.status).toBe(404);
    const active = await runInDurableObject(stub(), async (_instance: PushRegistry, state) => state.storage.sql.exec<{
      grant_id: string; enabled: number;
    }>("SELECT grant_id, enabled FROM grants WHERE installation_id = ?", testGrant.installationId).one());
    expect(active).toEqual(expect.objectContaining({ grant_id: replacement.grantId, enabled: 1 }));
  });

  test("reports a storage fault inside the registration transaction as a server fault, not a conflict, and rolls it back", async () => {
    const registration = await assertionRegistration();
    await seedGrantForAssertion(registration);
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      state.storage.sql.exec("CREATE TRIGGER lock_storage_fault BEFORE UPDATE ON installations BEGIN SELECT RAISE(ABORT, 'storage fault'); END");
    });
    const response = await SELF.fetch("https://push.test/v3/installations", registration.request);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
    const stored = await runInDurableObject(stub(), async (_instance: PushRegistry, state) => ({
      challenge: state.storage.sql.exec<{ consumed_at: number | null }>("SELECT consumed_at FROM challenges WHERE challenge_id = ?", registration.challenge.challengeId).one().consumed_at,
      counter: state.storage.sql.exec<{ assertion_counter: number }>("SELECT assertion_counter FROM installations WHERE installation_id = ?", testGrant.installationId).one().assertion_counter,
    }));
    expect(stored, "the transaction rolled back: the challenge is unspent and the counter unchanged").toEqual({ challenge: null, counter: 1 });
  });

  test("accepts a valid assertion registration and persists its capability binding", async () => {
    const registration = await assertionRegistration();
    const tokenHash = await seedAssertionInstallation(registration);

    const response = await SELF.fetch("https://push.test/v3/installations", registration.request);
    expect(response.status).toBe(201);
    const result = await response.json<{ installationId: string; grantId: string; grantSecret: string; route: string }>();
    expect(result).toMatchObject({ route: "beta" });
    expect(result.installationId).toMatch(/^[A-Za-z0-9_-]{16,128}$/u);
    expect(result.grantId).toMatch(/^[A-Za-z0-9_-]{16,128}$/u);
    expect(result.grantSecret).toMatch(/^[A-Za-z0-9_-]{16,128}$/u);

    const persisted = await runInDurableObject(stub(), async (_instance: PushRegistry, state) => ({
      challenge: state.storage.sql.exec<{ consumed_at: number | null; attempt_count: number }>(
        "SELECT consumed_at, attempt_count FROM challenges WHERE challenge_id = ?", registration.challenge.challengeId,
      ).one(),
      installation: state.storage.sql.exec<{ public_key_spki: string; assertion_counter: number; route: string; token_hash: string }>(
        "SELECT public_key_spki, assertion_counter, route, token_hash FROM installations WHERE key_id = ?", registration.fields.keyId,
      ).one(),
      grant: state.storage.sql.exec<{ grant_id: string; binding_hash: string; enabled: number }>(
        "SELECT grant_id, binding_hash, enabled FROM grants WHERE grant_id = ?", result.grantId,
      ).one(),
    }));
    expect(persisted.challenge).toMatchObject({ attempt_count: 1 });
    expect(persisted.challenge.consumed_at).not.toBeNull();
    expect(persisted.installation).toEqual({
      public_key_spki: registration.publicKeySpki,
      assertion_counter: 3,
      route: "beta",
      token_hash: tokenHash,
    });
    expect(persisted.grant).toEqual({ grant_id: result.grantId, binding_hash: registration.fields.bindingHash, enabled: 1 });

    const replay = await SELF.fetch("https://push.test/v3/installations", registration.request);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "invalid_attestation" });
  });

  test("rejects a valid assertion envelope with a tampered signature", async () => {
    const registration = await assertionRegistration();
    await seedAssertionInstallation(registration);
    const body = JSON.parse(registration.request.body as string) as { assertionObject: string };
    const assertionObject = decodeBase64Url(body.assertionObject);
    assertionObject[assertionObject.length - 1] ^= 1;

    const response = await SELF.fetch("https://push.test/v3/installations", {
      ...registration.request,
      body: JSON.stringify({ ...body, assertionObject: base64Url(assertionObject) }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_attestation" });

    const unchanged = await runInDurableObject(stub(), async (_instance: PushRegistry, state) => ({
      counter: state.storage.sql.exec<{ assertion_counter: number }>(
        "SELECT assertion_counter FROM installations WHERE key_id = ?", registration.fields.keyId,
      ).one().assertion_counter,
      grants: state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM grants").one().count,
    }));
    expect(unchanged).toEqual({ counter: 0, grants: 0 });
  });

  test("enforces installation-wide quota across grants before contacting APNs", async () => {
    await initializeAndSeed();
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      const now = Math.floor(Date.now() / 1000);
      state.storage.sql.exec(
        "INSERT INTO installation_limits (installation_id, hourly_window, hourly_count, daily_window, daily_count, updated_at) VALUES (?, ?, 120, ?, 1000, ?)",
        testGrant.installationId, Math.floor(now / 3600) * 3600, Math.floor(now / 86400) * 86400, now,
      );
    });
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const response = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ requestId: "installation-quota-0001" }));
    expect(await response.json()).toMatchObject({ status: "rate_limited" });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("exempts input-needed and explicit requests from the daily device backstop", async () => {
    await initializeAndSeed();
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      const now = Math.floor(Date.now() / 1000);
      state.storage.sql.exec("UPDATE grants SET daily_window = ?, daily_count = 1000 WHERE grant_id = ?", Math.floor(now / 86400) * 86400, testGrant.grantId);
      state.storage.sql.exec("INSERT INTO installation_limits (installation_id, hourly_window, hourly_count, daily_window, daily_count, updated_at) VALUES (?, ?, 0, ?, 1000, ?)", testGrant.installationId, Math.floor(now / 3600) * 3600, Math.floor(now / 86400) * 86400, now);
    });
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const asks = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ requestId: "ask-exempt-notification-01", notificationKind: "ask" }));
    const explicit = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ requestId: "explicit-exempt-notification1", notificationKind: "explicit" }));
    expect((await asks.json() as { status: string }).status).toBe("accepted_by_apns");
    expect((await explicit.json() as { status: string }).status).toBe("accepted_by_apns");
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  test.each(["hourly", "daily"] as const)("serializes concurrent %s grant quota admission", async (window) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-05T12:00:00Z"));
    await initializeAndSeed();
    const limit = window === "hourly" ? 120 : 1_000;
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      state.storage.sql.exec(
        `UPDATE grants SET ${window}_count = ? WHERE grant_id = ?`,
        limit - 1, testGrant.grantId,
      );
    });
    const requests = await Promise.all([0, 1].map((index) => signedNotification({
      requestId: `concurrent-${window}-quota-${index}`,
    })));
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);

    const sign = crypto.subtle.sign.bind(crypto.subtle);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    const signatureGate = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (algorithm, key, data) => {
      const result = await sign(algorithm, key, data);
      if (algorithm === "HMAC") {
        arrivals += 1;
        if (arrivals === 2) release();
        await barrier;
      }
      return result;
    });
    try {
      const responses = await Promise.all(requests.map((request) => SELF.fetch("https://push.test/v3/notifications", request)));
      const outcomes = await Promise.all(responses.map((response) => response.json<{ status: string }>()));
      expect(arrivals).toBe(2);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["accepted_by_apns", "rate_limited"]);
      expect(providerFetch).toHaveBeenCalledTimes(1);
      const count = await runInDurableObject(stub(), async (_instance: PushRegistry, state) =>
        state.storage.sql.exec<{ count: number }>(
          `SELECT ${window}_count AS count FROM grants WHERE grant_id = ?`, testGrant.grantId,
        ).one().count,
      );
      expect(count).toBe(limit);
    } finally {
      release();
      signatureGate.mockRestore();
    }
  });

  test("rejects a grant revoked while notification authentication is in flight", async () => {
    await initializeAndSeed();
    const notification = await signedNotification();
    const revocation = await signedRevocation();
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const authenticating = new Promise<void>((resolve) => { entered = resolve; });
    const signatureGate = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (algorithm, key, data) => {
      const result = await sign(algorithm, key, data);
      if (algorithm === "HMAC" && new TextDecoder().decode(data).startsWith("POST\n")) {
        entered();
        await barrier;
      }
      return result;
    });
    try {
      await runInDurableObject(stub(), async (instance: PushRegistry) => {
        const pending = instance.fetch(new Request("https://push.test/v3/notifications", notification));
        try {
          await Promise.race([authenticating, pending.then(() => { throw new Error("Notification bypassed authentication gate"); })]);
          const revoked = await instance.fetch(new Request(`https://push.test/v3/grants/${testGrant.grantId}`, revocation));
          expect(await revoked.json()).toEqual({ version: 1, revoked: true });
          release();
          const response = await pending;
          expect(response.status).toBe(401);
          expect(await response.json()).toEqual({ error: "invalid_signature" });
          expect(providerFetch).not.toHaveBeenCalled();
        } finally {
          release();
          await pending;
        }
      });
    } finally {
      signatureGate.mockRestore();
    }
  });

  test("enforces quota before contacting APNs and makes revocation idempotent", async () => {
    await initializeAndSeed();
    await runInDurableObject(stub(), async (_instance: PushRegistry, state) => {
      const now = Math.floor(Date.now() / 1000);
      state.storage.sql.exec("UPDATE grants SET hourly_window = ?, hourly_count = 120 WHERE grant_id = ?", Math.floor(now / 3600) * 3600, testGrant.grantId);
    });
    const providerFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const limited = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ requestId: "quota-request-00000001" }));
    expect(await limited.json()).toMatchObject({ status: "rate_limited", reason: "hourly_limit" });
    expect(providerFetch).not.toHaveBeenCalled();

    const path = `https://push.test/v3/grants/${testGrant.grantId}`;
    expect(await (await SELF.fetch(path, await signedRevocation())).json()).toEqual({ version: 1, revoked: true });
    expect(await (await SELF.fetch(path, await signedRevocation("revoke-request-0000002"))).json()).toEqual({ version: 1, revoked: true });
    const enabled = await runInDurableObject(stub(), async (_instance: PushRegistry, state) =>
      state.storage.sql.exec<{ enabled: number }>("SELECT enabled FROM grants WHERE grant_id = ?", testGrant.grantId).one().enabled,
    );
    expect(enabled).toBe(0);
  });

  test("refuses notification categories as unknown fields before contacting APNs", async () => {
    await initializeAndSeed();
    const providerFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    for (const notificationKind of ["waiting", "explicit"] as const) {
      const response = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({
        requestId: `category-rejected-${notificationKind}`, notificationKind, category: "retired",
      }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "unknown_field" });
    }
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("passes an optional decisions target through to APNs and refuses a malformed one", async () => {
    await initializeAndSeed();
    const providerFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", providerFetch);
    const cases = [undefined, {}, { id: "dc-0f7a1755-0e54-4c96" }];
    for (const [index, decisions] of cases.entries()) {
      const response = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ requestId: `decisions-target-0000${index}`, decisions }));
      expect(response.status).toBe(200);
      const payload = JSON.parse(String(providerFetch.mock.calls[index]![1]?.body)) as Record<string, unknown>;
      expect(payload.decisions).toEqual(decisions);
    }
    for (const [index, decisions] of [[], { id: "" }, { id: "dc/1" }, { id: 7 }, { id: "dc-1", sessionId: "s" }].entries()) {
      const response = await SELF.fetch("https://push.test/v3/notifications", await signedNotification({ requestId: `decisions-refused-0000${index}`, decisions }));
      expect(response.status).toBe(400);
    }
    expect(providerFetch).toHaveBeenCalledTimes(cases.length);
  });

  test("fails closed when App Attest proof is malformed", async () => {
    const challengeResponse = await SELF.fetch("https://push.test/v3/attestation/challenge", { method: "POST" });
    const challenge = await challengeResponse.json() as { challengeId: string; challenge: string };
    const registration = {
      version: 1,
      proof: "attestation",
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      keyId: "k".repeat(43),
      apnsToken: "ab".repeat(32),
      route: "beta",
      bindingHash: "12".repeat(32),
      attestationObject: "a".repeat(64),
    };
    const response = await SELF.fetch("https://push.test/v3/installations", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(registration),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_attestation" });
  });

  test("reports an unreadable stored assertion key as a server fault, not a rejected proof", async () => {
    const registration = await assertionRegistration();
    await initializeAndSeed();
    const response = await SELF.fetch("https://push.test/v3/installations", registration.request);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
    const counter = await runInDurableObject(stub(), async (_instance: PushRegistry, state) => state.storage.sql.exec<{ assertion_counter: number }>(
      "SELECT assertion_counter FROM installations WHERE installation_id = ?", testGrant.installationId,
    ).one().assertion_counter);
    expect(counter).toBe(1);
  });

  test.each([
    { name: "error rate over 5%", rows: [["accepted_by_apns", "", 18], ["retryable", "http_503", 2]], alerts: ["error-rate"] },
    { name: "error rate at 5%", rows: [["accepted_by_apns", "", 19], ["ambiguous", "provider_outcome_unknown", 1]], alerts: [] },
    { name: "under 20 dispatches", rows: [["retryable", "provider_token_error", 10], ["invalid_token", "Unregistered", 9]], alerts: [] },
    { name: "provider-token burst", rows: [["accepted_by_apns", "", 97], ["retryable", "InvalidProviderToken", 3]], alerts: ["provider-token"] },
    { name: "invalid tokens over 20%", rows: [["accepted_by_apns", "", 15], ["invalid_token", "BadDeviceToken", 5], ["invalid_token", "Unregistered", 1]], alerts: ["invalid-token"] },
  ])("alerts the operator at most hourly per condition: $name", async ({ rows, alerts }) => {
    await initializeAndSeed();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    const providerFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === "https://api.cloudflare.com/client/v4/accounts/test-account/analytics_engine/sql") {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-analytics-token");
        return Response.json({ data: rows.map(([status, reason, dispatches]) => ({ status, reason, dispatches: String(dispatches) })) });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", providerFetch);
    const tick = () => worker.scheduled(createScheduledController(), env);
    const sent = () => providerFetch.mock.calls
      .filter(([url]) => String(url).includes("api.sandbox.push.apple.com/3/device/" + testGrant.deviceToken))
      .map(([, init]) => (JSON.parse(String(init?.body)) as { aps: { alert: { body: string } } }).aps.alert.body);
    const expected = alerts.map((condition) => `Tron Push relay: delivery degraded (${condition})`);

    await tick();
    vi.setSystemTime(new Date("2026-12-14T12:50:00Z"));
    await tick();
    expect(sent()).toEqual(expected);
    vi.setSystemTime(new Date("2026-12-14T13:01:00Z"));
    await tick();
    expect(sent()).toEqual([...expected, ...expected]);
  });
});

let issuer: Awaited<ReturnType<typeof appAttestAuthority>>;
beforeAll(async () => {
  issuer = await appAttestAuthority();
  trust.rootPem = issuer.root.certificate.toString("pem");
});

describe("v4 registration and dispatch", () => {
  const json = { "content-type": "application/json" };
  const appId = () => `${env.APPLE_TEAM_ID}.com.tron.mobile.beta`;

  let caller = "";
  beforeEach(() => { caller = crypto.randomUUID(); });
  const requestChallenge = (keyId: string, ip = caller) => SELF.fetch("https://push.test/v4/attestation/challenge", {
    method: "POST", headers: { ...json, "cf-connecting-ip": ip }, body: JSON.stringify({ version: 1, keyId, route: "beta" }),
  });

  async function challengeFor(keyId: string) {
    const response = await requestChallenge(keyId);
    expect(response.status).toBe(200);
    return response.json<{ challengeId: string; challenge: string; expiresAt: string }>();
  }

  const tokenOf = (keyId: string) => [...decodeBase64Url(keyId)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  function fieldsFor(keyId: string, challenge: { challengeId: string; challenge: string }, apnsToken = tokenOf(keyId)) {
    return {
      version: 1 as const, challengeId: challenge.challengeId, challenge: challenge.challenge, keyId,
      apnsToken, route: "beta" as const, bindingHash: testGrant.bindingHash,
    };
  }

  async function attestationRequest(key: Awaited<ReturnType<typeof appAttestKey>>, challenge = undefined as undefined | { challengeId: string; challenge: string }, apnsToken = tokenOf(key.keyId), extensions: Uint8Array = new Uint8Array()) {
    const fields = fieldsFor(key.keyId, challenge ?? await challengeFor(key.keyId), apnsToken);
    const { object } = await attest(issuer, key, appId(), await sha256(canonicalRegistration(fields)), extensions);
    return { method: "POST", headers: json, body: JSON.stringify({ ...fields, proof: "attestation", attestationObject: object() }) };
  }

  async function assertionRequest(key: Awaited<ReturnType<typeof appAttestKey>>, counter: number, challenge = undefined as undefined | { challengeId: string; challenge: string }, apnsToken = tokenOf(key.keyId), extensions: Uint8Array = new Uint8Array()) {
    const fields = fieldsFor(key.keyId, challenge ?? await challengeFor(key.keyId), apnsToken);
    const prefix = new Uint8Array(37);
    prefix.set(await sha256(utf8(appId())));
    new DataView(prefix.buffer).setUint32(33, counter, false);
    const authenticatorData = concatBytes(prefix, extensions);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, key.keys.privateKey,
      ownedBuffer(concatBytes(authenticatorData, await sha256(canonicalRegistration(fields)))),
    ));
    const assertionObject = base64Url(encode({ authenticatorData, signature: rawEcdsaToDer(signature) }));
    return { method: "POST", headers: json, body: JSON.stringify({ ...fields, proof: "assertion", assertionObject }) };
  }

  const register = (request: RequestInit) => SELF.fetch("https://push.test/v4/installations", request);
  const allShards = async () => (await listDurableObjectIds(env.INSTALLATION_REGISTRY)).map((id) => id.toString());
  let existing: string[] = [];
  beforeEach(async () => { existing = await allShards(); });
  const shardIds = async () => (await allShards()).filter((id) => !existing.includes(id)).sort();
  const installationIdOf = async (keyId: string) => base64Url(await sha256(utf8(`tron-installation-v1${keyId}`)));
  const shardOf = async (keyId: string) => env.INSTALLATION_REGISTRY.get(env.INSTALLATION_REGISTRY.idFromName(await installationIdOf(keyId)));

  test("registers two keys by attestation in distinct installation objects, then re-registers by assertion", async () => {
    const v3Before = (await listDurableObjectIds(env.PUSH_REGISTRY)).length;
    const [first, second] = [await appAttestKey(), await appAttestKey()];
    const results = [];
    for (const key of [first, second]) {
      const response = await register(await attestationRequest(key));
      expect(response.status).toBe(201);
      results.push(await response.json<{ installationId: string; grantId: string; grantSecret: string; route: string }>());
    }
    for (const [index, key] of [first, second].entries()) {
      const installationId = await installationIdOf(key.keyId);
      expect(results[index]).toMatchObject({ version: 1, installationId, route: "beta" });
      expect(results[index].grantId).toMatch(/^[A-Za-z0-9_-]{86}$/u);
      expect(results[index].grantId.slice(0, 43)).toBe(installationId);
    }
    expect(results[0].installationId).not.toBe(results[1].installationId);
    expect(await listDurableObjectIds(env.PUSH_REGISTRY), "v4 never touches the v3 registry").toHaveLength(v3Before);
    expect(await shardIds()).toEqual([
      env.INSTALLATION_REGISTRY.idFromName(results[0].installationId).toString(),
      env.INSTALLATION_REGISTRY.idFromName(results[1].installationId).toString(),
    ].sort());

    const asserted = await register(await assertionRequest(first, 1));
    expect(asserted.status).toBe(201);
    expect(await asserted.json()).toEqual(results[0]);
    const stale = await register(await assertionRequest(first, 1));
    expect(stale.status).toBe(401);
    expect(await shardIds()).toHaveLength(2);
  });

  test("registers by attestation and assertion whose authenticator data ends in the iOS 27 SDK extension map, and names any refusal", async () => {
    const extensions = new Uint8Array(encode({ apple_bundle_version_01: "13", apple_validation_category_01: new Uint8Array(4) }));
    const key = await appAttestKey();
    const attested = await register(await attestationRequest(key, undefined, tokenOf(key.keyId), extensions));
    expect(attested.status).toBe(201);
    const asserted = await register(await assertionRequest(key, 1, undefined, tokenOf(key.keyId), extensions));
    expect(asserted.status).toBe(201);

    const points = vi.spyOn(env.RELAY_METRICS, "writeDataPoint");
    const other = await appAttestKey();
    const trailing = concatBytes(extensions, new Uint8Array([0]));
    for (const refused of [
      await register(await attestationRequest(other, undefined, tokenOf(other.keyId), trailing)),
      await register(await assertionRequest(key, 2, undefined, tokenOf(key.keyId), new Uint8Array([0]))),
      await register(await assertionRequest(key, 2, undefined, tokenOf(key.keyId), new Uint8Array([0xf7]))),
    ]) {
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: "invalid_attestation", reason: "invalid_authenticator_extensions" });
    }
    expect(points.mock.calls.map(([point]) => point)).toEqual([0, 1, 2].map(() =>
      ({ blobs: ["registration_refused", "invalid_authenticator_extensions", "beta", "v4"], doubles: [1] })));
  });

  test("refuses a forged, expired, reused or other-key challenge, and a shard stores nothing before its proof verifies", async () => {
    const [key, other] = [await appAttestKey(), await appAttestKey()];
    const challenge = await challengeFor(key.keyId);
    const mac = decodeBase64Url(challenge.challenge);
    mac[mac.length - 1] ^= 1;
    const forged = await register(await attestationRequest(key, { ...challenge, challenge: base64Url(mac) }));
    const otherKey = await register(await attestationRequest(other, challenge));
    const otherId = await register(await attestationRequest(key, { ...challenge, challengeId: "another-challenge-identifier" }));
    for (const response of [forged, otherKey, otherId]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "invalid_attestation", reason: "challenge_mismatch" });
    }
    expect(await shardIds(), "the Worker refused before routing").toEqual([]);

    const badProof = JSON.parse((await attestationRequest(key, challenge)).body as string) as Record<string, string>;
    const refusedProof = await register({ method: "POST", headers: json, body: JSON.stringify({ ...badProof, attestationObject: "a".repeat(64) }) });
    expect(refusedProof.status).toBe(401);
    const tables = await runInDurableObject(await shardOf(key.keyId), async (_instance, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray());
    expect(tables, "a refused proof wrote nothing").toEqual([]);

    expect((await register(await attestationRequest(key, challenge))).status).toBe(201);
    const assertionChallenge = await challengeFor(key.keyId);
    expect((await register(await assertionRequest(key, 1, assertionChallenge))).status).toBe(201);
    const reused = await register(await assertionRequest(key, 2, assertionChallenge));
    expect(reused.status, "a fresh valid proof cannot reuse a consumed challenge").toBe(401);
    expect(await reused.json()).toEqual({ error: "invalid_attestation", reason: "challenge_replayed" });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const late = await attestationRequest(other);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
    const expired = await register(late);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "invalid_attestation", reason: "challenge_expired" });
    expect(await shardIds()).toEqual([(await shardOf(key.keyId)).id.toString()]);
  });

  test("lets a challenge register at most once when two proofs race across verification", async () => {
    const key = await appAttestKey();
    expect((await register(await attestationRequest(key))).status).toBe(201);
    const challenge = await challengeFor(key.keyId);
    const [held, overtaking] = [await assertionRequest(key, 3, challenge), await assertionRequest(key, 2, challenge)];
    const entered = deferred();
    const release = deferred();
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    let gated = false;
    vi.spyOn(crypto.subtle, "verify").mockImplementation(async (algorithm, cryptoKey, signature, data) => {
      const result = await verify(algorithm, cryptoKey, signature, data);
      if (!gated) {
        gated = true;
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    const installationId = await installationIdOf(key.keyId);
    const expiresAt = Date.parse(challenge.expiresAt) / 1000;
    const body = (request: RequestInit) => JSON.parse(request.body as string) as InstallationRegistration;
    await runInDurableObject(await shardOf(key.keyId), async (instance: InstallationRegistry) => {
      const pending = instance.register(body(held), installationId, expiresAt);
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("Registration bypassed proof gate"); })]);
        expect(await instance.register(body(overtaking), installationId, expiresAt)).toMatchObject({ ok: true });
        release.resolve();
        expect(await pending, "the held proof passes its counter check, so only consumption refuses it")
          .toEqual({ ok: false, status: 409, error: "registration_conflict" });
      } finally {
        release.resolve();
        await pending;
      }
    });
  });

  test("refuses a malformed keyId before any installation object exists", async () => {
    const key = await appAttestKey();
    const challenge = await SELF.fetch("https://push.test/v4/attestation/challenge", {
      method: "POST", headers: json, body: JSON.stringify({ version: 1, keyId: "k".repeat(44), route: "beta" }),
    });
    expect(challenge.status).toBe(400);
    const valid = JSON.parse((await attestationRequest(key)).body as string) as Record<string, string>;
    for (const keyId of ["k".repeat(44), "short", `${key.keyId.slice(0, 42)}B`]) {
      const response = await register({ method: "POST", headers: json, body: JSON.stringify({ ...valid, keyId }) });
      expect(response.status).toBe(400);
    }
    expect(await shardIds()).toEqual([]);
  });

  interface V4Grant { installationId: string; grantId: string; grantSecret: string }
  const sealedBlob = base64Url(new Uint8Array(1_328).fill(0xa5));
  const kid = base64Url(new Uint8Array(8).fill(1));
  const fallbackCopy = {
    ask: "Input needed",
    agent_finished: "A chat finished",
    explicit: "Tron has an update. Open Tron to view it.",
    waiting: "Tron has an update. Open Tron to view it.",
  } as const;

  async function registered(key?: Awaited<ReturnType<typeof appAttestKey>>, apnsToken?: string): Promise<V4Grant & { key: Awaited<ReturnType<typeof appAttestKey>> }> {
    const attestationKey = key ?? await appAttestKey();
    const response = await register(await attestationRequest(attestationKey, undefined, apnsToken));
    expect(response.status).toBe(201);
    return { key: attestationKey, ...await response.json<V4Grant>() };
  }

  function v4Body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: 2, notificationKind: "agent_finished", requestId: "v4-request-identifier-01", kid,
      sealed: sealedBlob, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), ...overrides,
    };
  }

  async function signedV4(grant: V4Grant, fields: Record<string, unknown> = v4Body()): Promise<RequestInit> {
    const body = JSON.stringify(fields);
    const requestId = String(fields.requestId);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await hmacHex(grant.grantSecret, `POST\n/v4/notifications\n${timestamp}\n${requestId}\n${await sha256Hex(utf8(body))}`);
    return {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-tron-grant-id": grant.grantId, "x-tron-timestamp": timestamp,
        "x-tron-request-id": requestId, "x-tron-signature": signature,
      },
      body,
    };
  }

  async function signedV4Revocation(grant: V4Grant, requestId = "v4-revoke-request-0001"): Promise<RequestInit> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await hmacHex(grant.grantSecret,
      `DELETE\n/v4/grants/${grant.grantId}\n${timestamp}\n${requestId}\n${await sha256Hex(new Uint8Array())}`);
    return { method: "DELETE", headers: { "x-tron-timestamp": timestamp, "x-tron-request-id": requestId, "x-tron-signature": signature } };
  }

  const dispatch = (request: RequestInit) => SELF.fetch("https://push.test/v4/notifications", request);
  const revoke = (grant: V4Grant, request: RequestInit) => SELF.fetch(`https://push.test/v4/grants/${grant.grantId}`, request);
  const shardFor = (grant: V4Grant) => env.INSTALLATION_REGISTRY.get(env.INSTALLATION_REGISTRY.idFromName(grant.installationId));
  const inShard = <R>(grant: V4Grant, callback: (state: DurableObjectState) => R) =>
    runInDurableObject(shardFor(grant), async (_instance: InstallationRegistry, state) => callback(state));
  const tokenNameOf = async (token: string) => base64Url(await sha256(utf8(`tron-apns-token-v1${token}`)));
  const tokenIndexOf = async (token: string) => env.TOKEN_INDEX.get(env.TOKEN_INDEX.idFromName(await tokenNameOf(token)));
  const userTables = (state: DurableObjectState) =>
    state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray();
  const receipts = (grant: V4Grant) => inShard(grant, (state) =>
    state.storage.sql.exec<{ request_id: string }>("SELECT request_id FROM relay_requests ORDER BY request_id").toArray().map((row) => row.request_id));
  function acceptingProvider() {
    const providerFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 200, headers: { "apns-id": "provider-id" } }));
    vi.stubGlobal("fetch", providerFetch);
    return providerFetch;
  }

  test("renders only the per-kind generic alert and the opaque sealed blob into APNs", async () => {
    const grant = await registered();
    const providerFetch = acceptingProvider();
    const points = vi.spyOn(env.RELAY_METRICS, "writeDataPoint");
    const cases = [
      ...(["ask", "agent_finished", "explicit", "waiting"] as const).map((kind) => ({ kind, level: undefined })),
      { kind: "ask" as const, level: "time-sensitive" as const },
    ];
    for (const [index, { kind, level }] of cases.entries()) {
      const fields = v4Body({ notificationKind: kind, requestId: `v4-kind-request-${index}-000`, ...(level ? { interruptionLevel: level } : {}) });
      const response = await dispatch(await signedV4(grant, fields));
      expect(await response.json()).toEqual({ status: "accepted_by_apns", apnsId: "provider-id" });
      const [url, init] = providerFetch.mock.calls[index];
      expect(url).toBe(`https://api.sandbox.push.apple.com/3/device/${tokenOf(grant.key.keyId)}`);
      expect(new Headers(init?.headers).get("apns-collapse-id")).toBe(fields.requestId);
      expect(JSON.parse(String(init?.body))).toEqual({
        aps: {
          alert: { title: "Tron", body: fallbackCopy[kind] },
          sound: "tron-notification.caf",
          "mutable-content": 1,
          ...(level ? { "interruption-level": level } : kind === "waiting" ? { "interruption-level": "passive" } : {}),
        },
        tron: { requestId: fields.requestId, kid, kind, level: level ?? "", expiresAt: fields.expiresAt, sealed: sealedBlob },
      });
    }
    expect(sealedBlob).toHaveLength(1_771);
    expect(points.mock.calls.map(([point]) => point)).toEqual(cases.map(() => ({ blobs: ["accepted_by_apns", "", "beta", "v4"], doubles: [1] })));
  });

  test("refuses any text field, a v3 body or a sealed blob of the wrong size before the shard", async () => {
    const grant = await registered();
    const providerFetch = acceptingProvider();
    const { sealed: _sealed, kid: _kid, ...unsealed } = v4Body();
    const refusals: [Record<string, unknown>, string][] = [
      [v4Body({ message: "Deploy finished on prod" }), "unknown_field"],
      [v4Body({ title: "Home" }), "unknown_field"],
      [v4Body({ sessionId: "session-1", machineId: "mac" }), "unknown_field"],
      [{ ...unsealed, version: 1, kind: "agent_alert", message: "Deploy finished on prod" }, "unknown_field"],
      [v4Body({ version: 1 }), "invalid_request"],
      [v4Body({ sealed: sealedBlob.slice(1) }), "invalid_request"],
      [v4Body({ sealed: `${sealedBlob}A` }), "invalid_request"],
      [v4Body({ sealed: `${sealedBlob.slice(1)}=` }), "invalid_request"],
      [v4Body({ sealed: `${sealedBlob.slice(0, -1)}B` }), "invalid_request"],
      [v4Body({ kid: `${kid}0` }), "invalid_request"],
      [v4Body({ kid: `${kid.slice(0, -1)}B` }), "invalid_request"],
      [v4Body({ notificationKind: "marketing" }), "invalid_request"],
    ];
    for (const [fields, error] of refusals) {
      const response = await dispatch(await signedV4(grant, fields));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
    }
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await receipts(grant)).toEqual([]);
  });

  test("keeps one request ledger per installation shard: replay, conflict, in-progress and ambiguous", async () => {
    const [first, second] = [await registered(), await registered()];
    const providerFetch = acceptingProvider();
    const request = await signedV4(first);
    expect(await (await dispatch(request)).json()).toEqual({ status: "accepted_by_apns", apnsId: "provider-id" });
    expect(await (await dispatch(await signedV4(second))).json(), "another shard admits the same request ID")
      .toEqual({ status: "accepted_by_apns", apnsId: "provider-id" });
    expect(await (await dispatch(request)).json(), "a terminal outcome replays").toEqual({ status: "accepted_by_apns", apnsId: "provider-id" });
    expect(await (await dispatch(await signedV4(first, v4Body({ kid: base64Url(new Uint8Array(8).fill(2)) })))).json())
      .toEqual({ status: "permanent_failure", reason: "request_id_conflict" });
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(await receipts(first)).toEqual(["v4-request-identifier-01"]);
    expect(await receipts(second)).toEqual(["v4-request-identifier-01"]);

    for (const [requestId, age, expected] of [
      ["v4-active-attempt-000001", 0, { status: "in_progress", reason: "provider_request_in_progress" }],
      ["v4-stale-attempt-0000001", 31, { status: "ambiguous", reason: "provider_outcome_unknown" }],
    ] as const) {
      const pending = await signedV4(first, v4Body({ requestId }));
      const bodyHash = await sha256Hex(utf8(pending.body as string));
      await inShard(first, (state) => state.storage.sql.exec(
        "INSERT INTO relay_requests (request_id, grant_id, body_hash, state, response_json, updated_at) VALUES (?, ?, ?, 'in_progress', NULL, ?)",
        requestId, first.grantId, bodyHash, Math.floor(Date.now() / 1000) - age,
      ));
      expect(await (await dispatch(pending)).json()).toEqual(expected);
    }
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  test("enforces grant and installation quota in the shard and refuses bad authentication without a receipt", async () => {
    const grant = await registered();
    const providerFetch = acceptingProvider();
    const now = Math.floor(Date.now() / 1000);
    const [hour, day] = [Math.floor(now / 3600) * 3600, Math.floor(now / 86400) * 86400];
    await inShard(grant, (state) => state.storage.sql.exec(
      "UPDATE installation SET hourly_window = ?, hourly_count = 120", hour));
    expect(await (await dispatch(await signedV4(grant, v4Body({ requestId: "v4-hourly-limited-0001", notificationKind: "ask" })))).json())
      .toMatchObject({ status: "rate_limited", reason: "hourly_limit" });
    await inShard(grant, (state) => {
      state.storage.sql.exec("UPDATE installation SET hourly_count = 0");
      state.storage.sql.exec("UPDATE grants SET daily_window = ?, daily_count = 1000", day);
    });
    expect(await (await dispatch(await signedV4(grant, v4Body({ requestId: "v4-daily-limited-00001" })))).json())
      .toMatchObject({ status: "rate_limited", reason: "daily_limit" });
    for (const notificationKind of ["ask", "explicit"]) {
      const response = await dispatch(await signedV4(grant, v4Body({ requestId: `v4-daily-exempt-${notificationKind}`, notificationKind })));
      expect(await response.json()).toMatchObject({ status: "accepted_by_apns" });
    }
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(await inShard(grant, (state) => state.storage.sql.exec("SELECT hourly_count, daily_count FROM installation").one()))
      .toEqual({ hourly_count: 2, daily_count: 0 });

    const forged = await signedV4(grant, v4Body({ requestId: "v4-forged-signature-001" }));
    const headers = new Headers(forged.headers);
    headers.set("x-tron-signature", "0".repeat(64));
    const unsigned = await dispatch({ ...forged, headers });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: "invalid_signature" });
    headers.set("x-tron-grant-id", grant.grantId.slice(0, 85));
    const malformed = await dispatch({ ...forged, headers });
    expect(malformed.status).toBe(401);
    expect(await malformed.json()).toEqual({ error: "invalid_signature" });
    expect(await receipts(grant)).not.toContain("v4-forged-signature-001");
    expect(await shardIds()).toHaveLength(1);
  });

  test("revokes a grant idempotently in its shard, and re-registration rotates it past an old revoke", async () => {
    const grant = await registered();
    const providerFetch = acceptingProvider();
    for (const requestId of ["v4-revoke-request-0001", "v4-revoke-request-0002"]) {
      const response = await revoke(grant, await signedV4Revocation(grant, requestId));
      expect(await response.json()).toEqual({ version: 1, revoked: true });
    }
    const refused = await dispatch(await signedV4(grant));
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: "invalid_signature" });

    const rotated = await register(await assertionRequest(grant.key, 1));
    const renewed = await rotated.json<V4Grant>();
    expect(renewed.grantId).not.toBe(grant.grantId);
    expect(renewed.grantId.slice(0, 43)).toBe(grant.installationId);
    const stale = await revoke(grant, await signedV4Revocation(grant, "v4-revoke-request-0003"));
    expect(stale.status).toBe(404);
    expect(await (await dispatch(await signedV4(renewed))).json()).toMatchObject({ status: "accepted_by_apns" });
    expect(providerFetch).toHaveBeenCalledTimes(1);

    const unknown = { ...grant, installationId: "A".repeat(43), grantId: `${"A".repeat(43)}${grant.grantId.slice(43)}` };
    expect((await revoke(unknown, await signedV4Revocation(unknown))).status).toBe(404);
    expect(await inShard(unknown, (state) => state.storage.sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray()), "an unknown grant writes nothing").toEqual([]);
  });

  test("disables the installation on an invalid token, unless a registration replaced the token in flight", async () => {
    const [stale, replaced] = [await registered(), await registered()];
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"reason":"Unregistered"}', { status: 410 })));
    expect(await (await dispatch(await signedV4(stale))).json()).toEqual({ status: "invalid_token", reason: "Unregistered" });
    const afterwards = await dispatch(await signedV4(stale, v4Body({ requestId: "v4-after-invalid-token-1" })));
    expect(afterwards.status).toBe(401);
    expect(await inShard(stale, (state) => state.storage.sql.exec<{ disabled: number }>(
      "SELECT (SELECT COUNT(*) FROM installation WHERE disabled_at IS NOT NULL) + (SELECT COUNT(*) FROM grants WHERE disabled_at IS NOT NULL) AS disabled",
    ).one().disabled)).toBe(2);

    const replacementToken = "ef".repeat(32);
    const entered = deferred();
    const release = deferred();
    const providerFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith(tokenOf(replaced.key.keyId))) {
        entered.resolve();
        await release.promise;
        return new Response('{"reason":"Unregistered"}', { status: 410 });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", providerFetch);
    const request = await signedV4(replaced);
    const headers = new Headers(request.headers);
    const signed = {
      grantId: replaced.grantId, timestamp: headers.get("x-tron-timestamp")!,
      requestId: headers.get("x-tron-request-id")!, signature: headers.get("x-tron-signature")!,
    };
    const fields = JSON.parse(request.body as string) as SealedNotificationRequest;
    const rotation = JSON.parse((await assertionRequest(replaced.key, 1, undefined, replacementToken)).body as string) as InstallationRegistration;
    await runInDurableObject(shardFor(replaced), async (instance: InstallationRegistry) => {
      const pending = instance.dispatch(signed, utf8(request.body as string), fields);
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("Dispatch bypassed APNs gate"); })]);
        expect(await instance.register(rotation, replaced.installationId, Math.floor(Date.now() / 1000) + 60)).toMatchObject({ ok: true });
        release.resolve();
        expect((await pending).body).toEqual({ status: "retryable", reason: "apns_token_changed", retryAfterSeconds: 30 });
      } finally {
        release.resolve();
        await pending;
      }
    });
    expect(await (await dispatch(request)).json()).toMatchObject({ status: "accepted_by_apns" });
    expect(providerFetch.mock.calls.map(([url]) => String(url))).toEqual([
      `https://api.sandbox.push.apple.com/3/device/${tokenOf(replaced.key.keyId)}`,
      `https://api.sandbox.push.apple.com/3/device/${replacementToken}`,
    ]);
    expect(await inShard(replaced, (state) => state.storage.sql.exec("SELECT hourly_count FROM grants").one()), "a retry is not charged twice")
      .toEqual({ hourly_count: 1 });
  });

  test("an idle alarm at last use + 180 days deletes the token and grants; use moves it at most daily", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Math.floor(Date.now() / 1000);
    vi.setSystemTime(start * 1000);
    const day = 24 * 60 * 60;
    const at = (days: number, seconds = 0) => vi.setSystemTime((start + days * day + seconds) * 1000);
    const grant = await registered();
    acceptingProvider();
    const alarm = () => inShard(grant, (state) => state.storage.getAlarm());
    const lastUsed = () => inShard(grant, (state) => state.storage.sql.exec<{ last_used_at: number }>("SELECT last_used_at FROM installation").one().last_used_at);
    expect(await alarm()).toBe((start + 180 * day) * 1000);

    at(100);
    expect(await (await dispatch(await signedV4(grant, v4Body({ requestId: "v4-idle-use-request-01" })))).json()).toMatchObject({ status: "accepted_by_apns" });
    expect(await lastUsed()).toBe(start + 100 * day);
    at(100, 3600);
    expect(await (await dispatch(await signedV4(grant, v4Body({ requestId: "v4-idle-use-request-02" })))).json()).toMatchObject({ status: "accepted_by_apns" });
    expect(await lastUsed(), "last_used_at is written at most daily").toBe(start + 100 * day);
    expect(await alarm()).toBe((start + 107 * day) * 1000);

    at(181);
    expect(await runDurableObjectAlarm(shardFor(grant))).toBe(true);
    expect(await receipts(grant), "expired receipts are pruned").toEqual([]);
    const tokenIndex = await tokenIndexOf(tokenOf(grant.key.keyId));
    expect(await runDurableObjectAlarm(tokenIndex)).toBe(true);
    expect(await runInDurableObject(tokenIndex, async (_instance, state) => userTables(state)), "a held token keeps its index").not.toEqual([]);
    expect(await lastUsed()).toBe(start + 100 * day);
    expect(await alarm()).toBe((start + 280 * day) * 1000);

    at(280);
    expect(await runDurableObjectAlarm(shardFor(grant))).toBe(true);
    expect(await inShard(grant, (state) => state.storage.sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray())).toEqual([]);
    expect(await alarm()).toBeNull();
    expect(await runDurableObjectAlarm(tokenIndex)).toBe(true);
    expect(await runInDurableObject(tokenIndex, async (_instance, state) => userTables(state)), "the index of a deleted installation deletes itself").toEqual([]);
    const idle = await dispatch(await signedV4(grant, v4Body({ requestId: "v4-idle-use-request-03" })));
    expect(idle.status).toBe(401);
  });

  test("a disabled installation is deleted 30 days after its invalid token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Math.floor(Date.now() / 1000);
    vi.setSystemTime(start * 1000);
    const grant = await registered();
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"reason":"BadDeviceToken"}', { status: 400 })));
    expect(await (await dispatch(await signedV4(grant))).json()).toEqual({ status: "invalid_token", reason: "BadDeviceToken" });
    expect(await inShard(grant, (state) => state.storage.getAlarm())).toBe((start + 7 * 86400) * 1000);
    vi.setSystemTime((start + 30 * 86400) * 1000);
    expect(await runDurableObjectAlarm(shardFor(grant))).toBe(true);
    expect(await inShard(grant, (state) => state.storage.sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray())).toEqual([]);
  });

  test("a second key registering the same APNs token disables the first installation through both durable outboxes", async () => {
    const sharedToken = "5a".repeat(32);
    const first = await registered(undefined, sharedToken);
    const providerFetch = acceptingProvider();
    const tokenIndex = await tokenIndexOf(sharedToken);
    const inIndex = <R>(callback: (state: DurableObjectState) => R) => runInDurableObject(tokenIndex, async (_instance, state) => callback(state));
    await inIndex((state) => state.storage.sql.exec("CREATE TRIGGER claim_fault BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'storage fault'); END"));
    await inShard(first, (state) => state.storage.sql.exec(
      "CREATE TRIGGER disable_fault BEFORE UPDATE OF disabled_at ON installation BEGIN SELECT RAISE(ABORT, 'storage fault'); END"));

    const second = await registered(undefined, sharedToken);
    expect(await inShard(second, (state) => state.storage.sql.exec<{ claim_pending: number }>("SELECT claim_pending FROM installation").one().claim_pending),
      "a failed claim stays in the new shard's outbox").toBe(1);
    expect(await inShard(second, (state) => state.storage.getAlarm())).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(await (await dispatch(await signedV4(first, v4Body({ requestId: "v4-before-takeover-0001" })))).json()).toMatchObject({ status: "accepted_by_apns" });

    await inIndex((state) => state.storage.sql.exec("DROP TRIGGER claim_fault"));
    expect(await runDurableObjectAlarm(shardFor(second))).toBe(true);
    expect(await inShard(second, (state) => state.storage.sql.exec<{ claim_pending: number }>("SELECT claim_pending FROM installation").one().claim_pending)).toBe(0);
    expect(await inIndex((state) => state.storage.sql.exec("SELECT installation_id FROM outbox").toArray()),
      "the failed disable stays in the token index outbox").toEqual([{ installation_id: first.installationId }]);
    expect(await inIndex((state) => state.storage.getAlarm())).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(await (await dispatch(await signedV4(first, v4Body({ requestId: "v4-before-takeover-0002" })))).json()).toMatchObject({ status: "accepted_by_apns" });

    await inShard(first, (state) => state.storage.sql.exec("DROP TRIGGER disable_fault"));
    expect(await runDurableObjectAlarm(tokenIndex)).toBe(true);
    expect(await inIndex((state) => state.storage.sql.exec("SELECT installation_id FROM owner UNION ALL SELECT installation_id FROM outbox").toArray()))
      .toEqual([{ installation_id: second.installationId }]);
    const displaced = await dispatch(await signedV4(first, v4Body({ requestId: "v4-after-takeover-00001" })));
    expect(displaced.status).toBe(401);
    expect(await inShard(first, (state) => state.storage.sql.exec<{ disabled: number }>(
      "SELECT COUNT(*) AS disabled FROM grants WHERE disabled_at IS NOT NULL").one().disabled)).toBe(1);
    expect((await register(await assertionRequest(first.key, 1, undefined, sharedToken))).status, "a displaced key cannot come back").toBe(401);
    expect(await (await dispatch(await signedV4(second, v4Body({ requestId: "v4-after-takeover-00002" })))).json()).toMatchObject({ status: "accepted_by_apns" });
    expect(providerFetch.mock.calls.map(([url]) => String(url)).every((url) => url.endsWith(sharedToken))).toBe(true);
    expect(providerFetch).toHaveBeenCalledTimes(3);
  });

  test("fences stale messages: an older claim keeps the newer owner, and an older or other-token disable is ignored", async () => {
    const sharedToken = "6b".repeat(32);
    const owner = await registered(undefined, sharedToken);
    const providerFetch = acceptingProvider();
    const tokenIndex = await tokenIndexOf(sharedToken);
    await tokenIndex.claim(await tokenNameOf(sharedToken), "A".repeat(43), Date.now() - 60_000);
    expect(await runInDurableObject(tokenIndex, async (_instance, state) =>
      state.storage.sql.exec("SELECT installation_id FROM owner UNION ALL SELECT installation_id FROM outbox").toArray()))
      .toEqual([{ installation_id: owner.installationId }]);
    await runInDurableObject(shardFor(owner), async (instance: InstallationRegistry) => {
      await instance.disableToken(await tokenNameOf(sharedToken), Date.now() - 60_000);
      await instance.disableToken(await tokenNameOf("7c".repeat(32)), Date.now() + 60_000);
    });
    expect(await (await dispatch(await signedV4(owner))).json()).toMatchObject({ status: "accepted_by_apns" });
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  test("an earlier claim acknowledged late cannot clear a newer token's pending claim in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const [first, second] = ["8d".repeat(32), "9e".repeat(32)];
    const grant = await registered(undefined, first);
    await registered(undefined, second);
    await runInDurableObject(await tokenIndexOf(second), async (_instance, state) =>
      state.storage.sql.exec("CREATE TRIGGER claim_fault BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'storage fault'); END"));
    const body = async (counter: number, token: string) =>
      JSON.parse((await assertionRequest(grant.key, counter, undefined, token)).body as string) as InstallationRegistration;
    const [earlier, newer] = [await body(1, first), await body(2, second)];
    const entered = deferred();
    const release = deferred();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const gatedInput = `tron-apns-token-v1${first}`;
    let gated = false;
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
      if (!gated && new TextDecoder().decode(data as Uint8Array) === gatedInput) {
        gated = true;
        entered.resolve();
        await release.promise;
      }
      return digest(algorithm, data);
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    await runInDurableObject(shardFor(grant), async (instance: InstallationRegistry, state) => {
      const pending = instance.register(earlier, grant.installationId, expiresAt);
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("Registration bypassed claim gate"); })]);
        expect(await instance.register(newer, grant.installationId, expiresAt)).toMatchObject({ ok: true });
        release.resolve();
        expect(await pending).toMatchObject({ ok: true });
      } finally {
        release.resolve();
        await pending;
      }
      expect(state.storage.sql.exec("SELECT apns_token, claim_pending FROM installation").one(), "the newer claim stays pending")
        .toEqual({ apns_token: second, claim_pending: 1 });
    });
  });

  test("limits registrations per key to 10 an hour while another key registers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Math.floor(Date.now() / 3_600_000) * 3_600_000 + 60_000);
    const [busy, other] = [await appAttestKey(), await appAttestKey()];
    expect((await register(await attestationRequest(busy))).status).toBe(201);
    for (let counter = 1; counter <= 9; counter += 1) {
      expect((await register(await assertionRequest(busy, counter))).status).toBe(201);
    }
    const limited = await register(await assertionRequest(busy, 10));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect((await register(await attestationRequest(other))).status, "another key is unaffected").toBe(201);
    vi.setSystemTime(Date.now() + 3_600_000);
    expect((await register(await assertionRequest(busy, 11))).status, "the next hour admits the key again").toBe(201);
  });

  test("limits challenge issuance per caller IP to 120 a minute while another IP is served", async () => {
    const statuses: number[] = [];
    while (!statuses.includes(429) && statuses.length <= 240) {
      statuses.push((await requestChallenge(testGrant.keyId, "198.51.100.7")).status);
    }
    const firstRefusal = statuses.indexOf(429);
    expect(firstRefusal, "a burst is refused after at most two windows of 120").toBeGreaterThanOrEqual(120);
    expect(firstRefusal).toBeLessThanOrEqual(240);
    expect(statuses.slice(0, firstRefusal).every((status) => status === 200)).toBe(true);
    expect((await requestChallenge(testGrant.keyId, "198.51.100.8")).status).toBe(200);
  });
});
