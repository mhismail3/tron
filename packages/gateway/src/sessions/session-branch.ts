import type { FileEntry, SessionEntry } from "../kernel/pi/coding-agent.js";
import { CONTROL_CHARACTER } from "../foundation/control-characters.js";

interface ParsedSessionBranch {
  sessionId: string;
  parentSession?: string;
  branch: SessionEntry[];
  leafEntryId?: string;
}

export function branchFromSessionEntries(entries: readonly SessionEntry[]): SessionEntry[] | undefined {
  const byID = new Map(entries.map(entry => [entry.id, entry]));
  const reversed: SessionEntry[] = [];
  const seen = new Set<string>();
  let cursor = entries[entries.length - 1];
  while (cursor) {
    if (seen.has(cursor.id)) return undefined;
    seen.add(cursor.id);
    reversed.push(cursor);
    cursor = cursor.parentId === null ? undefined : byID.get(cursor.parentId);
    if (reversed[reversed.length - 1]!.parentId !== null && cursor === undefined) return undefined;
  }
  return reversed.reverse();
}

export function branchFromParsedSession(entries: FileEntry[]): ParsedSessionBranch | undefined {
  const header = entries[0];
  if (!header || header.type !== "session" || !header.id) return undefined;
  const branch = branchFromSessionEntries(entries.slice(1).filter((entry): entry is SessionEntry => entry.type !== "session"));
  if (!branch) return undefined;
  const leaf = branch[branch.length - 1];
  return {
    sessionId: header.id,
    ...(header.parentSession ? { parentSession: header.parentSession } : {}),
    branch,
    ...(leaf ? { leafEntryId: leaf.id } : {}),
  };
}

interface ValidatedSessionBranch {
  header: FileEntry & { type: "session" };
  entries: SessionEntry[];
}

function isValidID(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 512 && !CONTROL_CHARACTER.test(value);
}

function validateGraph(file: readonly FileEntry[]): Map<string, SessionEntry> {
  if (file.length > 100_000 || file[0]?.type !== "session") throw new Error("Session file graph is invalid");
  const byID = new Map<string, SessionEntry>();
  for (const entry of file.slice(1)) {
    if (entry.type === "session" || !isValidID(entry.id) || byID.has(entry.id)
      || (entry.parentId !== null && !isValidID(entry.parentId))
      || typeof entry.timestamp !== "string" || Buffer.byteLength(entry.timestamp, "utf8") > 128) {
      throw new Error("Session file graph is invalid");
    }
    byID.set(entry.id, entry);
  }
  const complete = new Set<string>();
  for (const entry of byID.values()) {
    if (complete.has(entry.id)) continue;
    const path: string[] = [];
    const visiting = new Set<string>();
    let cursor: SessionEntry | undefined = entry;
    while (cursor) {
      if (visiting.has(cursor.id)) throw new Error("Session file graph contains a cycle");
      if (complete.has(cursor.id)) break;
      visiting.add(cursor.id); path.push(cursor.id);
      if (cursor.parentId === null) break;
      cursor = byID.get(cursor.parentId);
      if (!cursor) throw new Error("Session file graph has a missing parent");
    }
    for (const id of path) complete.add(id);
  }
  return byID;
}

export function validateSessionBranch(file: readonly FileEntry[]): ValidatedSessionBranch {
  const header = file[0];
  if (!header || header.type !== "session") throw new Error("Session header is invalid");
  const byID = validateGraph(file);
  const physical = [...byID.values()];
  const selected: SessionEntry[] = [];
  const seen = new Set<string>();
  let cursor = physical[physical.length - 1];
  while (cursor) {
    if (seen.has(cursor.id)) throw new Error("Session branch contains a cycle");
    seen.add(cursor.id); selected.push(cursor);
    if (cursor.parentId === null) break;
    const parent = byID.get(cursor.parentId);
    if (!parent) throw new Error("Session branch has a missing parent");
    cursor = parent;
  }
  return { header, entries: selected.reverse() };
}
