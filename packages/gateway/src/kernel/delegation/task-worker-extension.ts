import type { ExtensionFactory } from "../pi/coding-agent.js";
import { contextPin } from "../resources/context-files.js";

export const HOME_TASK_PRODUCER_REFUSAL_REASON = "Home tasks can't schedule work; do the work directly or report back.";
export const HOME_TASK_SEALED_REASON = "The task report is sealed, so this task has ended; no further work runs.";
export type HomeTaskProducerRefusal = "schedule";
export function createHomeTaskWorkerExtension(input: {
  refused: (reason: HomeTaskProducerRefusal) => void;
  reportSealed: () => boolean;
  contract: (sha?: string) => Promise<string>;
  childTools: () => readonly string[] | undefined;
}): ExtensionFactory {
  return pi => {
    pi.on("session_start", () => { if (!input.childTools()) pi.setActiveTools([...new Set([...pi.getActiveTools(), "checkin", "message", "report"])]); });
    pi.on("before_agent_start", async (event, ctx) => { if (!input.childTools()) event.systemPromptOptions.sections.task = await input.contract(contextPin(ctx.sessionManager.getEntries())); });
    pi.on("tool_call", async event => {
      if (input.reportSealed()) return { block: true, reason: HOME_TASK_SEALED_REASON };
      if (input.childTools()?.includes(event.toolName) === false) return { block: true, reason: "Tool unavailable" };
      if (event.toolName !== "schedule") return;
      input.refused("schedule");
      return { block: true, reason: HOME_TASK_PRODUCER_REFUSAL_REASON };
    });
  };
}
