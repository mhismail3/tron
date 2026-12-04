import { copyFile, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createReadStream } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { redactCredentials } from "../util/credential-redaction.js";
import { admitRecord } from "../modules/decisions/decision-admission.js";
import type { Decision, DecisionSource } from "../protocol/types.js";

type Document = Record<string, unknown>;
interface Change { path: string; bytes: Buffer; after: Document }
interface Owed { id: string; text: string; issue?: string; sessionId: string; entryId: string }

const OBLIGATION = "tron.home-obligation.v1";
const OPEN_CAP = 200;
const object = (value: unknown): value is Document => typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const clip = (text: string, limit: number) => { const chars = [...redactCredentials(text).trim()]; return chars.length <= limit ? chars.join("") : `${chars.slice(0, limit - 1).join("")}…`; };

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

function cleanCheckin(value: unknown): unknown {
  if (!object(value)) return value;
  const { needsAttention: _needs, attention: _attention, ...rest } = value;
  if (object(rest.waitFor) && "home" in rest.waitFor) delete rest.waitFor;
  return rest;
}

async function taskChanges(tronHome: string): Promise<Change[]> {
  const tasks = tronHomePath(tronHome, "state/home/tasks");
  const names = await readdir(tasks).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  const changes: Change[] = [];
  for (const name of names.filter(name => /^\d{13}-.+\.json$/u.test(name)).sort()) {
    const path = join(tasks, name);
    const bytes = await readFile(path);
    if (!/"(?:attention|lastAttentionAt|needsAttention|home)":/u.test(bytes.toString("utf8"))) continue;
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!object(value)) throw new Error(`${path} is not a JSON object`);
    const { attention: _attention, lastAttentionAt: _last, ...rest } = value;
    if (Array.isArray(rest.checkins)) rest.checkins = rest.checkins.map(cleanCheckin);
    const after = rest as Document;
    if (JSON.stringify(after) !== JSON.stringify(value)) changes.push({ path, bytes, after });
  }
  return changes;
}

async function chapterFiles(tronHome: string): Promise<string[]> {
  let record: unknown;
  try { record = JSON.parse(await readFile(tronHomePath(tronHome, "state/home/home.json"), "utf8")); } catch (error) { if (missing(error)) return []; throw error; }
  const ids = new Set(object(record) && Array.isArray(record.chapters) ? record.chapters.flatMap(chapter => object(chapter) && typeof chapter.sessionId === "string" ? [chapter.sessionId] : []) : []);
  const root = tronHomePath(tronHome, "agent/sessions");
  const folders = await readdir(root, { withFileTypes: true }).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  const files: string[] = [];
  for (const folder of folders.filter(entry => entry.isDirectory())) {
    for (const name of await readdir(join(root, folder.name))) {
      const id = /_([0-9a-f-]+)\.jsonl$/u.exec(name)?.[1];
      if (id && ids.has(id)) files.push(join(root, folder.name, name));
    }
  }
  return files.sort();
}

async function owedObligations(tronHome: string): Promise<Owed[]> {
  const items = new Map<string, Owed & { owed: boolean }>();
  for (const path of await chapterFiles(tronHome)) {
    const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes(OBLIGATION)) continue;
      const entry = JSON.parse(line) as Document;
      if (entry.type !== "custom" || entry.customType !== OBLIGATION || !object(entry.data)) continue;
      const event = entry.data;
      const source = object(event.source) ? event.source : {};
      if (typeof event.id !== "string") continue;
      const before = items.get(event.id);
      if (event.action === "request" && typeof event.text === "string" && !before) {
        items.set(event.id, { id: event.id, text: event.text, ...(typeof event.issue === "string" ? { issue: event.issue } : {}),
          sessionId: String(source.sessionId ?? ""), entryId: String(source.entryId ?? ""), owed: true });
      } else if (before) before.owed = event.action === "reopened" ? true : event.action === "reported-done" || event.action === "verified" ? false : before.owed;
    }
  }
  return [...items.values()].filter(item => item.owed).map(({ owed: _owed, ...item }) => item);
}

async function openQueueItems(tronHome: string): Promise<number> {
  const directory = tronHomePath(tronHome, "state/decisions");
  const names = await readdir(directory).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  let open = 0;
  for (const name of names.filter(name => name.endsWith(".json"))) {
    const envelope = JSON.parse(await readFile(join(directory, name), "utf8")) as { decision?: Partial<Decision> };
    if (envelope.decision?.state === "open" && envelope.decision.poster?.sessionId !== "decisions-v1"
      && (envelope.decision.kind === "choice" || envelope.decision.kind === "action")) open += 1;
  }
  return open;
}

function decision(item: Owed, at: string): Decision {
  const text = redactCredentials(item.text).trim();
  const sentence = /^[^.!?\n]+[.!?]?/u.exec(text)?.[0] ?? text;
  const issue = item.issue ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/u.exec(item.issue) : null;
  const sources: DecisionSource[] = [
    ...(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(item.sessionId) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(item.entryId)
      ? [{ kind: "entry" as const, sessionId: item.sessionId, entryId: item.entryId, label: "His request in Home" }] : []),
    ...(issue && Number.isSafeInteger(Number(issue[2])) && Number(issue[2]) >= 1 ? [{ kind: "issue" as const, repo: issue[1]!, number: Number(issue[2]), label: `Issue #${issue[2]}` }] : []),
  ];
  const id = `dc-${createHash("sha256").update(`decisions-v1\0${item.id}`).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/u, "$1-$2-$3-$4-$5")}`;
  return admitRecord({
    id, revision: 1, key: `obligation:${item.id}`, kind: "action", audience: "maintainer", category: "hands-on", pattern: "obligation",
    title: clip(sentence, 70), question: clip(sentence, 160), context: "Carried over from the Home obligation ledger when the Decision Center replaced it.",
    evidence: [], options: [{ id: "done", label: "Done", consequence: "Closes it; nothing more is owed" }, { id: "not-now", label: "Not now", consequence: "Closes it for now; ask again later" }],
    recommended: "done", why: "He said he would do it", blocks: { text: "Nothing waits on it" },
    ...([...item.text].length > 160 ? { summary: clip(item.text, 600) } : {}), sources,
    poster: { sessionId: "decisions-v1", toolCallId: `decisions-v1:${item.id}` }, state: "open", createdAt: at,
  });
}

export function decisionsV1Backup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "decisions-v1"); }

export async function migrateDecisionsV1(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = decisionsV1Backup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const owed = await owedObligations(tronHome);
  const open = await openQueueItems(tronHome);
  if (owed.length + open > OPEN_CAP) throw new Error(`decisions-v1: ${owed.length} owed obligations and ${open} open decisions exceed the Decision Center's ${OPEN_CAP} open items; nothing was changed`);
  const changes = await taskChanges(tronHome);
  const files = join(backup, "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  for (const change of changes) {
    const copy = join(files, relative(tronHome, change.path));
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    await copyFile(change.path, copy);
    if (!(await readFile(copy)).equals(change.bytes)) throw new Error(`${change.path} changed while it was backed up`);
    await syncPath(copy);
    for (let directory = dirname(copy); directory !== dirname(dirname(backup)); directory = dirname(directory)) await syncPath(directory);
  }
  for (let directory = files; directory !== dirname(dirname(backup)); directory = dirname(directory)) await syncPath(directory);
  const saved = (await readdir(files, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => relative(files, join(entry.parentPath, entry.name))).sort();
  const at = new Date().toISOString();
  const created = owed.map(item => decision(item, at)).map(record => ({ path: tronHomePath(tronHome, "state/decisions", `${record.id}.json`), decision: record }));
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const restore = [`ditto ${quote(files)} ${quote(tronHome)}`, ...created.map(item => `rm -f ${quote(item.path)}`), `rm ${quote(manifest)}`].join(" && ");
  const written: Change[] = [];
  const opened: string[] = [];
  let manifestReached = false;
  try {
    for (const change of changes) {
      if (!(await readFile(change.path)).equals(change.bytes)) throw new Error(`${change.path} changed after it was backed up`);
      await durableAtomicWriteJson(change.path, change.after).catch((error: unknown) => { if (isDurablePublicationUncertain(error)) written.push(change); throw error; });
      written.push(change);
    }
    for (const item of created) {
      opened.push(item.path);
      await durableAtomicWriteJson(item.path, { version: 1, storeRevision: 1, decision: item.decision });
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: saved, decisions: created.map(item => item.decision.id), restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    for (const path of opened) await rm(path, { force: true });
    for (const change of written.reverse()) { await copyFile(join(files, relative(tronHome, change.path)), change.path); await syncPath(change.path); }
    throw error;
  }
  return { backup, files: saved.length + created.length, restore };
}
