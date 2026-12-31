import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ExtensionFactory } from "../pi/coding-agent.js";
import { actionWarning, fileTarget, fileVersion, pendingActions } from "./task-report.js";
import { contextPin } from "../resources/context-files.js";

async function canonicalTarget(path: string): Promise<string> {
  try { return await realpath(path); }
  catch { return join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path)); }
}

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
    pi.on("before_agent_start", async (event, ctx) => {
      if (input.childTools()) return;
      const first = pendingActions(ctx.sessionManager.getBranch(), ctx.cwd).values().next().value;
      const contract = await input.contract(contextPin(ctx.sessionManager.getEntries()));
      event.systemPromptOptions.sections.task = first ? `${contract}\n${actionWarning(first)}` : contract;
    });
    let page: { ref: string; version: string; offset: number; call?: string } | undefined;
    pi.on("tool_result", (event, ctx) => {
      if (input.childTools() || event.parentToolCallId) return;
      if (event.isError && ctx.signal?.aborted) {
        if (event.toolName === "bash") return { details: { ...event.details as object, shellInterrupted: true } };
        if (event.toolName === "write" || event.toolName === "edit") return { details: { ...event.details as object, fileInterrupted: true } };
      }
      if (event.toolName !== "read" || page?.call !== event.toolCallId) return;
      const { ref, version, offset } = page;
      page = undefined;
      const details = event.details as { truncation?: { outputLines: number }; imageUnsupportedByModel?: string } | undefined;
      if (ctx.signal?.aborted || event.isError !== (version === "missing") || details?.imageUnsupportedByModel
        || event.content.some(part => part.type !== "text")) return;
      const cut = details?.truncation;
      if (cut) {
        if (cut.outputLines > 0) page = { ref, version, offset: offset + cut.outputLines };
      } else return { details: { ...event.details as object, fileInspection: { ref, version } } };
    });
    pi.on("tool_call", async (event, ctx) => {
      if (input.reportSealed()) return { block: true, reason: HOME_TASK_SEALED_REASON };
      if (input.childTools()?.includes(event.toolName) === false) return { block: true, reason: "Tool unavailable" };
      if (!input.childTools() && (["read", "write", "edit", "bash"].includes(event.toolName)
        || event.toolName === "report" && event.input.outcome === "final")) {
        const file = "path" in event.input ? fileTarget(ctx.cwd, event.input.path) : undefined;
        for (const action of pendingActions(ctx.sessionManager.getBranch(), ctx.cwd).values()) {
          if (event.toolName === "report") return { block: true, reason: actionWarning(action) };
          if (action.kind === "shell") {
            if (event.toolName === "bash" && event.input.command === action.target) return { block: true, reason: actionWarning(action) };
            continue;
          }
          if (!file || (file !== action.target && await canonicalTarget(file) !== await canonicalTarget(action.target))) continue;
          if (event.toolName !== "read") return { block: true, reason: actionWarning(action) };
          if (event.parentToolCallId || event.input.limit != null) break;
          const offset = event.input.offset ?? 1;
          const version = await fileVersion(action.target);
          if (version && (offset === 1 || page?.ref === action.ref && !page.call && page.version === version && page.offset === offset))
            page = { ref: action.ref, version, offset: Number(offset), call: event.toolCallId };
          break;
        }
      }
      if (event.toolName !== "schedule") return;
      input.refused("schedule");
      return { block: true, reason: HOME_TASK_PRODUCER_REFUSAL_REASON };
    });
  };
}
