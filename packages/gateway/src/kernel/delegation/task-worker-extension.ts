import { canonical } from "../pi/adapters.js";
import type { ExtensionFactory } from "../pi/coding-agent.js";
import { actionWarning, fileTarget, fileVersion, NESTED_FILE, pendingActions } from "./task-report.js";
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
    pi.on("before_agent_start", async (event, ctx) => {
      if (input.childTools()) return;
      const first = pendingActions(ctx.sessionManager.getBranch(), ctx.cwd).values().next().value;
      const contract = await input.contract(contextPin(ctx.sessionManager.getEntries()));
      event.systemPromptOptions.sections.task = first ? `${contract}\n${actionWarning(first)}` : contract;
    });
    let page: { ref: string; version: string; offset: number; call?: string } | undefined;
    const nested = new WeakMap<object, string>();
    pi.on("tool_result", (event, ctx) => {
      if (input.childTools()) return;
      if (event.parentToolCallId) {
        const completed = nested.get(event.input);
        if (completed && !event.isError) pi.appendEntry(NESTED_FILE, { completed });
        return;
      }
      if (event.isError && ctx.signal?.aborted) {
        if (event.toolName === "bash") return { details: { ...event.details as object, shellInterrupted: true } };
        if (event.toolName === "write" || event.toolName === "edit") return { details: { ...event.details as object, fileInterrupted: true } };
      }
      if (event.toolName !== "read" || page?.call !== event.toolCallId) return;
      const { ref, version, offset } = page;
      page = undefined;
      if (ctx.signal?.aborted || event.isError !== (version === "missing") || event.content.some(part => part.type !== "text")) return;
      const cut = (event.details as { truncation?: { outputLines: number } } | undefined)?.truncation;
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
          if (event.toolName === "report") return { block: true, reason: actionWarning(action)
            + (action.kind === "file" ? ` Target: ${JSON.stringify(action.target)}` : "") };
          if (action.kind === "shell") {
            if (event.toolName === "bash" && event.input.command === action.target) return { block: true, reason: actionWarning(action) };
            continue;
          }
          if (!file || (file !== action.target && canonical(file) !== canonical(action.target))) continue;
          if (event.toolName !== "read") return { block: true, reason: actionWarning(action) };
          const version = await fileVersion(action.target);
          if (!version) return { block: true, reason: "Cannot safely read this interrupted target. Report progress." };
          if (event.parentToolCallId || event.input.limit != null) break;
          const offset = event.input.offset ?? 1;
          if (offset === 1 || page?.ref === action.ref && !page.call && page.version === version && page.offset === offset)
            page = { ref: action.ref, version, offset: Number(offset), call: event.toolCallId };
          break;
        }
        if (event.parentToolCallId && file && (event.toolName === "write" || event.toolName === "edit")) {
          if (Buffer.byteLength(file) > 4096) return { block: true, reason: "File path too long" };
          const attempt = { target: file };
          pi.appendEntry(NESTED_FILE, attempt);
          const entry = ctx.sessionManager.getLeafEntry();
          if (entry?.type !== "custom" || entry.data !== attempt) return { block: true, reason: "Cannot verify file attempt" };
          nested.set(event.input, entry.id);
        }
      }
      if (event.toolName !== "schedule") return;
      input.refused("schedule");
      return { block: true, reason: HOME_TASK_PRODUCER_REFUSAL_REASON };
    });
  };
}
