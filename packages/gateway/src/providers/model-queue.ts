import { readFile } from "node:fs/promises";
import type { ModelRuntime } from "../kernel/pi/coding-agent.js";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "../kernel/pi/ai.js";
import { GatewayError } from "../errors.js";
import { splitModelRef } from "../kernel/settings/tool-contract.js";
import { providerUsageBilling, type ProviderUsageOwner } from "./provider-usage.js";
import { isVirtualModel } from "./virtual-model.js";
import { isUsageLimitError } from "../util/upstream-error.js";
import {
  SPEND_BRAKE, exhaustedText, isUsageLimitReason, usageLimitReason, usageLimitSkip,
  type ModelQueueRole, type ModelQueueSource, type QueueModelState,
} from "./model-queue-extension.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { durableAtomicWriteJson } from "../foundation/durable-json.js";
import { ModelUsageLedger, ModelUsageLedgerError, type ModelUsageCaller, type ModelUsageIdentity } from "./model-usage-ledger.js";

const MODEL_QUEUE_SKIP_PERCENT = 95;
const METERED_READING_MS = 5_000;
const SPEND_BYTES = 64 * 1024;
const UNGUARDED_APIS: ReadonlySet<string> = new Set(["antigravity-acp"]);
export const isUnguardedModel = (model: Pick<Model<Api>, "api">) => UNGUARDED_APIS.has(model.api);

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

interface QueueAvailability { role: ModelQueueRole; models: QueueModelState[]; retryAt?: number }

export type ModelQueueRecord =
  | { event: "model-queue.usage-failed"; code: ModelUsageLedgerError["code"] }
  | { event: "model-queue.skip"; role: ModelQueueRole; model: string; reason: string };

export interface ModelQueueOptions {
  tronHome: string;
  runtime: ModelRuntime;
  usage: Pick<ProviderUsageOwner, "read"> & Partial<Pick<ProviderUsageOwner, "observe">>;
  queue(role: ModelQueueRole, scope?: "home"): Promise<readonly string[]>;
  log?: (record: ModelQueueRecord) => void;
  now?: () => number;
  dailySpendCents?: () => Promise<Readonly<Record<string, number>>>;
}

export class ModelQueueExhausted extends GatewayError {
  readonly limited: boolean;

  constructor(readonly role: ModelQueueRole | "home", readonly models: QueueModelState[], readonly retryAt?: number) {
    super("conflict", exhaustedText(role, models), false, { role, models });
    this.limited = models.some(entry => !entry.available && isUsageLimitReason(entry.reason));
  }
}

export async function admitQueueModel(queue: ModelQueueOwner | undefined, role: ModelQueueRole, model: { provider: string; id: string } | undefined, signal?: AbortSignal): Promise<void> {
  if (!queue || !model) throw new GatewayError("unsupported", `Cannot check ${role} model availability`);
  const { models } = await queue.availability(role, signal, [`${model.provider}/${model.id}`]);
  if (!models[0]?.available) throw new ModelQueueExhausted(role, models);
}

export class ModelQueueOwner {
  private readonly records = new Map<string, NonNullable<ReturnType<typeof usageLimitSkip>>>();
  private capacity: ((models: QueueModelState[]) => void) | undefined;
  private readonly now: () => number;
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

  queue(role: ModelQueueRole, scope?: "home"): Promise<readonly string[]> { return this.options.queue(role, scope); }

  onHomeCapacity(blocked: readonly QueueModelState[], wake: () => void): () => void {
    const since = this.now();
    const eligible = (models: string[]) => {
      if (models.includes(blocked[0]!.model)) resume();
      else if (models.length) void this.queue("worker", "home").then(queue => {
        if (models.some(model => queue.includes(model))) resume();
      }, () => {});
    };
    const observed = (models: QueueModelState[]) => eligible(models.flatMap(({ available, model }) => {
      const previous = blocked.find(entry => entry.model === model);
      return available && !isUsageLimitReason(previous?.reason) ? [model] : [];
    }));
    const unsubscribe = this.options.usage.observe?.((runtime, snapshot) => {
      const sampled = Date.parse(snapshot.updatedAt ?? "");
      if (runtime !== this.options.runtime || !(sampled >= since) || !snapshot.windows.some(window => window.usedPercent !== null)) return;
      const usage = classifyUsage(snapshot, providerUsageBilling(snapshot.providerId), this.now());
      if (usage.skip || usage.reading) return;
      eligible(blocked.flatMap(({ model, reason }) => splitModelRef(model)?.provider === snapshot.providerId
        && isUsageLimitReason(reason) && (this.records.get(model)?.until ?? 0) <= sampled ? [model] : []));
    });
    const cancel = () => {
      unsubscribe?.();
      if (this.capacity === observed) this.capacity = undefined;
    };
    const resume = () => {
      if (this.capacity !== observed) return;
      cancel();
      wake();
    };
    this.capacity = observed;
    return cancel;
  }

  async availability(role: ModelQueueRole, signal?: AbortSignal, selected?: readonly string[], admitUnguarded = false): Promise<QueueAvailability> {
    const observed = this.capacity;
    const queue = selected ?? await this.options.queue(role);
    const usage = new Map<string, Promise<Skip | undefined>>();
    const at = this.now();
    const usageSkip = (provider: string) => {
      if (!usage.has(provider)) usage.set(provider, this.usageSkip(provider, at, signal));
      return usage.get(provider)!;
    };
    let retryAt: number | undefined;
    const models = await Promise.all(queue.map(async (model) => {
      const ref = splitModelRef(model);
      const registered = ref ? this.options.runtime.getModel(ref.provider, ref.id) : undefined;
      const skip = !ref || !registered ? { reason: "not registered" }
        : isVirtualModel(registered) ? { reason: "virtual model" }
          : !admitUnguarded && isUnguardedModel(registered) ? { reason: "runs its own tools outside Tron's guards" }
          : !await this.hasAuth(ref.provider) ? { reason: "no credentials" }
            : this.recordFor(model, at) ?? await usageSkip(ref.provider);
      if (skip?.until !== undefined && (retryAt === undefined || skip.until < retryAt)) retryAt = skip.until;
      return skip ? { model, available: false, reason: skip.reason } : { model, available: true };
    }));
    if (observed && observed === this.capacity && !signal?.aborted && !admitUnguarded) observed(models);
    return { role, models, ...(retryAt !== undefined ? { retryAt } : {}) };
  }

  async select(role: ModelQueueRole, signal?: AbortSignal): Promise<{ model: Model<Api>; availability: QueueAvailability }> {
    const availability = await this.availability(role, signal);
    const first = availability.models.find(entry => entry.available);
    if (!first) throw new ModelQueueExhausted(role, availability.models);
    const ref = splitModelRef(first.model)!;
    return { model: this.options.runtime.getModel(ref.provider, ref.id)!, availability };
  }

  async spendBrake(provider: string, signal?: AbortSignal): Promise<string | undefined> {
    if (providerUsageBilling(provider) === undefined) return undefined;
    const reason = (await this.usageSkip(provider, this.now(), signal))?.reason;
    return reason?.includes("metered: ") ? `${SPEND_BRAKE}${reason}` : undefined;
  }

  recordUsageLimit(role: ModelQueueRole, model: string, error: string): void {
    const skip = usageLimitSkip(error, this.now());
    if (!skip || (this.records.get(model)?.until ?? 0) >= skip.until) return;
    this.records.set(model, skip);
    this.options.log?.({ event: "model-queue.skip", role, model, reason: skip.reason });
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
      signal?.throwIfAborted();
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

  source(selection?: (role: ModelQueueRole) => readonly string[] | undefined | Promise<readonly string[]>): ModelQueueSource {
    return {
      availability: async role => (await this.availability(role, undefined, await selection?.(role))).models,
      record: (role, model, error) => this.recordUsageLimit(role, model, error),
    };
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

  restoreUsageLimit(message: AssistantMessage, recordedAt: number): void {
    const skip = usageLimitSkip(message.errorMessage ?? "", recordedAt);
    if (!skip?.known || skip.until <= this.now()) return;
    const model = `${message.provider}/${message.model}`;
    if ((this.records.get(model)?.until ?? 0) < skip.until) this.records.set(model, { ...skip, reason: usageLimitReason("usage limit") });
  }

  private recordFor(model: string, at: number): Skip | undefined {
    const record = this.records.get(model);
    if (!record) return;
    if (record.until > at) return record.known ? record : { reason: record.reason };
    this.records.delete(model);
  }

  private async usageSkip(provider: string, at: number, signal?: AbortSignal): Promise<Skip | undefined> {
    const billing = providerUsageBilling(provider);
    const read = async (fresh: boolean) => {
      try { return (await this.options.usage.read(this.options.runtime, provider, signal, fresh)).providers[0]; } catch { return undefined; }
    };
    let snapshot = await read(false);
    const sampled = Date.parse(snapshot?.updatedAt ?? "");
    if (snapshot?.windows.some(window => {
      const reset = Date.parse(window.resetsAt ?? "");
      return sampled < reset && reset <= at && (window.usedPercent ?? 0) >= 100;
    })) snapshot = await read(true);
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
