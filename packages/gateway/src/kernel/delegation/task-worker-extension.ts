import { canonical } from "../pi/adapters.js";
import type { ExtensionFactory } from "../pi/coding-agent.js";
import { actionWarning, fileTarget, fileVersion, NESTED_BASH, NESTED_FILE, pendingActions, shellTarget } from "./task-report.js";
import { contextPin } from "../resources/context-files.js";

export const HOME_TASK_PRODUCER_REFUSAL_REASON = "Home tasks can't schedule work; do the work directly or report back.";
export const HOME_TASK_SEALED_REASON = "The task report is sealed, so this task has ended; no further work runs.";
export type HomeTaskProducerRefusal = "schedule";
export function createHomeTaskWorkerExtension(input: {
  refused: (reason: HomeTaskProducerRefusal) => void;
  reportSealed: () => boolean;
  shellLaunch: (input: object) => "preflight" | "timeout" | undefined;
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
      const shell = event.toolName === "bash";
      const launch = input.shellLaunch(event.input);
      if (event.parentToolCallId) {
        const completed = nested.get(event.input);
        const exited = shell && Number.isInteger((event.structuredContent as { exit_code?: number } | undefined)?.exit_code);
        if (completed && (!event.isError || exited || launch === "preflight"))
          pi.appendEntry(shell ? NESTED_BASH : NESTED_FILE, { completed });
        return;
      }
      if (event.isError && (ctx.signal?.aborted || launch === "timeout")) {
        if (shell) return { details: { ...event.details as object, shellInterrupted: true } };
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
        const digest = event.toolName === "bash" && typeof event.input.command === "string" ? shellTarget(event.input.command) : undefined;
        const file = "path" in event.input ? fileTarget(ctx.cwd, event.input.path) : undefined;
        for (const action of pendingActions(ctx.sessionManager.getBranch(), ctx.cwd).values()) {
          if (event.toolName === "report") return { block: true, reason: actionWarning(action)
            + (action.kind === "file" ? ` Target: ${JSON.stringify(action.target)}` : "") };
          if (action.kind === "shell") {
            if (digest === action.target) return { block: true, reason: actionWarning(action) };
            continue;
          }
          if (action.kind !== "file" || !file || (file !== action.target && canonical(file) !== canonical(action.target))) continue;
          if (event.toolName !== "read") return { block: true, reason: actionWarning(action) };
          const version = await fileVersion(action.target);
          if (!version) return { block: true, reason: "Unsafe to read" };
          if (event.parentToolCallId || event.input.limit != null) break;
          const offset = event.input.offset ?? 1;
          if (offset === 1 || page?.ref === action.ref && !page.call && page.version === version && page.offset === offset)
            page = { ref: action.ref, version, offset: Number(offset), call: event.toolCallId };
          break;
        }
        const target = event.toolName === "write" || event.toolName === "edit" ? file : digest;
        if (event.parentToolCallId && target) {
          if (Buffer.byteLength(target) > 4096) return { block: true, reason: "File path too long" };
          const attempt = { target, parent: event.parentToolCallId };
          pi.appendEntry(digest ? NESTED_BASH : NESTED_FILE, attempt);
          const entry = ctx.sessionManager.getLeafEntry();
          if (entry?.type !== "custom" || entry.data !== attempt) return { block: true, reason: "Unverified attempt" };
          nested.set(event.input, entry.id);
        }
      }
      if (event.toolName !== "schedule") return;
      input.refused("schedule");
      return { block: true, reason: HOME_TASK_PRODUCER_REFUSAL_REASON };
    });
  };
}
