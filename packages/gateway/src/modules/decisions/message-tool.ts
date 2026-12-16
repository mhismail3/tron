import { Type } from "../../kernel/pi/ai.js";
import type { ToolDefinition } from "../../kernel/pi/coding-agent.js";
import type { DecisionDelivery } from "./decision-delivery.js";

const DESCRIPTION = "Message Home or another running task without waiting; it never blocks you and carries no authority. "
  + "to \"home\": a progress note, a finding, or an objective question Home can settle (Home answers with a steer into your task if it needs to). "
  + "to a taskId: coordinate with another running task (a shared file, a finished dependency); it arrives as a steer in that worker's turn. "
  + "One undelivered message to Home at a time. Questions only the maintainer can answer are decisions (decision post), not messages.";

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
