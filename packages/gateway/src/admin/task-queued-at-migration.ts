import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { migrateDocuments, type DocumentChange } from "./document-migration.js";

async function plan(tronHome: string): Promise<DocumentChange[]> {
  const tasks = tronHomePath(tronHome, "state/home/tasks");
  const names = await readdir(tasks).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; });
  const changes: DocumentChange[] = [];
  for (const name of names.filter(name => /^\d{13}-.+\.json$/u.test(name)).sort()) {
    const path = join(tasks, name);
    const bytes = await readFile(path);
    if (!bytes.includes('"queuedAt":')) continue;
    const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const { queuedAt, ...after } = value;
    if (queuedAt === undefined) continue;
    if (`${JSON.stringify(value, null, 2)}\n` !== bytes.toString("utf8")) throw new Error(`${path} is not in the task store's JSON form`);
    changes.push({ path, bytes, after });
  }
  return changes;
}

export function taskQueuedAtBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "task-queued-at"); }

export function migrateTaskQueuedAt(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> { return migrateDocuments(tronHome, "task-queued-at", plan); }
