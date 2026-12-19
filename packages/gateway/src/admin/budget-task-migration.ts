import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { migrateDocuments, type DocumentChange } from "./document-migration.js";

type Document = Record<string, unknown>;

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

async function plan(tronHome: string): Promise<DocumentChange[]> {
  const changes: DocumentChange[] = [];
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

export function budgetTaskBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "budget-task"); }

export function migrateBudgetTask(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> { return migrateDocuments(tronHome, "budget-task", plan); }
