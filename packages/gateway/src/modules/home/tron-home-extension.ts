import type { ExtensionFactory } from "../../kernel/pi/coding-agent.js";
import { StringEnum, Type } from "../../kernel/pi/ai.js";
import { GatewayError } from "../../errors.js";
import type { TaskDispatchRequest } from "../../kernel/tasks/task-operations.js";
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

type HomeTaskToolRequest = { action: HomeTaskToolAction; taskId?: string; text?: string; title?: string; operationId?: string; subagentSessionId?: string; offset?: number; limit?: number; from?: string; to?: string };

const taskIdField = (purpose: string) => Type.String({ minLength: 1, maxLength: 160, description: purpose });
const HOME_TASK_TOOL_PARAMETERS = Type.Object({
  action: StringEnum(HOME_TASK_TOOL_ACTIONS, { description: `${HOME_TASK_TOOL_ACTIONS.join(" | ")}.` }),
  taskId: Type.Optional(taskIdField("The task to act on, as delegate or list returned it. Required for report, transcript, steer, interrupt, stop, resume and rename; omit it with status to list.")),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "rename (required): the worker session's new title, at most 80 characters on one line." })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 65536, description: "steer: the message for the running worker (required). interrupt: an optional message the worker reads after its interrupted call. resume: an optional instruction for the continued worker, up to 32768 bytes." })),
  operationId: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Optional guard for steer, interrupt, stop and resume: the operationId you read from list or status. The call is refused if the worker's current operation differs. Omit it normally." })),
  subagentSessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "transcript: an owned subagent session ID listed by the worker transcript; omit for the worker itself." })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "report/transcript: the UTF-8 byte offset to start at; default 0. Use the previous page's nextOffset." })),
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
  for (const key of ["taskId", "text", "title", "operationId", "subagentSessionId", "offset", "limit", "from", "to"] as const) {
    if (input[key] !== undefined && input[key] !== null) (request as Record<string, unknown>)[key] = input[key];
  }
  return request;
}

export async function homeSystemPrompt(base: string, knowledge: () => ProfileStore | undefined, activation: "user" | "wake", rules: () => Promise<string>): Promise<HomeSystemPrompt> {
  const [profile, text] = await Promise.all([homeProfileTurnState(knowledge, activation), rules()]);
  return { instructions: `${base}\n\n${text}`, profile: PROFILE_AREAS_SECTION, profileNotes: profile.notes, turn: profile.text };
}

export function createTronHomeExtension(
  delegate: (request: TaskDispatchRequest, signal?: AbortSignal, confirm?: ConfirmChange) => Promise<HomeTaskHandle>,
  task: (request: unknown, confirm?: ConfirmChange) => Promise<unknown>,
  knowledge: () => ProfileStore | undefined,
  profileChanges: () => HomeProfileChangeAccess | undefined, requestChange: NativeChangeRequest): ExtensionFactory {
  return (pi) => {
    pi.registerTool(homeProfileTool(profileChanges, knowledge, requestChange));
    pi.registerTool({ name: "delegate", label: "Delegate", annotations: { openWorldHint: false }, description: "Dispatch finite work once in a trusted project. Optional model and thinking override the typed Home worker profile field by field and require a short reason. Returns admission identity, not success; results are stored separately.",
      parameters: Type.Object({ taskId: Type.String({ minLength: 1, maxLength: 160 }), title: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "A short name for the work, at most 80 characters. It becomes the worker session's name." })),
        intent: Type.String({ minLength: 1, maxLength: 65536 }), target: Type.String({ minLength: 1, maxLength: 4096 }),
        model: Type.Optional(Type.Object({ provider: Type.String({ minLength: 1, maxLength: 120 }), id: Type.String({ minLength: 1, maxLength: 300 }) }, { additionalProperties: false })),
        thinking: Type.Optional(Type.Union(HOME_TASK_THINKING_LEVELS.map(level => Type.Literal(level)))),
        reason: Type.Optional(Type.String({ minLength: 1, maxLength: 240, description: "Required when model or thinking is explicit: why this worker choice fits this task." })) }, { additionalProperties: false }),
      executionMode: "sequential", execute: async (_id, request, signal, _update, context) => {
        const confirm = nativeChangeConfirmer(context, requestChange, signal);
        const { taskId, sessionId, operationId, worker, subagentModels } = await abortableRead(signal, () => delegate(request, signal, confirm));
        const queue = (models: readonly { model: string; available: boolean; reason?: string }[]) =>
          models.map(entry => entry.available ? `${entry.model} available` : `${entry.model} skipped (${entry.reason ?? "unavailable"})`).join("; ");
        const text = ["Task admitted; a report is required for its result.",
          ...(worker ? [`Worker: ${worker.model} (${worker.modelSource}), thinking ${worker.thinking}.`] : []),
          ...(worker?.queue ? [`Worker models: ${queue(worker.queue)}.`] : []),
          ...(subagentModels ? [`Subagent models: ${queue(subagentModels)}.`] : [])].join("\n");
        return { content: [{ type: "text", text }], details: { taskId, sessionId, operationId, ...(worker ? { worker } : {}), ...(subagentModels ? { subagentModels } : {}) } };
      },
    });
    pi.registerTool({ name: "task", label: "Task", annotations: { openWorldHint: false }, description: HOME_TASK_TOOL_DESCRIPTION,
      parameters: HOME_TASK_TOOL_PARAMETERS, executionMode: "sequential", execute: async (_id, request, signal, _update, context) => {
        const result = await task(request, nativeChangeConfirmer(context, requestChange, signal));
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      },
    });
    pi.on("cache_warming_decision", () => ({ action: "stop" }));
    pi.on("before_provider_request", (event, ctx) =>
      ctx.model?.api === "anthropic-messages" ? markHomeMemoryCache(event.payload) : undefined);
  };
}
