import { Type } from "../../kernel/pi/ai.js";
import type { ToolDefinition } from "../../kernel/pi/coding-agent.js";
import type { DecisionDelivery } from "./decision-delivery.js";

const DESCRIPTION = "Nonblocking; no authority. Use checkin for routine progress and report for results. "
  + "Messaging \"home\" wakes Home. Send what needs action before your report, e.g. an urgent correction, a ready dependency or a freed lane that unblocks work. Home can steer you. "
  + "One undelivered message to Home at a time. To coordinate with a running worker, use its taskId; it receives a steer. "
  + "For decisions use decision post: audience home for objective questions, maintainer for owner-only calls.";

export function messageTool(delivery: () => DecisionDelivery, taskId: string): ToolDefinition {
  return {
    name: "message", label: "Message", executionMode: "sequential", annotations: { openWorldHint: false }, description: DESCRIPTION,
    parameters: Type.Object({
      to: Type.String({ minLength: 1, maxLength: 160, description: "\"home\", or the taskId of another running task." }),
      text: Type.String({ minLength: 1, maxLength: 4096 }),
    }, { additionalProperties: false }),
    execute: async (_id, raw) => {
      const { to, text } = raw as { to: string; text: string };
      const reply = to === "home" ? `Queued for Home as message ${await delivery().messageHome(taskId, text)}; keep working.`
        : (await delivery().messageTask(taskId, to, text), `Delivered to task ${to}; keep working.`);
      return { content: [{ type: "text", text: reply }], details: to === "home" ? { to, recipient: "Home", delivery: "Queued" } : { to, recipient: "another task", task: to, delivery: "Delivered" } };
    },
  };
}
