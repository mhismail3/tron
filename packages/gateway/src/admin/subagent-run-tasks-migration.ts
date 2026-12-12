import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, cp, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { resolveAgentDir } from "../config.js";
import { SUBAGENT_RUN_DIRECTORY } from "../sessions/session-catalog.js";
import { durableAtomicWriteJson } from "../foundation/durable-json.js";
import { readSecureJson } from "../foundation/secure-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import type { FileEntry } from "../kernel/pi/coding-agent.js";
import { taskSpend } from "../kernel/tasks/task-spend.js";
import { TaskStore, TaskStoreError, taskIntentDigest, taskTitle, type SessionParent, type TaskNamespaceWorkspace, type TaskRecord } from "../kernel/tasks/task-store.js";
import { isUsageLimitError } from "../util/upstream-error.js";

type Counts = { converted: number; existing: number; unattributed: number; unreadable: number; failed: number };

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u;
const INTENT_BYTES = 64 * 1_024;
const PARENTS_AT_ONCE = 16;
const HANDOFF = /^(?:Task: )?\[Tron (?:workspace )?handoff\][\s\S]*?\[\/Tron (?:workspace )?handoff\]\s*/u;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export async function migrateSubagentRunTasks(tronHome: string): Promise<{ backup: string; files: number; restore: string; counts: Counts } | undefined> {
  const backup = tronHomePath(tronHome, "state/migrations", "subagent-run-tasks");
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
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
  await appendFile(created, "", { mode: 0o600 });
  const restore = `xargs -0 rm -f < ${quote(created)} && rm ${quote(manifest)}`;
  const counts: Counts = { converted: 0, existing: 0, unattributed: 0, unreadable: 0, failed: 0 };
  const workspace = namespaceWorkspace(tronHome);
  try {
    const parents = await parentDirectories(join(resolveAgentDir(tronHome), "sessions"));
    let next = 0;
    const workers = await Promise.allSettled(Array.from({ length: PARENTS_AT_ONCE }, async () => {
      while (next < parents.length) await migrateParent(tronHome, workspace, parents[next++]!, counts, created);
    }));
    const failure = workers.find(worker => worker.status === "rejected");
    if (failure) throw failure.reason;
    await durableAtomicWriteJson(manifest, { version: 1, counts, restore });
  } catch (error) {
    const paths = (await readFile(created, "utf8")).split("\0").filter(Boolean);
    await Promise.all([...paths, manifest].map(path => rm(path, { force: true })));
    throw error;
  }
  return { backup, files: counts.converted, restore, counts };
}

function namespaceWorkspace(tronHome: string): TaskNamespaceWorkspace {
  const marker = (feature: string) => tronHomePath(tronHome, "state/workspace-state", `${feature}-initialized.json`);
  return {
    describe: async () => ({ available: true }),
    featureInitialized: async feature => (await readSecureJson<unknown>(marker(feature), 128)).present,
    markFeatureInitialized: async feature => { await durableAtomicWriteJson(marker(feature), { version: 1 }); },
  };
}

async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; });
}

async function directories(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  });
  return entries.filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));
}

async function parentDirectories(sessions: string): Promise<string[]> {
  return (await Promise.all((await directories(sessions)).map(directories))).flat();
}

async function migrateParent(tronHome: string, workspace: TaskNamespaceWorkspace, directory: string, counts: Counts, created: string): Promise<void> {
  const runs: string[] = [];
  for (const producer of await directories(directory)) {
    for (const run of await directories(producer)) {
      if (SUBAGENT_RUN_DIRECTORY.test(run.slice(producer.length + 1)) && await present(join(run, "session.jsonl"))) runs.push(join(run, "session.jsonl"));
    }
  }
  if (runs.length === 0) return;
  const parent = await header(`${directory}.jsonl`);
  if (!parent) { counts.unattributed += runs.length; return; }
  const records: TaskRecord<SessionParent>[] = [];
  for (const run of runs) {
    const record = await childRecord(run, parent.id, parent.cwd).catch(() => undefined);
    if (record) records.push(record);
    else counts.unreadable += 1;
  }
  if (records.length === 0) return;
  const store = new TaskStore<SessionParent>(tronHome, workspace, `session:${parent.id}`);
  try { await store.initialize(); }
  catch (error) { if (error instanceof TaskStoreError) { counts.failed += records.length; return; } throw error; }
  for (const record of records) {
    if (await store.read(record.taskId)) { counts.existing += 1; continue; }
    await appendFile(created, `${tronHomePath(tronHome, "state/session-tasks", parent.id, "tasks", `${String(record.createdAt).padStart(13, "0")}-${record.taskId}.json`)}\0`);
    try {
      if (await store.importSettled(record)) counts.converted += 1;
      else counts.existing += 1;
    } catch (error) { if (!(error instanceof TaskStoreError && error.code === "invalid-record")) throw error; counts.unreadable += 1; }
  }
}

async function header(path: string): Promise<{ id: string; cwd: string } | undefined> {
  let first: string | undefined;
  const input = createReadStream(path, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) { first = line; break; }
  } catch (error) { if (missing(error)) return undefined; throw error; }
  finally { input.destroy(); }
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
  let last: { id: string; stopReason?: unknown; errorMessage?: unknown } | undefined;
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
    if (message.role !== "assistant" || typeof entry.id !== "string") continue;
    last = { id: entry.id, stopReason: message.stopReason, errorMessage: message.errorMessage };
    if (object(message.usage)) assistants.push({ type: "message", id: entry.id, message: { role: "assistant", provider: message.provider, model: message.model, usage: message.usage } } as unknown as FileEntry);
  }
  const createdAt = Date.parse(String(session?.timestamp));
  if (!session || !intent || !Number.isSafeInteger(createdAt) || createdAt < 0) return undefined;
  const stop = last?.stopReason;
  const [outcome, reason] = stop === "stop" ? ["final", "last-message"] as const : stop === "length" ? ["limited", "length"] as const
    : stop === "aborted" ? ["interrupted", "task-stop"] as const : ["unknown", "no-report"] as const;
  const failureCause = stop === "error" ? isUsageLimitError(typeof last?.errorMessage === "string" ? last.errorMessage : undefined)
    ? "provider-usage-limit" as const : "provider-error" as const : undefined;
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
