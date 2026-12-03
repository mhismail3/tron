import { StringEnum } from "../kernel/pi/ai.js";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { Type } from "../kernel/pi/ai.js";
import type { SessionContext } from "../kernel/host/module-host.js";
import type { JsonValue } from "../protocol/types.js";
import { GatewayError } from "../errors.js";
import { MAXIMUM_AUTOMATION_NOTIFICATION_BYTES, MAXIMUM_AUTOMATION_PROMPT_BYTES } from "./automation-contract.js";

export interface ScheduleToolRequest {
  action: "list" | "show" | "create" | "update" | "enable" | "pause" | "delete" | "runNow" | "cancel" | "resolve";
  name?: string;
  prompt?: string;
  notificationMessage?: string;
  target?: "currentSession" | "newSessionInWorkspace" | "home";
  at?: string;
  expiresAt?: string;
  everyMinutes?: number;
  timezone?: string;
  localTime?: string;
  weekdays?: number[];
  activate?: boolean;
  automationId?: string;
  runId?: string;
  offset?: number;
  limit?: number;
  expectedRevision?: number;
  outcome?: "succeeded" | "failed" | "cancelled";
}

export interface ScheduleToolResult {
  message: string;
  details: JsonValue;
}

export interface ScheduleToolOperations {
  execute(sessionId: string, toolCallId: string, request: ScheduleToolRequest): Promise<ScheduleToolResult>;
}

const parameters = Type.Object({
  action: StringEnum(["list", "show", "create", "update", "enable", "pause", "delete", "runNow", "cancel", "resolve"] as const),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: MAXIMUM_AUTOMATION_PROMPT_BYTES })),
  notificationMessage: Type.Optional(Type.String({ minLength: 1, maxLength: MAXIMUM_AUTOMATION_NOTIFICATION_BYTES })),
  target: Type.Optional(StringEnum(["currentSession", "newSessionInWorkspace", "home"] as const)),
  at: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  expiresAt: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  everyMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 525_600 })),
  timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  localTime: Type.Optional(Type.String({ minLength: 5, maxLength: 5 })),
  weekdays: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7 })),
  activate: Type.Optional(Type.Boolean()),
  automationId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  runId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
  expectedRevision: Type.Optional(Type.Integer({ minimum: 1 })),
  outcome: Type.Optional(StringEnum(["succeeded", "failed", "cancelled"] as const)),
}, { additionalProperties: false });

export function createTronScheduleExtension(input: {
  session: Pick<SessionContext, "sessionId" | "profile" | "workerTaskId">;
  operations: ScheduleToolOperations;
}): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "schedule",
      annotations: { openWorldHint: false },
      label: "Schedule",
      description: "Create and manage durable Gateway-owned automations for this Tron session. Update, delete, runNow and resolve require automationId and expectedRevision; pause and enable take the current revision when expectedRevision is omitted. A required revision that is missing, or any stale revision, is refused with the current revision in the text and details.currentRevision. Update changes only supplied definition fields and preserves activation and expiry. Create accepts exactly one trigger: at, everyMinutes, or timezone + localTime + weekdays; optional expiresAt is an ISO expiry timestamp. Provide either prompt or notificationMessage, not both. Prompt automations may target the current session, create a new session in its workspace per run, or send an attributed message to Home. Home messages never grant maintainer authority and wake at most once per automation per 60 seconds. show with automationId and runId reads that run’s original prompt or notification text in UTF-8 byte pages: offset defaults to 0, limit to 4096 (maximum 4096), and nextOffset is null at the end.",
      promptSnippet: "Create and manage durable schedules and reminders for the current Tron session",
      promptGuidelines: [
        "Use schedule for authorized durable automations. Home may manage them directly; interactive sessions require user confirmation; delegated workers cannot mutate them.",
        "The schedule tool manages the current persisted Tron session, a new session in its current workspace per prompt run, or an attributed Home message; it cannot schedule shell commands, deployments, or Gateway lifecycle actions.",
      ],
      parameters,
      executionMode: "sequential",
      execute: async (toolCallId, request, _signal, _onUpdate, ctx) => {
        if (request.action !== "list" && request.action !== "show" && input.session.workerTaskId() !== undefined) {
          throw new Error("Delegated workers and their subagents cannot mutate automations");
        }
        if (request.action !== "list" && request.action !== "show" && input.session.profile().settingsActor !== "home") {
          if (!ctx.hasUI) throw new Error("Automation mutations require an interactive user confirmation");
          const confirmed = await ctx.ui.confirm(
            "Confirm automation change",
            request.action === "create" && request.activate !== true
              ? "Create this automation as a disabled draft?"
              : `Allow Tron to ${request.action} this durable automation?`,
          );
          if (!confirmed) {
            return { content: [{ type: "text", text: "Automation change cancelled by the user." }], details: { cancelled: true } };
          }
        }
        let result: ScheduleToolResult;
        try { result = await input.operations.execute(input.session.sessionId(), toolCallId, request); }
        catch (error) {
          if (!(error instanceof GatewayError) || error.details === undefined) throw error;
          return { content: [{ type: "text", text: error.message }], details: error.details as JsonValue, isError: true };
        }
        return {
          content: [{ type: "text", text: result.message }],
          details: result.details,
        };
      },
    });
  };
}
