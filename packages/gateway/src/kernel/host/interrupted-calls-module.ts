import type { AgentMessage } from "../pi/agent-core.js";
import type { ModuleDescriptor } from "./module-host.js";

export const INTERRUPTED_CALL_RESULT = "No result was saved for this call because its run stopped first. It may or may not have taken effect: inspect its target before repeating it.";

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
  purpose: "Shows a tool call whose run stopped before its result was saved as outcome unknown, never as failed",
  tools: [],
  commands: [],
  start: () => ({
    extension: () => (pi) => {
      pi.on("context", (event) => {
        const messages = projectInterruptedCalls(event.messages);
        return messages ? { messages } : undefined;
      });
    },
  }),
};
