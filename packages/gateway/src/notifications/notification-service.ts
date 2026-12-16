import { createHash, randomUUID } from "node:crypto";
import { GatewayError } from "../errors.js";
import {
  MAXIMUM_NOTIFICATION_INBOX_ENTRIES,
  MAXIMUM_NOTIFICATION_RECEIPTS,
  MAXIMUM_PENDING_INTENTS,
  MAXIMUM_PUSH_GRANTS,
  MAXIMUM_REVOCATIONS,
  NotificationGrantStore,
  notificationHash,
  isEndpointSecret,
  isSealKey,
  type NotificationDocument,
  type NotificationInboxEntry,
  type NotificationInboxOutcome,
  type NotificationKind,
  type NotificationReceipt,
  type RevocationTombstone,
  type PushGrant,
  type SealKey,
} from "./grant-store.js";
import { isX25519PublicKey, sealPushAlert } from "./push-seal.js";
import { PushRelayClient, type RelayNotificationOutcome, type RelayNotificationResult } from "./relay-client.js";
import { CONTROL_CHARACTER, CONTROL_CHARACTER_EXCEPT_LINE_BREAKS } from "../foundation/control-characters.js";
import { core as wakePush } from "../core/home/wake-push/facade.js";

const INTENT_TTL_MS = 15 * 60_000;
const RECEIPT_TTL_MS = 24 * 60 * 60_000;
const GENERIC_MESSAGE = "Tron has an update. Open Tron to view it.";
const INPUT_MESSAGE = "Tron needs your input. Open Tron to respond.";
const RETRY_DELAYS_MS = [5_000, 20_000, 60_000, 180_000] as const;
const ACTIVE_OUTCOMES = new Set(["pending", "retryable"]);
const SESSION_ROUTE_ID = /^[A-Za-z0-9_:-]{1,160}$/u;
const DECISION_ID = /^[A-Za-z0-9_-]{1,160}$/u;
const INBOX_CHANGED_DEBOUNCE_MS = 250;
const INBOX_CURSOR = /^(-?\d{1,16})\.([A-Za-z0-9_-]{8,160})$/u;

export interface NotificationPolicy { inputNeeded: boolean; finished: boolean; waiting: boolean }
export const NOTIFICATION_POLICY_KEYS = ["notifications.push.inputNeeded", "notifications.push.finished", "notifications.push.waiting"] as const;
export async function readNotificationPolicy(
  read: (keys: readonly string[]) => Promise<Readonly<Record<string, unknown>>>,
): Promise<NotificationPolicy> {
  const values = await read(NOTIFICATION_POLICY_KEYS);
  const flag = (key: string): boolean => {
    const value = values[key];
    if (typeof value !== "boolean") throw new GatewayError("conflict", `${key} did not resolve to a boolean`);
    return value;
  };
  return {
    inputNeeded: flag("notifications.push.inputNeeded"),
    finished: flag("notifications.push.finished"),
    waiting: flag("notifications.push.waiting"),
  };
}
export type NotificationAdmissionStatus = "queued" | "suppressed" | "rate_limited" | "unavailable";
interface NotificationStatus {
  available: boolean;
  registered: boolean;
  deviceRegistered: boolean;
  enabledDeviceCount: number;
  pendingCount: number;
  relayOrigin?: string;
  requiresGrantRotation: boolean;
}

export interface NotificationInboxItem {
  version: 1;
  id: string;
  kind: NotificationKind;
  createdAt: string;
  updatedAt: string;
  title: string;
  message: string;
  sessionId: string;
  isUnread: boolean;
  outcome: NotificationInboxOutcome;
}
interface NotificationInboxPage {
  notifications: NotificationInboxItem[];
  revision: string;
  unreadCount: number;
  nextCursor?: string;
}
export type NotificationInboxChanged = { revision: string; unreadCount: number };
type NotificationInboxFilter = "all" | "unread";
interface InboxOrderKey { createdAt: number; id: string }

function inboxOrder(createdAt: string, id: string): InboxOrderKey { return { createdAt: Date.parse(createdAt), id }; }
function compareInboxOrder(left: InboxOrderKey, right: InboxOrderKey): number {
  if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt;
  return left.id.localeCompare(right.id);
}
function inboxCursor(key: InboxOrderKey): string { return `${key.createdAt}.${key.id}`; }
function parseInboxCursor(value: string): InboxOrderKey {
  const match = INBOX_CURSOR.exec(value);
  if (!match) throw new GatewayError("invalid_request", "Notification inbox cursor is invalid");
  return { createdAt: Number(match[1]), id: match[2]! };
}
function entryOrder(entry: NotificationInboxEntry): InboxOrderKey { return inboxOrder(entry.createdAt, entry.id); }

function carriesAgentText(kind: NotificationKind): boolean { return kind !== "waiting"; }
function genericMessage(kind: NotificationKind): string { return kind === "ask" ? INPUT_MESSAGE : GENERIC_MESSAGE; }
function iso(ms: number): string { return new Date(ms).toISOString(); }
function isID(value: string): boolean { return /^[A-Za-z0-9_-]{8,160}$/u.test(value); }
function boundedText(value: string, maximumBytes: number, field: "message" | "title"): string {
  const normalized = value.trim();
  if (!normalized || Buffer.byteLength(normalized) > maximumBytes || CONTROL_CHARACTER_EXCEPT_LINE_BREAKS.test(normalized)) {
    throw new GatewayError("invalid_request", `Notification ${field} must contain 1 through ${maximumBytes} UTF-8 bytes of text`);
  }
  return normalized;
}
const EMPHASIS = ["***", "**", "*", "__", "_", "~~"].map((marker) => {
  const mark = marker.replaceAll("*", "\\*");
  const kind = mark.slice(0, 2);
  return new RegExp(`(^|[^\\p{L}\\p{N}${kind}])${mark}(?![\\s${kind}])(.+?)(?<![\\s${kind}])${mark}(?![\\p{L}\\p{N}${kind}]|\\.\\p{L})`, "gu");
});
function plainEmphasis(text: string): string {
  const stripped = EMPHASIS.reduce((value, pattern) => value.replace(pattern, "$1$2"), text);
  return stripped === text ? text : plainEmphasis(stripped);
}
export function plainNotificationText(markdown: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const source of markdown.split(/\r?\n/u)) {
    const closer = fence && /^\s*(`{3,}|~{3,})\s*$/u.exec(source)?.[1];
    const opener = !fence && /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:(`{3,})[^`]*|(~{3,}).*)$/u.exec(source);
    if (closer && closer[0] === fence![0] && closer.length >= fence!.length || opener) {
      fence = opener ? opener[1] ?? opener[2] : undefined;
      continue;
    }
    if (fence) {
      if (source.trim()) lines.push(source.replace(/\s+/gu, " ").trim());
      continue;
    }
    if (/^\s*(?:(?:[-*_]\s*){3,}|\|?(?:\s*:?-+:?\s*\|)+\s*:?-*:?\s*)$/u.test(source)) continue;
    let line = source.replace(/^\s*(?:>\s?)*(?:#{1,6}\s+)?(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/u, "");
    if (/^\|.*\|$/u.test(line.trim())) line = line.trim().slice(1, -1).split("|").map((cell) => cell.trim()).join(", ");
    line = line.replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/gu, "$1").replace(/<(https?:\/\/[^>\s]+)>/gu, "$1");
    const spans: string[] = [];
    line = plainEmphasis(line.replace(/`+([^`]+?)`+/gu, (_, code: string) => `\uE000${spans.push(code) - 1}\uE001`))
      .replace(/\uE000(\d+)\uE001/gu, (_, index: string) => spans[Number(index)]!);
    line = line.replace(/\s+/gu, " ").trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
}
function boundedRoute(route: { sessionId: string; machineId: string } | undefined, sessionId: string) {
  if (route === undefined) return undefined;
  if (route.sessionId !== sessionId || !SESSION_ROUTE_ID.test(route.sessionId) || !route.machineId
    || Buffer.byteLength(route.machineId) > 256 || CONTROL_CHARACTER.test(route.machineId)) {
    throw new GatewayError("invalid_request", "Notification route is malformed");
  }
  return route;
}
function retainInboxRows(inbox: NotificationInboxEntry[]): NotificationInboxEntry[] {
  if (inbox.length <= MAXIMUM_NOTIFICATION_INBOX_ENTRIES) return inbox;
  const excess = inbox.length - MAXIMUM_NOTIFICATION_INBOX_ENTRIES;
  const evicted = new Set<string>();
  for (const entry of inbox) {
    if (evicted.size >= excess) break;
    if (entry.readAt !== undefined) evicted.add(entry.id);
  }
  for (const entry of inbox) {
    if (evicted.size >= excess) break;
    if (entry.readAt === undefined) evicted.add(entry.id);
  }
  return inbox.filter((entry) => !evicted.has(entry.id));
}

function prune(document: NotificationDocument, now: number): NotificationDocument {
  const expired = new Set(document.pending.filter((intent) => Date.parse(intent.expiresAt) <= now).map((intent) => intent.dedupeKey));
  for (const receipt of document.receipts) if (expired.has(receipt.dedupeKey) && receipt.result === "queued") receipt.result = "expired";
  for (const entry of document.inbox) {
    if (expired.has(entry.dedupeKey) && entry.outcome === "queued") {
      entry.outcome = "expired";
      entry.updatedAt = iso(now);
    }
  }
  document.receipts = document.receipts.filter((receipt) => Date.parse(receipt.expiresAt) > now).slice(-512);
  document.pending = document.pending.filter((intent) => Date.parse(intent.expiresAt) > now).slice(-MAXIMUM_PENDING_INTENTS);
  document.inbox = retainInboxRows(document.inbox);
  document.revocations = document.revocations.slice(-MAXIMUM_REVOCATIONS);
  return document;
}
function receiptFor(input: {
  dedupeKey: string; sessionKey: string; grantIds: string[]; now: number; result: NotificationReceipt["result"];
}): NotificationReceipt {
  return { dedupeKey: input.dedupeKey, sessionKey: input.sessionKey, grantIds: input.grantIds, createdAt: iso(input.now), expiresAt: iso(input.now + RECEIPT_TTL_MS), result: input.result };
}

function inboxRevision(entries: NotificationInboxEntry[]): string {
  return createHash("sha256")
    .update(entries.map((entry) => `${entry.id}\0${entry.updatedAt}\0${entry.readAt ?? "unread"}\0${entry.outcome}\0${entry.sessionId}`).join("\n"))
    .digest("hex").slice(0, 32);
}

function inboxState(entries: NotificationInboxEntry[]): NotificationInboxChanged {
  return { revision: inboxRevision(entries), unreadCount: entries.filter((entry) => entry.readAt === undefined).length };
}

function inboxItem(entry: NotificationInboxEntry): NotificationInboxItem {
  return {
    version: 1,
    id: entry.id,
    kind: entry.kind,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    title: entry.title,
    message: entry.message,
    sessionId: entry.sessionId,
    isUnread: entry.readAt === undefined,
    outcome: entry.outcome,
  };
}

function retainRevocationAuthority(document: NotificationDocument, now: number): NotificationDocument {
  const revoking = new Set(document.revocations.map((item) => item.grantId));
  if (revoking.size === 0) return document;
  document.grants = document.grants.filter((grant) => !revoking.has(grant.grantId));
  for (const intent of document.pending) {
    intent.targets = intent.targets.filter((target) => !revoking.has(target.grantId));
    if (intent.targets.length === 0) {
      const receipt = document.receipts.find((candidate) => candidate.dedupeKey === intent.dedupeKey);
      if (receipt?.result === "queued") receipt.result = "failed";
      const inbox = document.inbox.find((entry) => entry.dedupeKey === intent.dedupeKey);
      if (inbox?.outcome === "queued") {
        inbox.outcome = "failed";
        inbox.updatedAt = iso(now);
      }
    }
  }
  document.pending = document.pending.filter((intent) => intent.targets.length > 0);
  return document;
}

interface PushRegistrationInput {
  deviceId: string;
  installationId: string;
  grantId: string;
  secret: string;
  previewsEnabled: boolean;
  relayOrigin: string;
  sealKey?: SealKey;
}

function assertRegistration(input: PushRegistrationInput): void {
  if (![input.deviceId, input.installationId, input.grantId].every(isID) || !isEndpointSecret(input.secret)
    || (input.sealKey !== undefined && (!isSealKey(input.sealKey) || !isX25519PublicKey(Buffer.from(input.sealKey.publicKey, "base64url"))))) {
    throw new GatewayError("invalid_request", "Push registration credentials are malformed");
  }
}

function revocationOf(grant: PushGrant, now: number): RevocationTombstone {
  return {
    grantId: grant.grantId,
    secret: grant.secret,
    requestId: notificationHash(`revoke\0${grant.grantId}`),
    createdAt: iso(now), attempts: 0, nextAttemptAt: iso(now),
    ...(grant.sealKey ? { api: "v4" as const } : {}),
  };
}

function isUnchangedRegistration(
  document: NotificationDocument,
  before: string,
  previous: PushGrant | undefined,
  input: PushRegistrationInput,
): boolean {
  return previous !== undefined
    && previous.grantId === input.grantId
    && previous.installationId === input.installationId
    && previous.secret === input.secret
    && previous.relayOrigin === input.relayOrigin
    && previous.previewsEnabled === input.previewsEnabled
    && previous.sealKey?.kid === input.sealKey?.kid
    && previous.active && previous.disabledReason === undefined
    && before === JSON.stringify(document);
}

function registrationRevision(grants: readonly PushGrant[], relayOrigin: string | undefined): string {
  return createHash("sha256")
    .update([
      relayOrigin ?? "",
      ...grants
        .map((grant) => [grant.deviceId, grant.installationId, grant.grantId,
          grant.active ? "active" : grant.disabledReason ?? "inactive", grant.relayOrigin ?? "",
          ...(grant.sealKey ? [grant.sealKey.kid] : [])].join("\0"))
        .sort(),
    ].join("\n"))
    .digest("hex")
    .slice(0, 32);
}

export class NotificationService {
  private timer: NodeJS.Timeout | undefined;
  private draining = false;
  private inboxChangedTimer: NodeJS.Timeout | undefined;
  private pendingInboxChanged: NotificationInboxChanged | undefined;
  private readonly pendingInboxReadIds = new Set<string>();
  private inboxReadFlush: Promise<void> | undefined;
  private advertisedGrantRevision = registrationRevision([], undefined);
  constructor(
    private readonly store: NotificationGrantStore,
    private readonly relay: PushRelayClient,
    private readonly policy: () => Promise<NotificationPolicy>,
    private readonly now: () => number = Date.now,
    private readonly inboxChanged: (payload: NotificationInboxChanged) => void = () => {},
    private readonly inboxReadFailed: () => void = () => {},
    private readonly deliverySignal: (signal: { kind: NotificationKind; outcome: "refused" | "failed" | "rate_limited"; relayReason: string }) => void = () => {},
    private readonly isHomeSession: (sessionId: string) => boolean = () => false,
  ) {}

  async initialize(): Promise<void> {
    await this.store.initialize();
    const now = this.now();
    await this.update((document) => retainRevocationAuthority(prune(document, now), now));
    this.timer = setInterval(() => void this.drain(), 2_000);
    this.timer.unref();
    void this.drain();
  }

  private reportDelivery(signal: { kind: NotificationKind; outcome: "refused" | "failed" | "rate_limited"; relayReason: string }): void {
    try { this.deliverySignal(signal); } catch { }
  }

  private async update(transform: (document: NotificationDocument) => NotificationDocument | undefined): Promise<NotificationDocument> {
    const document = await this.store.update(transform);
    this.advertisedGrantRevision = registrationRevision(document.grants, this.relay.relayOrigin);
    return document;
  }

  get registrationRevision(): string { return this.advertisedGrantRevision; }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.inboxChangedTimer) clearTimeout(this.inboxChangedTimer);
    this.inboxChangedTimer = undefined;
    this.pendingInboxChanged = undefined;
  }

  private publishInboxChanged(document: NotificationDocument): void {
    this.pendingInboxChanged = inboxState(document.inbox);
    if (this.inboxChangedTimer) return;
    this.inboxChangedTimer = setTimeout(() => {
      this.inboxChangedTimer = undefined;
      const payload = this.pendingInboxChanged;
      this.pendingInboxChanged = undefined;
      if (!payload) return;
      try { this.inboxChanged(payload); } catch { }
    }, INBOX_CHANGED_DEBOUNCE_MS);
    this.inboxChangedTimer.unref();
  }

  async upsertGrant(input: PushRegistrationInput): Promise<NotificationStatus> {
    assertRegistration(input);
    if (!this.relay.relayOrigin || input.relayOrigin !== this.relay.relayOrigin) {
      return this.status(input.deviceId);
    }
    const now = this.now();
    let rotated = false;
    await this.update((document) => {
      const before = JSON.stringify(document);
      retainRevocationAuthority(prune(document, now), now);
      if (document.revocations.some((item) => item.grantId === input.grantId)) {
        throw new GatewayError("conflict", "Push grant is awaiting revocation and must rotate before registration");
      }
      const anotherDevice = document.grants.find((grant) => grant.grantId === input.grantId && grant.deviceId !== input.deviceId);
      if (anotherDevice) throw new GatewayError("conflict", "Push grant is already bound to another device");
      const previous = document.grants.find((grant) => grant.deviceId === input.deviceId);
      if (isUnchangedRegistration(document, before, previous, input)) {
        return undefined;
      }
      if (previous && previous.grantId === input.grantId
        && (previous.relayOrigin !== input.relayOrigin
          || (!previous.active && previous.disabledReason === "invalid_token"))) {
        previous.active = false;
        previous.disabledReason = "invalid_token";
        previous.updatedAt = iso(now);
        return document;
      }
      if (previous && previous.grantId === input.grantId
        && (previous.installationId !== input.installationId || previous.secret !== input.secret
          || (previous.sealKey === undefined) !== (input.sealKey === undefined))) {
        throw new GatewayError("conflict", "Push grant identity changed without an endpoint rotation");
      }
      const addsGrant = previous === undefined;
      const addsRevocation = previous !== undefined && previous.grantId !== input.grantId;
      if (document.grants.length + document.revocations.length + (addsGrant || addsRevocation ? 1 : 0) > MAXIMUM_REVOCATIONS) {
        throw new GatewayError("busy", "Push revocation capacity must drain before registering this endpoint", true);
      }
      if (addsRevocation) {
        rotated = true;
        document.revocations.push(revocationOf(previous, now));
      }
      const next: PushGrant = {
        deviceId: input.deviceId,
        installationId: input.installationId,
        grantId: input.grantId,
        secret: input.secret,
        previewsEnabled: input.previewsEnabled,
        relayOrigin: input.relayOrigin,
        ...(input.sealKey ? { sealKey: { kid: input.sealKey.kid, publicKey: input.sealKey.publicKey } } : {}),
        active: true,
        createdAt: previous?.createdAt ?? iso(now),
        updatedAt: iso(now),
      };
      document.grants = [...document.grants.filter((grant) => grant.deviceId !== input.deviceId && grant.grantId !== input.grantId), next];
      if (document.grants.length > MAXIMUM_PUSH_GRANTS) throw new GatewayError("busy", "Too many notification-enabled devices are registered", true);
      return document;
    });
    if (rotated) void this.drain();
    return this.status(input.deviceId);
  }

  async registrationIsCurrent(input: PushRegistrationInput): Promise<boolean> {
    assertRegistration(input);
    if (!this.relay.relayOrigin || input.relayOrigin !== this.relay.relayOrigin) return false;
    const document = await this.store.snapshot();
    const before = JSON.stringify(document);
    retainRevocationAuthority(prune(document, this.now()), this.now());
    if (document.revocations.some((item) => item.grantId === input.grantId)) return false;
    if (document.grants.some((grant) => grant.grantId === input.grantId && grant.deviceId !== input.deviceId)) return false;
    return isUnchangedRegistration(
      document,
      before,
      document.grants.find((grant) => grant.deviceId === input.deviceId),
      input,
    );
  }

  async removeDevice(deviceId: string): Promise<boolean> {
    let removed = false;
    let inboxDidChange = false;
    const now = this.now();
    const document = await this.update((current) => {
      prune(current, now);
      const grants = current.grants.filter((grant) => grant.deviceId === deviceId);
      removed = grants.length > 0;
      if (!removed) return undefined;
      current.grants = current.grants.filter((grant) => grant.deviceId !== deviceId);
      for (const intent of current.pending) {
        intent.targets = intent.targets.filter((target) => !grants.some((grant) => grant.grantId === target.grantId));
        if (intent.targets.length > 0) continue;
        const receipt = current.receipts.find((candidate) => candidate.dedupeKey === intent.dedupeKey);
        if (receipt?.result === "queued") receipt.result = "failed";
        const inbox = current.inbox.find((entry) => entry.dedupeKey === intent.dedupeKey);
        if (inbox?.outcome === "queued") {
          inbox.outcome = "failed";
          inbox.updatedAt = iso(now);
          inboxDidChange = true;
        }
      }
      current.pending = current.pending.filter((intent) => intent.targets.length > 0);
      for (const grant of grants) {
        current.revocations = current.revocations.filter((item) => item.grantId !== grant.grantId);
        current.revocations.push(revocationOf(grant, now));
      }
      return current;
    });
    if (inboxDidChange) this.publishInboxChanged(document);
    if (removed) void this.drain();
    return removed;
  }

  async status(deviceId?: string): Promise<NotificationStatus> {
    const document = await this.store.snapshot();
    const revoking = new Set(document.revocations.map((item) => item.grantId));
    const relayOrigin = this.relay.relayOrigin;
    const active = document.grants.filter((grant) => grant.active && grant.relayOrigin === relayOrigin
      && !revoking.has(grant.grantId));
    const deviceGrant = deviceId === undefined ? undefined : document.grants.find((grant) => grant.deviceId === deviceId);
    return {
      available: this.relay.available,
      registered: active.length > 0,
      deviceRegistered: deviceId === undefined ? false : active.some((grant) => grant.deviceId === deviceId),
      enabledDeviceCount: active.length,
      pendingCount: document.pending.length,
      ...(relayOrigin ? { relayOrigin } : {}),
      requiresGrantRotation: deviceGrant !== undefined && (deviceGrant.relayOrigin !== relayOrigin
        || !deviceGrant.active || deviceGrant.disabledReason === "invalid_token"),
    };
  }

  async inbox(input: { filter?: NotificationInboxFilter; cursor?: string; limit?: number } = {}): Promise<NotificationInboxPage> {
    const now = this.now();
    const cursor = input.cursor === undefined ? undefined : parseInboxCursor(input.cursor);
    const filter = input.filter ?? "all";
    const requested = input.limit ?? 50;
    const limit = Number.isFinite(requested) ? Math.min(50, Math.max(1, Math.floor(requested))) : 50;
    let expiryChanged = false;
    const document = await this.update((current) => {
      const queuedBefore = current.inbox.filter((entry) => entry.outcome === "queued").length;
      prune(current, now);
      expiryChanged = current.inbox.filter((entry) => entry.outcome === "queued").length !== queuedBefore;
      return expiryChanged ? current : undefined;
    });
    if (expiryChanged) this.publishInboxChanged(document);
    const entries = [...document.inbox]
      .sort((left, right) => compareInboxOrder(entryOrder(left), entryOrder(right)))
      .filter((entry) => filter !== "unread" || entry.readAt === undefined)
      .filter((entry) => cursor === undefined || compareInboxOrder(entryOrder(entry), cursor) > 0);
    const selected = entries.slice(0, limit);
    const last = selected.at(-1);
    return {
      notifications: selected.map(entry => ({
        ...inboxItem(entry),
        ...(this.isHomeSession(entry.sessionId) ? { title: "Home" } : {}),
      })),
      ...inboxState(document.inbox),
      ...(last !== undefined && entries.length > limit ? { nextCursor: inboxCursor(entryOrder(last)) } : {}),
    };
  }

  async markInboxRead(input: { id?: string; requestId?: string }): Promise<{ changed: boolean; id?: string }> {
    if ((input.id === undefined) === (input.requestId === undefined)) {
      throw new GatewayError("invalid_request", "Notification read requires exactly one notification or request ID");
    }
    const identity = input.id ?? input.requestId!;
    if (!isID(identity)) throw new GatewayError("invalid_request", "Notification identity is malformed");
    const now = this.now();
    let changed = false;
    let resolvedId: string | undefined;
    const document = await this.update((current) => {
      prune(current, now);
      const entry = current.inbox.find((candidate) => input.id !== undefined
        ? candidate.id === input.id
        : candidate.requestIds.includes(input.requestId!));
      if (!entry) return undefined;
      resolvedId = entry.id;
      if (entry.readAt !== undefined) return undefined;
      entry.readAt = iso(now);
      entry.updatedAt = iso(now);
      changed = true;
      return current;
    });
    if (changed) this.publishInboxChanged(document);
    return { changed, ...(resolvedId ? { id: resolvedId } : {}) };
  }

  async markAllInboxRead(input: { through: string }): Promise<{ changed: number }> {
    const cut = parseInboxCursor(input.through);
    const now = this.now();
    let changed = 0;
    const document = await this.update((current) => {
      prune(current, now);
      for (const entry of current.inbox) {
        if (entry.readAt !== undefined) continue;
        if (compareInboxOrder(entryOrder(entry), cut) < 0) continue;
        entry.readAt = iso(now);
        entry.updatedAt = iso(now);
        changed += 1;
      }
      return changed > 0 ? current : undefined;
    });
    if (changed > 0) this.publishInboxChanged(document);
    return { changed };
  }

  async rekeySession(previousId: string, nextId: string): Promise<boolean> {
    if (!SESSION_ROUTE_ID.test(previousId) || !SESSION_ROUTE_ID.test(nextId)) {
      throw new GatewayError("invalid_request", "Notification session identity is malformed");
    }
    let matched = false;
    const document = await this.update((current) => {
      for (const entry of current.inbox) {
        if (entry.sessionId !== previousId) continue;
        entry.sessionId = nextId;
        matched = true;
      }
      return matched ? current : undefined;
    });
    if (matched) this.publishInboxChanged(document);
    return matched;
  }

  async markSessionInboxRead(sessionId: string): Promise<void> {
    if (!SESSION_ROUTE_ID.test(sessionId)) throw new GatewayError("invalid_request", "Notification session identity is malformed");
    try { await this.persistInboxReads(sessionId); }
    catch (error) {
      try { this.inboxReadFailed(); } catch { }
      throw error;
    }
  }

  private async flushInboxReads(): Promise<void> {
    if (this.inboxReadFlush) return this.inboxReadFlush;
    if (this.pendingInboxReadIds.size === 0) return;
    const operation = this.persistInboxReads();
    this.inboxReadFlush = operation;
    try { await operation; }
    finally { this.inboxReadFlush = undefined; }
  }

  private async persistInboxReads(sessionId?: string): Promise<void> {
    const ids = new Set<string>();
    let changed = false;
    const document = await this.update((current) => {
      const unread = current.inbox.filter((entry) => entry.readAt === undefined);
      const retained = new Set(unread.map((entry) => entry.id));
      for (const id of this.pendingInboxReadIds) if (!retained.has(id)) this.pendingInboxReadIds.delete(id);
      const readsHome = sessionId !== undefined && this.isHomeSession(sessionId);
      for (const entry of unread) {
        if (entry.sessionId === sessionId || readsHome && this.isHomeSession(entry.sessionId)) {
          this.pendingInboxReadIds.add(entry.id);
        }
      }
      for (const id of this.pendingInboxReadIds) ids.add(id);
      const now = this.now();
      for (const entry of unread) {
        if (!ids.has(entry.id)) continue;
        entry.readAt = iso(now);
        entry.updatedAt = iso(Math.max(now, Date.parse(entry.updatedAt)));
        changed = true;
      }
      return changed ? current : undefined;
    });
    for (const id of ids) this.pendingInboxReadIds.delete(id);
    if (changed) this.publishInboxChanged(document);
  }

  async suppressAutomatic(input: {
    sessionId: string;
    sourceId: string;
    kind: Exclude<NotificationKind, "explicit">;
  }): Promise<"suppressed"> {
    if (!input.sessionId || !input.sourceId || (input.kind !== "ask" && input.kind !== "agent_finished")) {
      throw new GatewayError("invalid_request", "Automatic notification identity is malformed");
    }
    const now = this.now();
    const dedupeKey = notificationHash(`${input.kind}\0${input.sessionId}\0${input.sourceId}`);
    const sessionKey = notificationHash(`session\0${input.sessionId}`);
    await this.update((current) => {
      prune(current, now);
      if (current.receipts.some((receipt) => receipt.dedupeKey === dedupeKey)
        || current.pending.some((intent) => intent.dedupeKey === dedupeKey)) return undefined;
      current.receipts.push(receiptFor({
        dedupeKey,
        sessionKey,
        grantIds: [],
        now,
        result: "suppressed",
      }));
      current.receipts = current.receipts.slice(-MAXIMUM_NOTIFICATION_RECEIPTS);
      return current;
    });
    return "suppressed";
  }

  async enqueue(input: {
    sessionId: string;
    sourceId: string;
    kind: NotificationKind;
    message: string;
    title?: string;
    interruptionLevel?: "time-sensitive";
    route?: { sessionId: string; machineId: string };
    decisions?: { id?: string };
    readOnAdmission?: boolean;
  }): Promise<NotificationAdmissionStatus> {
    const message = boundedText(plainNotificationText(input.message), 512, "message");
    const isHome = this.isHomeSession(input.sessionId);
    if (input.decisions && (Object.keys(input.decisions).some((key) => key !== "id")
      || (input.decisions.id !== undefined && !DECISION_ID.test(input.decisions.id)))) {
      throw new GatewayError("invalid_request", "Notification decision target is malformed");
    }
    const title = isHome && !input.decisions ? "Home"
      : input.title === undefined ? undefined : boundedText(plainNotificationText(input.title), 256, "title");
    const route = boundedRoute(input.route, input.sessionId);
    if (!input.sessionId || !input.sourceId) throw new GatewayError("invalid_request", "Notification identity is missing");
    const now = this.now();
    const dedupeKey = notificationHash(`${input.kind}\0${input.sessionId}\0${input.sourceId}`);
    const sessionKey = notificationHash(`session\0${input.sessionId}`);
    const policy = input.kind === "explicit" ? undefined : await this.policy();
    let result: NotificationAdmissionStatus = "queued";
    const document = await this.update((current) => {
      retainRevocationAuthority(prune(current, now), now);
      if (policy && (input.kind === "ask" && !policy.inputNeeded
        || input.kind === "agent_finished" && !policy.finished
        || input.kind === "waiting" && !policy.waiting)) {
        result = "suppressed";
        return undefined;
      }
      if (current.receipts.some((receipt) => receipt.dedupeKey === dedupeKey) || current.pending.some((intent) => intent.dedupeKey === dedupeKey)) {
        result = "suppressed";
        return undefined;
      }
      const grants = current.grants.filter((grant) => grant.active && grant.relayOrigin === this.relay.relayOrigin);
      if (!this.relay.available || grants.length === 0) {
        result = "unavailable";
        return undefined;
      }
      if (current.pending.length >= MAXIMUM_PENDING_INTENTS) {
        result = "rate_limited";
        this.reportDelivery({ kind: input.kind, outcome: "refused", relayReason: "pending_capacity" });
        return undefined;
      }
      const intentId = randomUUID();
      const expiresAt = iso(now + INTENT_TTL_MS);
      const targets = grants.map((grant) => {
        const exposesModelText = !carriesAgentText(input.kind) || grant.previewsEnabled;
        const targetMessage = exposesModelText ? message : genericMessage(input.kind);
        const targetTitle = title ? (isHome || input.kind === "ask" || grant.previewsEnabled ? title : "Tron") : undefined;
        const requestId = notificationHash(`${intentId}\0${grant.grantId}`);
        const relayEnvelope = grant.sealKey ? JSON.stringify({
          version: 2, notificationKind: input.kind,
          ...(input.interruptionLevel ? { interruptionLevel: input.interruptionLevel } : {}),
          requestId, kid: grant.sealKey.kid,
          sealed: sealPushAlert(Buffer.from(grant.sealKey.publicKey, "base64url"), {
            kid: grant.sealKey.kid, requestId, notificationKind: input.kind,
            ...(input.interruptionLevel ? { interruptionLevel: input.interruptionLevel } : {}),
            expiresAtMs: Date.parse(expiresAt), title: targetTitle ?? "Tron", body: targetMessage,
            sessionId: route?.sessionId ?? "", machineId: route?.machineId ?? "",
          }).toString("base64url"),
          expiresAt,
        }) : JSON.stringify({
          version: 1, kind: "agent_alert", notificationKind: input.kind,
          ...(input.interruptionLevel ? { interruptionLevel: input.interruptionLevel } : {}),
          requestId, message: targetMessage,
          ...(targetTitle ? { title: targetTitle } : {}),
          ...(route ? { sessionId: route.sessionId, machineId: route.machineId } : {}),
          ...(input.decisions ? { decisions: input.decisions } : {}),
          expiresAt,
        });
        return {
          grantId: grant.grantId, requestId, relayEnvelope,
          message: targetMessage,
          ...(targetTitle ? { title: targetTitle } : {}),
          ...(input.interruptionLevel ? { interruptionLevel: input.interruptionLevel } : {}),
          ...(route ? { route } : {}),
          attempts: 0, nextAttemptAt: iso(now), outcome: "pending" as const,
        };
      });
      current.pending.push({
        id: intentId, dedupeKey, sessionKey, kind: input.kind, createdAt: iso(now), expiresAt, targets,
      });
      current.receipts.push(receiptFor({ dedupeKey, sessionKey, grantIds: grants.map((grant) => grant.grantId), now, result: "queued" }));
      const inboxExposesModelText = !carriesAgentText(input.kind) || grants.every((grant) => grant.previewsEnabled);
      current.inbox.push({
        id: intentId,
        dedupeKey,
        requestIds: targets.map((target) => target.requestId),
        kind: input.kind,
        createdAt: iso(now),
        updatedAt: iso(now),
        title: isHome || input.kind === "ask" || grants.every((grant) => grant.previewsEnabled) ? title ?? "Tron" : "Tron",
        message: inboxExposesModelText ? message : genericMessage(input.kind),
        sessionId: input.sessionId,
        ...(route ? { machineId: route.machineId } : {}),
        outcome: "queued",
        ...(input.readOnAdmission === true ? { readAt: iso(now) } : {}),
      });
      current.inbox = retainInboxRows(current.inbox);
      return current;
    });
    if (result === "queued") {
      this.publishInboxChanged(document);
      void this.drain();
    }
    return result;
  }

  async userInputRequired(input: {
    sessionId: string;
    interactionId: string;
    observed: boolean;
    machineId?: string;
  }): Promise<void> {
    const push = wakePush.InputPush((await this.policy()).inputNeeded, input.observed);
    if (push === "inputNone") return;
    if (push === "inputSuppressed") {
      await this.suppressAutomatic({
        sessionId: input.sessionId,
        sourceId: input.interactionId,
        kind: "ask",
      });
      return;
    }
    await this.enqueue({
      sessionId: input.sessionId,
      sourceId: input.interactionId,
      kind: "ask",
      title: "Input needed",
      message: INPUT_MESSAGE,
      interruptionLevel: "time-sensitive",
      ...(input.machineId ? { route: { sessionId: input.sessionId, machineId: input.machineId } } : {}),
    });
  }

  async drain(): Promise<void> {
    await this.flushInboxReads().catch(() => {});
    if (this.draining || !this.relay.available) return;
    this.draining = true;
    try {
      const now = this.now();
      const document = await this.store.snapshot();
      const work = document.pending.flatMap((intent) => intent.targets
        .filter((target) => ACTIVE_OUTCOMES.has(target.outcome) && Date.parse(target.nextAttemptAt) <= now)
        .map((target) => ({ intent, target, grant: document.grants.find((grant) => grant.grantId === target.grantId) })))
        .slice(0, 16);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(4, work.length) }, async () => {
        while (cursor < work.length) {
          const item = work[cursor++]!;
          if (!item.grant?.active) { await this.recordOutcome(item.intent.id, item.target.grantId, "permanent_failure"); continue; }
          let outcome: RelayNotificationResult = { status: "retryable", reason: "relay_error" };
          try {
            outcome = await this.relay.send({
              grantId: item.grant.grantId, secret: item.grant.secret, requestId: item.target.requestId,
              relayEnvelope: item.target.relayEnvelope, api: item.grant.sealKey ? "v4" : "v3",
            });
          } catch { outcome = { status: "retryable", reason: "relay_error" }; }
          if (outcome.status === "rate_limited") {
            this.reportDelivery({ kind: item.intent.kind, outcome: "rate_limited", relayReason: outcome.reason ?? "unknown" });
          } else if (!["accepted_by_apns", "retryable", "in_progress"].includes(outcome.status)) {
            this.reportDelivery({ kind: item.intent.kind, outcome: "failed", relayReason: outcome.reason ?? outcome.status });
          }
          await this.recordOutcome(item.intent.id, item.target.grantId, outcome);
        }
      });
      await Promise.all(workers);
      await this.drainRevocations();
    } catch {
    } finally { this.draining = false; }
  }

  private async recordOutcome(intentId: string, grantId: string, result: RelayNotificationResult | RelayNotificationOutcome): Promise<void> {
    let outcome: RelayNotificationOutcome = typeof result === "string" ? result : result.status;
    const retryAfterSeconds = typeof result === "string" ? undefined : result.retryAfterSeconds;
    if (outcome === "in_progress") outcome = "retryable";
    if (outcome === "rate_limited") outcome = "permanent_failure";
    if (outcome === "invalid_grant") outcome = "invalid_token";
    const now = this.now();
    let inboxDidChange = false;
    const document = await this.update((current) => {
      prune(current, now);
      const intent = current.pending.find((candidate) => candidate.id === intentId);
      const target = intent?.targets.find((candidate) => candidate.grantId === grantId);
      if (!intent || !target || !ACTIVE_OUTCOMES.has(target.outcome)) return undefined;
      target.attempts += 1;
      const nextAttemptAt = now + (retryAfterSeconds === undefined
        ? RETRY_DELAYS_MS[Math.min(target.attempts, RETRY_DELAYS_MS.length) - 1]! : retryAfterSeconds * 1_000);
      if (outcome === "retryable" && nextAttemptAt < Date.parse(intent.expiresAt)) {
        target.outcome = "retryable";
        target.nextAttemptAt = iso(nextAttemptAt);
      } else {
        target.outcome = outcome === "retryable" ? "permanent_failure" : outcome;
      }
      if (outcome === "invalid_token") {
        const grant = current.grants.find((candidate) => candidate.grantId === grantId);
        if (grant) { grant.active = false; grant.disabledReason = "invalid_token"; grant.updatedAt = iso(now); }
      }
      if (intent.targets.every((candidate) => !ACTIVE_OUTCOMES.has(candidate.outcome))) {
        const receipt = current.receipts.find((candidate) => candidate.dedupeKey === intent.dedupeKey);
        const finalOutcome: NotificationInboxOutcome = intent.targets.some((candidate) => candidate.outcome === "accepted_by_apns") ? "accepted_by_apns"
          : intent.targets.some((candidate) => candidate.outcome === "ambiguous") ? "ambiguous" : "failed";
        if (receipt) receipt.result = finalOutcome;
        const inbox = current.inbox.find((entry) => entry.dedupeKey === intent.dedupeKey);
        if (inbox && inbox.outcome !== finalOutcome) {
          inbox.outcome = finalOutcome;
          inbox.updatedAt = iso(now);
          inboxDidChange = true;
        }
        current.pending = current.pending.filter((candidate) => candidate.id !== intent.id);
      }
      return current;
    });
    if (inboxDidChange) this.publishInboxChanged(document);
  }

  private async drainRevocations(): Promise<void> {
    const now = this.now();
    const document = await this.store.snapshot();
    for (const item of document.revocations.filter((candidate) => Date.parse(candidate.nextAttemptAt) <= now).slice(0, 1)) {
      let revoked = false;
      try { revoked = await this.relay.revoke(item.grantId, item.secret, item.requestId, item.api ?? "v3") === "revoked"; } catch { }
      await this.update((current) => {
        const candidate = current.revocations.find((entry) => entry.grantId === item.grantId);
        if (!candidate) return undefined;
        if (revoked) current.revocations = current.revocations.filter((entry) => entry.grantId !== item.grantId);
        else {
          candidate.attempts += 1;
          candidate.nextAttemptAt = iso(this.now() + Math.min(60 * 60_000, 5_000 * 2 ** Math.min(candidate.attempts, 9)));
        }
        return prune(current, this.now());
      });
    }
  }
}
