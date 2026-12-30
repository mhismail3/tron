import type { AgentSession } from "../kernel/pi/coding-agent.js";
import type { ModelRef } from "../protocol/types.js";
import type { ModelRuntimePolicy, SessionContext } from "../kernel/host/module-host.js";
import { GatewayError } from "../errors.js";
import { splitModelRef } from "../kernel/settings/tool-contract.js";
import { ModelQueueExhausted, type ModelQueueOwner } from "./model-queue.js";
import { upstreamErrorInfo } from "../util/upstream-error.js";
import { createModelQueueExtension, MODEL_QUEUE_ENTRY, subagentModelsText, usageLimitReason } from "./model-queue-extension.js";

export async function admitHomeModel(queue: ModelQueueOwner | undefined, configured: ModelRef, session?: AgentSession) {
  if (!queue) return configured;
  const primary = `${configured.provider}/${configured.id}`;
  const first = await queue.availability("worker", undefined, [primary], true);
  const choice = first.models[0]!;
  if (choice.available) return configured;
  const alternatives = (await queue.queue("worker", "home")).filter(model => model !== primary);
  const { models, retryAt } = await queue.availability("worker", undefined, alternatives);
  const next = models.find(entry => entry.available);
  if (!next) throw new ModelQueueExhausted("home", [choice, ...models],
    first.retryAt === undefined ? retryAt : Math.min(first.retryAt, retryAt ?? Infinity));
  const prefix = usageLimitReason("");
  const reason = choice.reason?.startsWith(prefix)
    ? usageLimitReason(String(upstreamErrorInfo(choice.reason.slice(prefix.length), configured.provider).httpStatus ?? "quota")) : choice.reason;
  session?.sessionManager.appendCustomEntry(MODEL_QUEUE_ENTRY, { role: "home", skipped: primary, reason, next: next.model });
  return splitModelRef(next.model)!;
}

export function modelQueueSessionExtensions(queue: ModelQueueOwner | undefined, session: SessionContext): ReturnType<ModelRuntimePolicy["extensions"]> {
  if (!queue) return [];
  const selection = (role: string): readonly string[] | undefined => {
    const value = session.fixedSettings()[`model.queue[role=${role}]`]?.value;
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new GatewayError("conflict", "Invalid canonical task queue");
    return value;
  };
  const worker = session.workerTaskId() !== undefined;
  const home = session.profile().chapter;
  const source = queue.source(home ? () => queue.queue("worker", "home") : selection);
  if (worker || home) session.requestGuard((model, signal) => queue.spendBrake(model.provider, signal));
  if (worker) session.turnFacts(async () => {
    const fixed = session.fixedSettings();
    const model = fixed["model.ref[role=chat]"], thinking = fixed["model.thinking[role=chat]"];
    const ref = model?.value as { provider?: string; id?: string } | undefined;
    const subagents = selection("subagent") === undefined ? [] : await source.availability("subagent");
    return [
      ...(ref?.provider && ref.id ? [`Worker choice: ${ref.provider}/${ref.id}. Thinking: ${String(thinking?.value ?? "default")}. Source: model ${model?.reason ?? "unrecorded"}; thinking ${thinking?.reason ?? "unrecorded"}.`] : []),
      ...(subagents.length ? [`Subagent models: ${subagentModelsText(subagents)}.`] : []),
    ].join("\n") || undefined;
  });
  return [{ name: "tron-model-queue", factory: (pi) => {
    if (home) return createModelQueueExtension("worker", source, { home: true })(pi);
    if (worker) createModelQueueExtension("worker", source, { stopSignal: () => session.taskStopSignal() })(pi);
    createModelQueueExtension("subagent", source, { virtualModel: true })(pi);
  } }];
}
