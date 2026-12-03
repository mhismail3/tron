import { copyFile, lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { durableAtomicWriteJson, durableAtomicWriteText, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

interface Change { path: string; bytes: Buffer; after: string }
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

async function plan(tronHome: string): Promise<Change[]> {
  const runs = tronHomePath(tronHome, "state/subagents", "async-subagent-runs");
  const names = await readdir(runs).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  const changes: Change[] = [];
  for (const name of names.sort()) {
    const path = join(runs, name, "status.json");
    const info = await lstat(path).catch((error: unknown) => { if (missing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined; throw error; });
    if (!info?.isFile()) continue;
    const bytes = await readFile(path);
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); } catch { continue; }
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const status = value as Record<string, unknown>;
    if (status.mode !== "workflow" || "lifecycleArtifactVersion" in status) continue;
    const { lifecycleProjection, ...rest } = status;
    const after = lifecycleProjection === undefined ? { lifecycleArtifactVersion: 3, ...rest } : { lifecycleProjection, lifecycleArtifactVersion: 3, ...rest };
    changes.push({ path, bytes, after: `${JSON.stringify(after, null, 2)}\n` });
  }
  return changes;
}

export function workflowStatusBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "workflow-status-version"); }

export async function migrateWorkflowStatus(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = workflowStatusBackup(tronHome);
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
      if (!(await readFile(change.path)).equals(change.bytes)) throw new Error(`${change.path} changed after it was backed up`);
      await durableAtomicWriteText(change.path, change.after).catch((error: unknown) => { if (isDurablePublicationUncertain(error)) written.push(change); throw error; });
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
