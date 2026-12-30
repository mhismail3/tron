import type { ExtensionFactory } from "../pi/coding-agent.js";
import { pendingShell } from "./task-report.js";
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
    const warning = (ref: string) => `Interrupted shell ${ref} may have taken effect. Before repeating or reporting final, inspect independently with read or bash, then send checkin alone with reconcile: "${ref}" and explain the finding in done. This grants no permission. If uncertain, report progress instead.`;
    let guarded = false;
    pi.on("before_agent_start", async (event, ctx) => {
      if (input.childTools()) return;
      const pending = pendingShell(ctx.sessionManager.getBranch());
      const first = pending.keys().next().value;
      guarded = first !== undefined;
      const contract = await input.contract(contextPin(ctx.sessionManager.getEntries()));
      event.systemPromptOptions.sections.task = first ? `${contract}\n${warning(first)}` : contract;
    });
    pi.on("tool_result", (event, ctx) => {
      if (!input.childTools() && event.toolName === "bash" && !event.parentToolCallId && event.isError && ctx.signal?.aborted)
        return { details: { ...event.details as object, shellInterrupted: true } };
    });
    pi.on("tool_call", async (event, ctx) => {
      if (input.reportSealed()) return { block: true, reason: HOME_TASK_SEALED_REASON };
      if (input.childTools()?.includes(event.toolName) === false) return { block: true, reason: "Tool unavailable" };
      if (event.toolName === "checkin" && event.parentToolCallId && event.input.reconcile !== undefined)
        return { block: true, reason: "Reconcile through a top-level checkin." };
      if (guarded && (event.toolName === "bash" || event.toolName === "report" && event.input.outcome === "final")) {
        for (const [ref, command] of pendingShell(ctx.sessionManager.getBranch())) {
          if (event.toolName === "report" || event.input.command === command) return { block: true, reason: warning(ref) };
        }
      }
      if (event.toolName !== "schedule") return;
      input.refused("schedule");
      return { block: true, reason: HOME_TASK_PRODUCER_REFUSAL_REASON };
    });
  };
}
