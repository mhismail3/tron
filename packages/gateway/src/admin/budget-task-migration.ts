import { copyFile, mkdir, open, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

type Document = Record<string, unknown>;
interface Change { path: string; bytes: Buffer; after: Document }

const object = (value: unknown): value is Document => typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function document(path: string): Promise<{ bytes: Buffer; value: Document } | undefined> {
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch (error) { if (missing(error)) return undefined; throw error; }
  if (!/"(?:budget|taskBudget)":/u.test(bytes.toString("utf8"))) return undefined;
  const value = JSON.parse(bytes.toString("utf8")) as unknown;
  if (!object(value)) throw new Error(`${path} is not a JSON object`);
  return { bytes, value };
}

async function plan(tronHome: string): Promise<Change[]> {
  const changes: Change[] = [];
  const profilePath = tronHomePath(tronHome, "state/home/profile.json");
  const profile = await document(profilePath);
  if (profile && object(profile.value.budget) && "task" in profile.value.budget) {
    const { task: _task, ...budget } = profile.value.budget;
    const { budget: _budget, ...rest } = profile.value;
    changes.push({ path: profilePath, bytes: profile.bytes, after: Object.keys(budget).length ? { ...rest, budget } : rest });
  }
  const settingsPath = tronHomePath(tronHome, "state/settings/gateway.json");
  const settings = await document(settingsPath);
  if (settings && "taskBudget" in settings.value) {
    const { taskBudget: _taskBudget, ...rest } = settings.value;
    changes.push({ path: settingsPath, bytes: settings.bytes, after: rest });
  }
  const tasks = tronHomePath(tronHome, "state/home/tasks");
  const names = await readdir(tasks).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  for (const name of names.filter(name => /^\d{13}-.+\.json$/u.test(name)).sort()) {
    const task = await document(join(tasks, name));
    if (task && "budget" in task.value) {
      const { budget: _budget, ...rest } = task.value;
      changes.push({ path: join(tasks, name), bytes: task.bytes, after: rest });
    }
  }
  return changes;
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

export function budgetTaskBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "budget-task"); }

export async function migrateBudgetTask(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = budgetTaskBackup(tronHome);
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
  const saved = (await readdir(files, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => relative(files, join(entry.parentPath, entry.name))).sort();
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const restore = `ditto ${quote(files)} ${quote(tronHome)} && rm ${quote(manifest)}`;
  const written: Change[] = [];
  let manifestReached = false;
  try {
    for (const change of changes) {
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
