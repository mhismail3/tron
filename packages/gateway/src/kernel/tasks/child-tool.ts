import { StringEnum, Type } from "../pi/ai.js";
import type { ToolDefinition } from "../pi/coding-agent.js";
import type { ModuleDescriptor } from "../host/module-host.js";
import { GatewayError } from "../../errors.js";
import { splitModelRef } from "../settings/tool-contract.js";
import { childEnded, type ChildTasks } from "./child-tasks.js";
import type { SessionParent, TaskRecord } from "./task-store.js";

const DESCRIPTION = "review: send only intent (all evidence as literal text) for a blocking critique without session context, files, tools or resume. "
  + "start: run a child session for its last message. Even read-only can access outside files. "
  + "start/resume block unless wake:true (result arrives by message); wait with taskIds:\"all\" to collect parallel runs. "
  + "Up to 8 children at once, no grandchildren. Start inside this project. Children inherit permissions and stop with this session, which records their spend. "
  + "Control only your children. Resume with the answer to a child's question.";

const PARAMETERS = Type.Object({
  action: StringEnum(["review", "start", "wait", "status", "list", "steer", "stop", "resume"] as const),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "start: a new unique id. status, steer, stop, resume: the child's id; a resumed child continues as <taskId>.resume-<n>." })),
  taskIds: Type.Optional(Type.Union([Type.Literal("all"), Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { minItems: 1, maxItems: 8 })],
    { description: "wait: the children to wait for, or \"all\": every running child and every unread result." })),
  intent: Type.Optional(Type.String({ minLength: 1, maxLength: 65536, description: "review: the entire packet. start: the complete brief; the child sees nothing else from this conversation." })),
  tools: Type.Optional(StringEnum(["read-only", "inherit"] as const, { description: "start: read-only (read, grep, find, ls) or inherit (this session's tools, without child, checkin and report)." })),
  model: Type.Optional(Type.String({ minLength: 3, maxLength: 420, description: "start, review: provider/id. Omit for the first available Subagent model." })),
  folder: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "start: working folder inside this project; defaults to this session's folder." })),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 32768, description: "steer: the message. resume: the answer or next instruction." })),
  wake: Type.Optional(Type.Boolean({ description: "start, resume: return at once; the result arrives later as a message." })),
}, { additionalProperties: false });

type Request = { action: "review" | "start" | "wait" | "status" | "list" | "steer" | "stop" | "resume"; taskId?: string; taskIds?: "all" | string[]; intent?: string;
  tools?: "read-only" | "inherit"; model?: string; folder?: string; title?: string; text?: string; wake?: boolean };

function required<K extends keyof Request>(request: Request, key: K): NonNullable<Request[K]> {
  const value = request[key];
  if (value === undefined) throw new GatewayError("invalid_request", `${request.action} needs ${key}`);
  return value as NonNullable<Request[K]>;
}

type Result = { task: TaskRecord<SessionParent>; text: string; model: string | null };
const settled = ({ task, text, model }: Result) => `Child ${task.taskId} ended ${childEnded(task, model)}${text ? `\n\n${text}` : ""}`;
const ran = (result: Result) => ({ ...row(result.task), model: result.model, durationMs: result.task.updatedAt - result.task.createdAt });
const row = (task: TaskRecord<SessionParent>) => ({ taskId: task.taskId, lifecycle: task.lifecycle, outcome: task.terminalEvidence?.outcome ?? null,
  reason: task.terminalEvidence?.reason ?? null, sessionId: task.sessionId, unread: task.wake?.state === "pending" || task.wake?.state === "claimed" });

export function childTool(children: () => ChildTasks, parentSessionId: () => string): ToolDefinition {
  return {
    name: "child", label: "Child", annotations: { openWorldHint: false }, description: DESCRIPTION,
    promptSnippet: "Use child for packet reviews or finite child sessions.",
    parameters: PARAMETERS,
    execute: async (_id, raw, signal) => {
      const request = raw as Request;
      const parent = parentSessionId();
      const tasks = children();
      const live = async (taskId: string, lifecycle: "active" | "terminal") => {
        const record = await tasks.record(parent, taskId);
        if (record.lifecycle !== lifecycle || !record.operationId) {
          throw new GatewayError("conflict", lifecycle === "active" ? `Child ${taskId} is not running` : `Child ${taskId} has not ended`);
        }
        return { taskId, operationId: record.operationId };
      };
      const model = request.model === undefined ? undefined : splitModelRef(request.model);
      if (request.model !== undefined && !model) throw new GatewayError("invalid_request", "model is provider/id");
      let text: string;
      let details: Record<string, unknown>;
      switch (request.action) {
        case "review": {
          if (Object.keys(request).some(key => key !== "action" && key !== "intent" && key !== "model")) throw new GatewayError("invalid_request", "review takes intent, model");
          const result = await tasks.review(parent, required(request, "intent"), signal, model && `${model.provider}/${model.id}`);
          text = `On ${result.model}:\n\n${result.text}`;
          details = { model: result.model };
          break;
        }
        case "start": {
          const input = { taskId: required(request, "taskId"), intent: required(request, "intent"), tools: required(request, "tools"),
            ...(request.folder ? { folder: request.folder } : {}), ...(request.title ? { title: request.title } : {}), ...(model ? { model } : {}) };
          if (request.wake) {
            const started = await tasks.start(parent, { ...input, wake: true });
            text = `Started child ${started.taskId}; its result arrives as a message when it ends.`;
            details = { ...started };
          } else {
            const result = await tasks.start(parent, input, signal);
            text = settled(result);
            details = ran(result);
          }
          break;
        }
        case "resume": {
          const control = { ...await live(required(request, "taskId"), "terminal"), ...(request.text ? { text: request.text } : {}) };
          if (request.wake) {
            const started = await tasks.resume(parent, { ...control, wake: true });
            text = `Resumed as child ${started.taskId}; its result arrives as a message when it ends.`;
            details = { ...started };
          } else {
            const result = await tasks.resume(parent, control, signal);
            text = settled(result);
            details = ran(result);
          }
          break;
        }
        case "wait": {
          const results = await tasks.wait(parent, required(request, "taskIds"), signal);
          text = results.length ? results.map(settled).join("\n\n---\n\n") : "No running children and no unread results.";
          details = { tasks: results.map(ran) };
          break;
        }
        case "status": {
          const record = await tasks.record(parent, required(request, "taskId"));
          details = row(record);
          text = JSON.stringify(details);
          break;
        }
        case "list": {
          const records = await tasks.records(parent);
          details = { tasks: records.map(row) };
          text = records.length ? records.map(record => JSON.stringify(row(record))).join("\n") : "No children.";
          break;
        }
        case "steer": {
          const control = await live(required(request, "taskId"), "active");
          await tasks.steer(parent, { ...control, text: required(request, "text") });
          text = `Steering delivered to child ${control.taskId}.`;
          details = control;
          break;
        }
        case "stop": {
          const control = await live(required(request, "taskId"), "active");
          await tasks.stop(parent, control);
          text = `Child ${control.taskId} stopped.`;
          details = control;
          break;
        }
      }
      return { content: [{ type: "text", text }], details };
    },
  };
}

export function childTaskModule(children: () => ChildTasks): ModuleDescriptor {
  return {
    name: "tron-child",
    purpose: "Hands finite work to child sessions of this session and returns their last message.",
    tools: ["child"], commands: [],
    start: () => ({ extension: session => pi => { pi.registerTool(childTool(children, () => session.sessionId())); } }),
  };
}
