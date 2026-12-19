import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLockGateway, type LockClient, type LockGateway } from "../../../test-support/gateway-lock-harness.js";
import { awaitsWithin, waitFor } from "../../../test-support/wait-for.js";
import { NotificationGrantStore, notificationHash } from "../../notifications/grant-store.js";
import { NotificationService } from "../../notifications/notification-service.js";
import { PushRelayClient } from "../../notifications/relay-client.js";
import { openRelayBody, pushRecipient } from "../../../test-support/push-seal-open.js";

const RELAY_ORIGIN = "https://relay.lock.invalid";
interface RelayRequest { method: string; path: string; requestDigest: string; status: number; envelope: unknown }
interface PushDocument {
  receipts: Array<{ result: string; kind?: string; dedupeKey: string; sessionKey: string }>;
  pending: Array<{ kind: string; targets: Array<{ attempts: number; outcome: string }> }>;
  revocations: unknown[];
  inbox: unknown[];
}

const owned: Array<() => Promise<void>> = [];
afterEach(async () => { for (const release of owned.splice(0).reverse()) await release(); });

class Relay {
  available = true;
  result: Record<string, unknown> = { status: "accepted_by_apns" };
  readonly requests: RelayRequest[] = [];
  readonly fetcher = async (url: string, init: { method?: string; headers?: unknown; body?: unknown }) => {
    const status = this.available ? 200 : 503;
    const path = new URL(url).pathname;
    this.requests.push({
      method: String(init.method), path, status,
      requestDigest: (init.headers as Record<string, string> | undefined)?.["x-tron-request-id"] ?? "",
      envelope: init.body ? JSON.parse(String(init.body)) as unknown : null,
    });
    const body = !this.available ? "" : init.method === "DELETE" ? JSON.stringify({ version: 1, revoked: true }) : JSON.stringify(this.result);
    return new Response(body, { status }) as never;
  };
}

const ISO = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
const DIGEST = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u);
const GRANT = "lock-grant-0001";
const SECRET = Buffer.alloc(32, 7).toString("base64url");

function envelope(sessionId: string, title: string, notificationKind: string, message: string) {
  return { version: 2, notificationKind, machineId: "lock-machine", sessionId, title, message, requestId: DIGEST, expiresAt: ISO };
}

function posts(relay: Relay) {
  return relay.requests.filter((request) => request.method === "POST").map((request) => {
    expect(request.path).toBe("/v4/notifications");
    expect((request.envelope as { requestId: string }).requestId, "the relay request id is the envelope's").toBe(request.requestDigest);
    return { status: request.status, id: request.requestDigest, envelope: openRelayBody(request.envelope) };
  });
}

function push(input: { sessionKey: unknown; requestId: string; envelope: unknown; result: string; title: string; kind: string; message: string; sessionId: string }) {
  const dedupeKey = DIGEST;
  return {
    receipt: { dedupeKey, sessionKey: input.sessionKey, grantIds: [GRANT], createdAt: ISO, expiresAt: ISO, result: input.result },
    inbox: { id: expect.any(String), dedupeKey, kind: input.kind, machineId: "lock-machine", message: input.message, outcome: input.result,
      requestIds: [input.requestId], sessionId: input.sessionId, title: input.title, createdAt: ISO, updatedAt: ISO },
    pending: (attempts: number, outcome: string) => ({ id: expect.any(String), dedupeKey, kind: input.kind, sessionKey: input.sessionKey,
      createdAt: ISO, expiresAt: ISO, targets: [{ grantId: GRANT, attempts, outcome, nextAttemptAt: ISO, requestId: input.requestId,
        title: input.title, message: input.message, route: { machineId: "lock-machine", sessionId: input.sessionId }, relayEnvelope: input.envelope }] }),
  };
}

function parsed(document: PushDocument) {
  return { receipts: document.receipts, revocations: document.revocations, inbox: document.inbox, pending: document.pending.map((intent) => ({ ...intent, targets: intent.targets.map((target) => {
    const stored = (target as { relayEnvelope?: unknown }).relayEnvelope;
    return typeof stored === "string" ? { ...target, relayEnvelope: openRelayBody(stored) } : target;
  }) })) };
}

function dedupeKeysJoin(document: PushDocument): void {
  const keys = document.receipts.map((receipt) => receipt.dedupeKey);
  expect(new Set(keys).size, "one dedupe key per push").toBe(keys.length);
  expect((document.inbox as Array<{ dedupeKey: string }>).map((entry) => entry.dedupeKey), "the inbox names each push's receipt").toEqual(keys);
  for (const intent of document.pending as unknown as Array<{ dedupeKey: string }>) expect(keys, "each queued intent has its receipt").toContain(intent.dedupeKey);
}

const answer = (frame: { ok: boolean; result?: unknown; error?: unknown }) => ({ ok: frame.ok, result: frame.result ?? null, error: frame.error ?? null });

const REGISTERED = { available: true, deviceRegistered: true, enabledDeviceCount: 1, pendingCount: 0, registered: true, relayOrigin: RELAY_ORIGIN, requiresGrantRotation: false };

interface PushLock {
  readonly gateway: LockGateway;
  readonly phone: LockClient;
  readonly relay: Relay;
  readonly sessionId: string;
  readonly service: () => NotificationService;
  build(): Promise<NotificationService>;
  freeze(): void;
  advance(milliseconds: number): void;
  document(): Promise<PushDocument>;
  prompt(text: string): Promise<{ ok: boolean; result?: any; error?: any }>;
}

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

async function pushLock(name: string, registration: Record<string, unknown> = {}): Promise<PushLock> {
  const relay = new Relay();
  let skew = 0;
  let frozen: number | undefined;
  const clock = () => (frozen ?? Date.now()) + skew;
  let current!: NotificationService;
  let gateway!: LockGateway;
  let home = "";
  const build = async () => {
    current = new NotificationService(new NotificationGrantStore(home), new PushRelayClient(RELAY_ORIGIN, relay.fetcher, clock), async () => ({ inputNeeded: true, finished: true, waiting: true }), clock,
      () => {}, () => {}, () => {}, () => false);
    await current.initialize();
    owned.push(async () => current.dispose());
    return current;
  };
  gateway = await startLockGateway(name, { notifications: async (tronHome) => { home = tronHome; return build(); } });
  owned.push(() => gateway.dispose());
  const phone = await gateway.connect("phone", { clientRole: "mobile" });
  expect(answer(await phone.request("push.registration.upsert", {
    commandId: gateway.commandId(), installationId: "lock-installation", grantId: GRANT,
    secret: SECRET, previewsEnabled: false, relayOrigin: RELAY_ORIGIN, sealKey: pushRecipient().sealKey, ...registration,
  })), "the registration").toEqual({ ok: true, result: REGISTERED, error: null });
  const created = await phone.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd });
  const sessionId = created.result.sessionId as string;
  const opened = await phone.request("session.open", { sessionId });
  expect((await phone.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
  return {
    gateway, phone, relay, sessionId, build,
    service: () => current,
    freeze: () => { frozen = Date.now(); },
    advance: (milliseconds) => { skew += milliseconds; },
    document: async () => JSON.parse(await readFile(join(gateway.tronHome, "state", "notifications.json"), "utf8")) as PushDocument,
    prompt: (text) => phone.send("session.prompt", { commandId: gateway.commandId(), sessionId, text }),
  };
}

describe("gateway/notifications delivery locks", () => {
  it("notifications-queued-restart: pushes the relay could not take stay queued and a restarted owner delivers them", async () => {
    const lock = await pushLock("notifications-queued-restart");
    const { gateway, phone, relay, sessionId } = lock;
    lock.freeze();
    const attempted = (count: number, label: string) => waitFor(async () => {
      const document = await lock.document();
      return document.pending.length === count && document.pending.every((intent) => intent.targets.every((target) => target.attempts === 1))
        ? document : undefined;
    }, label);
    relay.available = false;

    let reached!: () => void;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    gateway.script([
      () => fauxAssistantMessage("Finished while the relay was down."),
      async (_context, options) => {
        reached();
        await new Promise<void>((resolve) => {
          const signal = options?.signal;
          if (!signal || signal.aborted) { resolve(); return; }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage("Aborted turn response.");
      },
    ]);
    expect((await lock.prompt("finish while the relay is down")).ok).toBe(true);
    await gateway.settled(sessionId);
    await attempted(1, "the finished push's first attempt");
    lock.advance(1_000);
    const stoppable = await lock.prompt("start a run to stop");
    await awaitsWithin(held, "the abortable provider request");
    expect((await phone.request("session.abort", { commandId: gateway.commandId(), sessionId, operationId: stoppable.result.operationId })).ok).toBe(true);
    await gateway.settled(sessionId);
    const queued = await attempted(2, "the stopped push's first attempt");

    lock.service().dispose();
    relay.available = true;
    lock.advance(6_000);
    await lock.build();
    await waitFor(async () => (await lock.document()).pending.length === 0, "the restarted owner to deliver the queue");
    const inbox = await lock.service().inbox();

    const title = "Tron";
    const finishedMessage = "Tron has an update. Open Tron to view it.";
    const stoppedMessage = "Tron has an update. Open Tron to view it.";
    const sent = posts(relay);
    const finishedEnvelope = envelope(sessionId, title, "agent_finished", finishedMessage);
    const stoppedEnvelope = envelope(sessionId, title, "agent_finished", stoppedMessage);
    expect(sent, "each push is refused once while the relay is down, then delivered in order by the restarted owner").toEqual([
      { status: 503, id: DIGEST, envelope: finishedEnvelope }, { status: 503, id: DIGEST, envelope: stoppedEnvelope },
      { status: 200, id: DIGEST, envelope: finishedEnvelope }, { status: 200, id: DIGEST, envelope: stoppedEnvelope },
    ]);
    expect(sent[2]!.id, "the finished push is retried under its own request id").toBe(sent[0]!.id);
    expect(sent[3]!.id, "the stopped push is retried under its own request id").toBe(sent[1]!.id);
    expect(sent[0]!.id).not.toBe(sent[1]!.id);
    expect(sent[2]!.envelope, "and with the same envelope").toEqual(sent[0]!.envelope);
    expect(sent[3]!.envelope).toEqual(sent[1]!.envelope);
    const sessionKey = queued.receipts[0]!.sessionKey;
    const finished = (result: string) => push({ sessionKey, requestId: sent[0]!.id, envelope: sent[0]!.envelope, result, title, kind: "agent_finished", message: finishedMessage, sessionId });
    const stopped = (result: string) => push({ sessionKey, requestId: sent[1]!.id, envelope: sent[1]!.envelope, result, title, kind: "agent_finished", message: stoppedMessage, sessionId });
    expect(parsed(queued), "both pushes stay queued after one retryable attempt each").toEqual({
      receipts: [finished("queued").receipt, stopped("queued").receipt],
      pending: [finished("queued").pending(1, "retryable"), stopped("queued").pending(1, "retryable")],
      revocations: [], inbox: [finished("queued").inbox, stopped("queued").inbox] });
    dedupeKeysJoin(queued);
    const delivered = await lock.document();
    expect(parsed(delivered), "the restarted owner delivers both").toEqual({
      receipts: [finished("accepted_by_apns").receipt, stopped("accepted_by_apns").receipt], pending: [], revocations: [],
      inbox: [finished("accepted_by_apns").inbox, stopped("accepted_by_apns").inbox] });
    expect(delivered.receipts.map((receipt) => receipt.dedupeKey), "under the queued receipts")
      .toEqual(queued.receipts.map((receipt) => receipt.dedupeKey));
    const entry = (message: string) => ({ version: 1, id: expect.any(String), kind: "agent_finished", title, message, outcome: "accepted_by_apns",
      sessionId, isUnread: true, createdAt: ISO, updatedAt: ISO });
    expect(inbox, "the phone's inbox lists both, newest first, unread").toEqual({ notifications: [entry(stoppedMessage), entry(finishedMessage)], revision: expect.stringMatching(/^[0-9a-f]{32}$/u), unreadCount: 2 });
  }, 60_000);

  it("notifications-retry-after: a throttled push is retried exactly the relay's retryAfterSeconds later", async () => {
    const lock = await pushLock("notifications-retry-after");
    const { gateway, relay, sessionId } = lock;
    lock.freeze();
    relay.result = { status: "retryable", reason: "TooManyRequests", retryAfterSeconds: 7 };
    gateway.script([() => fauxAssistantMessage("Finished while APNs throttles.")]);
    expect((await lock.prompt("finish while APNs throttles")).ok).toBe(true);
    await gateway.settled(sessionId);
    const intent = await waitFor(async () => {
      const pending = (await lock.document()).pending[0] as unknown as { createdAt: string; targets: Array<{ attempts: number; nextAttemptAt: string }> } | undefined;
      return pending?.targets[0]?.attempts === 1 ? pending : undefined;
    }, "the throttled first attempt");
    expect(Date.parse(intent.targets[0]!.nextAttemptAt) - Date.parse(intent.createdAt), "the next attempt waits the relay's 7 s").toBe(7_000);
    relay.result = { status: "accepted_by_apns" };
    lock.advance(6_999);
    await lock.service().drain();
    expect(posts(relay), "nothing is sent before the wait ends").toHaveLength(1);
    lock.advance(1);
    await waitFor(async () => (await lock.document()).pending.length === 0, "the retry at exactly +7 s");
    expect(posts(relay).map((post) => post.id), "under the same request id").toEqual([posts(relay)[0]!.id, posts(relay)[0]!.id]);
  });

  it.each([true, false])("notifications-sealed: a sealed grant's v4 bodies carry no text and open with its key to the target copy (previews %s)", async (previewsEnabled) => {
    const key = pushRecipient();
    const lock = await pushLock(`notifications-sealed-${previewsEnabled}`, { previewsEnabled, sealKey: key.sealKey });
    const { gateway, phone, relay, sessionId } = lock;
    const title = "Sealed chat title text";
    const message = "Finished with sealed message text.";
    expect((await phone.request("session.rename", { commandId: gateway.commandId(), sessionId, name: title })).ok).toBe(true);
    gateway.script([() => fauxAssistantMessage(message)]);
    expect((await lock.prompt("finish a sealed run")).ok).toBe(true);
    await gateway.settled(sessionId);
    await lock.service().userInputRequired({ sessionId, interactionId: "sealed-input", observed: false, machineId: "lock-machine" });
    await waitFor(async () => (await lock.document()).pending.length === 0 && relay.requests.length === 2, "both sealed pushes to reach the relay");

    for (const request of relay.requests) {
      const raw = JSON.stringify(request.envelope);
      for (const text of [title, message, "Input needed", "Tron needs your input", "Tron has an update", sessionId, "lock-machine"]) {
        expect(raw, `the relay body never carries ${text}`).not.toContain(text);
      }
      expect((request.envelope as { kid: string }).kid).toBe(key.sealKey.kid);
    }
    expect(posts(relay).map((post) => post.envelope), "each body opens with the recipient key to the agent text, or the generic copy with previews off").toEqual([
      envelope(sessionId, previewsEnabled ? title : "Tron", "agent_finished", previewsEnabled ? message : "Tron has an update. Open Tron to view it."),
      { ...envelope(sessionId, "Input needed", "ask", "Tron needs your input. Open Tron to respond."), interruptionLevel: "time-sensitive" },
    ]);

    const upsert = (sealKey: unknown) => phone.request("push.registration.upsert", { commandId: gateway.commandId(), installationId: "lock-installation",
      grantId: GRANT, secret: SECRET, previewsEnabled, relayOrigin: RELAY_ORIGIN, sealKey });
    const rotated = pushRecipient();
    expect(answer(await upsert({ kid: rotated.sealKey.kid, publicKey: key.sealKey.publicKey })).error, "a kid that does not name its key is refused")
      .toMatchObject({ code: "invalid_request" });
    const answered = await upsert(rotated.sealKey);
    expect(answer(answered), "the rotated key's upsert answers without the key").toEqual({ ok: true, result: REGISTERED, error: null });
    const grants = (await lock.document() as unknown as { grants: Array<{ grantId: string; sealKey: unknown }> }).grants;
    expect(grants.map((grant) => [grant.grantId, grant.sealKey]), "an otherwise identical upsert with a rotated kid is stored").toEqual([[GRANT, rotated.sealKey]]);

    expect((await phone.request("push.registration.remove", { commandId: gateway.commandId() })).ok).toBe(true);
    await waitFor(async () => (await lock.document()).revocations.length === 0, "the sealed grant's revocation");
    expect(relay.requests.filter((request) => request.method === "DELETE").map((request) => request.path), "the grant revokes on v4").toEqual([`/v4/grants/${GRANT}`]);
    const holders: string[] = [];
    for (const file of await filesUnder(gateway.tronHome)) {
      if (file.endsWith(join("state", "notifications.json"))) continue;
      const text = await readFile(file, "utf8").catch(() => "");
      if ([key.sealKey.publicKey, rotated.sealKey.publicKey].some((publicKey) => text.includes(publicKey))) holders.push(file);
    }
    expect(holders, "no file but the grant store holds a seal key: not logs, receipts or JSONL").toEqual([]);
  });

  it("notifications-v4-only: a keyless registration is refused, a stored keyless grant does not load, and every relay request is sealed v4", async () => {
    const lock = await pushLock("notifications-v4-only");
    const { gateway, phone, relay, sessionId } = lock;
    const keyless = await phone.request("push.registration.upsert", { commandId: gateway.commandId(), installationId: "lock-installation",
      grantId: "lock-grant-keyless", secret: SECRET, previewsEnabled: true, relayOrigin: RELAY_ORIGIN });
    expect(answer(keyless).error, "a registration without a seal key is refused").toMatchObject({ code: "invalid_request" });
    gateway.script([() => fauxAssistantMessage("Finished on v4.")]);
    expect((await lock.prompt("finish on v4")).ok).toBe(true);
    await gateway.settled(sessionId);
    await waitFor(async () => (await lock.document()).pending.length === 0 && relay.requests.length === 1, "the push to reach the relay");
    expect((await phone.request("push.registration.remove", { commandId: gateway.commandId() })).ok).toBe(true);
    await waitFor(async () => (await lock.document()).revocations.length === 0, "the revocation to reach the relay");
    expect(posts(relay).map((post) => post.envelope), "the push is the sealed v4 body").toEqual([envelope(sessionId, "Tron", "agent_finished", "Tron has an update. Open Tron to view it.")]);
    expect(relay.requests.map((request) => `${request.method} ${request.path}`), "nothing reaches a v3 route").toEqual(["POST /v4/notifications", `DELETE /v4/grants/${GRANT}`]);

    const root = await mkdtemp(join(tmpdir(), "tron-notifications-keyless-"));
    owned.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "state"), { mode: 0o700 });
    const now = new Date().toISOString();
    await writeFile(join(root, "state", "notifications.json"), JSON.stringify({ version: 3, grants: [{ deviceId: "lock-device-0001", installationId: "lock-installation",
      grantId: "lock-grant-keyless", secret: SECRET, previewsEnabled: true, relayOrigin: RELAY_ORIGIN, active: true, createdAt: now, updatedAt: now }],
    pending: [], receipts: [], revocations: [], inbox: [] }), { mode: 0o600 });
    await expect(new NotificationGrantStore(root).initialize(), "a stored keyless grant never loads").rejects.toThrow("Notification state is malformed or oversized");
  });

  it("notifications-envelope-cap: maximum-size relay envelopes round-trip through the store and one byte more is refused", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-notifications-cap-"));
    owned.push(() => rm(root, { recursive: true, force: true }));
    const store = new NotificationGrantStore(root);
    await store.initialize();
    const now = new Date().toISOString();
    const intent = (relayEnvelope: string) => (document: Awaited<ReturnType<NotificationGrantStore["snapshot"]>>) => {
      document.pending = Array.from({ length: 4 }, (_, index) => ({ id: `cap-intent-${index}`, dedupeKey: notificationHash(`cap\0${index}`),
        sessionKey: notificationHash("cap-session"), kind: "explicit" as const, createdAt: now, expiresAt: now,
        targets: [{ grantId: GRANT, requestId: `cap-request-${index}`, relayEnvelope, message: "m", attempts: 0, nextAttemptAt: now, outcome: "pending" as const }] }));
      return document;
    };
    const maximum = "x".repeat(4_096);
    await store.update(intent(maximum));
    expect((await new NotificationGrantStore(root).snapshot()).pending.map((item) => item.targets[0]!.relayEnvelope), "a reopened store reads them back")
      .toEqual(Array(4).fill(maximum));
    await expect(store.update(intent(`${maximum}x`)), "one byte over is refused").rejects.toThrow();
  });

  it("notifications-queued-cancel: removing the registration cancels a queued push and revokes the grant once the relay is back", async () => {
    const lock = await pushLock("notifications-queued-cancel");
    const { gateway, phone, relay, sessionId } = lock;
    lock.freeze();
    relay.available = false;
    gateway.script([() => fauxAssistantMessage("Finished while the relay was down.")]);
    expect((await lock.prompt("finish while the relay is down")).ok).toBe(true);
    await gateway.settled(sessionId);
    const queued = await waitFor(async () => {
      const document = await lock.document();
      return document.pending[0]?.targets[0]?.attempts === 1 ? document : undefined;
    }, "the push's first attempt");

    const removed = await phone.request("push.registration.remove", { commandId: gateway.commandId() });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    const cancelled = await waitFor(async () => {
      const document = await lock.document();
      return (document.revocations[0] as { attempts?: number } | undefined)?.attempts === 1 ? document : undefined;
    }, "the revocation's first attempt");
    relay.available = true;
    lock.advance(60_000);
    await lock.service().drain();
    await waitFor(async () => (await lock.document()).revocations.length === 0, "the revocation to reach the relay");
    lock.advance(600_000);
    await lock.service().drain();
    const inbox = await lock.service().inbox();

    const title = "Tron";
    const message = "Tron has an update. Open Tron to view it.";
    const sent = posts(relay);
    expect(sent, "the push is attempted once and never again").toEqual([{ status: 503, id: DIGEST, envelope: envelope(sessionId, title, "agent_finished", message) }]);
    const revocations = relay.requests.filter((request) => request.method === "DELETE");
    expect(revocations.map(({ path, status, envelope: body }) => ({ path, status, body })), "the grant is revoked once the relay is back")
      .toEqual([{ path: `/v4/grants/${GRANT}`, status: 503, body: null }, { path: `/v4/grants/${GRANT}`, status: 200, body: null }]);
    expect(revocations[1]!.requestDigest, "under one request id").toBe(revocations[0]!.requestDigest);
    expect(revocations[0]!.requestDigest).toEqual(DIGEST);
    expect(revocations[0]!.requestDigest).not.toBe(sent[0]!.id);
    expect(relay.requests.map((request) => request.method), "in this order").toEqual(["POST", "DELETE", "DELETE"]);
    const sessionKey = queued.receipts[0]!.sessionKey;
    const finished = (result: string) => push({ sessionKey, requestId: sent[0]!.id, envelope: sent[0]!.envelope, result, title, kind: "agent_finished", message, sessionId });
    expect(parsed(queued), "the push is queued after one retryable attempt").toEqual({
      receipts: [finished("queued").receipt], pending: [finished("queued").pending(1, "retryable")], revocations: [], inbox: [finished("queued").inbox] });
    dedupeKeysJoin(queued);
    const failed = { receipts: [finished("failed").receipt], pending: [], inbox: [finished("failed").inbox] };
    expect(parsed(cancelled), "removing the registration cancels it: receipt and inbox failed, the grant's revocation queued").toEqual({ ...failed,
      revocations: [{ grantId: GRANT, secret: SECRET, requestId: revocations[0]!.requestDigest, attempts: 1, createdAt: ISO, nextAttemptAt: ISO }] });
    expect(parsed(await lock.document()), "the delivered revocation leaves the store").toEqual({ ...failed, revocations: [] });
    expect(inbox, "the phone's inbox keeps the failed push, unread").toEqual({ notifications: [{ version: 1, id: expect.any(String), kind: "agent_finished",
      title, message, outcome: "failed", sessionId, isUnread: true, createdAt: ISO, updatedAt: ISO }], revision: expect.stringMatching(/^[0-9a-f]{32}$/u), unreadCount: 1 });
    expect(answer(removed), "the phone's removal").toEqual({ ok: true, result: { removed: true }, error: null });
  }, 60_000);
});
