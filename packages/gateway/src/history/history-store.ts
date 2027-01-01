import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, open, readdir, rename, stat, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactCredentials, redactCredentialUrls } from "../util/credential-redaction.js";
import { yieldToEventLoop } from "../util/event-loop-yield.js";
import { INJECTED_TEXT_ENVELOPE, TURN_FRAME_MESSAGE } from "../kernel/host/injected-text.js";
import type { HomeChapterEvents, HomeChapterTranscript, HomeHistoryActor, HomeHistoryContext, HomeHistoryEvent, HomeHistoryEventKind, HomeHistorySearchPage, HomeHistorySourceKind } from "../protocol/types.js";

const SCHEMA = "history-v2";
const MARK_BYTES = 4096;
const TOOL_TEXT_CHARS = 2048;
const READ_CHARS = 30_000;
const TOTAL_CAP = 1000;
const SLICE_MS = 20;
const STAT_BATCH = 256;
const DROP_BATCH = 100;
const COUNT_IDS = 8192;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 256 * 1024 * 1024;
const SEARCH_PAGE = 20;
const SCAN_DOCS = 8192;
const EVENT_PAGE = 100;
const TRANSCRIPT_PAGE = 50;
const TRANSCRIPT_CHARS = 8000;
const READ_LINE_BYTES = 16 * 1024 * 1024;
const PREVIEW_CHARS = 400;

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

class HistoryIndexUnusable extends Error {}

export type HistoryScope = "home" | "session";

export interface HistoryHit {
  id: number;
  ts: string;
  session: string;
  scope: HistoryScope;
  origin: string;
  role: string;
  snippet: string;
  event: HomeHistoryEvent;
  tool?: string;
  omitted: number;
}

export interface HistoryMessage {
  id: number;
  ts: string;
  session: string;
  role: string;
  origin: string;
  text: string;
  event: HomeHistoryEvent;
  tool?: string;
  omitted: number;
}

export interface HistorySourceCount {
  kind: "home" | "worker" | "subagent" | "chat";
  sessions: number;
  messages: number;
  firstAt?: string;
  lastAt?: string;
}

export interface HistoryRefresh {
  files: number;
  bytes: number;
  reindexed: number;
  deleted: number;
  badLines: number;
  failed: number;
}

interface Part { index: number; role: string; origin: string; text: string; tool?: string }

interface SourceCount { path: string; scope: string; n: number; first?: string; last?: string; worker: boolean }

export function foldHistoryText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

const ACTOR_LABEL: Record<HomeHistoryActor, string> = {
  you: "You", home: "Home", worker: "Worker", subagent: "Subagent", agent: "Agent", automation: "Automation", gateway: "Gateway",
};

const ENVELOPE_ACTOR: Record<string, HomeHistoryActor> = {
  maintainer: "you", "tron-home": "home", worker: "worker", "pi-subagents": "subagent", automation: "automation", gateway: "gateway",
};

export function historyEvent(id: string, at: string | undefined, fallback: HomeHistoryActor, role: string, text: string, limit = Number.POSITIVE_INFINITY): HomeHistoryEvent {
  const envelope = role === "user" || role === "custom" ? INJECTED_TEXT_ENVELOPE.exec(text) : null;
  const body = (envelope ? text.slice(envelope[0].length) : text).trim();
  return { id, ...(at ? { at } : {}), actor: envelope ? ENVELOPE_ACTOR[envelope[1]!]! : fallback,
    ...(envelope ? { kind: envelope[2] as HomeHistoryEventKind } : {}), text: body.length > limit ? body.slice(0, limit) : body };
}

function originActor(origin: string, kind: HomeHistorySourceKind): HomeHistoryActor {
  if (origin === "user" && kind === "subagent") return "agent";
  if (origin === "maintainer" || origin === "relayed" || origin === "user") return "you";
  if (origin === "home") return "home";
  return kind === "chat" ? "agent" : kind;
}

function sourceKind(path: string, scope: string, worker: boolean): HomeHistorySourceKind {
  return scope === "home" ? "home" : /\/run-\d+\/session\.jsonl$/u.test(path) ? "subagent" : worker ? "worker" : "chat";
}

interface Match { id: number; ts: string; session: string; scope: HistoryScope; source: number; path: string; line_offset: number; part: number; origin: string; role: string }

function originRank(origin: string): number {
  return origin === "maintainer" ? 0 : origin === "home" ? 1 : origin === "tool" ? 3 : 2;
}

function redacted(text: string): string {
  return redactCredentialUrls(redactCredentials(text));
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function homeSession(cwd: unknown): boolean {
  return typeof cwd === "string" && cwd.endsWith("/state/home/workspace");
}

function originOf(role: string, text: string, home: boolean): string {
  const envelope = role === "user" || role === "custom" ? INJECTED_TEXT_ENVELOPE.exec(text)?.[1] : undefined;
  if (envelope) return envelope === "maintainer" ? "relayed" : envelope;
  if (role === "user") return home ? "maintainer" : "user";
  if (role === "assistant") return home ? "home" : "agent";
  if (role === "custom") return "gateway";
  return "tool";
}

function partsOf(entry: Record<string, unknown>, home: boolean, cap = TOOL_TEXT_CHARS): Part[] {
  if (entry.type === "custom_message") {
    if (entry.customType === TURN_FRAME_MESSAGE) return [];
    const content = entry.content;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.flatMap((part: { type?: unknown; text?: unknown }) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("")
      : "";
    if (text.length === 0) return [];
    return [{ index: 0, role: "custom", origin: originOf("custom", text, home), text }];
  }
  if (entry.type !== "message") return [];
  const message = entry.message as { role?: unknown; content?: unknown; toolName?: unknown } | undefined;
  const role = typeof message?.role === "string" ? message.role : "";
  if (!["user", "assistant", "toolResult"].includes(role)) return [];
  const content = typeof message?.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message?.content) ? message.content : [];
  const parts: Part[] = [];
  content.forEach((part: { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown }, index: number) => {
    if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      const text = role === "toolResult" ? redacted(part.text).slice(0, cap) : part.text;
      parts.push({ index, role, origin: originOf(role, part.text, home), text, ...(role === "toolResult" && typeof message?.toolName === "string" ? { tool: message.toolName } : {}) });
    } else if (part?.type === "toolCall") {
      parts.push({ index, role, origin: "tool", text: redacted(`${String(part.name)} ${JSON.stringify(part.arguments ?? {})}`).slice(0, cap), tool: String(part.name) });
    }
  });
  return parts;
}

async function sessionFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sessionFiles(path) : entry.isFile() && entry.name.endsWith(".jsonl") ? [path] : [];
  }))).flat();
}

export class HistoryStore {
  private readonly statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  private constructor(private readonly database: DatabaseSync, private readonly sessionsRoot: string) {}

  private sql(text: string): ReturnType<DatabaseSync["prepare"]> {
    let statement = this.statements.get(text);
    if (!statement) { statement = this.database.prepare(text); this.statements.set(text, statement); }
    return statement;
  }

  static async open(path: string, sessionsRoot: string): Promise<HistoryStore> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    let database: DatabaseSync;
    try {
      database = HistoryStore.connect(path);
    } catch (error) {
      if (!(error instanceof HistoryIndexUnusable)) throw error;
      const aside = `${path}.unusable-${Date.now()}`;
      for (const suffix of ["", "-wal", "-shm"]) await rename(`${path}${suffix}`, `${aside}${suffix}`).catch(() => {});
      database = HistoryStore.connect(path);
    }
    await chmod(path, 0o600);
    return new HistoryStore(database, sessionsRoot);
  }

  private static connect(path: string): DatabaseSync {
    const database = new DatabaseSync(path, { allowExtension: false });
    try {
      database.exec("PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;");
      const schema = (database.prepare("SELECT name FROM sqlite_master WHERE name = 'meta'").get() as { name?: string } | undefined)
        ? (database.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value?: string } | undefined)?.value : undefined;
      if (schema !== undefined && schema !== SCHEMA) throw new HistoryIndexUnusable("schema changed");
      database.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS source (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, session TEXT NOT NULL, scope TEXT NOT NULL,
          dev INTEGER NOT NULL, ino INTEGER NOT NULL, offset INTEGER NOT NULL, mark TEXT NOT NULL, bad INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS doc (id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, folded TEXT NOT NULL, refs INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS message (id INTEGER PRIMARY KEY, source INTEGER NOT NULL, line_offset INTEGER NOT NULL, part INTEGER NOT NULL,
          entry TEXT NOT NULL, ts TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, doc INTEGER NOT NULL, UNIQUE(source, line_offset, part));
        CREATE INDEX IF NOT EXISTS message_doc ON message(doc);
        CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(folded, content = 'doc', content_rowid = 'id', tokenize = 'trigram case_sensitive 1', detail = 'none');
      `);
      database.exec("INSERT INTO doc_fts(doc_fts, rank) VALUES('secure-delete', 0)");
      if (schema === undefined) database.prepare("INSERT INTO meta(key, value) VALUES('schema', ?)").run(SCHEMA);
      return database;
    } catch (error) {
      database.close();
      const code = (error as { errcode?: number }).errcode;
      if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) throw new HistoryIndexUnusable(String((error as Error).message));
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.refreshing?.catch(() => undefined);
    this.database.close();
  }

  private refreshing: Promise<HistoryRefresh> | undefined;
  private closing = false;

  private readonly counts = new Map<number, SourceCount>();
  private counting: Promise<void> | undefined;

  private countSources(): Promise<void> {
    this.counting ??= (async () => {
      this.counts.clear();
      const sources = new Map((this.sql("SELECT id, path, scope FROM source").all() as Array<{ id: number; path: string; scope: string }>).map(row => [row.id, row]));
      const last = (this.sql("SELECT max(id) AS id FROM message").get() as { id: number | null }).id ?? 0;
      let slice = performance.now();
      for (let from = 0; from < last; from += COUNT_IDS) {
        for (const row of this.sql(`SELECT source, count(*) AS n, min(NULLIF(ts, '')) AS first, max(NULLIF(ts, '')) AS last, max(origin = 'tron-home') AS worker
          FROM message WHERE id > ? AND id <= ? GROUP BY source`).all(from, from + COUNT_IDS) as Array<{ source: number; n: number; first: string | null; last: string | null; worker: number }>) {
          const source = sources.get(row.source);
          if (source) this.tally(row.source, source.path, source.scope, row.n, row.worker === 1, row.first, row.last);
        }
        if (performance.now() - slice >= SLICE_MS) { await yieldToEventLoop(); slice = performance.now(); }
      }
    })().catch((error: unknown) => { this.counting = undefined; throw error; });
    return this.counting;
  }

  private count(sourceId: number): void {
    const row = this.sql(`SELECT s.path, s.scope, count(m.id) AS n, min(NULLIF(m.ts, '')) AS first, max(NULLIF(m.ts, '')) AS last,
      max(m.origin = 'tron-home') AS worker FROM source s LEFT JOIN message m ON m.source = s.id WHERE s.id = ?`).get(sourceId) as
      { path: string | null; scope: string; n: number; first: string | null; last: string | null; worker: number | null };
    if (!row.path || !row.n) { this.counts.delete(sourceId); return; }
    this.counts.set(sourceId, { path: row.path, scope: row.scope, n: row.n, worker: row.worker === 1,
      ...(row.first ? { first: row.first } : {}), ...(row.last ? { last: row.last } : {}) });
  }

  async stats(): Promise<HistorySourceCount[]> {
    await this.countSources();
    const kinds: HistorySourceCount[] = (["home", "worker", "subagent", "chat"] as const).map(kind => ({ kind, sessions: 0, messages: 0 }));
    for (const row of this.counts.values()) {
      const kind = kinds.find(candidate => candidate.kind === sourceKind(row.path, row.scope, row.worker))!;
      kind.sessions += 1;
      kind.messages += row.n;
      if (row.first && (!kind.firstAt || row.first < kind.firstAt)) kind.firstAt = row.first;
      if (row.last && (!kind.lastAt || row.last > kind.lastAt)) kind.lastAt = row.last;
    }
    return kinds;
  }

  get built(): boolean {
    return (this.sql("SELECT value FROM meta WHERE key = 'built'").get() as { value?: string } | undefined)?.value === "1";
  }

  refresh(): Promise<HistoryRefresh> {
    this.refreshing ??= this.refreshOnce().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<HistoryRefresh> {
    const result: HistoryRefresh = { files: 0, bytes: 0, reindexed: 0, deleted: 0, badLines: 0, failed: 0 };
    await this.countSources();
    const seen = new Set<string>();
    let slice = performance.now();
    const paths = await sessionFiles(this.sessionsRoot);
    for (let index = 0; index < paths.length; index += STAT_BATCH) {
      const batch = paths.slice(index, index + STAT_BATCH);
      const infos = await Promise.all(batch.map(path => stat(path).catch(() => undefined)));
      for (const [position, path] of batch.entries()) {
        if (this.closing) return result;
        seen.add(path);
        try { await this.refreshFile(path, infos[position], result); }
        catch { result.failed += 1; }
        if (performance.now() - slice >= SLICE_MS) { await yieldToEventLoop(); slice = performance.now(); }
      }
    }
    const sources = this.sql("SELECT id, path FROM source").all() as Array<{ id: number; path: string }>;
    for (const source of sources) {
      if (seen.has(source.path)) continue;
      if (!await this.dropSource(source.id)) return result;
      result.deleted += 1;
    }
    this.sql("INSERT OR REPLACE INTO meta(key, value) VALUES('built', '1')").run();
    return result;
  }

  private async refreshFile(path: string, info: Stats | undefined, result: HistoryRefresh): Promise<void> {
    if (!info) return;
    const settled = this.sql("SELECT 1 AS settled FROM source WHERE path = ? AND dev = ? AND ino = ? AND offset = ?").get(path, info.dev, info.ino, info.size);
    if (settled) return;
    const handle = await open(path, "r");
    try {
      const known = this.sql("SELECT id, session, scope, dev, ino, offset, mark FROM source WHERE path = ?").get(path) as
        { id: number; session: string; scope: HistoryScope; dev: number; ino: number; offset: number; mark: string } | undefined;
      let source = known;
      if (known && (known.dev !== info.dev || known.ino !== info.ino || info.size < known.offset || await this.mark(handle, known.offset) !== known.mark)) {
        if (!await this.dropSource(known.id)) return;
        result.reindexed += 1;
        source = undefined;
      }
      const start = source?.offset ?? 0;
      let sourceId = source?.id;
      let session = source?.session ?? "";
      let home = source?.scope === "home";
      let scope: string = source?.scope ?? "";
      let offset = start;
      let slice = performance.now();
      let carry = Buffer.alloc(0);
      this.database.exec("BEGIN");
      try {
        for (let position = start; position < info.size;) {
          const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, info.size - position));
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
          if (bytesRead === 0) break;
          position += bytesRead;
          const bytes = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
          let cursor = 0;
          for (;;) {
            const newline = bytes.indexOf(10, cursor);
            if (newline < 0) break;
            const line = bytes.subarray(cursor, newline).toString("utf8");
            const lineOffset = offset;
            offset += newline + 1 - cursor;
            cursor = newline + 1;
            let entry: Record<string, unknown>;
            try { entry = JSON.parse(line) as Record<string, unknown>; }
            catch { entry = {}; result.badLines += 1; if (sourceId !== undefined) { this.sql("UPDATE source SET bad = bad + 1 WHERE id = ?").run(sourceId); continue; } }
            if (sourceId === undefined) {
              const header = entry.type === "session" && typeof entry.id === "string";
              session = header ? entry.id as string : "";
              home = header && homeSession(entry.cwd);
              scope = header ? home ? "home" : "session" : "other";
              sourceId = Number(this.sql("INSERT INTO source(path, session, scope, dev, ino, offset, mark) VALUES(?, ?, ?, ?, ?, 0, '')")
                .run(path, session, scope, info.dev, info.ino).lastInsertRowid);
              continue;
            }
            if (scope === "other") continue;
            const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
            const id = typeof entry.id === "string" ? entry.id : "";
            for (const part of partsOf(entry, home)) this.insert(sourceId, path, scope, lineOffset, part, id, ts);
            if (performance.now() - slice >= SLICE_MS) {
              this.commitOffset(sourceId, offset, await this.mark(handle, offset));
              this.database.exec("COMMIT");
              await yieldToEventLoop();
              this.database.exec("BEGIN");
              slice = performance.now();
            }
          }
          carry = Buffer.from(bytes.subarray(cursor));
          if (carry.length > MAX_LINE_BYTES) throw new Error(`history source line exceeds ${MAX_LINE_BYTES} bytes: ${path}`);
          await yieldToEventLoop();
          slice = performance.now();
        }
        if (sourceId !== undefined) this.commitOffset(sourceId, offset, await this.mark(handle, offset));
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        if (sourceId !== undefined) this.count(sourceId);
        throw error;
      }
      result.files += 1;
      result.bytes += offset - start;
    } finally {
      await handle.close();
    }
  }

  private commitOffset(sourceId: number, offset: number, mark: string): void {
    this.sql("UPDATE source SET offset = ?, mark = ? WHERE id = ?").run(offset, mark, sourceId);
  }

  private async mark(handle: { read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> }, offset: number): Promise<string> {
    const span = Math.min(MARK_BYTES, offset);
    const head = Buffer.alloc(span);
    const tail = Buffer.alloc(span);
    await handle.read(head, 0, span, 0);
    await handle.read(tail, 0, span, offset - span);
    return digest(Buffer.concat([head, tail]));
  }

  private insert(sourceId: number, path: string, scope: string, lineOffset: number, part: Part, entry: string, ts: string): void {
    const folded = foldHistoryText(redacted(part.text));
    const hash = digest(folded);
    const known = this.sql("SELECT id FROM doc WHERE hash = ?").get(hash) as { id: number } | undefined;
    const docId = known?.id ?? Number(this.sql("INSERT INTO doc(hash, folded, refs) VALUES(?, ?, 0)").run(hash, folded).lastInsertRowid);
    if (!known) this.sql("INSERT INTO doc_fts(rowid, folded) VALUES(?, ?)").run(docId, folded);
    const added = this.sql("INSERT OR IGNORE INTO message(source, line_offset, part, entry, ts, role, origin, doc) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sourceId, lineOffset, part.index, entry, ts, part.role, part.origin, docId);
    if (!added.changes) return;
    this.sql("UPDATE doc SET refs = refs + 1 WHERE id = ?").run(docId);
    this.tally(sourceId, path, scope, 1, part.origin === "tron-home", ts, ts);
  }

  private tally(sourceId: number, path: string, scope: string, n: number, worker: boolean, first: string | null, last: string | null): void {
    let count = this.counts.get(sourceId);
    if (!count) this.counts.set(sourceId, count = { path, scope, n: 0, worker: false });
    count.n += n;
    if (worker) count.worker = true;
    if (first && (!count.first || first < count.first)) count.first = first;
    if (last && (!count.last || last > count.last)) count.last = last;
  }

  private async dropSource(sourceId: number): Promise<boolean> {
    try {
      this.sql("UPDATE source SET dev = -1 WHERE id = ?").run(sourceId);
      for (;;) {
        if (this.closing) return false;
        const rows = this.sql(`SELECT id, doc FROM message WHERE source = ? LIMIT ${DROP_BATCH}`).all(sourceId) as Array<{ id: number; doc: number }>;
        if (rows.length === 0) break;
        const slice = performance.now();
        this.database.exec("BEGIN");
        try {
          for (const row of rows) {
            this.sql("DELETE FROM message WHERE id = ?").run(row.id);
            const doc = this.sql("UPDATE doc SET refs = refs - 1 WHERE id = ? RETURNING refs, folded").get(row.doc) as { refs: number; folded: string };
            if (doc.refs <= 0) {
              this.sql("INSERT INTO doc_fts(doc_fts, rowid, folded) VALUES('delete', ?, ?)").run(row.doc, doc.folded);
              this.sql("DELETE FROM doc WHERE id = ?").run(row.doc);
            }
            if (performance.now() - slice >= SLICE_MS) break;
          }
          this.database.exec("COMMIT");
        } catch (error) {
          this.database.exec("ROLLBACK");
          throw error;
        }
        await yieldToEventLoop();
      }
      this.sql("DELETE FROM source WHERE id = ?").run(sourceId);
      return true;
    } finally {
      this.count(sourceId);
    }
  }

  private async *docs(folded: string): AsyncGenerator<number> {
    let slice = performance.now();
    if (folded.length >= 3) {
      const term = `*${folded.replace(/[*?[\]]/g, character => `[${character}]`)}*`;
      for (const doc of this.database.prepare("SELECT rowid AS id FROM doc_fts WHERE folded GLOB ? ORDER BY rowid DESC").iterate(term) as Iterable<{ id: number }>) {
        yield doc.id;
        if (performance.now() - slice >= SLICE_MS) { await yieldToEventLoop(); slice = performance.now(); }
      }
      return;
    }
    const last = (this.sql("SELECT max(id) AS id FROM doc").get() as { id: number | null }).id ?? 0;
    for (let to = last; to > 0; to -= SCAN_DOCS) {
      for (const doc of this.sql("SELECT id FROM doc WHERE id > ? AND id <= ? AND instr(folded, ?) > 0 ORDER BY id DESC").all(to - SCAN_DOCS, to, folded) as Array<{ id: number }>) yield doc.id;
      if (performance.now() - slice >= SLICE_MS) { await yieldToEventLoop(); slice = performance.now(); }
    }
  }

  private async matches(folded: string, before = "9999"): Promise<Match[]> {
    const rows: Match[] = [];
    let slice = performance.now();
    for await (const doc of this.docs(folded)) {
      const row = this.sql(`SELECT m.id, m.ts, s.session, s.scope, s.id AS source, s.path, m.line_offset, m.part, m.origin, m.role FROM message m JOIN source s ON s.id = m.source
        WHERE m.id = (SELECT max(id) FROM message WHERE doc = ? AND ts < ?)`).get(doc, before) as Match | undefined;
      if (row) rows.push(row);
      if (rows.length > TOTAL_CAP) break;
      if (performance.now() - slice >= SLICE_MS) { await yieldToEventLoop(); slice = performance.now(); }
    }
    rows.sort((a, b) => originRank(a.origin) - originRank(b.origin) || (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    return rows;
  }

  async find(query: string, options: { before?: string; limit?: number } = {}): Promise<{ total: number; capped: boolean; hits: HistoryHit[] }> {
    const folded = foldHistoryText(query.trim());
    if (folded.length === 0) return { total: 0, capped: false, hits: [] };
    const limit = Math.max(1, Math.min(options.limit ?? 20, 20));
    await this.countSources();
    const rows = await this.matches(folded, options.before);
    const hits: HistoryHit[] = [];
    for (const row of rows.slice(0, limit)) {
      const part = await this.rawPart(row.path, row.line_offset, row.part);
      const flat = (part?.text ?? "").replace(/\s+/g, " ");
      const at = Math.max(0, foldHistoryText(flat).indexOf(folded) - 150);
      const event = historyEvent(String(row.id), row.ts || undefined, originActor(row.origin, this.kindOf(row.source, row.path, row.scope)), row.role, part?.text ?? "");
      const body = event.text.replace(/\s+/g, " ");
      const from = Math.max(0, foldHistoryText(body).indexOf(folded) - 150);
      const excerpt = body.slice(from, from + 360);
      hits.push({ id: row.id, ts: row.ts, session: row.session, scope: row.scope, origin: row.origin, role: row.role, snippet: flat.slice(at, at + 360),
        event: { ...event, text: (from > 0 ? "…" : "") + excerpt }, ...(part?.tool ? { tool: part.tool } : {}), omitted: body.length - excerpt.length });
    }
    return { total: Math.min(rows.length, TOTAL_CAP), capped: rows.length > TOTAL_CAP, hits };
  }

  private kindOf(source: number, path: string, scope: string): HomeHistorySourceKind {
    return sourceKind(path, scope, this.counts.get(source)?.worker ?? false);
  }

  async search(query: string, options: { source?: HomeHistorySourceKind; offset?: number } = {}): Promise<HomeHistorySearchPage> {
    const folded = foldHistoryText(query.trim());
    if (folded.length === 0) return { total: 0, capped: false, bySource: [], hits: [] };
    await this.countSources();
    const all = await this.matches(folded);
    const rows = all.slice(0, TOTAL_CAP).map(row => ({ row, kind: this.kindOf(row.source, row.path, row.scope) }));
    const bySource = (["home", "worker", "subagent", "chat"] as const).map(kind => ({ kind, count: rows.filter(row => row.kind === kind).length }));
    const shown = options.source ? rows.filter(row => row.kind === options.source) : rows;
    const offset = Math.max(0, options.offset ?? 0);
    const page = shown.slice(offset, offset + SEARCH_PAGE);
    const texts = await this.texts(({ row }) => [row.path, row.line_offset, row.part], page);
    const hits = [];
    for (const [index, { row, kind }] of page.entries()) {
      const event = historyEvent(String(row.id), row.ts || undefined, originActor(row.origin, kind), row.role, texts[index] ?? "");
      const flat = event.text.replace(/\s+/g, " ");
      const at = Math.max(0, foldHistoryText(flat).indexOf(folded) - 60);
      hits.push({ id: event.id, ...(event.at ? { at: event.at } : {}), source: kind, actor: event.actor, ...(event.kind ? { kind: event.kind } : {}),
        snippet: (at > 0 ? "…" : "") + flat.slice(at, at + 300) });
    }
    return { total: rows.length, capped: all.length > TOTAL_CAP, bySource, hits,
      ...(offset + SEARCH_PAGE < shown.length ? { nextCursor: String(offset + SEARCH_PAGE) } : {}) };
  }

  async context(reference: string): Promise<HomeHistoryContext | undefined> {
    const split = reference.indexOf(":");
    const cited = split < 0
      ? this.sql("SELECT m.id, m.source, m.line_offset, m.part FROM message m WHERE m.id = ?").get(Number(reference))
      : this.sql(`SELECT m.id, m.source, m.line_offset, m.part FROM message m WHERE m.source = (SELECT id FROM source WHERE session = ? AND scope = 'home')
          AND m.entry = ? AND m.origin != 'tool' ORDER BY m.part LIMIT 1`).get(reference.slice(0, split), reference.slice(split + 1));
    const at = cited as { id: number; source: number; line_offset: number; part: number } | undefined;
    if (!at || !Number.isSafeInteger(at.id)) return undefined;
    await this.countSources();
    const source = this.sql("SELECT path, scope FROM source WHERE id = ?").get(at.source) as { path: string; scope: string };
    const kind = this.kindOf(at.source, source.path, source.scope);
    const rows = this.sql(`
      SELECT * FROM (SELECT id, ts, line_offset, part, origin, role FROM message WHERE source = ? AND origin != 'tool' AND (line_offset, part) < (?, ?) ORDER BY line_offset DESC, part DESC LIMIT 10)
      UNION ALL SELECT id, ts, line_offset, part, origin, role FROM message WHERE id = ?
      UNION ALL SELECT * FROM (SELECT id, ts, line_offset, part, origin, role FROM message WHERE source = ? AND origin != 'tool' AND (line_offset, part) > (?, ?) ORDER BY line_offset, part LIMIT 10)
      ORDER BY line_offset, part`).all(at.source, at.line_offset, at.part, at.id, at.source, at.line_offset, at.part) as
      Array<{ id: number; ts: string; line_offset: number; part: number; origin: string; role: string }>;
    const texts = await this.texts(row => [source.path, row.line_offset, row.part], rows);
    const events: HomeHistoryEvent[] = [];
    for (const [index, row] of rows.entries()) {
      const text = texts[index];
      if (text !== undefined) events.push(historyEvent(String(row.id), row.ts || undefined, originActor(row.origin, kind), row.role, text, row.id === at.id ? READ_CHARS : PREVIEW_CHARS));
    }
    return { cited: String(at.id), source: kind, events };
  }

  private async texts<Row>(cite: (row: Row) => [path: string, offset: number, part: number], rows: Row[]): Promise<Array<string | undefined>> {
    const out: Array<string | undefined> = [];
    const longLines = { tail: Promise.resolve() };
    let slice = performance.now();
    for (let start = 0; start < rows.length; start += 4) {
      const batch = await Promise.allSettled(rows.slice(start, start + 4).map(async row => (await this.rawPart(...cite(row), longLines))?.text));
      out.push(...batch.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      }));
      if (performance.now() - slice >= SLICE_MS) { await yieldToEventLoop(); slice = performance.now(); }
    }
    return out;
  }

  private homeSource(sessionId: string): { id: number; path: string } | undefined {
    return this.sql("SELECT id, path FROM source WHERE session = ? AND scope = 'home'").get(sessionId) as { id: number; path: string } | undefined;
  }

  private page(sourceId: number, size: number, before?: number): { total: number; start: number; rows: Array<{ id: number; entry: string; ts: string; line_offset: number; part: number; origin: string; role: string }> } {
    const total = (this.sql("SELECT count(*) AS n FROM message WHERE source = ? AND origin != 'tool'").get(sourceId) as { n: number }).n;
    const end = Math.max(0, Math.min(before ?? total, total));
    const start = Math.max(0, end - size);
    const rows = this.sql(`SELECT id, entry, ts, line_offset, part, origin, role FROM message WHERE source = ? AND origin != 'tool'
      ORDER BY line_offset, part LIMIT ? OFFSET ?`).all(sourceId, end - start, start) as Array<{ id: number; entry: string; ts: string; line_offset: number; part: number; origin: string; role: string }>;
    return { total, start, rows };
  }

  async chapterEvents(sessionId: string, ordinal: number, before?: number): Promise<HomeChapterEvents | undefined> {
    const source = this.homeSource(sessionId);
    if (!source) return undefined;
    const { total, start, rows } = this.page(source.id, EVENT_PAGE, before);
    const texts = await this.texts(row => [source.path, row.line_offset, row.part], rows);
    const events = rows.map((row, index) => historyEvent(String(row.id), row.ts || undefined, originActor(row.origin, "home"), row.role, texts[index] ?? "", PREVIEW_CHARS));
    return { ordinal, total, start, events };
  }

  async chapterTranscript(sessionId: string, before?: number): Promise<HomeChapterTranscript | undefined> {
    const source = this.homeSource(sessionId);
    if (!source) return undefined;
    const { total, start, rows } = this.page(source.id, TRANSCRIPT_PAGE, before);
    const texts = await this.texts(row => [source.path, row.line_offset, row.part], rows);
    const items: HomeChapterTranscript["items"] = [];
    for (const [index, row] of rows.entries()) {
      const event = historyEvent(String(row.id), row.ts || undefined, originActor(row.origin, "home"), row.role, texts[index] ?? "", TRANSCRIPT_CHARS);
      const label = event.actor === "you" || event.actor === "home" ? "" : `*${ACTOR_LABEL[event.actor]}${event.kind ? ` · ${event.kind}` : ""}*\n\n`;
      const id = `${row.entry}:${row.part}`;
      items.push({ kind: "message", id, parentId: items.at(-1)?.id ?? null, timestamp: row.ts || new Date(0).toISOString(), role: event.actor === "you" ? "user" : "assistant",
        presentationId: id, content: [{ type: "text", id: `${id}:text`, ordinal: 0, text: label + event.text }] });
    }
    return { items, start, end: start + items.length, total };
  }

  async read(id: number, options: { before?: number; after?: number } = {}): Promise<HistoryMessage[]> {
    const cited = this.sql("SELECT source, line_offset, part FROM message WHERE id = ?").get(id) as { source: number; line_offset: number; part: number } | undefined;
    if (!cited) return [];
    await this.countSources();
    const before = Math.max(0, Math.min(options.before ?? 2, 10));
    const after = Math.max(0, Math.min(options.after ?? 2, 10));
    const rows = this.sql(`
      SELECT * FROM (SELECT m.id, m.ts, s.session, s.path, s.scope, m.line_offset, m.part, m.role, m.origin FROM message m JOIN source s ON s.id = m.source
        WHERE m.source = ? AND (m.line_offset, m.part) <= (?, ?) ORDER BY m.line_offset DESC, m.part DESC LIMIT ?)
      UNION ALL
      SELECT * FROM (SELECT m.id, m.ts, s.session, s.path, s.scope, m.line_offset, m.part, m.role, m.origin FROM message m JOIN source s ON s.id = m.source
        WHERE m.source = ? AND (m.line_offset, m.part) > (?, ?) ORDER BY m.line_offset, m.part LIMIT ?)
      ORDER BY line_offset, part`).all(cited.source, cited.line_offset, cited.part, before + 1, cited.source, cited.line_offset, cited.part, after) as
      Array<{ id: number; ts: string; session: string; path: string; scope: string; line_offset: number; part: number; role: string; origin: string }>;
    const budget = Math.floor(READ_CHARS / Math.max(1, rows.length));
    const kind = rows[0] ? this.kindOf(cited.source, rows[0].path, rows[0].scope) : "chat";
    const out: HistoryMessage[] = [];
    for (const row of rows) {
      const part = await this.rawPart(row.path, row.line_offset, row.part);
      if (part === undefined) continue;
      const text = part.text.slice(0, budget);
      out.push({ id: row.id, ts: row.ts, session: row.session, role: row.role, origin: row.origin, text, omitted: part.text.length - text.length,
        event: historyEvent(String(row.id), row.ts || undefined, originActor(row.origin, kind), row.role, text), ...(part.tool ? { tool: part.tool } : {}) });
    }
    return out;
  }

  private async rawPart(path: string, offset: number, index: number, longLines?: { tail: Promise<void> }): Promise<Part | undefined> {
    const handle = await open(path, "r").catch(() => undefined);
    if (!handle) return undefined;
    let releaseLongLine: (() => void) | undefined;
    try {
      const chunks: Buffer[] = [];
      for (let position = offset; ;) {
        if (position - offset > READ_LINE_BYTES) return undefined;
        const buffer = Buffer.alloc(65536);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) return undefined;
        const bytes = buffer.subarray(0, bytesRead);
        const newline = bytes.indexOf(10);
        chunks.push(bytes.subarray(0, newline < 0 ? bytesRead : newline));
        if (newline >= 0) break;
        if (position === offset && longLines) {
          const previous = longLines.tail;
          longLines.tail = new Promise(resolve => { releaseLongLine = resolve; });
          await previous;
        }
        position += bytesRead;
      }
      const entry = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const part = partsOf(entry, false, Number.POSITIVE_INFINITY).find(candidate => candidate.index === index);
      return part ? { ...part, text: redacted(part.text) } : undefined;
    } catch {
      return undefined;
    } finally {
      try { await handle.close(); }
      finally { releaseLongLine?.(); }
    }
  }
}
