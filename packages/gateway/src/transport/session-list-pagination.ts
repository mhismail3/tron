import { createHmac, randomBytes } from "node:crypto";
import { GatewayError } from "../errors.js";
import type { SessionArchiveFilter, SessionListPage, SessionSummary } from "../protocol/types.js";
import { MAX_SUMMARY_TEXT_BYTES } from "../util/bounded-text.js";

const COMPACT_BYTES_PER_ROW = 2 * MAX_SUMMARY_TEXT_BYTES + 512;
const MAX_PAGE_BYTES = 4 * 1_024 * 1_024;
const MAX_EXTRA_BYTES_PER_LEASE = 4 * 1_024 * 1_024;

interface SessionListPageSource {
  readonly generation: string;
  readonly projectionToken: string;
  readonly listRevision: number;
  readonly count: number;
  readonly compactByteEstimate: number;
  readonly archivedCount?: number;
  page(offset: number, limit: number): Promise<SessionSummary[]>;
}

interface CatalogGeneration {
  key: string;
  scope: "user" | "all";
  source: SessionListPageSource;
  listRevision: number;
  byteCount: number;
}

interface SessionListLease {
  id: string;
  clientID: string;
  scope: "user" | "all";
  archived: SessionArchiveFilter;
  generationKey: string;
  sessionCount: number;
  extraBytes: number;
  listRevision: number;
  expiresAt: number;
  lastAccess: number;
}

export class SessionListPaginationStore {
  private readonly leases = new Map<string, SessionListLease>();
  private readonly generations = new Map<string, CatalogGeneration>();
  private readonly secret: Buffer;

  constructor(private readonly options: {
    now?: () => number;
    maxLeases?: number;
    maxSessionsPerLease?: number;
    maxTotalSessions?: number;
    maxLeasesPerClient?: number;
    leaseTTLms?: number;
    secret?: Buffer;
  } = {}) {
    this.secret = options.secret ?? randomBytes(32);
  }

  get activeLeaseCount(): number {
    this.prune();
    return this.leases.size;
  }

  releaseClient(clientID: string): void {
    for (const [id, lease] of this.leases) {
      if (lease.clientID === clientID) this.leases.delete(id);
    }
    this.pruneGenerations();
  }

  async firstPage(
    clientID: string,
    scope: "user" | "all",
    source: SessionListPageSource,
    limit: number,
    archived: SessionArchiveFilter = "exclude",
  ): Promise<SessionListPage> {
    this.prune();
    const extraBytes = this.validateSource(source, limit);
    const page = await this.hydratePage(source, 0, limit);
    const count = source.archivedCount === undefined ? {} : { archivedCount: source.archivedCount };
    if (source.count <= limit) {
      return { sessions: page, listRevision: source.listRevision, projectionToken: source.projectionToken, ...count };
    }

    this.prune();
    const byteCount = source.compactByteEstimate;
    const existing = this.generations.get(source.generation);
    if (existing && (existing.scope !== scope || existing.source !== source
      || existing.listRevision !== source.listRevision || existing.byteCount !== byteCount)) {
      throw new GatewayError("busy", "The session catalog generation changed during traversal", true);
    }
    const generation = existing ?? { key: source.generation, scope, source, listRevision: source.listRevision, byteCount };
    this.evictForCapacity(clientID, source.count, extraBytes);
    this.generations.set(source.generation, generation);
    const now = this.now();
    let id: string;
    do { id = randomBytes(6).toString("hex"); } while (this.leases.has(id));
    const lease: SessionListLease = { id, clientID, scope, archived, generationKey: source.generation, sessionCount: source.count, extraBytes, listRevision: source.listRevision, expiresAt: now + (this.options.leaseTTLms ?? 30_000), lastAccess: now };
    this.leases.set(id, lease);
    return { sessions: page, listRevision: source.listRevision, projectionToken: source.projectionToken, nextCursor: this.cursor(lease, page.length), ...count };
  }

  async nextPage(
    clientID: string,
    scope: "user" | "all",
    cursor: string,
    limit: number,
    archived: SessionArchiveFilter = "exclude",
  ): Promise<SessionListPage> {
    this.prune();
    const parsed = this.parse(cursor);
    const lease = this.leases.get(parsed.leaseID);
    const generation = lease ? this.generations.get(lease.generationKey) : undefined;
    if (!lease || !generation?.source || lease.clientID !== clientID || lease.scope !== scope
      || lease.archived !== archived || parsed.signature !== this.signature(lease, parsed.offset)
      || parsed.offset <= 0 || parsed.offset >= lease.sessionCount) this.invalidCursor();
    lease.lastAccess = this.now();
    let sessions: SessionSummary[];
    try {
      sessions = await this.hydratePage(generation.source, parsed.offset, limit);
    } catch (error) {
      this.leases.delete(lease.id);
      this.pruneGenerations();
      throw error;
    }
    if (this.leases.get(lease.id) !== lease) this.invalidCursor();
    const nextOffset = parsed.offset + sessions.length;
    if (nextOffset >= lease.sessionCount) this.leases.delete(lease.id);
    this.pruneGenerations();
    return { sessions, listRevision: lease.listRevision, projectionToken: generation.source.projectionToken, ...(nextOffset < lease.sessionCount ? { nextCursor: this.cursor(lease, nextOffset) } : {}) };
  }

  private validateSource(source: SessionListPageSource, limit: number): number {
    const maximumSessions = Math.min(this.options.maxSessionsPerLease ?? 25_000, this.options.maxTotalSessions ?? 50_000);
    const extraBytes = Math.max(0, source.compactByteEstimate - source.count * COMPACT_BYTES_PER_ROW);
    if (!Number.isSafeInteger(limit) || limit <= 0
      || !source.generation || !source.projectionToken || Buffer.byteLength(source.projectionToken) > 512
      || !Number.isSafeInteger(source.listRevision) || source.listRevision < 0
      || !Number.isSafeInteger(source.count) || source.count < 0 || source.count > maximumSessions
      || !Number.isSafeInteger(source.compactByteEstimate) || source.compactByteEstimate < 0 || extraBytes > MAX_EXTRA_BYTES_PER_LEASE) {
      throw new GatewayError("busy", "The session catalog is too large for one bounded traversal", true);
    }
    return extraBytes;
  }

  private async hydratePage(source: SessionListPageSource, offset: number, limit: number): Promise<SessionSummary[]> {
    const sessions = await source.page(offset, limit);
    const expected = Math.min(limit, source.count - offset);
    if (!Array.isArray(sessions) || sessions.length !== expected
      || new Set(sessions.map((session) => session.id)).size !== sessions.length) {
      throw new GatewayError("busy", "The session catalog page source is inconsistent", true);
    }
    let byteCount = 0;
    for (const session of sessions) {
      byteCount += Buffer.byteLength(JSON.stringify(session));
      if (byteCount > MAX_PAGE_BYTES) {
        throw new GatewayError("busy", "The session catalog is too large for one bounded traversal", true);
      }
    }
    return sessions.map((session) => Object.freeze({ ...session }));
  }

  private cursor(lease: SessionListLease, offset: number): string {
    return `${lease.id}.${offset.toString(36)}.${this.signature(lease, offset)}`;
  }

  private signature(lease: SessionListLease, offset: number): string {
    return createHmac("sha256", this.secret)
      .update(`${lease.id}\0${lease.clientID}\0${lease.scope}\0${lease.archived}\0${lease.listRevision}\0${lease.generationKey}\0${offset}`)
      .digest("base64url")
      .slice(0, 11);
  }

  private parse(cursor: string): { leaseID: string; offset: number; signature: string } {
    const parts = cursor.split(".");
    if (parts.length !== 3 || !/^[a-f0-9]{12}$/.test(parts[0]!) || !/^[0-9a-z]+$/.test(parts[1]!)
      || !/^[A-Za-z0-9_-]{11}$/.test(parts[2]!)) this.invalidCursor();
    const offset = Number.parseInt(parts[1]!, 36);
    if (!Number.isSafeInteger(offset)) this.invalidCursor();
    return { leaseID: parts[0]!, offset, signature: parts[2]! };
  }

  private prune(): void {
    const now = this.now();
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt <= now) this.leases.delete(id);
    }
    this.pruneGenerations();
  }

  private pruneGenerations(): void {
    const referenced = new Set([...this.leases.values()].map((lease) => lease.generationKey));
    for (const key of this.generations.keys()) {
      if (!referenced.has(key)) this.generations.delete(key);
    }
  }

  private evictForCapacity(clientID: string, incomingSessionCount: number, incomingExtraBytes: number): void {
    const maxLeases = this.options.maxLeases ?? 16;
    const maxLeasesPerClient = this.options.maxLeasesPerClient ?? 2;
    const maxTotalSessions = this.options.maxTotalSessions ?? 50_000;
    let retainedSessions = [...this.leases.values()]
      .reduce((total, lease) => total + lease.sessionCount, 0);
    let retainedExtraBytes = [...this.leases.values()]
      .reduce((total, lease) => total + lease.extraBytes, 0);
    let clientLeaseCount = [...this.leases.values()].filter((lease) => lease.clientID === clientID).length;
    while (this.leases.size >= maxLeases
      || clientLeaseCount >= maxLeasesPerClient
      || retainedSessions + incomingSessionCount > maxTotalSessions
      || retainedExtraBytes + incomingExtraBytes > 2 * MAX_EXTRA_BYTES_PER_LEASE) {
      const clientOverLimit = clientLeaseCount >= maxLeasesPerClient;
      let oldest: SessionListLease | undefined;
      for (const lease of this.leases.values()) {
        if (clientOverLimit && lease.clientID !== clientID) continue;
        if (!oldest || lease.lastAccess < oldest.lastAccess) oldest = lease;
      }
      if (!oldest) break;
      this.leases.delete(oldest.id);
      retainedSessions -= oldest.sessionCount;
      retainedExtraBytes -= oldest.extraBytes;
      if (oldest.clientID === clientID) clientLeaseCount -= 1;
    }
    this.pruneGenerations();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private invalidCursor(): never {
    throw new GatewayError("invalid_request", "The session list cursor is invalid or expired", true);
  }
}
