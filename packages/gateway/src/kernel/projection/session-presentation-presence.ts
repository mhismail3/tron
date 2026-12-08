import { performance } from "node:perf_hooks";

const SESSION_PRESENTATION_LEASE_MS = 45_000;
const RECONNECT_GRACE_MS = 20_000;
const RECENT_PRESENCE_MS = 120_000;

export type SessionPresence = "present" | "held" | "recent" | "absent";
export type PresencePurpose = "ask_user" | "input" | "completion" | "notify";

export function observesSession(presence: SessionPresence): boolean {
  return presence === "present" || presence === "held";
}

export interface SessionPresenceRecord {
  sessionId: string;
  connectionId?: string;
  reason: "shown" | "hidden" | "closed" | "dropped" | "replaced" | "expired" | PresencePurpose;
  outcome: "visible" | "hidden" | "held" | "recent";
}

export interface SessionPresentationPresenceProjection {
  visible: boolean;
  revision: number;
}

interface SessionPresentationPresenceLease {
  clientId: string;
  sessionId: string;
  subscriptionToken: string;
  revision: number;
  visible: boolean;
  held: boolean;
  expiresAt: number;
}

export class SessionPresentationPresenceRegistry {
  private readonly leasesByClient = new Map<string, SessionPresentationPresenceLease>();
  private readonly lastPresentAt = new Map<string, number>();

  constructor(private readonly record: (record: SessionPresenceRecord) => void) {}

  set(input: {
    clientId: string;
    sessionId: string;
    subscriptionToken: string;
    revision: number;
    visible: boolean;
  }, onVisible?: () => void): SessionPresentationPresenceProjection {
    this.releaseHeld(input.sessionId);
    const current = this.leasesByClient.get(input.clientId);
    if (current
      && current.sessionId === input.sessionId
      && current.subscriptionToken === input.subscriptionToken
      && input.revision <= current.revision) {
      return { visible: this.isLeaseVisible(current), revision: current.revision };
    }

    const wasVisible = current !== undefined && this.isLeaseVisible(current);
    const opened = input.visible && (!current
      || current.sessionId !== input.sessionId
      || current.subscriptionToken !== input.subscriptionToken
      || !wasVisible);
    if (current && wasVisible && (!input.visible || current.sessionId !== input.sessionId)) this.end(current, "hidden");
    else if (current?.visible && !wasVisible) this.expire(current);
    this.leasesByClient.set(input.clientId, {
      ...input,
      held: false,
      expiresAt: input.visible ? performance.now() + SESSION_PRESENTATION_LEASE_MS : 0,
    });
    if (opened) {
      this.record({ sessionId: input.sessionId, connectionId: input.clientId, reason: "shown", outcome: "visible" });
      onVisible?.();
    }
    return { visible: input.visible, revision: input.revision };
  }

  presence(sessionId: string, purpose: PresencePurpose): SessionPresence {
    let presence: SessionPresence = "absent";
    for (const lease of [...this.leasesByClient.values()]) {
      if (lease.sessionId !== sessionId || !lease.visible) continue;
      if (!this.isLeaseVisible(lease)) this.expire(lease);
      else if (!lease.held) presence = "present";
      else if (presence === "absent") presence = "held";
    }
    if (presence === "present") return presence;
    if (presence === "absent") {
      const last = this.lastPresentAt.get(sessionId);
      if (last === undefined || performance.now() - last >= RECENT_PRESENCE_MS) return presence;
      presence = "recent";
    }
    this.record({ sessionId, reason: purpose, outcome: presence });
    return presence;
  }

  remove(clientId: string, reason: "closed" | "dropped", sessionId?: string): void {
    const current = this.leasesByClient.get(clientId);
    if (!current || sessionId !== undefined && current.sessionId !== sessionId) return;
    if (reason === "dropped" && this.isLeaseVisible(current) && !current.held) {
      current.held = true;
      current.expiresAt = Math.min(current.expiresAt, performance.now() + RECONNECT_GRACE_MS);
      this.record({ sessionId: current.sessionId, connectionId: clientId, reason, outcome: "held" });
      return;
    }
    this.leasesByClient.delete(clientId);
    if (this.isLeaseVisible(current)) this.end(current, reason);
    else if (current.visible) this.expire(current);
  }

  removeSession(sessionId: string): void {
    for (const [clientId, lease] of this.leasesByClient) {
      if (lease.sessionId === sessionId) this.leasesByClient.delete(clientId);
    }
    this.lastPresentAt.delete(sessionId);
  }

  rekey(previousSessionId: string, nextSessionId: string): void {
    if (previousSessionId === nextSessionId) return;
    for (const lease of this.leasesByClient.values()) {
      if (lease.sessionId === previousSessionId) lease.sessionId = nextSessionId;
    }
    const last = this.lastPresentAt.get(previousSessionId);
    this.lastPresentAt.delete(previousSessionId);
    if (last !== undefined) this.lastPresentAt.set(nextSessionId, last);
  }

  private releaseHeld(sessionId: string): void {
    for (const [clientId, lease] of this.leasesByClient) {
      if (lease.sessionId !== sessionId || !lease.held) continue;
      this.leasesByClient.delete(clientId);
      if (this.isLeaseVisible(lease)) this.end(lease, "replaced");
      else if (lease.visible) this.expire(lease);
    }
  }

  private expire(lease: SessionPresentationPresenceLease): void {
    lease.visible = false;
    if (lease.held) this.leasesByClient.delete(lease.clientId);
    this.end(lease, "expired", lease.expiresAt);
  }

  private end(lease: SessionPresentationPresenceLease, reason: SessionPresenceRecord["reason"], at = performance.now()): void {
    for (const [sessionId, last] of this.lastPresentAt) {
      if (at - last >= RECENT_PRESENCE_MS) this.lastPresentAt.delete(sessionId);
    }
    this.lastPresentAt.set(lease.sessionId, Math.max(this.lastPresentAt.get(lease.sessionId) ?? 0, at));
    this.record({ sessionId: lease.sessionId, connectionId: lease.clientId, reason, outcome: "hidden" });
  }

  private isLeaseVisible(lease: SessionPresentationPresenceLease): boolean {
    return lease.visible && lease.expiresAt > performance.now();
  }
}
