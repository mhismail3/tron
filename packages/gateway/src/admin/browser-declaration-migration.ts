import { copyFile, mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { durableAtomicWriteJson, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";

const RETIRED = "git:github.com/fitchmultz/pi-agent-browser-native@d6cde09af8d7757bbfba5a4ffaf83381bb392683";
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

export function browserDeclarationBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "browser-declaration"); }

export async function migrateBrowserDeclaration(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = browserDeclarationBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const path = tronHomePath(tronHome, "agent/settings.json");
  const bytes = await readFile(path).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  const settings = bytes && JSON.parse(bytes.toString("utf8")) as { packages?: unknown };
  const change = bytes && Array.isArray(settings?.packages) && settings.packages.includes(RETIRED) ? bytes : undefined;
  const files = join(backup, "files");
  const copy = join(files, "agent/settings.json");
  await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
  if (change) {
    await copyFile(path, copy);
    if (!(await readFile(copy)).equals(change)) throw new Error(`${path} changed while it was backed up`);
    await syncPath(copy);
  }
  for (let directory = dirname(copy); directory !== dirname(dirname(backup)); directory = dirname(directory)) await syncPath(directory);
  const saved = change ? ["agent/settings.json"] : [];
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const restore = `ditto ${quote(files)} ${quote(tronHome)} && rm ${quote(manifest)}`;
  let written = false;
  let manifestReached = false;
  try {
    if (change) {
      if (!(await readFile(path)).equals(change)) throw new Error(`${path} changed after it was backed up`);
      const after = { ...settings, packages: (settings!.packages as unknown[]).filter(entry => entry !== RETIRED) };
      await durableAtomicWriteJson(path, after).catch((error: unknown) => { if (isDurablePublicationUncertain(error)) written = true; throw error; });
      written = true;
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: saved, restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    if (written) { await copyFile(copy, path); await syncPath(path); }
    throw error;
  }
  return change ? { backup, files: 1, restore } : undefined;
}
