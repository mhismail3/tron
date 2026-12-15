import { createScheduledController, env, listDurableObjectIds, SELF, reset, runInDurableObject } from "cloudflare:test";
import { encode } from "cbor-x";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { REGISTRY_NAME, type InstallationRegistration } from "../src/contracts";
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

async function signedNotification(input?: { requestId?: string; message?: string; notificationKind?: "ask" | "explicit" | "agent_finished" | "waiting"; category?: string }): Promise<RequestInit> {
  const requestId = input?.requestId ?? "request-identifier-0001";
  const body = JSON.stringify({
    version: 1,
    kind: "agent_alert",
    notificationKind: input?.notificationKind ?? "agent_finished",
    ...(input?.category !== undefined ? { category: input.category } : {}),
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

describe("v4 registration", () => {
  const json = { "content-type": "application/json" };
  const appId = () => `${env.APPLE_TEAM_ID}.com.tron.mobile.beta`;

  async function challengeFor(keyId: string) {
    const response = await SELF.fetch("https://push.test/v4/attestation/challenge", {
      method: "POST", headers: json, body: JSON.stringify({ version: 1, keyId, route: "beta" }),
    });
    expect(response.status).toBe(200);
    return response.json<{ challengeId: string; challenge: string; expiresAt: string }>();
  }

  function fieldsFor(keyId: string, challenge: { challengeId: string; challenge: string }) {
    return {
      version: 1 as const, challengeId: challenge.challengeId, challenge: challenge.challenge, keyId,
      apnsToken: testGrant.deviceToken, route: "beta" as const, bindingHash: testGrant.bindingHash,
    };
  }

  async function attestationRequest(key: Awaited<ReturnType<typeof appAttestKey>>, challenge = undefined as undefined | { challengeId: string; challenge: string }) {
    const fields = fieldsFor(key.keyId, challenge ?? await challengeFor(key.keyId));
    const { object } = await attest(issuer, key, appId(), await sha256(canonicalRegistration(fields)));
    return { method: "POST", headers: json, body: JSON.stringify({ ...fields, proof: "attestation", attestationObject: object() }) };
  }

  async function assertionRequest(key: Awaited<ReturnType<typeof appAttestKey>>, counter: number, challenge = undefined as undefined | { challengeId: string; challenge: string }) {
    const fields = fieldsFor(key.keyId, challenge ?? await challengeFor(key.keyId));
    const authenticatorData = new Uint8Array(37);
    authenticatorData.set(await sha256(utf8(appId())));
    new DataView(authenticatorData.buffer).setUint32(33, counter, false);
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
      expect(await response.json()).toEqual({ error: "invalid_attestation" });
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
    expect(await reused.json()).toEqual({ error: "invalid_attestation" });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const late = await attestationRequest(other);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
    const expired = await register(late);
    expect(expired.status).toBe(401);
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
});
