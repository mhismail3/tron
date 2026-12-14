import { GatewayError } from "../../errors.js";
import { getSupportedThinkingLevels, type Model } from "../../kernel/pi/ai.js";
import type { ModelRuntime } from "../../kernel/pi/coding-agent.js";
import { splitModelRef } from "../../kernel/settings/tool-contract.js";
import type { ModelRef } from "../../protocol/types.js";
import { openAIModelEligibility } from "../../providers/openai-model-eligibility.js";
import { providerUsageBilling, type ProviderUsageOwner } from "../../providers/provider-usage.js";
import { isVirtualModel } from "../../providers/virtual-model.js";

const validRef = (ref: string) => typeof ref === "string" && ref.length > 0 && ref.length <= 421
  && !ref.includes("*") && !ref.includes("://") && (!ref.includes("/") || splitModelRef(ref) !== undefined);
const tooLarge = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) > 32 * 1024;
const narrow = () => new GatewayError("invalid_request", "Worker catalog too large; request fewer exact provider/model refs");

function prices({ input, output, cacheRead, cacheWrite }: Model<string>["cost"]) {
  return { input, output, cacheRead, cacheWrite };
}

function modelRow(runtime: ModelRuntime, model: Model<string>, ref: string, queue: string[]) {
  const { provider, id, cost } = model;
  const tiers = cost.tiers?.map(tier => ({ inputTokensAbove: tier.inputTokensAbove, ...prices(tier) }));
  const priced = [cost, ...(cost.tiers ?? [])].some(row => Object.values(prices(row)).some(value => value > 0));
  return {
    ref, queueRank: queue.indexOf(ref) + 1 || null, virtual: isVirtualModel(model),
    accountEligible: provider === "openai" || provider === "openai-codex"
      ? openAIModelEligibility(runtime)?.isEligibleInRuntime(runtime, provider, id) ?? null : null,
    input: model.input, reasoning: model.reasoning, thinkingLevels: getSupportedThinkingLevels(model),
    contextTokens: model.contextWindow || null, maxOutputTokens: model.maxTokens || null,
    usdPerMillionTokens: priced ? { ...prices(cost), tiers: tiers ?? null } : null,
  };
}

async function providerRow(runtime: ModelRuntime, owner: Pick<ProviderUsageOwner, "read">, provider: string, signal?: AbortSignal) {
  const snapshot = (await owner.read(runtime, provider, signal).catch(() => undefined))?.providers[0];
  signal?.throwIfAborted();
  return {
    provider, configuredAuth: runtime.hasConfiguredAuth(provider), billingHint: providerUsageBilling(provider) ?? null,
    usage: snapshot ? {
      status: snapshot.status, source: snapshot.source, scope: snapshot.scope,
      updatedAt: snapshot.updatedAt, stale: snapshot.stale, retryAt: snapshot.retryAt,
      windows: snapshot.windows.map(({ id, used, limit, remaining, unit, usedPercent, resetsAt, windowSeconds }) => ({
        id: ["kimi-coding", "zai", "zai-coding-cn"].includes(provider) ? null : id,
        windowSeconds, used, limit, remaining, unit: unit && /^[A-Z]{3}$/u.test(unit) ? unit : null, usedPercent, resetsAt,
      })),
      balances: snapshot.balances.map(({ id, amount, currency }) => ({ id, amount, currency: /^[A-Z]{3}$/u.test(currency) ? currency : null })),
    } : null,
  };
}

export async function readWorkerProviders(runtime: ModelRuntime, usage: Pick<ProviderUsageOwner, "read">,
  refs: string[] | undefined, queue: string[], home: ModelRef | null, signal?: AbortSignal,
  dailySpendCents?: () => Promise<Record<string, number>>, custom?: () => Promise<{ providers: { id: string }[] }>) {
  const selected = refs === undefined ? (queue.length ? queue : home ? [`${home.provider}/${home.id}`] : []) : refs;
  const discover = Array.isArray(selected) && selected.length === 1 && selected[0] === "*";
  if (!Array.isArray(selected) || !selected.length || selected.length > 16 || new Set(selected).size !== selected.length
    || (!discover && !selected.every(validRef))) {
    throw new GatewayError("invalid_request", "Use 1–16 unique provider or provider/model refs, or * alone");
  }
  signal?.throwIfAborted();
  const catalog = { source: "runtime catalog + Home worker queue", updatedAt: new Date().toISOString(), stale: false };
  if (discover) {
    const ids = new Set(runtime.getRegisteredProviderIds());
    for (const { id } of runtime.getProviders()) if (runtime.hasConfiguredAuth(id)) ids.add(id);
    for (const { id } of (await custom?.())?.providers ?? []) ids.add(id);
    for (const ref of queue) ids.add(ref.split("/", 1)[0]!);
    const discovery = [...ids].filter(validRef).sort().map(provider => ({ provider, count: runtime.getModels(provider).length }));
    const result = { catalog, discovery };
    if (tooLarge(result)) throw narrow();
    return result;
  }
  const providers = new Set<string>();
  const expand = new Set<string>();
  const missing: string[] = [];
  const exact = new Map<string, Model<string>>();
  for (const ref of selected) {
    const parsed = splitModelRef(ref);
    const provider = parsed?.provider ?? ref;
    if (parsed) {
      const model = runtime.getModel(provider, parsed.id);
      if (!model) { missing.push(ref); continue; }
      exact.set(ref, model);
    } else if (runtime.getProvider(provider)) expand.add(provider);
    else { missing.push(ref); continue; }
    providers.add(provider);
  }
  const limits = await dailySpendCents?.().catch(() => undefined);
  const dailyCents = limits ? { source: "run.spend.dailyCents", updatedAt: catalog.updatedAt, stale: false,
    byProvider: Object.fromEntries([...providers].map(id => [id, Object.hasOwn(limits, id) ? limits[id] : null])) } : null;
  const rows = await Promise.all([...providers].map(provider => providerRow(runtime, usage, provider, signal)));
  const models = [...exact].map(([ref, model]) => modelRow(runtime, model, ref, queue));
  const result = { catalog, dailyCents, providers: rows, models, missing, more: [...expand].sort() };
  if (tooLarge(result)) throw narrow();
  for (const provider of [...result.more]) {
    let complete = true;
    const candidates = new Map(runtime.getModels(provider).map(model => [`${provider}/${model.id}`, model]));
    for (const ref of [...candidates.keys()].sort()) {
      if (exact.has(ref)) continue;
      if (!validRef(ref)) { complete = false; continue; }
      if (models.length === 64) return result;
      models.push(modelRow(runtime, candidates.get(ref)!, ref, queue));
      if (tooLarge(result)) { models.pop(); return result; }
    }
    if (complete) result.more.splice(result.more.indexOf(provider), 1);
  }
  return result;
}
