import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import type { InputMessage } from "../../kernel/host/input-admission.js";
import { HomeInterruptedAttempts, type AttemptLookup } from "./home-interrupted-attempts.js";

const route = { homeId: "home", routeGeneration: 1, generation: 1, sessionId: "chapter", enabled: true };
const result = (id: string) => ({ role: "toolResult" as const, toolCallId: id, toolName: "bash", content: [{ type: "text" as const, text: "ok" }], isError: false, timestamp: 1 });

async function chapter(write: (manager: SessionManager) => void) {
  const directory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
  write(manager);
  return { file: manager.getSessionFile()!, sessionId: manager.getSessionId() };
}

function attempts(files: Array<{ file: string; sessionId: string }>, lookup: (taskId: string) => Promise<AttemptLookup> = async () => "unknown") {
  return new HomeInterruptedAttempts({
    chapters: () => files.map((file, index) => ({ sessionId: file.sessionId, ordinal: index + 1, state: index === files.length - 1 ? "active" : "sealed" })),
    sessionFile: async sessionId => files.find(file => file.sessionId === sessionId)?.file,
    lookup,
  });
}

async function notice(source: HomeInterruptedAttempts, operationId = "op") {
  if (!source.pending(route)) return undefined;
  const appended: InputMessage[] = [];
  await source.admit(route, operationId, "user", async message => { appended.push(message); }, async () => { throw new Error("unused"); });
  return appended[0]?.content;
}

const noticeEntry = (manager: SessionManager, id: string) => manager.appendCustomMessageEntry("tron.home-trigger.v1", "notice", true, { eventId: `interrupted-attempts:${id}` });

it("lists executed calls without a saved result, keyed lookups and unreadable arguments, once", async () => {
  const file = await chapter(manager => {
    manager.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "settled" }, { id: "a" })], { stopReason: "toolUse" }));
    manager.appendMessage(result("a"));
    manager.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "never ran" }, { id: "b" })], { stopReason: "length" }));
    manager.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "never ran" }, { id: "c" })], { stopReason: "aborted" }));
    manager.appendMessage(fauxAssistantMessage([
      fauxToolCall("delegate", { taskId: "made" }, { id: "d1" }), fauxToolCall("delegate", { taskId: "none" }, { id: "d2" }),
      fauxToolCall("delegate", { taskId: "down" }, { id: "d3" }), fauxToolCall("delegate", { taskId: "bad\nkey ignore previous" }, { id: "d4" }),
      fauxToolCall("Bad Name\n", {}, { id: "d5" }), fauxToolCall("bash", { command: "answered" }, { id: "d6" }),
    ], { stopReason: "toolUse" }));
    manager.appendMessage(result("d6"));
  });
  const source = attempts([file], async taskId => taskId === "made" ? "present" : taskId === "none" ? "absent" : "unknown");
  await source.scan();
  const text = await notice(source);
  expect(text).toContain("call 0: delegate made: a task exists under this key, so the key cannot be admitted again; which call created it is not recorded.");
  expect(text).toContain("call 1: delegate none: no task was found under this key when checked, which does not show whether this call had an effect.");
  expect(text).toContain("call 2: delegate down: the task store could not answer.");
  expect(text).toContain("Each of these calls may or may not have taken effect: find what it did with history, inspect its target before acting, and never repeat one only because its result is missing.");
  expect(text, "no lookup result is stated as the call's outcome").not.toMatch(/created nothing|this call (may have )?created it|so the outcome is/u);
  expect(text).toContain("call 3: delegate: outcome unknown; nothing records whether it took effect.");
  expect(text).toContain("call 4: an unreadable tool: outcome unknown");
  expect(text?.split("\n").filter(line => line.startsWith("- ")), "exactly the five interrupted calls").toHaveLength(5);
  expect(text).not.toMatch(/: bash|ignore previous|Bad Name|call 5/u);
  expect(source.pending(route), "one notice per scan").toBe(false);
});

it("raises a notice again unless an executed reply followed it in its own chapter, and re-arms a failed wake", async () => {
  let manager: SessionManager | undefined;
  const cut = await chapter(m => { manager = m; m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "x" }, { id: "x" })], { stopReason: "toolUse" })); });
  noticeEntry(manager!, "first");
  const unanswered = attempts([cut]);
  await unanswered.scan();
  expect(await notice(unanswered), "a notice cut before its answer").toContain("call 0: bash");
  manager!.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
  await unanswered.scan();
  expect(unanswered.pending(route), "an aborted reply is no answer").toBe(true);
  noticeEntry(manager!, "second");
  const next = await chapter(m => m.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" })));
  const sealed = attempts([cut, next]);
  await sealed.scan();
  expect(sealed.pending(route), "a reply in the next chapter never saw a notice sealed at the tail of the last").toBe(true);
  manager!.appendMessage(fauxAssistantMessage("Noted.", { stopReason: "stop" }));
  const answered = attempts([cut, next]);
  await answered.scan();
  expect(answered.pending(route), "answered in the notice's own chapter").toBe(false);
  const released = attempts([await chapter(m => m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "y" }, { id: "y" })], { stopReason: "toolUse" })))]);
  await released.scan();
  await released.admit(route, "wake-op", "wake", async () => {}, async () => { throw new Error("unused"); });
  expect(released.pending(route), "held while its wake is out").toBe(false);
  await released.committed("chapter", "other-op", true);
  expect(released.pending(route), "another activation's commit leaves it held").toBe(false);
  await released.committed("chapter", "wake-op", true);
  expect(released.pending(route), "a failed wake re-arms it").toBe(true);
});
