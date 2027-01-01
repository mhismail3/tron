import type { AgentMessage } from "../pi/agent-core.js";
import type { ModuleDescriptor } from "./module-host.js";

export const INTERRUPTED_CALL_RESULT = "No result was saved for this call because its run stopped first. It may or may not have taken effect: inspect its target before repeating it.";

export const STOPPED_CALL_RESULT = "Its run was being stopped when this call ended, so it may have taken effect: inspect its target before repeating it.";

type ResultPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export function markStoppedCall(event: { isError: boolean; content: ResultPart[] }, aborted: boolean): { content: ResultPart[] } | undefined {
  if (!event.isError || !aborted) return undefined;
  return { content: [...event.content, { type: "text", text: STOPPED_CALL_RESULT }] };
}

export function projectInterruptedCalls(messages: AgentMessage[]): AgentMessage[] | undefined {
  const projected: AgentMessage[] = [];
  let open: Array<{ id: string; name: string }> = [];
  let openedAt = 0;
  let answered = new Set<string>();
  let changed = false;
  const close = () => {
    for (const call of open) {
      if (answered.has(call.id)) continue;
      projected.push({ role: "toolResult", toolCallId: call.id, toolName: call.name,
        content: [{ type: "text", text: INTERRUPTED_CALL_RESULT }], isError: false, timestamp: openedAt });
      changed = true;
    }
    open = []; answered = new Set();
  };
  for (const message of messages) {
    if (message.role === "toolResult") answered.add(message.toolCallId);
    else {
      close();
      if (message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error" && message.stopReason !== "length") {
        open = message.content.flatMap(part => part.type === "toolCall" ? [{ id: part.id, name: part.name }] : []);
        openedAt = message.timestamp;
      }
    }
    projected.push(message);
  }
  close();
  return changed ? projected : undefined;
}

export const interruptedCallsModule: ModuleDescriptor = {
  name: "tron-interrupted-calls",
  purpose: "Shows a tool call whose run stopped before its result was saved as outcome unknown, and one that ended as its run was being stopped as possibly done, never as plainly failed",
  tools: [],
  commands: [],
  start: () => ({
    extension: () => (pi) => {
      pi.on("tool_result", (event, ctx) => markStoppedCall(event as { isError: boolean; content: ResultPart[] }, ctx.signal?.aborted === true));
      pi.on("context", (event) => {
        const messages = projectInterruptedCalls(event.messages);
        return messages ? { messages } : undefined;
      });
    },
  }),
};
