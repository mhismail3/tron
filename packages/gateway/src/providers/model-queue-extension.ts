import type { ExtensionFactory, SessionEntry } from "../kernel/pi/coding-agent.js";

export const MODEL_QUEUE_ENTRY = "tron.model-queue";

export function readWorkerQueueSelection(entries: readonly SessionEntry[], afterIndex: number): { provider: string; id: string } | undefined {
  for (let index = entries.length - 1; index > afterIndex; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== MODEL_QUEUE_ENTRY) continue;
    const data = entry.data as { role?: unknown; next?: unknown } | null;
    if (data?.role !== "worker") continue;
    const ref = data.next;
    const slash = typeof ref === "string" ? ref.indexOf("/") : -1;
    if (typeof ref !== "string" || ref.length > 421 || slash <= 0 || slash === ref.length - 1) throw new Error("Canonical worker queue selection is invalid");
    return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
  }
  return undefined;
}
export type ModelQueueRole = "worker" | "subagent" | "background";

import { isUsageLimitError, upstreamErrorInfo, upstreamLimit } from "../util/upstream-error.js";
import { isContextOverflow } from "../kernel/pi/ai.js";

const PROVIDER_ERROR_WAIT_MS = 60_000;
export const SPEND_BRAKE = "Spend brake stopped this request before sending: ";

export interface QueueModelState { model: string; available: boolean; reason?: string }

export interface ModelQueueSource {
  availability(role: ModelQueueRole): Promise<QueueModelState[]>;
  record(role: ModelQueueRole, model: string, error: string): void;
}

export function exhaustedText(role: ModelQueueRole | "home", models: readonly QueueModelState[]): string {
  if (models.length === 0) return `No ${role} models are configured (model.queue[role=${role}]).`;
  return `All ${role} models are unavailable: ${models.map(entry => `${entry.model} — ${entry.reason ?? "unavailable"}`).join("; ")}.`;
}

function brief(message: string): string {
  const text = message.replace(/\s+/gu, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

export function usageLimitReason(message: string): string {
  return `usage-limit error: ${brief(message)}`;
}

const UNKNOWN_LIMIT_END_MS = { quota: 15 * 60_000, "rate-limit": PROVIDER_ERROR_WAIT_MS } as const;

export function usageLimitSkip(error: string, now: number): { reason: string; until: number; known: boolean } | undefined {
  const limit = upstreamLimit(error, now);
  const until = limit && (limit.until ?? now + UNKNOWN_LIMIT_END_MS[limit.kind]);
  return until !== undefined && Number.isFinite(until) && until > now ? { reason: usageLimitReason(error), until, known: limit?.until !== undefined } : undefined;
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false);
    const done = (waited: boolean) => { clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(waited); };
    const stop = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

export function isUsageLimitReason(reason: string | undefined): boolean {
  return reason !== undefined && (reason.startsWith("usage-limit error: ") || / usage \d+%$/u.test(reason));
}

const SUBAGENT_QUEUE_MODEL = { provider: "tron", id: "subagent" } as const;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

interface QueueOptions {
  virtualModel?: boolean;
  home?: boolean;
  stopSignal?: () => AbortSignal | undefined;
}

export function subagentModelsText(models: readonly QueueModelState[]): string {
  return models.map(entry => entry.available ? `${entry.model} (available)` : `${entry.model} (skipped: ${entry.reason ?? "unavailable"})`).join(", ");
}

type Registry = { find(provider: string, id: string): unknown };

export function createModelQueueExtension(role: ModelQueueRole, source: ModelQueueSource, options: QueueOptions = {}): ExtensionFactory {
  return (pi) => {
    let registry: Registry | undefined;
    const find = (ref: string) => {
      const separator = ref.indexOf("/");
      return separator > 0 ? registry?.find(ref.slice(0, separator), ref.slice(separator + 1)) : undefined;
    };
    const isQueueModel = (model: { provider: string; id: string } | undefined) =>
      model?.provider === SUBAGENT_QUEUE_MODEL.provider && model.id === SUBAGENT_QUEUE_MODEL.id;
    pi.on("session_start", (_event, ctx) => { registry = ctx.modelRegistry; });

    if (options.virtualModel) {
      pi.registerVirtualModel({
        ...SUBAGENT_QUEUE_MODEL, name: "Subagent models", thinkingLevels: THINKING_LEVELS,
        route: async (request) => {
          if (request.failed && isUsageLimitError(request.failed.message.errorMessage)) {
            source.record(role, `${request.failed.model.provider}/${request.failed.model.id}`, request.failed.message.errorMessage!);
          }
          const models = await source.availability(role);
          const usable = models.filter(entry => entry.available);
          const previous = request.reason === "continuation" && request.previous ? `${request.previous.model.provider}/${request.previous.model.id}` : undefined;
          const chosen = usable.find(entry => entry.model === previous) ?? usable[0];
          const model = chosen ? find(chosen.model) : undefined;
          if (!model) throw new Error(exhaustedText(role, models));
          return { model: model as never, thinkingLevel: request.thinkingLevel };
        },
      });
    }

    const target = options.home ? "home" : role;
    const failures = new Map<string, string>();
    if (options.home) pi.on("agent_settled", () => { failures.clear(); });
    let waited = false;
    pi.on("agent_before_settle", async (event, ctx) => {
      if (event.outcome !== "error") return undefined;
      const branch = ctx.sessionManager.getBranch();
      const failed = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
      if (failed?.type !== "message" || failed.message.role !== "assistant" || failed.message.stopReason !== "error") return undefined;
      const error = failed.message.errorMessage ?? "";
      const braked = error.startsWith(SPEND_BRAKE);
      const limited = !braked && isUsageLimitError(error);
      if (!limited && !braked && (role !== "worker" || isContextOverflow(failed.message))) return undefined;
      const virtual = isQueueModel(ctx.model);
      if (role === "subagent" && !virtual) return undefined;
      const failedModel = `${failed.message.provider}/${failed.message.model}`;
      const reason = braked ? error.slice(SPEND_BRAKE.length) : limited ? usageLimitReason(error) : `provider error (${upstreamErrorInfo(error, failed.message.provider).category}): ${brief(error)}`;
      const retry = { type: "context_edit" as const, targetId: failed.id, replacement: null };
      if (!limited && !braked && !options.home && !waited) {
        waited = true;
        if (!await pause(PROVIDER_ERROR_WAIT_MS, options.stopSignal?.())) return undefined;
        return { entries: [{ type: "custom" as const, customType: MODEL_QUEUE_ENTRY, data: { role, waitedMs: PROVIDER_ERROR_WAIT_MS, reason, next: failedModel } }, retry], continue: true };
      }
      if (limited) source.record(role, failedModel, error);
      const models = await source.availability(role);
      if (!options.home) failures.clear();
      failures.set(failedModel, reason);
      const states = models.map(entry => failures.has(entry.model) ? { model: entry.model, available: false, reason: failures.get(entry.model)! } : entry);
      const start = options.home ? 0 : states.findIndex(entry => entry.model === failedModel) + 1;
      for (const next of virtual ? states : states.slice(start)) {
        if (!next.available) continue;
        if (!virtual && !await pi.setModel(find(next.model) as Parameters<typeof pi.setModel>[0]).catch(() => false)) {
          if (!options.home) break;
          next.available = false;
          next.reason = "model selection failed";
          failures.set(next.model, next.reason);
          continue;
        }
        return {
          entries: [
            { type: "custom" as const, customType: MODEL_QUEUE_ENTRY, data: { role: target, skipped: failedModel, reason, next: next.model } },
            retry,
          ],
          continue: true,
        };
      }
      const unavailable = states.some(entry => entry.model === failedModel) ? states : [...states, { model: failedModel, available: false, reason }];
      return { entries: [{ type: "custom_message" as const, customType: MODEL_QUEUE_ENTRY, display: true,
        content: exhaustedText(target, unavailable), details: { role: target, skipped: failedModel, reason, inbound: { kind: "models-exhausted", role: target,
          models: unavailable.map(entry => ({ model: entry.model, ...(entry.reason ? { reason: entry.reason } : {}) })) } } }] };
    });
  };
}
