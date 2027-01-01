import type { ExtensionFactory } from "../../kernel/pi/coding-agent.js";
import { StringEnum, Type } from "../../kernel/pi/ai.js";
import { GatewayError } from "../../errors.js";
import type { TaskControlRow, TaskDispatchRequest } from "../../kernel/tasks/task-operations.js";
import type { HomeTaskHandle } from "./home-task-worker-choice.js";
import { homeProfileTurnState, type HomeProfileChangeAccess } from "./home-profile.js";
import { PROFILE_AREAS_SECTION } from "./home-profile-hierarchy.js";
import { homeProfileTool } from "./home-profile-tool.js";
import { markHomeMemoryCache, type HomeSystemPrompt } from "./home-request-policy.js";
import type { ProfileStore } from "./profile-store.js";
import { abortableRead } from "../../util/abortable-read.js";
import { HOME_TASK_THINKING_LEVELS } from "./home-task-worker-choice.js";
import type { ConfirmChange } from "../../kernel/settings/tool-contract.js";
import { nativeChangeConfirmer, type NativeChangeRequest } from "../../kernel/host/native-change.js";
import { HOME_TASK_ACTIONS, HOME_TASK_TOOL_ACTIONS, HOME_TASK_TOOL_DESCRIPTION, type HomeTaskToolAction } from "./home-task-actions.js";
import { OUTCOME_DISPOSITIONS } from "./home-outcome.js";
import { HOME_STOPPED_WHILE_RUNNING } from "./home-recent-window.js";

export type HomeTaskToolRequest = { resolve?: { id: string; evidence: string }[]; parent?: string; disposition?: typeof OUTCOME_DISPOSITIONS[number]; finish?: string; outcomeRef?: string; decisionId?: string; action: HomeTaskToolAction; refs?: string[]; taskId?: string; text?: string; title?: string; operationId?: string; offset?: number; limit?: number; from?: string; to?: string };

const parent = Type.String({ minLength: 1, maxLength: 36, description: "Delegate/resume: ready outcomeRef or standalone for a whole job." });

const HOME_TASK_TOOL_PARAMETERS = Type.Object({
  parent: Type.Optional(parent),
  action: StringEnum(HOME_TASK_TOOL_ACTIONS, { description: `${HOME_TASK_TOOL_ACTIONS.join(" | ")}.` }),
  resolve: Type.Optional(Type.Array(Type.Object({ id: Type.String({ minLength: 1, maxLength: 162 }), evidence: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
    { minItems: 1, maxItems: 8, description: "Proof per finding met or superseded." })),
  disposition: Type.Optional(StringEnum(OUTCOME_DISPOSITIONS, { description: "Work here, transfer to live taskId, wait on decisionId, explicitly hold, or confirm finish." })),
  finish: Type.Optional(Type.String({ minLength: 1, maxLength: 240, description: "Original goal, not step." })),
  outcomeRef: Type.Optional(Type.String({ format: "uuid", description: "Latest ref from frame or result." })),
  decisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Open Home decision's full ID." })),
  refs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 421 }), { minItems: 1, maxItems: 16, uniqueItems: true, description: "Provider or provider/model; * alone lists configured providers. Default: worker queue or Home model." })),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Task ID from delegate or list." })),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "New one-line worker title." })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 65536, description: "Outcome: next step, hold reason or proof (240 chars). Worker message on steer, after interrupt or on resume (32768 bytes)." })),
  operationId: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Reject if operation changed since list/status." })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Report/transcript UTF-8 bytes: 0 then nextOffset." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096, description: "report/transcript: page size in bytes. list/metrics: number of tasks or lineages." })),
  from: Type.Optional(Type.String({ format: "date-time", description: "metrics: inclusive UTC root-delegation cutoff; default 72 hours before to." })),
  to: Type.Optional(Type.String({ format: "date-time", description: "metrics: exclusive UTC cutoff; default now. At most 31 days after from; records are observed now, not historical versions." })),
});

export function admitHomeTaskToolRequest(value: unknown): HomeTaskToolRequest {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const action = input.action;
  if (typeof action !== "string" || !(HOME_TASK_TOOL_ACTIONS as readonly string[]).includes(action)) {
    throw new GatewayError("invalid_request", `task: "action" must be one of ${HOME_TASK_TOOL_ACTIONS.join(", ")}${action === undefined ? " and is missing" : `, not ${JSON.stringify(action)}`}. Call {"action":"list"} to see your tasks.`);
  }
  const fields: { required: readonly string[]; optional: readonly string[] } = HOME_TASK_ACTIONS[action as HomeTaskToolAction];
  const usage = `${action} takes ${["action", ...fields.required, ...fields.optional.map(field => `${field}?`)].join(", ")}`;
  if (action === "providers") {
    if (Object.keys(input).some(key => key !== "action" && !fields.optional.includes(key))) throw new GatewayError("invalid_request", usage);
    return input as HomeTaskToolRequest;
  }
  for (const key of Object.keys(input)) {
    if (key === "action" || input[key] === undefined || input[key] === null) continue;
    if (!fields.required.includes(key) && !fields.optional.includes(key)) {
      const known = Object.keys(HOME_TASK_TOOL_PARAMETERS.properties).includes(key);
      throw new GatewayError("invalid_request", `task ${action}: field "${key}" is ${known ? "not used by this action" : "unknown"}; ${usage}.`
        + (key === "generation" ? " The Gateway resolves the worker's operation and generation itself." : "")
        + (key === "message" || key === "instruction" ? " Put the message in \"text\"." : "")
        + (action === "rename" && (key === "name" || key === "text") ? " Put the new title in \"title\"." : ""));
    }
  }
  for (const key of fields.required) {
    if (input[key] === undefined || input[key] === null || input[key] === "") throw new GatewayError("invalid_request", `task ${action}: "${key}" is required; ${usage}.`);
  }
  if (action === "resume" && typeof input.text === "string" && Buffer.byteLength(input.text) > 32768) {
    throw new GatewayError("invalid_request", "task resume: \"text\" is limited to 32768 UTF-8 bytes.");
  }
  if (action === "status" && input.limit !== undefined && input.taskId !== undefined) {
    throw new GatewayError("invalid_request", "task status: \"limit\" applies only when taskId is omitted (listing).");
  }
  if ((action === "list" || action === "status") && input.limit !== undefined && (input.limit as number) > 50) {
    throw new GatewayError("invalid_request", `task ${action}: "limit" lists 1 to 50 tasks, not ${String(input.limit)}.`);
  }
  const request: HomeTaskToolRequest = { action: action as HomeTaskToolAction };
  for (const key of [...fields.required, ...fields.optional]) {
    if (input[key] !== undefined && input[key] !== null) (request as Record<string, unknown>)[key] = input[key];
  }
  return request;
}

export async function homeSystemPrompt(knowledge: () => ProfileStore | undefined, activation: "user" | "wake", rules: () => Promise<string>): Promise<HomeSystemPrompt> {
  const [profile, text] = await Promise.all([homeProfileTurnState(knowledge, activation), rules()]);
  return { rules: text, profile: PROFILE_AREAS_SECTION, profileNotes: profile.notes, turn: profile.text };
}

function taskListText(result: unknown): string {
  const list = result as { tasks: TaskControlRow[] };
  const tasks = list.tasks.map(row => ({
    ...row,
    checkins: row.checkins.map(checkin => {
      const { taskId, sessionId, operationId, ...rest } = checkin;
      return taskId && sessionId && operationId && taskId === row.taskId && sessionId === row.sessionId && operationId === row.operationId
        ? { ...rest, inheritsTaskSessionOperationIds: true } : checkin;
    }),
  }));
  return JSON.stringify({ ...list, tasks });
}

export function createTronHomeExtension(
  delegate: (request: TaskDispatchRequest & { parent: string }, signal?: AbortSignal, confirm?: ConfirmChange) => Promise<HomeTaskHandle>,
  task: (request: unknown, confirm?: ConfirmChange, signal?: AbortSignal) => Promise<unknown>,
  knowledge: () => ProfileStore | undefined,
  profileChanges: () => HomeProfileChangeAccess | undefined, requestChange: NativeChangeRequest): ExtensionFactory {
  return (pi) => {
    pi.registerTool(homeProfileTool(profileChanges, knowledge, requestChange));
    pi.registerTool({ name: "delegate", label: "Delegate", annotations: { openWorldHint: false }, description: "Dispatch finite work once in a trusted project. Model and thinking override worker defaults independently. Returns admission, not success.",
      parameters: Type.Object({ parent, taskId: Type.String({ minLength: 1, maxLength: 160 }), title: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Worker session name (80 characters max)." })),
        intent: Type.String({ minLength: 1, maxLength: 65536 }), target: Type.String({ minLength: 1, maxLength: 4096 }),
        model: Type.Optional(Type.Object({ provider: Type.String({ minLength: 1, maxLength: 120 }), id: Type.String({ minLength: 1, maxLength: 300 }) }, { additionalProperties: false })),
        thinking: Type.Optional(Type.Union(HOME_TASK_THINKING_LEVELS.map(level => Type.Literal(level)))),
        reason: Type.Optional(Type.String({ minLength: 1, maxLength: 240, description: "Required for explicit model or thinking: why this choice fits." })) }, { additionalProperties: false }),
      executionMode: "sequential", execute: async (_id, request, signal, _update, context) => {
        const confirm = nativeChangeConfirmer(context, requestChange, signal);
        const { taskId, sessionId, operationId, worker, subagentModels, outcomeRef } = await abortableRead(signal, () => delegate(request, signal, confirm));
        const queue = (models: readonly { model: string; available: boolean; reason?: string }[]) =>
          models.map(entry => entry.available ? `${entry.model} available` : `${entry.model} skipped (${entry.reason ?? "unavailable"})`).join("; ");
        const text = ["Task admitted; a report is required for its result.",
          ...(outcomeRef ? [`Transferred; new outcomeRef: ${outcomeRef}`] : []),
          ...(worker ? [`Worker: ${worker.model} (${worker.modelSource}), thinking ${worker.thinking}.`] : []),
          ...(worker?.queue ? [`Worker models: ${queue(worker.queue)}.`] : []),
          ...(subagentModels ? [`Subagent models: ${queue(subagentModels)}.`] : [])].join("\n");
        return { content: [{ type: "text", text }], details: { taskId, sessionId, operationId, ...(outcomeRef ? { outcomeRef } : {}), ...(worker ? { worker } : {}), ...(subagentModels ? { subagentModels } : {}) } };
      },
    });
    pi.registerTool({ name: "task", label: "Task", annotations: { openWorldHint: false }, description: HOME_TASK_TOOL_DESCRIPTION,
      parameters: HOME_TASK_TOOL_PARAMETERS, executionMode: "sequential", execute: async (_id, request, signal, _update, context) => {
        const result = await task(request, nativeChangeConfirmer(context, requestChange, signal), signal);
        const text = request.action === "list" ? taskListText(result) : JSON.stringify(result);
        return { content: [{ type: "text", text }], details: result };
      },
    });
    pi.on("tool_result", (event, ctx) => event.isError && ctx.signal?.aborted
      ? { details: { ...(event.details !== null && typeof event.details === "object" && !Array.isArray(event.details) ? event.details : {}), [HOME_STOPPED_WHILE_RUNNING]: true } } : undefined);
    pi.on("cache_warming_decision", () => ({ action: "stop" }));
    pi.on("before_provider_request", (event, ctx) =>
      ctx.model?.api === "anthropic-messages" ? markHomeMemoryCache(event.payload) : undefined);
  };
}
