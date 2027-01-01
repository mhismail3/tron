import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import type { InputMessage } from "../../kernel/host/input-admission.js";
import { HomeInterruptedAttempts, INTERRUPTED_CARRY, type AttemptLookup } from "./home-interrupted-attempts.js";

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

function attempts(files: Array<{ file: string; sessionId: string }>, lookup: (taskId: string) => Promise<AttemptLookup> = async () => "unknown", reads: string[] = []) {
  return new HomeInterruptedAttempts({
    chapters: () => files.map((file, index) => ({ sessionId: file.sessionId, ordinal: index + 1, state: index === files.length - 1 ? "active" : "sealed" })),
    sessionFile: async sessionId => { reads.push(sessionId); return files.find(file => file.sessionId === sessionId)?.file; },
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

type File = { file: string; sessionId: string };

async function successor(previous: File[], write: (manager: SessionManager) => void = () => {}, carryFrom: File[] = previous) {
  const directory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  manager.appendCustomEntry(INTERRUPTED_CARRY, await attempts(carryFrom).record(manager.getSessionId()));
  manager.appendMessage({ role: "user", content: "next", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  write(manager);
  return [...previous, { file: manager.getSessionFile()!, sessionId: manager.getSessionId() }];
}

it("carries an unanswered and an answered interrupted call across four rollovers, waking only for the unanswered one, once per scan", async () => {
  let manager!: SessionManager;
  let files: File[] = [await chapter(m => {
    manager = m;
    m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "answered" }, { id: "old" })], { stopReason: "toolUse" }));
  })];
  noticeEntry(manager, "first");
  manager.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "ok" }, { id: "reply" })], { stopReason: "toolUse" }));
  manager.appendMessage(result("reply"));
  for (let rollover = 0; rollover < 4; rollover++) files = await successor(files);
  const reads: string[] = [];
  const quiet = attempts(files, undefined, reads);
  for (let scan = 0; scan < 100; scan++) { await quiet.scan(); expect(quiet.pending(route), "an answered carried call never wakes").toBe(false); }
  expect(new Set(reads), "each scan reads only the newest chapter, whose record carries the rest").toEqual(new Set([files.at(-1)!.sessionId]));
  files = await successor(files, m => m.appendMessage(fauxAssistantMessage([fauxToolCall("delegate", { taskId: "fresh" }, { id: "new" })], { stopReason: "toolUse" })));
  const source = attempts(files);
  await source.scan();
  const text = await notice(source);
  expect(text, "the carried call stays listed five chapters later").toContain("chapter 1, entry");
  expect(text).toContain("call 0: bash: outcome unknown");
  expect(text).toContain("chapter 6, entry");
  expect(text?.split("\n").filter(line => line.startsWith("- "))).toHaveLength(2);
});

it("carries a call whose result was saved while its activation was being stopped", async () => {
  const file = await chapter(m => {
    m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "cut" }, { id: "cut" })], { stopReason: "toolUse" }));
    m.appendMessage({ ...result("cut"), isError: true, details: { tronStoppedWhileRunning: true } });
    m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "failed" }, { id: "failed" })], { stopReason: "toolUse" }));
    m.appendMessage({ ...result("failed"), isError: true });
  });
  const files = await successor(await successor(await successor([file])));
  const source = attempts(files);
  await source.scan();
  const text = await notice(source);
  expect(text?.split("\n").filter(line => line.startsWith("- ")), "only the stopped call, not the ordinary failure").toEqual([expect.stringContaining("chapter 1, entry")]);
});

it("keeps calls of a chapter unreadable at rollover as a gap, rescans it once readable, and ignores a record copied or altered", async () => {
  const cut = (id: string) => (m: SessionManager) => m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: id }, { id })], { stopReason: "toolUse" }));
  const first = await chapter(cut("one"));
  const second = await successor([first], cut("two"));
  const hidden = `${second[1]!.file}.hidden`;
  await rename(second[1]!.file, hidden);
  let files = await successor(second);
  const gap = (await readFile(files[2]!.file, "utf8")).split("\n").map(line => line && JSON.parse(line)).find(entry => entry?.customType === INTERRUPTED_CARRY);
  expect(gap.data.gaps, "the unreadable chapter is an open gap").toEqual([{ s: second[1]!.sessionId, o: 2 }]);
  await rename(hidden, second[1]!.file);
  files = await successor(files);
  const source = attempts(files);
  await source.scan();
  const lines = (await notice(source))?.split("\n").filter(line => line.startsWith("- "));
  expect(lines, "both calls, the gap rescanned").toHaveLength(2);
  files = await successor(files);
  const healed = (await readFile(files.at(-1)!.file, "utf8")).split("\n").map(line => line && JSON.parse(line)).find(entry => entry?.customType === INTERRUPTED_CARRY);
  expect(healed.data.gaps, "a rescanned gap closes").toEqual([]);
  expect(healed.data.out.map((ref: { e: string }) => ref.e), "and its call joins the record").toHaveLength(2);
  const copy = await chapter(m => m.appendCustomEntry(INTERRUPTED_CARRY, gap.data));
  const forged = await chapter(m => m.appendCustomEntry(INTERRUPTED_CARRY, { ...gap.data, chapter: undefined }));
  for (const alien of [copy, forged]) {
    const walked = attempts([first, alien]);
    await walked.scan();
    expect((await notice(walked))?.split("\n").filter(line => line.startsWith("- ")), "an alien record is ignored and the walk reaches the cut").toHaveLength(1);
  }
});

it("walks back through history without records to find a call cut before the carry existed", async () => {
  let files: File[] = [await chapter(m => m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "old" }, { id: "old" })], { stopReason: "toolUse" })))];
  for (let index = 0; index < 5; index++) files.push(await chapter(m => m.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }))));
  const source = attempts(files);
  await source.scan();
  expect(await notice(source)).toContain("chapter 1, entry");
  files = await successor(files);
  const carried = attempts(files);
  await carried.scan();
  expect(await notice(carried), "the first record carries it forward").toContain("chapter 1, entry");
});
