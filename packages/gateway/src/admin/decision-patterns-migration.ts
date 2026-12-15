import { copyFile, lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

type Document = Record<string, unknown>;
interface Change { path: string; bytes: Buffer; after: Document }
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const object = (value: unknown): value is Document => typeof value === "object" && value !== null && !Array.isArray(value);

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

const CLOSED: Readonly<Record<string, string | null>> = { land: "land", "phone-test-and-merge": "device-test", "device-install": "device-test", "mac-rebuild": "delivery",
  "improvement-landed": "land", "review-after-rejections": "scope", "extend-timebox": "scope", automation: "scope", "instruction-change": "rule", "one-off": null };

export function closedPattern(category: string, pattern: string, title: string, options: readonly string[]): { category: string; pattern: string } {
  if (category === "device-test") return { category, pattern: options.includes("merge") || /^phone check/iu.test(title) ? "phone-test-and-merge" : "device-install" };
  if (category === "land") return /phone-test|phone-check/u.test(pattern) ? { category: "device-test", pattern: "phone-test-and-merge" } : { category, pattern: "land" };
  if (category === "delivery") return { category, pattern: "mac-rebuild" };
  if (category === "rule") return { category, pattern: "instruction-change" };
  if (category === "scope" && /round|reject/u.test(pattern)) return { category, pattern: "review-after-rejections" };
  if (category === "scope" && /timebox/u.test(pattern)) return { category, pattern: "extend-timebox" };
  if (category === "scope" && /automation|self-check/u.test(pattern)) return { category, pattern: "automation" };
  return { category, pattern: "one-off" };
}

async function plan(tronHome: string): Promise<Change[]> {
  const directory = tronHomePath(tronHome, "state/decisions");
  const names = await readdir(directory).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  const changes: Change[] = [];
  for (const name of names.filter(name => name.endsWith(".json")).sort()) {
    const path = join(directory, name);
    if (!(await lstat(path)).isFile()) continue;
    const bytes = await readFile(path);
    const envelope = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!object(envelope) || !object(envelope.decision)) throw new Error(`${path} is not a decision record`);
    const decision = envelope.decision;
    if ((decision.kind !== "choice" && decision.kind !== "action") || typeof decision.category !== "string" || typeof decision.pattern !== "string") continue;
    if (Object.hasOwn(CLOSED, decision.pattern) && (CLOSED[decision.pattern] === null || CLOSED[decision.pattern] === decision.category)) continue;
    const options = Array.isArray(decision.options) ? decision.options.flatMap(option => object(option) && typeof option.id === "string" ? [option.id] : []) : [];
    changes.push({ path, bytes, after: { ...envelope, decision: { ...decision, ...closedPattern(decision.category, decision.pattern, String(decision.title), options) } } });
  }
  return changes;
}

export function decisionPatternsBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "decision-patterns"); }

export async function migrateDecisionPatterns(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = decisionPatternsBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const changes = await plan(tronHome);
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
  const saved = changes.map(change => relative(tronHome, change.path));
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const restore = `ditto ${quote(files)} ${quote(tronHome)} && rm ${quote(manifest)}`;
  const written: Change[] = [];
  let manifestReached = false;
  try {
    for (const change of changes) {
      if (!(await readFile(change.path)).equals(change.bytes)) throw new Error(`${change.path} changed after it was backed up`);
      await durableAtomicWriteJson(change.path, change.after).catch((error: unknown) => { if (isDurablePublicationUncertain(error)) written.push(change); throw error; });
      written.push(change);
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: saved, restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    for (const change of written.reverse()) { await copyFile(join(files, relative(tronHome, change.path)), change.path); await syncPath(change.path); }
    throw error;
  }
  return { backup, files: saved.length, restore };
}
