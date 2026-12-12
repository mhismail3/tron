import { copyFile, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import seed from "./context-seed.json" with { type: "json" };
import { durableAtomicWriteJson, durableAtomicWriteText, durableRemove, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { runGit } from "../util/git-inspection.js";

const MOVED = [["state/home/rules.md", "home/rules.md"], ["state/home/task.md", "home/task.md"]] as const;
const CORE = ["core.md", "workspace.md", "workspace-unavailable.md"] as const;
const LESSONS = "state/home/lessons.json";
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

const GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "user.name=Tron", "-c", "user.email=tron@localhost"];

async function git(cwd: string, args: string[]): Promise<void> {
  await runGit(cwd, [...GIT_CONFIG, ...args], { timeoutMs: 30_000 });
}

export function contextSeedBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "context-seed"); }

export async function migrateContextSeed(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = contextSeedBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const context = tronHomePath(tronHome, "context");
  const files = join(backup, "files");
  const restore = `ditto ${quote(files)} ${quote(tronHome)} && rm -rf ${quote(context)} && rm -f ${quote(manifest)}`;
  if (await stat(context).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; })) {
    throw new Error(`${context} exists but the context-seed migration has not finished; if an earlier start was interrupted, run: ${restore}; otherwise move it aside; then restart`);
  }
  const read = (path: string) => readFile(join(tronHome, path)).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  const live = new Map<string, Buffer>();
  const texts: string[] = [];
  for (const [from, to] of MOVED) {
    const bytes = await read(from);
    if (bytes) live.set(from, bytes);
    try { texts.push(bytes ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : seed[to]); }
    catch { throw new Error(`${join(tronHome, from)} is not UTF-8; fix it, then restart`); }
  }
  const lessonsBytes = await read(LESSONS);
  const lessons = lessonsBytes && JSON.parse(lessonsBytes.toString("utf8")) as Record<string, { path?: unknown }>;
  let repointed = false;
  for (const entry of Object.values(lessons ?? {})) {
    for (const [from, to] of MOVED) if (entry.path === join(tronHome, from)) { entry.path = join(context, to); repointed = true; }
  }
  const saved = new Map([...live, ...(lessonsBytes && repointed ? [[LESSONS, lessonsBytes] as const] : [])]);
  const staged = join(backup, "context");
  await rm(files, { recursive: true, force: true });
  await rm(staged, { recursive: true, force: true });
  await mkdir(files, { recursive: true, mode: 0o700 });
  for (const [path, bytes] of saved) {
    const copy = join(files, path);
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    await copyFile(join(tronHome, path), copy);
    if (!(await readFile(copy)).equals(bytes)) throw new Error(`${join(tronHome, path)} changed while it was backed up`);
    await syncPath(copy);
  }
  for (let directory = files; directory !== dirname(dirname(backup)); directory = dirname(directory)) await syncPath(directory);
  const reverted: string[] = [];
  let renamed = false;
  let manifestReached = false;
  try {
    for (const [index, [, to]] of MOVED.entries()) await durableAtomicWriteText(join(staged, to), texts[index]!);
    for (const file of CORE) await durableAtomicWriteText(join(staged, file), seed[file]);
    await git(staged, ["init", "-q"]);
    await git(staged, ["add", "-A"]);
    await git(staged, ["commit", "-q", "-m", "seed"]);
    await rename(staged, context);
    renamed = true;
    await syncPath(tronHome);
    if (saved.has(LESSONS)) {
      reverted.push(LESSONS);
      await durableAtomicWriteJson(join(tronHome, LESSONS), lessons);
    }
    for (const [from] of live) {
      reverted.push(from);
      await durableRemove(join(tronHome, from));
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: [...saved.keys()], restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    for (const path of reverted) { await copyFile(join(files, path), join(tronHome, path)); await syncPath(join(tronHome, path)); }
    await rm(renamed ? context : staged, { recursive: true, force: true });
    throw error;
  }
  return { backup, files: saved.size, restore };
}

export function contextCoreBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "context-core"); }

export async function migrateContextCore(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = contextCoreBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const context = tronHomePath(tronHome, "context");
  const info = await stat(context).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  if (!info?.isDirectory()) throw new Error(`${context} is missing or not a directory; restore it, then restart`);
  const added: string[] = [];
  for (const file of CORE) await stat(join(context, file)).catch((error: unknown) => { if (!missing(error)) throw error; added.push(file); });
  const paths = added.map(quote).join(" ");
  const restore = added.length ? `cd ${quote(context)} && rm -f -- ${paths} && git ${GIT_CONFIG.join(" ")} commit -q -m restore -- ${paths} && rm -f ${quote(manifest)}` : `rm -f ${quote(manifest)}`;
  let committed = false;
  let manifestReached = false;
  try {
    if (added.length) {
      for (const file of added) await durableAtomicWriteText(join(context, file), seed[file as typeof CORE[number]]);
      await git(context, ["add", "--", ...added]);
      await git(context, ["commit", "-q", "-m", "core", "--", ...added]);
      committed = true;
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: added.map(file => `context/${file}`), restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    for (const file of added) await rm(join(context, file), { force: true });
    if (committed) await git(context, ["commit", "-q", "-m", "restore", "--", ...added]);
    else await git(context, ["reset", "-q", "--", ...added]);
    throw error;
  }
  return added.length ? { backup, files: added.length, restore } : undefined;
}
