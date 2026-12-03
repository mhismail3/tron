import { copyFile, lstat, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

const MARKER = Buffer.from("retired by layout 2; merge main\n");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

export function layoutMarkersBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "layout-markers"); }

export async function migrateLayoutMarkers(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = layoutMarkersBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const markers: string[] = [];
  for (const name of ["gateway", "mac-terminal", "ios-builds"]) {
    const path = join(tronHome, name);
    const info = await lstat(path).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
    if (info?.isFile() && info.size === MARKER.length && (await readFile(path)).equals(MARKER)) markers.push(path);
  }
  const files = join(backup, "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  for (const path of markers) {
    const copy = join(files, relative(tronHome, path));
    await copyFile(path, copy);
    if (!(await readFile(copy)).equals(MARKER)) throw new Error(`${path} changed while it was backed up`);
    await syncPath(copy);
  }
  await syncPath(files);
  await syncPath(backup);
  await syncPath(dirname(backup));
  const removed: string[] = [];
  const saved = (await readdir(files)).sort();
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const restore = `ditto ${quote(files)} ${quote(tronHome)} && rm ${quote(manifest)}`;
  try {
    for (const path of markers) { await rm(path); removed.push(path); }
    await durableAtomicWriteJson(manifest, { version: 1, files: saved, restore });
  } catch (error) {
    if (isDurablePublicationUncertain(error)) throw error;
    for (const path of removed.reverse()) { await copyFile(join(files, relative(tronHome, path)), path); await syncPath(path); }
    throw error;
  }
  return { backup, files: saved.length, restore };
}
