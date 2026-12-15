import { createHash } from "node:crypto";
import type { SessionSnapshot, SessionTranscriptDelta } from "./types.js";

export const MAXIMUM_TRANSCRIPT_DELTA_REPLACEMENTS = 16;

export interface TranscriptCut {
  readonly sessionId: string;
  readonly runtimeGeneration: string;
  readonly eventSequence: number;
  readonly transcriptStart: number;
  readonly transcriptTotal: number;
  readonly leafEntryId: string | null;
  readonly ids: readonly string[];
  readonly digests: readonly string[];
  readonly key: string;
}

export function transcriptCut(snapshot: SessionSnapshot): TranscriptCut {
  const leafEntryId = snapshot.leafEntryId ?? null;
  const digests = snapshot.transcript.map((item) => createHash("sha256").update(JSON.stringify(item)).digest("base64"));
  return {
    sessionId: snapshot.sessionId,
    runtimeGeneration: snapshot.runtimeGeneration,
    eventSequence: snapshot.eventSequence,
    transcriptStart: snapshot.transcriptStart,
    transcriptTotal: snapshot.transcriptTotal,
    leafEntryId,
    ids: snapshot.transcript.map((item) => item.id),
    digests,
    key: createHash("sha256").update(JSON.stringify([snapshot.sessionId, snapshot.runtimeGeneration,
      snapshot.transcriptStart, snapshot.transcriptTotal, leafEntryId, digests])).digest("base64url"),
  };
}

export class TranscriptCutMemory {
  private readonly owners = new Map<string, Map<string, TranscriptCut[]>>();

  constructor(private readonly ownersHeld = 8, private readonly sessionsPerOwner = 4, private readonly cutsPerSession = 4) {}

  remember(owner: string, cut: TranscriptCut): void {
    const sessions = this.owners.get(owner) ?? new Map<string, TranscriptCut[]>();
    this.owners.delete(owner);
    this.owners.set(owner, sessions);
    const held = (sessions.get(cut.sessionId) ?? []).filter((earlier) => earlier.key !== cut.key);
    sessions.delete(cut.sessionId);
    sessions.set(cut.sessionId, [...held.slice(1 - this.cutsPerSession), cut]);
    evictOldest(sessions, this.sessionsPerOwner);
    evictOldest(this.owners, this.ownersHeld);
  }

  recall(owner: string, sessionId: string, key: string): TranscriptCut | undefined {
    return this.owners.get(owner)?.get(sessionId)?.find((cut) => cut.key === key);
  }
}

function evictOldest(map: Map<string, unknown>, maximum: number): void {
  for (const key of map.keys()) {
    if (map.size <= maximum) return;
    map.delete(key);
  }
}

export function transcriptDelta(base: TranscriptCut, current: TranscriptCut, snapshot: SessionSnapshot): SessionTranscriptDelta | undefined {
  if (base.runtimeGeneration !== current.runtimeGeneration
    || base.digests.length !== base.transcriptTotal - base.transcriptStart
    || current.transcriptStart < base.transcriptStart
    || current.transcriptStart > base.transcriptTotal
    || current.transcriptTotal < base.transcriptTotal) return undefined;
  const replaced: SessionTranscriptDelta["replaced"] = [];
  for (let index = current.transcriptStart; index < base.transcriptTotal; index += 1) {
    const before = index - base.transcriptStart;
    const after = index - current.transcriptStart;
    if (base.digests[before] === current.digests[after]) continue;
    if (replaced.length === MAXIMUM_TRANSCRIPT_DELTA_REPLACEMENTS || base.ids[before] !== current.ids[after]) return undefined;
    replaced.push({ index, item: snapshot.transcript[after]! });
  }
  return {
    cut: { baseTranscriptStart: base.transcriptStart, baseLeafEntryId: base.leafEntryId, transcriptStart: current.transcriptStart },
    replaced,
    snapshot: {
      ...snapshot,
      transcript: snapshot.transcript.slice(base.transcriptTotal - current.transcriptStart),
      transcriptStart: base.transcriptTotal,
    },
  };
}

export function applyTranscriptDelta(current: SessionSnapshot, delta: SessionTranscriptDelta): SessionSnapshot | undefined {
  const { cut, replaced, snapshot } = delta;
  const baseTotal = snapshot.transcriptStart;
  if (current.sessionId !== snapshot.sessionId
    || current.runtimeGeneration !== snapshot.runtimeGeneration
    || current.transcriptStart !== cut.baseTranscriptStart
    || current.transcriptTotal !== baseTotal
    || current.transcriptStart + current.transcript.length !== baseTotal
    || (current.leafEntryId ?? null) !== cut.baseLeafEntryId
    || cut.transcriptStart < cut.baseTranscriptStart
    || cut.transcriptStart > baseTotal
    || replaced.length > MAXIMUM_TRANSCRIPT_DELTA_REPLACEMENTS
    || baseTotal + snapshot.transcript.length !== snapshot.transcriptTotal) return undefined;
  const retained = current.transcript.slice(cut.transcriptStart - cut.baseTranscriptStart);
  for (const { index, item } of replaced) {
    const offset = index - cut.transcriptStart;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= retained.length || retained[offset]!.id !== item.id) return undefined;
    retained[offset] = item;
  }
  return { ...snapshot, transcript: [...retained, ...snapshot.transcript], transcriptStart: cut.transcriptStart };
}
