import { randomUUID } from "node:crypto";
import type { AgentSession, ToolDefinition } from "../pi/coding-agent.js";
import { GatewayError } from "../../errors.js";

export async function controlSubagentRun(session: AgentSession, tool: ToolDefinition, input: Record<string, unknown>): Promise<void> {
  const toolCallId = `tron-control-${randomUUID()}`;
  const signal = new AbortController().signal;
  try {
    await tool.execute(toolCallId, input, signal, undefined, session.extensionRunner.createToolContext(toolCallId, signal));
  } catch (error) {
    throw new GatewayError("conflict", (error instanceof Error ? error.message : String(error)).slice(0, 512)
      || "The subagent controller rejected the request", true);
  }
}
