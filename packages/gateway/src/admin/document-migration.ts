import { copyFile, mkdir, open, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

export interface DocumentChange { path: string; bytes: Buffer; after: Record<string, unknown> }

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

export async function migrateDocuments(tronHome: string, id: string, plan: (tronHome: string) => Promise<DocumentChange[]>): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = tronHomePath(tronHome, "state/migrations", id);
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
  const written: DocumentChange[] = [];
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
