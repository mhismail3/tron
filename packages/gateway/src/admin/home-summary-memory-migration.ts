import { copyFile, lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

const RETIRED = ["workspace/state/episodic", "state/workspace-state/episodic-initialized.json"] as const;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

export function homeSummaryMemoryBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "home-summary-memory"); }

export async function migrateHomeSummaryMemory(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = homeSummaryMemoryBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const present: string[] = [];
  for (const path of RETIRED) {
    if (await lstat(join(tronHome, path)).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; })) present.push(path);
  }
  const ledger = join(tronHome, "state/home/home.json");
  const ledgerBytes = await readFile(ledger).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  const record = ledgerBytes && JSON.parse(ledgerBytes.toString("utf8")) as Record<string, unknown>;
  const files = join(backup, "files");
  for (const path of RETIRED) await mkdir(dirname(join(files, path)), { recursive: true, mode: 0o700 });
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const restore = `ditto ${quote(files)} ${quote(tronHome)} && rm -rf ${quote(files)} ${quote(manifest)}`;
  const moved: string[] = [];
  try {
    for (const path of present) {
      await rename(join(tronHome, path), join(files, path));
      moved.push(path);
      await syncPath(dirname(join(tronHome, path)));
      await syncPath(dirname(join(files, path)));
    }
    if (record && "memory" in record) {
      const copy = join(files, "state/home/home.json");
      await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
      await copyFile(ledger, copy);
      if (!(await readFile(copy)).equals(ledgerBytes!)) throw new Error(`${ledger} changed while it was backed up`);
      await syncPath(copy);
      const { memory: _memory, ...rest } = record;
      await durableAtomicWriteJson(ledger, rest);
      moved.push("state/home/home.json");
    }
    await durableAtomicWriteJson(manifest, { version: 1, files: moved, restore });
  } catch (error) {
    if (isDurablePublicationUncertain(error)) throw error;
    for (const path of moved.reverse()) {
      if (path === "state/home/home.json") await copyFile(join(files, path), ledger);
      else await rename(join(files, path), join(tronHome, path));
    }
    throw error;
  }
  return { backup, files: moved.length, restore };
}
