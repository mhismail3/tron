import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { AsyncMutex } from "../util/async-mutex.js";
import { GatewayError } from "../errors.js";
import { decodeHomeDesignation, type HomeDesignation, type JsonValue } from "../protocol/types.js";

export const MAC_REPLACE_CAPABILITY = "mac-replace.v1";
const MAX_JOURNAL_BYTES = 512 * 1_024;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TERMINAL = new Set(["succeeded", "failed", "rolled-back", "rollback-failed"]);
const execFileAsync = promisify(execFile);

interface MacReplaceWorker { taskId: string; sessionId: string; title: string; stoppedAt?: string }
type MacReplaceWorkerState = "resumable" | "resumed" | "stopping" | "unavailable";

interface MacReplaceDependencies {
  tronHome: string;
  channel: "stable" | "dev";
  sourceRoot: () => Promise<string | undefined>;
  notify?: (input: { sourceId: string; message: string }) => Promise<string>;
  latestWorkerTask?: (sessionId: string) => Promise<{ taskId: string; lifecycle: string; operationId: string | null } | undefined>;
  resumeTask?: (input: { taskId: string; operationId: string; text: string }) => Promise<JsonValue>;
  replaceRefused?: (operationId: string, attempt: number, owner: HomeDesignation, current: () => Promise<boolean>) => Promise<void>;
  observationFailed?: () => void;
  versionChanged?: (change: { from: string; to: string; migrations: string[]; rolledBack: boolean }) => Promise<void>;
  environment?: NodeJS.ProcessEnv;
}

const RESUME_TEXT = "The Mac app was replaced while this task ran, so it was stopped and preserved. Continue the task in place from where you left off.";

export class MacReplaceService {
  private readonly announced = new Set<string>();
  private readonly observation = new AsyncMutex();
  private watching: { id: string; watcher: FSWatcher } | undefined;
  private disposed = false;
  private offered: string | undefined;

  constructor(private readonly dependencies: MacReplaceDependencies) {}

  private get store(): string { return join(dirname(this.dependencies.tronHome), ".tron-maintenance", "replace"); }

  private get environment(): NodeJS.ProcessEnv { return this.dependencies.environment ?? process.env; }

  get available(): boolean { return this.dependencies.channel === "stable" && this.environment.TRON_DISTRIBUTION !== "public"; }

  get startable(): boolean {
    return this.available && this.environment.TRON_GATEWAY_SUPERVISED === "1"
      && this.dependencies.tronHome === join(homedir(), ".tron");
  }

  private async currentId(): Promise<string | null> {
    const pointer = await readBoundedJson(join(this.store, "current.json"), 4_096);
    if (pointer === undefined) return null;
    const id = (pointer as Record<string, unknown>).id;
    if (typeof id !== "string" || !OPERATION_ID.test(id)) throw new GatewayError("conflict", "Mac replacement pointer is malformed");
    return id;
  }

  async journal(): Promise<Record<string, JsonValue> | null> {
    const id = await this.currentId();
    if (!id) return null;
    const journal = await readBoundedJson(join(this.store, id, "journal.json"), MAX_JOURNAL_BYTES);
    if (!journal || typeof journal !== "object" || Array.isArray(journal)) throw new GatewayError("conflict", "Mac replacement journal is missing");
    const raw = journal as Record<string, JsonValue>;
    if (raw.schema !== 1 || raw.kind !== "tron-mac-replace" || raw.id !== id || !Array.isArray(raw.steps)) {
      throw new GatewayError("conflict", "Mac replacement journal is malformed");
    }
    return raw;
  }

  private workers(journal: Record<string, JsonValue>): MacReplaceWorker[] {
    const workers = Array.isArray(journal.workers) ? journal.workers : [];
    return workers.flatMap((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const worker = value as Record<string, unknown>;
      return typeof worker.taskId === "string" && typeof worker.sessionId === "string"
        ? [{ taskId: worker.taskId, sessionId: worker.sessionId, title: typeof worker.title === "string" ? worker.title.slice(0, 200) : worker.taskId,
          ...(typeof worker.stoppedAt === "string" ? { stoppedAt: worker.stoppedAt } : {}) }] : [];
    });
  }

  private async workerState(worker: MacReplaceWorker): Promise<MacReplaceWorkerState> {
    if (!this.dependencies.latestWorkerTask) return "unavailable";
    const latest = await this.dependencies.latestWorkerTask(worker.sessionId).catch(() => undefined);
    if (!latest) return "unavailable";
    if (latest.taskId !== worker.taskId) return "resumed";
    return latest.lifecycle === "terminal" ? "resumable" : "stopping";
  }

  async status(): Promise<JsonValue> {
    const journal = await this.journal();
    const workers = journal ? await Promise.all(this.workers(journal).map(async (worker) => ({ ...worker, state: await this.workerState(worker) }))) : [];
    return { startable: this.startable, operation: journal, workers } as JsonValue;
  }

  private async script(args: string[], timeoutMs: number): Promise<Record<string, JsonValue>> {
    const sourceRoot = await this.dependencies.sourceRoot();
    if (!sourceRoot) throw new GatewayError("conflict", "Set a source repository in server details first");
    const directory = await mkdtemp(join(tmpdir(), "tron-replace-"));
    try {
      const archive = join(directory, "source.zip");
      const options = { timeout: timeoutMs, maxBuffer: 256 * 1_024, cwd: sourceRoot,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin", HOME: homedir() } };
      await execFileAsync("/usr/bin/git", ["fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main"], options);
      await execFileAsync("/usr/bin/git", ["archive", "--format=zip", "-o", archive, "refs/remotes/origin/main", "scripts", "tools/home-layout"], options);
      const { stdout } = await execFileAsync("/usr/bin/python3", ["-I", "-c",
        "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)+'/scripts'); runpy.run_module('tron_mac_replace',run_name='__main__')",
        archive, ...args], options);
      return JSON.parse(stdout) as Record<string, JsonValue>;
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? (error as Error).message ?? error).trim();
      throw new GatewayError("conflict", stderr.replace(/^STOP: /u, "").slice(0, 1_024) || "Mac replacement script failed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async plan(): Promise<JsonValue> {
    return { startable: this.startable, ...(await this.script(["--plan", "--json"], 60_000)) } as JsonValue;
  }

  async start(clientProtocol: number, expected: { revision: string; migrations: string[] }, origin: HomeDesignation | "manual"): Promise<JsonValue> {
    if (!this.startable) throw new GatewayError("unsupported", "Only the supervised Stable Gateway can replace the Mac app");
    const checkpoint = origin === "manual" ? undefined : origin;
    try {
      return await this.script(["--start", "--json", ...(checkpoint ? ["--home-checkpoint"] : []), "--client-protocol", String(clientProtocol),
        "--expect", JSON.stringify({ ...expected, checkpoint })], 120_000);
    } finally {
      if (checkpoint) await this.observeCheckpoint();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.watching?.watcher.close();
  }

  async observeCheckpoint(): Promise<void> {
    await this.observation.run(async () => {
      const journal = await this.journal();
      if (this.disposed) return;
      if (this.watching && (journal?.id !== this.watching.id || TERMINAL.has(String(journal.state)))) {
        this.watching.watcher.close();
        this.watching = undefined;
      }
      if (!journal?.checkpoint) return;
      if (TERMINAL.has(String(journal.state))) return this.offerRefusal(journal);
      if (this.watching) return;
      const id = String(journal.id);
      const watcher = watch(join(this.store, id), { persistent: false }, (_, name) => {
        if (!name || name === "journal.json") void this.observeCheckpoint();
      });
      watcher.on("error", () => {
        watcher.close();
        if (this.watching?.watcher === watcher) this.watching = undefined;
        this.dependencies.observationFailed?.();
      });
      this.watching = { id, watcher };
      void this.observeCheckpoint();
    }).catch(() => this.dependencies.observationFailed?.());
  }

  private async offerRefusal(journal: Record<string, JsonValue>): Promise<void> {
    const { id, attempt } = journal;
    if (journal.state !== "failed" || typeof attempt !== "number" || journal.busyAttempt !== attempt
      || (journal.source as Record<string, JsonValue> | undefined)?.homeCheckpoint !== true) return;
    const key = `${String(id)}:${attempt}`;
    if (this.offered === key || !journal.checkpoint || !this.dependencies.replaceRefused) return;
    const owner = decodeHomeDesignation(journal.checkpoint);
    const current = async () => {
      const latest = await this.journal();
      return latest !== null && latest.id === id && latest.state === "failed" && latest.attempt === attempt && latest.busyAttempt === attempt
        && await this.currentId() === id && !this.disposed;
    };
    if (!await current()) return;
    await this.dependencies.replaceRefused(String(id), attempt, owner, current);
    this.offered = key;
  }

  async complete(operationId: string, localCommandId?: string): Promise<JsonValue> {
    const journal = await this.journal();
    if (!journal || journal.id !== operationId) throw new GatewayError("not_found", "No such Mac replacement");
    if (!TERMINAL.has(String(journal.state))) throw new GatewayError("conflict", "The Mac replacement has not settled");
    const { attempt } = journal;
    const sourceId = `mac-replace:${operationId}:${String(attempt)}`;
    const busy = journal.state === "failed" && typeof attempt === "number" && journal.busyAttempt === attempt;
    if (busy && localCommandId !== sourceId) throw new GatewayError("conflict", "Wrong checkpoint attempt");
    const state = await this.dependencies.notify?.({ sourceId, message: resultMessage(journal) }).catch(error => {
      if (!busy) throw error;
      return "unavailable";
    }) ?? "unavailable";
    if (busy) await this.observation.run(() => this.offerRefusal(journal));
    else await this.announce(journal).catch(() => {});
    return { state };
  }

  private async announce(journal: Record<string, JsonValue>): Promise<void> {
    const source = journal.source as Record<string, JsonValue> | null;
    const from = typeof source?.fromRevision === "string" ? source.fromRevision.slice(0, 12) : "";
    const to = typeof source?.revision === "string" ? source.revision.slice(0, 12) : "";
    const key = `${String(journal.id)}:${String(journal.attempt)}`;
    if (!this.dependencies.versionChanged || !from || !to || from === to || this.announced.has(key)) return;
    if (journal.state !== "succeeded" && journal.state !== "rolled-back") return;
    const migrations = Array.isArray(journal.migrations) ? journal.migrations.filter((name): name is string => typeof name === "string") : [];
    await this.dependencies.versionChanged({ from, to, migrations, rolledBack: journal.state === "rolled-back" });
    this.announced.add(key);
  }

  async resumeWorker(operationId: string, taskId: string): Promise<JsonValue> {
    const journal = await this.journal();
    if (!journal || journal.id !== operationId) throw new GatewayError("not_found", "No such Mac replacement");
    if (!TERMINAL.has(String(journal.state))) throw new GatewayError("conflict", "Resume workers after the replacement settles");
    const worker = this.workers(journal).find((candidate) => candidate.taskId === taskId);
    if (!worker) throw new GatewayError("not_found", "This replacement did not stop that worker");
    if (!this.dependencies.latestWorkerTask || !this.dependencies.resumeTask) throw new GatewayError("unsupported", "Home is unavailable");
    const latest = await this.dependencies.latestWorkerTask(worker.sessionId);
    if (!latest || latest.taskId !== taskId) throw new GatewayError("conflict", "This worker was already resumed");
    if (latest.lifecycle !== "terminal" || !latest.operationId) throw new GatewayError("busy", "The worker is still stopping; try again in a moment", true);
    return this.dependencies.resumeTask({ taskId, operationId: latest.operationId, text: RESUME_TEXT });
  }
}

function resultMessage(journal: Record<string, JsonValue>): string {
  const result = journal.result as Record<string, JsonValue> | null;
  const error = journal.error as Record<string, JsonValue> | null;
  const workers = Array.isArray(journal.workers) ? journal.workers.length : 0;
  const resume = workers ? ` ${workers} stopped worker${workers === 1 ? "" : "s"} can be resumed in Settings.` : "";
  const iphone = journal.iphoneBuild as Record<string, JsonValue> | null | undefined;
  switch (journal.state) {
    case "succeeded":
      return `Mac app replaced: Gateway ${String(result?.revision ?? "").slice(0, 9)} on protocol ${String(result?.protocol ?? "?")}${result?.cdhash ? `, signature ${String(result.cdhash).slice(0, 12)} verified` : ""}.${iphone ? ` Install iPhone build ${String(iphone.id)} from ${String(iphone.page)} to reconnect.` : ""}${resume}`;
    case "rolled-back":
      return `Mac app replacement failed at ${String(error?.step ?? "?")} and was rolled back: ${String(error?.message ?? "").slice(0, 240)}${resume}`;
    case "rollback-failed":
      return `Mac app replacement failed and could not roll back. Check scripts/tron mac replace --status on the Mac.`;
    default:
      return `Mac app replacement failed at ${String(error?.step ?? "?")}: ${String(error?.message ?? "").slice(0, 280)}${resume}`;
  }
}

async function readBoundedJson(path: string, maximum: number): Promise<unknown | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > maximum) throw new GatewayError("conflict", "Mac replacement journal is malformed or oversized");
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof GatewayError) throw error;
    throw new GatewayError("conflict", "Mac replacement journal is unreadable");
  }
}
