import type { ModelRuntime } from "../../kernel/pi/coding-agent.js";
import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "../../kernel/pi/ai.js";
import { GatewayError } from "../../errors.js";
import { sampleHostMemory, type HostMemory } from "../../foundation/host-memory.js";
import { isVirtualModel } from "../../providers/virtual-model.js";
import { admitQueueModel, isUnguardedModel, ModelQueueExhausted, type ModelQueueOwner } from "../../providers/model-queue.js";
import { splitModelRef, type ConfirmChange, type modelQueueKey } from "../../kernel/settings/tool-contract.js";
import type { QueueModelState } from "../../providers/model-queue-extension.js";
import type { TrustService } from "../../kernel/resources/trust-service.js";
import type { SettingsModel } from "../../kernel/settings/settings-model.js";
import type { SessionSnapshot } from "../../protocol/types.js";
import type { HomeOwner } from "./home-owner.js";
import type { TaskDispatchRequest, TaskHandle, TaskPolicy, TaskWorkerChoice } from "../../kernel/tasks/task-operations.js";

export const HOME_TASK_THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const VALID_MODEL_LIMIT = 20;

export interface HomeTaskWorkerSummary { model: string; thinking: string; modelSource: string; thinkingSource: string; note?: string;
  queue?: readonly QueueModelState[] }
export interface HomeTaskHandle extends TaskHandle { outcomeRef?: string; worker?: HomeTaskWorkerSummary; subagentModels?: readonly QueueModelState[] }

async function admitTaskWorkerChoice(runtime: WorkerModelCatalog | undefined, choice: TaskWorkerChoice): Promise<TaskWorkerChoice> {
  if (choice.model === undefined) {
    if (choice.thinking !== undefined) {
      throw refusal("thinking-requires-model", "thinking needs a model: name the model the worker runs with, or omit thinking to keep the Gateway default");
    }
    return {};
  }
  if (!runtime) throw new GatewayError("unsupported", "Task worker models need the Gateway model runtime");
  const { provider, id } = choice.model;
  if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) {
    throw new GatewayError("invalid_request", "model needs a provider and an id", false, { reason: "invalid-model" });
  }
  const reference = `${provider}/${id}`;
  const model = runtime.getModel(provider, id);
  if (!model) {
    throw refusal("unregistered-model", `Model ${reference} is not registered. ${await validModelReferences(runtime)}`);
  }
  if (isVirtualModel(model)) {
    throw refusal("virtual-model", `Model ${reference} is virtual; a task worker needs a fixed physical model. ${await validModelReferences(runtime)}`);
  }
  if (!(await runtime.checkAuth(provider))) {
    throw refusal("unavailable-model", `Model ${reference} has no usable credentials. ${await validModelReferences(runtime)}`);
  }
  if (choice.thinking !== undefined) {
    const levels = getSupportedThinkingLevels(model);
    if (!levels.includes(choice.thinking)) {
      throw refusal("unsupported-thinking", `Model ${reference} does not support thinking level "${choice.thinking}". Supported levels: ${levels.join(", ")}.`, { thinkingLevels: levels });
    }
  }
  return { model: { provider, id }, ...(choice.thinking === undefined ? {} : { thinking: choice.thinking }) };
}

function refusal(reason: string, message: string, details: Record<string, unknown> = {}): GatewayError {
  return new GatewayError("invalid_request", message, false, { reason, ...details });
}

async function validModelReferences(runtime: Pick<ModelRuntime, "getAllAvailable">): Promise<string> {
  const references = (await runtime.getAllAvailable())
    .filter(model => !isVirtualModel(model))
    .slice(0, VALID_MODEL_LIMIT)
    .map(model => `${model.provider}/${model.id}`);
  return references.length ? `Valid models: ${references.join(", ")}.` : "No valid model is available.";
}

export interface HomeWorkerChoicePort {
  settings(): Pick<SettingsModel, "resolve"> | undefined;
  homeRuntime(sessionId: string): Promise<Pick<SessionSnapshot, "model" | "thinkingLevel">>;
  modelQueues(): Promise<{ worker: string[]; subagent: string[] }>;
  availability(role: "worker" | "subagent", signal: AbortSignal | undefined, queue: string[], admitUnguarded?: boolean): ReturnType<ModelQueueOwner["availability"]> | undefined;
  maintainerTurn(sessionId: string): boolean;
  runtime: WorkerModelCatalog | undefined;
}

export async function dispatchWithWorkerChoice(owner: Pick<HomeOwner, "dispatchTask">, ports: HomeWorkerChoicePort,
  sessionId: string, request: TaskDispatchRequest, signal?: AbortSignal, confirm?: ConfirmChange) {
  if ((request.model !== undefined || request.thinking !== undefined) && !request.reason?.trim()) {
    throw new GatewayError("invalid_request", "An explicit worker model or thinking choice needs a short reason");
  }
  const settings = ports.settings();
  const home = await ports.homeRuntime(sessionId);
  const resolution = settings ? await settings.resolve({ kind: "home" }, undefined, ["model.thinking[role=worker]"]) : undefined;
  const profileThinking = resolution?.keys.find(key => key.key === "model.thinking[role=worker]")?.value as
    string | { sameAs: "home" } | undefined;
  const modelQueues = await ports.modelQueues();
  const fixed = request.model ?? (modelQueues.worker.length ? undefined : home.model);
  const candidates = fixed ? [`${fixed.provider}/${fixed.id}`] : modelQueues.worker;
  const admitUnguarded = request.model !== undefined && ports.maintainerTurn(sessionId);
  const states = (await ports.availability("worker", signal, candidates, admitUnguarded))?.models;
  if (!states?.length) throw new GatewayError("unsupported", "Cannot check worker model availability");
  const first = states.find(entry => entry.available);
  if (!first) {
    if (fixed) await admitTaskWorkerChoice(ports.runtime, { model: fixed });
    throw new ModelQueueExhausted("worker", states);
  }
  const queued = fixed ? undefined : states;
  const subagentQueue = await ports.availability("subagent", signal, modelQueues.subagent);
  const candidateModel = fixed ?? splitModelRef(first.model)!;
  const candidateThinking = request.thinking ?? (typeof profileThinking === "string" ? profileThinking : home.thinkingLevel);
  const choice: TaskWorkerChoice = {
    model: candidateModel,
    ...(candidateThinking ? { thinking: candidateThinking as NonNullable<TaskWorkerChoice["thinking"]> } : {}),
  };
  let clampNote: string | undefined;
  const model = ports.runtime?.getModel(candidateModel.provider, candidateModel.id);
  if (choice.thinking && model && getSupportedThinkingLevels(model).length) {
    const requested = choice.thinking;
    choice.thinking = clampThinkingLevel(model, requested);
    if (choice.thinking !== requested) clampNote = `${requested} clamped to ${choice.thinking}`;
  }
  const skipped = (models: readonly QueueModelState[]) => models.filter(entry => !entry.available)
    .map(entry => `${entry.model} skipped: ${entry.reason ?? "unavailable"}`);
  const thinkingText = choice.thinking ?? "Gateway default";
  const explicitReason = request.model || request.thinking ? request.reason!.trim() : undefined;
  const unguarded = model && isUnguardedModel(model) ? "; runs its own tools outside Tron's guards, so read-only and tool limits are not enforced" : "";
  const modelSource = request.model ? `explicit: ${explicitReason}${unguarded}`
    : queued ? ["worker queue", ...skipped(queued.slice(0, queued.indexOf(first)))].join("; ") : "same as Home";
  const thinkingSource = request.thinking ? `explicit: ${explicitReason}`
    : typeof profileThinking === "string" ? "Home profile" : "same as Home";
  const choiceNotes = [clampNote].filter(Boolean).join("; ");
  const subagentModels = subagentQueue?.models.length ? subagentQueue.models : undefined;
  const { model: _model, thinking: _thinking, ...input } = request;
  const worker = { model: first.model, thinking: thinkingText, modelSource, thinkingSource, ...(choiceNotes ? { note: choiceNotes } : {}),
    ...(queued ? { queue: queued } : {}) };
  const launchQueues = request.model ? { ...modelQueues, worker: [first.model] } : modelQueues;
  const handle = await owner.dispatchTask(sessionId, { ...input, ...choice, modelQueues: launchQueues, intent: request.intent,
    provenance: {
      model: { via: request.model ? "home-explicit" : queued ? "home-profile" : "home-profile:sameAs:home", reason: modelSource },
      thinking: { via: request.thinking ? "home-explicit" : typeof profileThinking === "string" ? "home-profile" : "home-profile:sameAs:home", reason: [thinkingSource, clampNote].filter(Boolean).join("; ") },
    } }, signal, confirm);
  return { ...handle, worker, ...(subagentModels ? { subagentModels } : {}) };
}

type WorkerModelCatalog = Pick<ModelRuntime, "getModel" | "checkAuth" | "getAllAvailable">;

export interface HomeTaskPolicyInputs {
  modelQueueOf(role: Parameters<typeof modelQueueKey>[0], scope: "home"): Promise<string[]>;
  modelRuntime(): WorkerModelCatalog | undefined;
  modelQueue(): ModelQueueOwner | undefined;
  hostMemory?: (() => Promise<HostMemory>) | undefined;
}

export async function homeTaskModelQueues(read: HomeTaskPolicyInputs["modelQueueOf"]) {
  const [worker, subagent] = await Promise.all([read("worker", "home"), read("subagent", "home")]);
  return { worker, subagent };
}

export function homeTaskPolicy(inputs: HomeTaskPolicyInputs, trust: Pick<TrustService, "inspect">): TaskPolicy {
  return {
    canonicalTarget: async (target: string) => {
      const inspection = await trust.inspect(target);
      if (inspection.effectiveDecision !== true) throw new GatewayError("trust_required", "Home tasks require a trusted project");
      return inspection.cwd;
    },
    hostMemory: inputs.hostMemory ?? sampleHostMemory,
    modelQueues: () => homeTaskModelQueues(inputs.modelQueueOf),
    admitChoice: async (choice: TaskWorkerChoice) => admitTaskWorkerChoice(inputs.modelRuntime(), choice),
    admitModel: (model, signal) => admitQueueModel(inputs.modelQueue(), "worker", model, signal),
  };
}

