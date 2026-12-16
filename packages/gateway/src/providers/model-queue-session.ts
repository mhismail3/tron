import type { ModelRuntimePolicy, SessionContext } from "../kernel/host/module-host.js";
import { GatewayError } from "../errors.js";
import type { ModelQueueOwner } from "./model-queue.js";
import { createModelQueueExtension, subagentModelsText } from "./model-queue-extension.js";

export function modelQueueSessionExtensions(queue: ModelQueueOwner | undefined, session: SessionContext): ReturnType<ModelRuntimePolicy["extensions"]> {
  if (!queue) return [];
  const selection = (role: string): readonly string[] | undefined => {
    const value = session.fixedSettings()[`model.queue[role=${role}]`]?.value;
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new GatewayError("conflict", "Invalid canonical task queue");
    return value;
  };
  const source = queue.source(selection);
  const worker = session.workerTaskId() !== undefined;
  if (worker) session.requestGuard((model, signal) => queue.spendBrake(model.provider, signal));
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
    if (worker) createModelQueueExtension("worker", source, { stopSignal: () => session.taskStopSignal() })(pi);
    createModelQueueExtension("subagent", source, { virtualModel: true })(pi);
  } }];
}
