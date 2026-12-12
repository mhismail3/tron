import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, cp, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { resolveAgentDir } from "../config.js";
import { durableAtomicWriteJson } from "../foundation/durable-json.js";
import { readSecureJson } from "../foundation/secure-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import type { FileEntry } from "../kernel/pi/coding-agent.js";
import { TaskAuthorization } from "../kernel/tasks/task-authorization.js";
import { taskSpend } from "../kernel/tasks/task-spend.js";
import { TaskStore, taskIntentDigest, taskTitle, type SessionParent, type TaskNamespaceWorkspace, type TaskRecord } from "../kernel/tasks/task-store.js";
import { isUsageLimitError } from "../util/upstream-error.js";

type Run = { parentSessionId: string; record: TaskRecord<SessionParent> };
type Counts = { converted: number; existing: number; unattributed: number; unreadable: number };

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u;
const RUN_DIRECTORY = /^run-\d+$/u;
const INTENT_BYTES = 64 * 1_024;
const HANDOFF = /^(?:Task: )?\[Tron (?:workspace )?handoff\][\s\S]*?\[\/Tron (?:workspace )?handoff\]\s*/u;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function subagentRunTasksBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "subagent-run-tasks"); }

export async function migrateSubagentRunTasks(tronHome: string): Promise<{ backup: string; files: number; restore: string; counts: Counts } | undefined> {
  const backup = subagentRunTasksBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const counts: Counts = { converted: 0, existing: 0, unattributed: 0, unreadable: 0 };
  const runs = await childRuns(join(resolveAgentDir(tronHome), "sessions"), counts);
  const files = join(backup, "files");
  const created = join(backup, "created.list");
  const namespaces = tronHomePath(tronHome, "state/session-tasks");
  if (!await present(files)) {
    const staging = `${files}.partial`;
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true, mode: 0o700 });
    if (await present(namespaces)) await cp(namespaces, join(staging, "state/session-tasks"), { recursive: true, preserveTimestamps: true });
    await rename(staging, files);
  }
  const track = (path: string) => appendFile(created, `${path}\0`, { mode: 0o600 });
  if (!await present(namespaces)) await track(namespaces);
  const workspace = namespaceWorkspace(tronHome, track);
  const byParent = new Map<string, Run[]>();
  for (const run of runs) byParent.set(run.parentSessionId, [...byParent.get(run.parentSessionId) ?? [], run]);
  for (const [parentSessionId, records] of byParent) {
    const directory = join(namespaces, parentSessionId);
    if (!await present(directory)) await track(directory);
    const store = new TaskStore<SessionParent>(tronHome, workspace, `session:${parentSessionId}`);
    await store.initialize();
    if ((await store.authorization.load()).scopes.length === 0) {
      await new TaskAuthorization({ store: store.authorization, resolveTrustedTarget: async () => undefined }).enableInitialScope(await store.restoreEpoch());
    }
    for (const { record } of records) {
      await track(join(directory, "tasks", `${String(record.createdAt).padStart(13, "0")}-${record.taskId}.json`));
      if (await store.importSettled(record)) counts.converted += 1;
      else counts.existing += 1;
    }
  }
  const restore = `xargs -0 rm -rf < ${quote(created)} && ditto ${quote(files)} ${quote(tronHome)} && rm ${quote(manifest)}`;
  await appendFile(created, "", { mode: 0o600 });
  await durableAtomicWriteJson(manifest, { version: 1, counts, restore });
  return { backup, files: counts.converted, restore, counts };
}

function namespaceWorkspace(tronHome: string, track: (path: string) => Promise<void>): TaskNamespaceWorkspace {
  const marker = (feature: string) => tronHomePath(tronHome, "state/workspace-state", `${feature}-initialized.json`);
  return {
    describe: async () => ({ available: true }),
    featureInitialized: async feature => (await readSecureJson<unknown>(marker(feature), 128)).present,
    markFeatureInitialized: async feature => { await track(marker(feature)); await durableAtomicWriteJson(marker(feature), { version: 1 }); },
  };
}

async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; });
}

async function childRuns(sessions: string, counts: Counts): Promise<Run[]> {
  const runs: Run[] = [];
  const list = (path: string) => readdir(path, { withFileTypes: true }).catch((error: unknown) => { if (missing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return []; throw error; });
  for (const project of await list(sessions)) {
    if (!project.isDirectory()) continue;
    for (const parent of await list(join(sessions, project.name))) {
      if (!parent.isDirectory()) continue;
      const parentDirectory = join(sessions, project.name, parent.name);
      let parentHeader: Promise<{ id: string; cwd: string } | undefined> | undefined;
      for (const producer of await list(parentDirectory)) {
        if (!producer.isDirectory()) continue;
        for (const run of await list(join(parentDirectory, producer.name))) {
          if (!run.isDirectory() || !RUN_DIRECTORY.test(run.name)) continue;
          const path = join(parentDirectory, producer.name, run.name, "session.jsonl");
          if (!await present(path)) continue;
          const owner = await (parentHeader ??= header(`${parentDirectory}.jsonl`));
          if (!owner) { counts.unattributed += 1; continue; }
          const record = await childRecord(path, owner.id, owner.cwd).catch(() => undefined);
          if (record) runs.push({ parentSessionId: owner.id, record });
          else counts.unreadable += 1;
        }
      }
    }
  }
  return runs;
}

async function header(path: string): Promise<{ id: string; cwd: string } | undefined> {
  let first: string | undefined;
  try {
    for await (const line of createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity })) { first = line; break; }
  } catch (error) { if (missing(error)) return undefined; throw error; }
  try {
    const value = JSON.parse(first ?? "") as unknown;
    return object(value) && value.type === "session" && typeof value.id === "string" && ID.test(value.id) && typeof value.cwd === "string"
      ? { id: value.id, cwd: value.cwd } : undefined;
  } catch { return undefined; }
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.flatMap(part => object(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("") : "";
}

function intentOf(text: string): string {
  const stripped = text.replace(HANDOFF, "").replace(/^<file name="[^"\n]*">\s*/u, "").replace(/^Task:\s*/u, "").replaceAll("\0", "").trim();
  let bytes = 0, intent = "";
  for (const character of stripped) {
    bytes += Buffer.byteLength(character);
    if (bytes > INTENT_BYTES) break;
    intent += character;
  }
  return intent;
}

async function childRecord(path: string, parentSessionId: string, parentCwd: string): Promise<TaskRecord<SessionParent> | undefined> {
  let session: { id: string; cwd: unknown; timestamp: unknown } | undefined;
  let intent = "";
  let updatedAt = 0;
  const assistants: FileEntry[] = [];
  for await (const line of createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as unknown;
    if (!object(entry)) return undefined;
    if (!session) {
      if (entry.type !== "session" || entry.version !== 3 || typeof entry.id !== "string" || !ID.test(entry.id)) return undefined;
      session = { id: entry.id, cwd: entry.cwd, timestamp: entry.timestamp };
      continue;
    }
    const at = Date.parse(String(entry.timestamp));
    if (Number.isFinite(at)) updatedAt = Math.max(updatedAt, at);
    const message = entry.message;
    if (entry.type !== "message" || !object(message)) continue;
    if (message.role === "user" && !intent) intent = intentOf(messageText(message.content));
    if (message.role === "assistant" && object(message.usage)) assistants.push(entry as unknown as FileEntry);
  }
  const createdAt = Date.parse(String(session?.timestamp));
  if (!session || !intent || !Number.isSafeInteger(createdAt) || createdAt < 0) return undefined;
  const last = assistants.at(-1) as (FileEntry & { type: "message"; message: { stopReason?: string; errorMessage?: string } }) | undefined;
  const stop = last?.message.stopReason;
  const [outcome, reason] = stop === "stop" ? ["final", "last-message"] as const : stop === "length" ? ["limited", "length"] as const
    : stop === "aborted" ? ["interrupted", "task-stop"] as const : ["unknown", "no-report"] as const;
  const failureCause = stop === "error" ? isUsageLimitError(last?.message.errorMessage) ? "provider-usage-limit" as const : "provider-error" as const : undefined;
  const settledAt = new Date(Math.max(createdAt, updatedAt)).toISOString();
  const taskId = session.id;
  return {
    version: 1, taskId, revision: 1, createdAt, updatedAt: Math.max(createdAt, updatedAt), title: taskTitle(intent), parent: { sessionId: parentSessionId },
    wake: { eventId: `task-result-${hash(taskId)}`, routeGeneration: 1, createdAt: settledAt, state: "acknowledged", push: "decided",
      delivery: { sessionId: parentSessionId, operationId: `child-wait-${hash(taskId).slice(0, 32)}`, generation: 1, routeGeneration: 1, messageDigest: hash("") },
      acknowledgedAt: settledAt, redeliveries: [] },
    intent: { text: intent }, intentDigest: taskIntentDigest(intent),
    target: typeof session.cwd === "string" && isAbsolute(session.cwd) ? session.cwd : parentCwd,
    grantRef: null, scopeRef: null, lifecycle: "terminal", sessionId: taskId, operationId: null, stopIntent: null,
    spend: taskSpend(assistants), reportRef: null,
    terminalEvidence: { outcome, sessionId: taskId, entryIds: last ? [last.id] : [], reason, ...(failureCause ? { failureCause } : {}) },
  };
}
