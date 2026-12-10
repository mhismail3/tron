import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelRuntime } from "../kernel/pi/coding-agent.js";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "../kernel/pi/ai.js";
import { GatewayError } from "../errors.js";
import { splitModelRef } from "../kernel/settings/tool-contract.js";
import { providerUsageBilling, type ProviderUsageOwner } from "./provider-usage.js";
import { isVirtualModel } from "./virtual-model.js";
import { isUsageLimitError } from "../util/upstream-error.js";
import {
  exhaustedText, isUsageLimitReason, usageLimitReason, usageLimitSkip,
  type ModelQueueRole, type ModelQueueSource, type QueueModelState,
} from "./model-queue-extension.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { durableAtomicWriteJson } from "../foundation/durable-json.js";
import { ModelUsageLedger, ModelUsageLedgerError, type ModelUsageCaller, type ModelUsageIdentity } from "./model-usage-ledger.js";

const MODEL_QUEUE_SKIP_PERCENT = 95;
const METERED_READING_MS = 5_000;
const PROJECTION_BYTES = 64 * 1024;
const SPEND_BYTES = 64 * 1024;

type Spend = { day: string; kind: "balance" | "extra"; last: number; spent: number };
type Skip = { reason: string; until?: number };
type ProviderUsageSnapshot = Awaited<ReturnType<ProviderUsageOwner["read"]>>["providers"][number];

function localDay(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function nextLocalMidnight(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

type Reading = { kind: Spend["kind"]; amount: number; currency: string | null; fresh: boolean };

function classifyUsage(snapshot: ProviderUsageSnapshot | undefined, billing: ReturnType<typeof providerUsageBilling>, at: number): { skip?: Skip; full?: Skip; reading?: Reading } {
  const fresh = snapshot?.status === "available" && !snapshot.stale;
  const billed = (id: string) => id.startsWith("extra-usage-") || id.startsWith("spend-");
  const quota = snapshot?.windows.filter(window => !billed(window.id) && window.usedPercent !== null) ?? [];
  let full: Skip | undefined;
  for (const window of quota) {
    const reset = window.resetsAt === null ? NaN : Date.parse(window.resetsAt);
    const known = reset > at;
    if (window.usedPercent! >= (known ? 100 : MODEL_QUEUE_SKIP_PERCENT)) {
      full = { reason: `${window.label} usage ${Math.round(window.usedPercent!)}%`, ...(known ? { until: reset } : {}) };
      break;
    }
  }
  const extra = snapshot?.windows.find(window => billed(window.id) && window.used !== null);
  const balance = snapshot?.balances[0];
  if (billing === undefined || (billing === "overage" && ((!extra && !balance) || (quota.length > 0 && !full)))) return fresh && full ? { skip: full } : {};
  if (!extra && !balance) return { skip: { reason: "metered: balance unavailable" } };
  return { ...(full ? { full } : {}), reading: extra ? { kind: "extra", amount: extra.used!, currency: extra.unit, fresh }
    : { kind: "balance", amount: balance!.amount, currency: balance!.currency, fresh } };
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

function validSpend(value: unknown): value is Spend {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(entry.day) && (entry.kind === "balance" || entry.kind === "extra")
    && Number.isSafeInteger(entry.last) && Number.isSafeInteger(entry.spent) && (entry.spent as number) >= 0;
}

export function modelSpendPath(tronHome: string): string { return tronHomePath(tronHome, "state/model-spend.json"); }

export function modelQueueProjectionPath(tronHome: string): string { return tronHomePath(tronHome, "state/model-queue.json"); }

function modelQueueSessionProjectionPath(base: string, sessionId: string): string {
  return join(dirname(base), "model-queue-sessions", `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}

async function writeProjectionFile(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}


interface QueueAvailability { role: ModelQueueRole; models: QueueModelState[] }

export type ModelQueueRecord =
  | { event: "model-queue.usage-failed"; code: ModelUsageLedgerError["code"] }
  | { event: "model-queue.skip"; role: ModelQueueRole; model: string; reason: string }
  | { event: "model-queue.projection"; role: "subagent"; scope: "global" | "task-launch"; sessionId?: string;
      status: "published"; models: readonly string[] }
  | { event: "model-queue.projection"; role: "subagent"; scope: "global" | "task-launch"; sessionId?: string;
      status: "failed"; reason: string };

export interface ModelQueueOptions {
  tronHome: string;
  runtime: ModelRuntime;
  usage: Pick<ProviderUsageOwner, "read">;
  queue(role: ModelQueueRole): Promise<readonly string[]>;
  projectionPath?: string;
  log?: (record: ModelQueueRecord) => void;
  now?: () => number;
  dailySpendCents?: () => Promise<Readonly<Record<string, number>>>;
}

export class ModelQueueExhausted extends GatewayError {
  readonly limited: boolean;

  constructor(readonly role: ModelQueueRole, readonly models: QueueModelState[]) {
    super("conflict", exhaustedText(role, models), false, { role, models });
    this.limited = models.some(entry => !entry.available && isUsageLimitReason(entry.reason));
  }
}

export class ModelQueueOwner {
  private readonly records = new Map<string, { reason: string; until: number }>();
  private readonly now: () => number;
  private publishing: Promise<void> = Promise.resolve();
  private readonly usageLedger: ModelUsageLedger;
  private spend: Promise<Record<string, Spend>> | undefined;
  private spending: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ModelQueueOptions) {
    this.now = options.now ?? Date.now;
    this.usageLedger = new ModelUsageLedger(options.tronHome, this.now);
  }

  async initialize(): Promise<void> {
    await this.withUsageLedger(() => this.usageLedger.initialize());
  }

  queue(role: ModelQueueRole): Promise<readonly string[]> { return this.options.queue(role); }

  async availability(role: ModelQueueRole, signal?: AbortSignal, selected?: readonly string[]): Promise<QueueAvailability> {
    const models = await this.states(role, signal, selected);
    return { role, models: models.map(({ until: _until, ...entry }) => entry) };
  }

  private async states(role: ModelQueueRole, signal?: AbortSignal, selected?: readonly string[]): Promise<Array<QueueModelState & { until?: number }>> {
    const queue = selected ?? await this.options.queue(role);
    const usage = new Map<string, Promise<{ reason: string; until?: number } | undefined>>();
    const at = this.now();
    const usageSkip = (provider: string) => {
      if (!usage.has(provider)) usage.set(provider, this.usageSkip(provider, at, signal));
      return usage.get(provider)!;
    };
    return Promise.all(queue.map(async (model) => {
      const ref = splitModelRef(model);
      const registered = ref ? this.options.runtime.getModel(ref.provider, ref.id) : undefined;
      const skip = !ref || !registered ? { reason: "not registered" }
        : isVirtualModel(registered) ? { reason: "virtual model" }
          : !await this.hasAuth(ref.provider) ? { reason: "no credentials" }
            : this.recordFor(model, at) ?? await usageSkip(ref.provider);
      return skip ? { model, available: false, ...skip } : { model, available: true };
    }));
  }

  async select(role: ModelQueueRole, signal?: AbortSignal): Promise<{ model: Model<Api>; availability: QueueAvailability }> {
    const availability = await this.availability(role, signal);
    const first = availability.models.find(entry => entry.available);
    if (!first) throw new ModelQueueExhausted(role, availability.models);
    const ref = splitModelRef(first.model)!;
    return { model: this.options.runtime.getModel(ref.provider, ref.id)!, availability };
  }

  recordUsageLimit(role: ModelQueueRole, model: string, error: string): void {
    const skip = usageLimitSkip(error, this.now());
    if (!skip || (this.records.get(model)?.until ?? 0) >= skip.until) return;
    this.records.set(model, skip);
    this.options.log?.({ event: "model-queue.skip", role, model, reason: skip.reason });
    void this.publishProjection().catch(() => {});
  }

  async complete(role: ModelQueueRole, request: (model: Model<Api>) => { context: Context; options?: SimpleStreamOptions },
    attribution: { caller: ModelUsageCaller; kind: ModelUsageIdentity["kind"] },
    signal?: AbortSignal, selected?: readonly string[]): Promise<{ message: AssistantMessage; model: Model<Api> }> {
    const availability = await this.availability(role, signal, selected);
    const states = availability.models.map(entry => ({ ...entry }));
    for (const entry of states) {
      if (!entry.available) {
        this.options.log?.({ event: "model-queue.skip", role, model: entry.model, reason: entry.reason ?? "unavailable" });
        continue;
      }
      const ref = splitModelRef(entry.model)!;
      const model = this.options.runtime.getModel(ref.provider, ref.id)!;
      const identity: ModelUsageIdentity = { provider: model.provider, model: model.id, role, kind: attribution.kind,
        caller: "sessionId" in attribution.caller ? { sessionId: attribution.caller.sessionId } : { taskId: attribution.caller.taskId } };
      const { context, options } = request(model);
      await this.withUsageLedger(() => this.usageLedger.check(identity));
      let message: AssistantMessage;
      try {
        message = await this.options.runtime.completeSimple(model, context, { ...options, ...(signal ? { signal } : {}) });
      } catch (error) {
        await this.withUsageLedger(() => this.usageLedger.record(identity, "threw"), true);
        throw error;
      }
      await this.withUsageLedger(() => this.usageLedger.record(identity, message.stopReason, message.usage), true);
      if (message.stopReason === "error" && isUsageLimitError(message.errorMessage)) {
        this.recordUsageLimit(role, entry.model, message.errorMessage!);
        Object.assign(entry, { available: false, reason: usageLimitReason(message.errorMessage!) });
        continue;
      }
      return { message, model };
    }
    throw new ModelQueueExhausted(role, states);
  }

  source(selection?: (role: ModelQueueRole) => readonly string[] | undefined): ModelQueueSource {
    return {
      availability: async role => (await this.availability(role, undefined, selection?.(role))).models,
      record: (role, model, error) => this.recordUsageLimit(role, model, error),
    };
  }

  async publishProjection(task?: { sessionId: string; queue: readonly string[] }): Promise<void> {
    const base = this.options.projectionPath;
    if (!base) return;
    const path = task ? modelQueueSessionProjectionPath(base, task.sessionId) : base;
    const run = this.publishing.then(async () => {
      const models = await this.states("subagent", undefined, task?.queue);
      const unavailable: Record<string, { reason: string; until?: number }> = {};
      for (const entry of models) if (!entry.available) {
        unavailable[entry.model] = { reason: entry.reason ?? "unavailable", ...(entry.until === undefined ? {} : { until: entry.until }) };
      }
      const document = JSON.stringify({ version: 1, queues: { subagent: models.map(entry => entry.model) }, unavailable });
      if (Buffer.byteLength(document) > PROJECTION_BYTES) throw new GatewayError("conflict", "Model queue projection exceeds its byte limit");
      await writeProjectionFile(path, document);
      this.options.log?.({ event: "model-queue.projection", role: "subagent", scope: task ? "task-launch" : "global",
        ...(task ? { sessionId: task.sessionId } : {}), status: "published", models: models.map(entry => entry.model) });
    });
    this.publishing = run.catch(() => {});
    try { await run; }
    catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unknown";
      this.options.log?.({ event: "model-queue.projection", role: "subagent", scope: task ? "task-launch" : "global",
        ...(task ? { sessionId: task.sessionId } : {}), status: "failed", reason: code });
      throw error;
    }
  }

  async taskChildExtension(sessionId: string, implementation: string): Promise<string> {
    const base = this.options.projectionPath;
    if (!base) throw new GatewayError("unsupported", "Task child queues require a projection directory");
    const projection = modelQueueSessionProjectionPath(base, sessionId);
    const module = `${projection}.ts`;
    const contents = `import { createModelQueueExtension, projectionSource } from ${JSON.stringify(pathToFileURL(implementation).href)};\nexport default createModelQueueExtension("subagent", projectionSource(${JSON.stringify(projection)}), { virtualModel: true });\n`;
    const publishing = this.publishing.then(() => writeProjectionFile(module, contents));
    this.publishing = publishing.catch(() => {});
    await publishing;
    return module;
  }

  async releaseTaskProjection(sessionId: string): Promise<void> {
    const base = this.options.projectionPath;
    if (!base) return;
    const path = modelQueueSessionProjectionPath(base, sessionId);
    const release = this.publishing.then(async () => {
      await Promise.all([rm(path, { force: true }), rm(`${path}.ts`, { force: true })]);
    });
    this.publishing = release.catch(() => {});
    await release;
  }

  private async withUsageLedger(action: () => Promise<void>, completed = false): Promise<void> {
    try { await action(); }
    catch (error) {
      if (error instanceof ModelUsageLedgerError) {
        this.options.log?.({ event: "model-queue.usage-failed", code: error.code });
        if (completed) return;
      }
      throw error;
    }
  }

  private async hasAuth(provider: string): Promise<boolean> {
    if (this.options.runtime.hasConfiguredAuth(provider)) return true;
    try { return await this.options.runtime.checkAuth(provider) !== undefined; } catch { return false; }
  }

  private recordFor(model: string, at: number): { reason: string; until: number } | undefined {
    const record = this.records.get(model);
    if (record && record.until <= at) this.records.delete(model);
    return record && record.until > at ? record : undefined;
  }

  private async usageSkip(provider: string, at: number, signal?: AbortSignal): Promise<Skip | undefined> {
    const billing = providerUsageBilling(provider);
    const read = async (fresh: boolean) => {
      try { return (await this.options.usage.read(this.options.runtime, provider, signal, fresh)).providers[0]; } catch { return undefined; }
    };
    let snapshot = await read(false);
    let usage = classifyUsage(snapshot, billing, at);
    if (!usage.reading) return usage.skip;
    const limit = (await this.options.dailySpendCents?.().catch(() => undefined))?.[provider];
    if (limit && snapshot?.updatedAt && at - Date.parse(snapshot.updatedAt) >= METERED_READING_MS) {
      snapshot = await read(true);
      usage = classifyUsage(snapshot, billing, at);
      if (!usage.reading) return usage.skip;
    }
    const skip = await this.brake(provider, at, usage.reading, limit);
    const full = usage.full;
    if (!skip || !full) return skip;
    const until = Math.max(full.until ?? 0, skip.until ?? 0);
    return { reason: `${full.reason}; ${skip.reason}`, ...(until > 0 ? { until } : {}) };
  }

  private brake(provider: string, at: number, reading: Reading, limit: number | undefined): Promise<Skip | undefined> {
    const run = this.spending.then(async (): Promise<Skip | undefined> => {
      if (!reading.fresh) return { reason: "metered: balance unavailable" };
      if (reading.currency !== "USD") return { reason: `metered: ${reading.currency ?? "unknown"} balance` };
      let records: Record<string, Spend>;
      try { records = await this.spendRecords(); } catch { return { reason: "metered: spend record unreadable" }; }
      const cents = Math.round(reading.amount * 100);
      const day = localDay(at);
      const prior = records[provider];
      const since = prior?.kind === reading.kind ? Math.max(0, reading.kind === "balance" ? prior.last - cents : cents - prior.last) : 0;
      const record: Spend = { day, kind: reading.kind, last: cents, spent: (prior?.day === day && prior.kind === reading.kind ? prior.spent : 0) + since };
      if (JSON.stringify(prior) !== JSON.stringify(record)) {
        const next = { ...records, [provider]: record };
        try { await durableAtomicWriteJson(modelSpendPath(this.options.tronHome), { version: 1, providers: next }); }
        catch { this.spend = undefined; return { reason: "metered: spend record unwritable" }; }
        this.spend = Promise.resolve(next);
      }
      if (limit === undefined) return { reason: "metered: no daily limit approved" };
      return record.spent >= limit ? { reason: `metered: ${dollars(record.spent)} of ${dollars(limit)} today`, until: nextLocalMidnight(at) } : undefined;
    });
    this.spending = run.catch(() => {});
    return run;
  }

  private spendRecords(): Promise<Record<string, Spend>> {
    this.spend ??= (async () => {
      let text: string;
      try { text = await readFile(modelSpendPath(this.options.tronHome), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
      if (Buffer.byteLength(text) > SPEND_BYTES) throw new GatewayError("conflict", "Model spend record exceeds its byte limit");
      const document = JSON.parse(text) as { version?: unknown; providers?: Record<string, unknown> };
      if (document?.version !== 1 || !document.providers || typeof document.providers !== "object"
        || !Object.values(document.providers).every(validSpend)) throw new GatewayError("conflict", "Model spend record is invalid");
      return document.providers as Record<string, Spend>;
    })();
    const loading = this.spend;
    loading.catch(() => { if (this.spend === loading) this.spend = undefined; });
    return loading;
  }
}
