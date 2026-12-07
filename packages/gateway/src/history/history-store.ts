import { createHash } from "node:crypto";
import { mkdir, open, readdir, rename, stat, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactCredentials, redactCredentialUrls } from "../util/credential-redaction.js";
import { yieldToEventLoop } from "../util/event-loop-yield.js";
import { INJECTED_TEXT_ENVELOPE } from "../kernel/host/injected-text.js";

const SCHEMA = "history-v2";
const MARK_BYTES = 4096;
const TOOL_TEXT_CHARS = 2048;
const READ_CHARS = 30_000;
const TOTAL_CAP = 1000;
const LINES_PER_TRANSACTION = 2000;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 256 * 1024 * 1024;
const ORIGIN_RANK = "CASE m.origin WHEN 'maintainer' THEN 0 WHEN 'home' THEN 1 WHEN 'tool' THEN 3 ELSE 2 END";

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
}

export interface HistoryMessage {
  id: number;
  ts: string;
  session: string;
  role: string;
  origin: string;
  text: string;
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

interface Part { index: number; role: string; origin: string; text: string }

export function foldHistoryText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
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
    const content = entry.content;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.flatMap((part: { type?: unknown; text?: unknown }) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("")
      : "";
    if (text.length === 0) return [];
    return [{ index: 0, role: "custom", origin: originOf("custom", text, home), text }];
  }
  if (entry.type !== "message") return [];
  const message = entry.message as { role?: unknown; content?: unknown } | undefined;
  const role = typeof message?.role === "string" ? message.role : "";
  if (!["user", "assistant", "toolResult"].includes(role)) return [];
  const content = typeof message?.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message?.content) ? message.content : [];
  const parts: Part[] = [];
  content.forEach((part: { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown }, index: number) => {
    if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      const text = role === "toolResult" ? redacted(part.text).slice(0, cap) : part.text;
      parts.push({ index, role, origin: originOf(role, part.text, home), text });
    } else if (part?.type === "toolCall") {
      parts.push({ index, role, origin: "tool", text: redacted(`${String(part.name)} ${JSON.stringify(part.arguments ?? {})}`).slice(0, cap) });
    }
  });
  return parts;
}

async function sessionFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
    }
  };
  await walk(root);
  return found;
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
      if (schema === undefined) {
        database.exec("INSERT INTO doc_fts(doc_fts, rank) VALUES('secure-delete', 1)");
        database.prepare("INSERT INTO meta(key, value) VALUES('schema', ?)").run(SCHEMA);
      }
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

  private counted: HistorySourceCount[] | undefined;

  stats(): HistorySourceCount[] {
    if (this.counted) return this.counted;
    const kinds: HistorySourceCount[] = (["home", "worker", "subagent", "chat"] as const).map(kind => ({ kind, sessions: 0, messages: 0 }));
    const rows = this.sql(`SELECT s.path, s.scope, g.n, g.first, g.last, g.worker FROM (SELECT source, count(*) AS n, min(NULLIF(ts, '')) AS first,
      max(NULLIF(ts, '')) AS last, max(origin = 'tron-home') AS worker FROM message GROUP BY source) g JOIN source s ON s.id = g.source`).all() as
      Array<{ path: string; scope: string; n: number; first: string | null; last: string | null; worker: number }>;
    for (const row of rows) {
      const kind = row.scope === "home" ? kinds[0]! : /\/run-\d+\/session\.jsonl$/u.test(row.path) ? kinds[2]! : row.worker ? kinds[1]! : kinds[3]!;
      kind.sessions += 1;
      kind.messages += row.n;
      if (row.first && (!kind.firstAt || row.first < kind.firstAt)) kind.firstAt = row.first;
      if (row.last && (!kind.lastAt || row.last > kind.lastAt)) kind.lastAt = row.last;
    }
    this.counted = kinds;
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
    const seen = new Set<string>();
    for (const path of await sessionFiles(this.sessionsRoot)) {
      if (this.closing) return result;
      seen.add(path);
      try { await this.refreshFile(path, result); }
      catch { result.failed += 1; }
      await yieldToEventLoop();
    }
    const sources = this.sql("SELECT id, path FROM source").all() as Array<{ id: number; path: string }>;
    for (const source of sources) {
      if (seen.has(source.path)) continue;
      this.transaction(() => this.dropSource(source.id));
      result.deleted += 1;
    }
    this.sql("INSERT OR REPLACE INTO meta(key, value) VALUES('built', '1')").run();
    if (result.files || result.deleted || result.reindexed) this.counted = undefined;
    return result;
  }

  private async refreshFile(path: string, result: HistoryRefresh): Promise<void> {
    const info = await stat(path).catch(() => undefined);
    if (!info) return;
    const settled = this.sql("SELECT 1 AS settled FROM source WHERE path = ? AND dev = ? AND ino = ? AND offset = ?").get(path, info.dev, info.ino, info.size);
    if (settled) return;
    const handle = await open(path, "r");
    try {
      const known = this.sql("SELECT id, session, scope, dev, ino, offset, mark FROM source WHERE path = ?").get(path) as
        { id: number; session: string; scope: HistoryScope; dev: number; ino: number; offset: number; mark: string } | undefined;
      let source = known;
      if (known && (known.dev !== info.dev || known.ino !== info.ino || info.size < known.offset || await this.mark(handle, known.offset) !== known.mark)) {
        this.transaction(() => this.dropSource(known.id));
        result.reindexed += 1;
        source = undefined;
      }
      const start = source?.offset ?? 0;
      let sourceId = source?.id;
      let session = source?.session ?? "";
      let home = source?.scope === "home";
      let scope: string = source?.scope ?? "";
      let offset = start;
      let lines = 0;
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
            for (const part of partsOf(entry, home)) this.insert(sourceId, lineOffset, part, id, ts);
            if (++lines % LINES_PER_TRANSACTION === 0) {
              this.commitOffset(sourceId, offset, await this.mark(handle, offset));
              this.database.exec("COMMIT");
              await yieldToEventLoop();
              this.database.exec("BEGIN");
            }
          }
          carry = Buffer.from(bytes.subarray(cursor));
          if (carry.length > MAX_LINE_BYTES) throw new Error(`history source line exceeds ${MAX_LINE_BYTES} bytes: ${path}`);
          await yieldToEventLoop();
        }
        if (sourceId !== undefined) this.commitOffset(sourceId, offset, await this.mark(handle, offset));
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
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

  private insert(sourceId: number, lineOffset: number, part: Part, entry: string, ts: string): void {
    const folded = foldHistoryText(redacted(part.text));
    const hash = digest(folded);
    const known = this.sql("SELECT id FROM doc WHERE hash = ?").get(hash) as { id: number } | undefined;
    const docId = known?.id ?? Number(this.sql("INSERT INTO doc(hash, folded, refs) VALUES(?, ?, 0)").run(hash, folded).lastInsertRowid);
    if (!known) this.sql("INSERT INTO doc_fts(rowid, folded) VALUES(?, ?)").run(docId, folded);
    const added = this.sql("INSERT OR IGNORE INTO message(source, line_offset, part, entry, ts, role, origin, doc) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sourceId, lineOffset, part.index, entry, ts, part.role, part.origin, docId);
    if (added.changes) this.sql("UPDATE doc SET refs = refs + 1 WHERE id = ?").run(docId);
  }

  private dropSource(sourceId: number): void {
    this.sql("UPDATE doc SET refs = refs - (SELECT count(*) FROM message WHERE message.doc = doc.id AND message.source = ?) WHERE id IN (SELECT doc FROM message WHERE source = ?)").run(sourceId, sourceId);
    this.sql("DELETE FROM message WHERE source = ?").run(sourceId);
    this.sql("INSERT INTO doc_fts(doc_fts, rowid, folded) SELECT 'delete', id, folded FROM doc WHERE refs <= 0").run();
    this.sql("DELETE FROM doc WHERE refs <= 0").run();
    this.sql("DELETE FROM source WHERE id = ?").run(sourceId);
  }

  private transaction(operation: () => void): void {
    this.database.exec("BEGIN");
    try { operation(); this.database.exec("COMMIT"); }
    catch (error) { this.database.exec("ROLLBACK"); throw error; }
  }

  async find(query: string, options: { before?: string; limit?: number } = {}): Promise<{ total: number; capped: boolean; hits: HistoryHit[] }> {
    const folded = foldHistoryText(query.trim());
    if (folded.length === 0) return { total: 0, capped: false, hits: [] };
    const limit = Math.max(1, Math.min(options.limit ?? 20, 20));
    const docs = folded.length >= 3
      ? `SELECT rowid AS id FROM doc_fts WHERE folded GLOB ? LIMIT ${TOTAL_CAP + 1}`
      : `SELECT id FROM doc WHERE instr(folded, ?) > 0 LIMIT ${TOTAL_CAP + 1}`;
    const term = folded.length >= 3 ? `*${folded.replace(/[*?[\]]/g, character => `[${character}]`)}*` : folded;
    const rows = this.sql(`
      WITH hit AS (${docs})
      SELECT m.id, m.ts, s.session, s.scope, s.path, m.line_offset, m.part, m.origin, m.role FROM hit
        JOIN message m ON m.id = (SELECT max(id) FROM message WHERE doc = hit.id AND ts < ?)
        JOIN source s ON s.id = m.source
      ORDER BY ${ORIGIN_RANK}, m.ts DESC`).all(term, options.before ?? "9999") as Array<{ id: number; ts: string; session: string; scope: HistoryScope; path: string; line_offset: number; part: number; origin: string; role: string }>;
    const hits: HistoryHit[] = [];
    for (const row of rows.slice(0, limit)) {
      const flat = (await this.rawPart(row.path, row.line_offset, row.part) ?? "").replace(/\s+/g, " ");
      const at = Math.max(0, foldHistoryText(flat).indexOf(folded) - 150);
      hits.push({ id: row.id, ts: row.ts, session: row.session, scope: row.scope, origin: row.origin, role: row.role, snippet: flat.slice(at, at + 360) });
    }
    return { total: Math.min(rows.length, TOTAL_CAP), capped: rows.length > TOTAL_CAP, hits };
  }

  async read(id: number, options: { before?: number; after?: number } = {}): Promise<HistoryMessage[]> {
    const cited = this.sql("SELECT source, line_offset, part FROM message WHERE id = ?").get(id) as { source: number; line_offset: number; part: number } | undefined;
    if (!cited) return [];
    const before = Math.max(0, Math.min(options.before ?? 2, 10));
    const after = Math.max(0, Math.min(options.after ?? 2, 10));
    const rows = this.sql(`
      SELECT * FROM (SELECT m.id, m.ts, s.session, s.path, m.line_offset, m.part, m.role, m.origin FROM message m JOIN source s ON s.id = m.source
        WHERE m.source = ? AND (m.line_offset, m.part) <= (?, ?) ORDER BY m.line_offset DESC, m.part DESC LIMIT ?)
      UNION ALL
      SELECT * FROM (SELECT m.id, m.ts, s.session, s.path, m.line_offset, m.part, m.role, m.origin FROM message m JOIN source s ON s.id = m.source
        WHERE m.source = ? AND (m.line_offset, m.part) > (?, ?) ORDER BY m.line_offset, m.part LIMIT ?)
      ORDER BY line_offset, part`).all(cited.source, cited.line_offset, cited.part, before + 1, cited.source, cited.line_offset, cited.part, after) as
      Array<{ id: number; ts: string; session: string; path: string; line_offset: number; part: number; role: string; origin: string }>;
    const budget = Math.floor(READ_CHARS / Math.max(1, rows.length));
    const out: HistoryMessage[] = [];
    for (const row of rows) {
      const text = await this.rawPart(row.path, row.line_offset, row.part);
      if (text !== undefined) out.push({ id: row.id, ts: row.ts, session: row.session, role: row.role, origin: row.origin, text: text.slice(0, budget) });
    }
    return out;
  }

  private async rawPart(path: string, offset: number, index: number): Promise<string | undefined> {
    const handle = await open(path, "r").catch(() => undefined);
    if (!handle) return undefined;
    try {
      const chunks: Buffer[] = [];
      for (let position = offset; ;) {
        const buffer = Buffer.alloc(65536);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) return undefined;
        const newline = buffer.subarray(0, bytesRead).indexOf(10);
        chunks.push(buffer.subarray(0, newline < 0 ? bytesRead : newline));
        if (newline >= 0) break;
        position += bytesRead;
      }
      const entry = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const part = partsOf(entry, false, Number.POSITIVE_INFINITY).find(candidate => candidate.index === index);
      return part ? redacted(part.text) : undefined;
    } catch {
      return undefined;
    } finally {
      await handle.close();
    }
  }
}
