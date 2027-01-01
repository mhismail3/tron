import { expect, it } from "vitest";
import type { AgentMessage } from "../pi/agent-core.js";
import { INTERRUPTED_CALL_RESULT, markStoppedCall, projectInterruptedCalls, STOPPED_CALL_RESULT } from "./interrupted-calls-module.js";

const assistant = (ids: string[], stopReason = "toolUse", timestamp = 1) => ({ role: "assistant", stopReason, timestamp,
  content: ids.map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })) }) as unknown as AgentMessage;
const result = (id: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }], isError, timestamp: 2 }) as unknown as AgentMessage;
const user = { role: "user", content: "next", timestamp: 3 } as unknown as AgentMessage;
const custom = { role: "custom", customType: "trigger", content: "wake", display: false, timestamp: 3 } as unknown as AgentMessage;
const unknown = (id: string, timestamp = 1) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: INTERRUPTED_CALL_RESULT }], isError: false, timestamp });

it("projects only calls whose run stopped before a saved result, in place and in call order", () => {
  expect(projectInterruptedCalls([user, assistant(["a"]), result("a", "done"), user]), "settled history is untouched").toBeUndefined();
  expect(projectInterruptedCalls([assistant(["a"]), result("a", "Command aborted", true), user]), "a saved Stop result is kept").toBeUndefined();
  for (const stop of ["aborted", "error", "length"]) expect(projectInterruptedCalls([assistant(["a"], stop), user]), `${stop} responses never executed`).toBeUndefined();
  expect(projectInterruptedCalls([assistant(["a"], "toolUse", 7), user]), "closed by the next user turn").toEqual([assistant(["a"], "toolUse", 7), unknown("a", 7), user]);
  expect(projectInterruptedCalls([assistant(["a"]), custom]), "closed by a custom message").toEqual([assistant(["a"]), unknown("a"), custom]);
  expect(projectInterruptedCalls([assistant(["a", "b"]), result("b", "ok"), user]), "a partly answered parallel pair")
    .toEqual([assistant(["a", "b"]), result("b", "ok"), unknown("a"), user]);
  expect(projectInterruptedCalls([assistant(["a"], "stop")]), "a trailing call of a stop response")
    .toEqual([assistant(["a"], "stop"), unknown("a")]);
});

it("marks only a call that ran and failed under a stop as possibly partly done", () => {
  const content = [{ type: "text" as const, text: "Command aborted" }];
  expect(markStoppedCall({ isError: true, content }, true), "stopped while running").toEqual({ content: [...content, { type: "text", text: STOPPED_CALL_RESULT }] });
  expect(markStoppedCall({ isError: true, content }, false), "an ordinary failure").toBeUndefined();
  expect(markStoppedCall({ isError: false, content }, true), "finished before the stop").toBeUndefined();
});
