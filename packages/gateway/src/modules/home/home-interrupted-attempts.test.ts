import { createHash } from "node:crypto";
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

function attempts(files: Array<{ file: string; sessionId: string }>, lookup: (taskId: string) => Promise<AttemptLookup> = async () => "unknown", reads: string[] = [], unreadable: string[] = []) {
  return new HomeInterruptedAttempts({
    chapters: () => files.map((file, index) => ({ sessionId: file.sessionId, ordinal: index + 1, state: index === files.length - 1 ? "active" : "sealed" })),
    sessionFile: async sessionId => { reads.push(sessionId); return files.find(file => file.sessionId === sessionId)?.file; },
    lookup,
    unreadable: () => { unreadable.push("gap"); },
  });
}

async function notice(source: HomeInterruptedAttempts, operationId = "op", into?: SessionManager) {
  if (!source.pending(route)) return undefined;
  const appended: InputMessage[] = [];
  await source.admit(route, operationId, "user", async message => { appended.push(message); }, async () => { throw new Error("unused"); });
  const message = appended[0];
  if (into && message) into.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
  return message?.content;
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
  manager.appendCustomEntry(INTERRUPTED_CARRY, await attempts(carryFrom).record(manager.getSessionId(), carryFrom.at(-1)!.sessionId));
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
  expect(text, "the answered carried call stays counted five chapters later").toContain("- 1 earlier interrupted call you were already told about still has an unknown outcome.");
  expect(listedLines(text), "only the new call is listed").toEqual([expect.stringContaining("chapter 6, entry")]);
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

let looks = 0;
const answer = (manager: SessionManager) => {
  const id = `look-${looks++}`;
  manager.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "look" }, { id })], { stopReason: "toolUse" }));
  manager.appendMessage(result(id));
};
const listedLines = (text: string | undefined) => text?.split("\n").filter(line => line.startsWith("- chapter")) ?? [];

it("lists a backlog of unanswered calls sixteen at a time, marks only listed calls answered, and keeps them all unknown", async () => {
  let manager!: SessionManager;
  const file = await chapter(m => {
    manager = m;
    m.appendMessage(fauxAssistantMessage(Array.from({ length: 40 }, (_, index) => fauxToolCall("bash", { command: `${index}` }, { id: `c${index}` })), { stopReason: "toolUse" }));
  });
  const seen: string[] = [];
  for (const [round, more, earlier] of [[1, 24, 0], [2, 8, 16], [3, 0, 32]] as const) {
    const source = attempts([file]);
    await source.scan();
    const text = await notice(source, `round-${round}`, manager);
    const lines = listedLines(text);
    expect(lines, `round ${round} lists the next unanswered calls`).toHaveLength(round === 3 ? 8 : 16);
    expect(lines.some(line => seen.includes(line)), "no call is listed twice").toBe(false);
    seen.push(...lines);
    expect(text?.includes(`and ${more} more unanswered calls not listed here`), `round ${round}: ${more} not listed`).toBe(more > 0);
    expect(text?.includes(`${earlier} earlier interrupted calls you were already told about`), `round ${round}: ${earlier} earlier`).toBe(earlier > 0);
    expect(source.pending(route), "one notice per scan").toBe(false);
    const unanswered = attempts([file]);
    await unanswered.scan();
    expect(unanswered.pending(route), "an unanswered notice is raised again, once per scan").toBe(true);
    answer(manager);
  }
  expect(new Set(seen).size, "every call was shown once").toBe(40);
  const settled = attempts([file]);
  for (let scan = 0; scan < 100; scan++) { await settled.scan(); expect(settled.pending(route), "no wake once every call was shown and answered").toBe(false); }
});

it("does not credit a reply in the next chapter, whose context never held the notice", async () => {
  let manager!: SessionManager;
  const first = await chapter(m => { manager = m; m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "x" }, { id: "x" })], { stopReason: "toolUse" })); });
  const source = attempts([first]);
  await source.scan();
  await notice(source, "cross", manager);
  const next = await chapter(answer);
  const later = attempts([first, next]);
  await later.scan();
  expect(later.pending(route)).toBe(true);
});

it("ignores a record with altered content or placed after messages, refuses a wrong predecessor and reports gaps", async () => {
  const first = await chapter(m => m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "x" }, { id: "x" })], { stopReason: "toolUse" })));
  const files = await successor([first]);
  const record = (await readFile(files[1]!.file, "utf8")).split("\n").map(line => line && JSON.parse(line)).find(entry => entry?.customType === INTERRUPTED_CARRY).data;
  expect(record.out).toHaveLength(1);
  const alteredDirectory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(alteredDirectory, { recursive: true, force: true }));
  const alteredManager = SessionManager.create(alteredDirectory, alteredDirectory);
  alteredManager.appendCustomEntry(INTERRUPTED_CARRY, { ...await attempts([first]).record(alteredManager.getSessionId(), first.sessionId), out: [] });
  alteredManager.appendMessage({ role: "user", content: "start", timestamp: 1 });
  alteredManager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  const altered = { file: alteredManager.getSessionFile()!, sessionId: alteredManager.getSessionId() };
  const empty = await chapter(() => {});
  const lateDirectory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(lateDirectory, { recursive: true, force: true }));
  const lateManager = SessionManager.create(lateDirectory, lateDirectory);
  lateManager.appendMessage({ role: "user", content: "start", timestamp: 1 });
  lateManager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  lateManager.appendCustomEntry(INTERRUPTED_CARRY, await attempts([empty]).record(lateManager.getSessionId(), empty.sessionId));
  lateManager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  const late = { file: lateManager.getSessionFile()!, sessionId: lateManager.getSessionId() };
  const afterCustomDirectory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(afterCustomDirectory, { recursive: true, force: true }));
  const afterCustomManager = SessionManager.create(afterCustomDirectory, afterCustomDirectory);
  afterCustomManager.appendCustomMessageEntry("tron.other", "unrelated", false, {});
  afterCustomManager.appendCustomEntry(INTERRUPTED_CARRY, await attempts([empty]).record(afterCustomManager.getSessionId(), empty.sessionId));
  afterCustomManager.appendMessage({ role: "user", content: "start", timestamp: 1 });
  afterCustomManager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  const afterCustom = { file: afterCustomManager.getSessionFile()!, sessionId: afterCustomManager.getSessionId() };
  for (const alien of [altered, late, afterCustom]) {
    const walked = attempts([first, alien]);
    await walked.scan();
    expect(listedLines(await notice(walked)), "the walk reaches the cut").toHaveLength(1);
  }
  await expect(attempts(files).record("next", first.sessionId), "a record is written only over the newest chapter").rejects.toThrow("predecessor");
  const gaps: string[] = [];
  const missing = attempts([first, { file: `${files[1]!.file}.absent`, sessionId: files[1]!.sessionId }], undefined, [], gaps);
  await missing.scan();
  expect(gaps, "an unreadable chapter is reported").toEqual(["gap"]);
});

it("lists a fresh cut ahead of an older backlog, and credits an answer to calls recovered from a gap", async () => {
  const backlog = await chapter(m => m.appendMessage(fauxAssistantMessage(Array.from({ length: 20 }, (_, index) => fauxToolCall("bash", { command: `${index}` }, { id: `o${index}` })), { stopReason: "toolUse" })));
  const fresh = await successor([backlog], m => m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "new" }, { id: "new" })], { stopReason: "toolUse" })));
  const ordered = attempts(fresh);
  await ordered.scan();
  expect(listedLines(await notice(ordered))[0], "the newest chapter's call comes first").toContain("chapter 2, entry");

  const first = await chapter(() => {});
  const hiddenChapter = await successor([first], m => m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "g" }, { id: "g" })], { stopReason: "toolUse" })));
  const moved = `${hiddenChapter[1]!.file}.hidden`;
  await rename(hiddenChapter[1]!.file, moved);
  const directory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  const gapRecord = await attempts(hiddenChapter).record(manager.getSessionId(), hiddenChapter.at(-1)!.sessionId);
  expect(gapRecord.gaps, "the fixture's record holds the hidden chapter as a gap").toEqual([{ s: hiddenChapter[1]!.sessionId, o: 2 }]);
  manager.appendCustomEntry(INTERRUPTED_CARRY, gapRecord);
  manager.appendMessage({ role: "user", content: "next", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  await rename(moved, hiddenChapter[1]!.file);
  const files = [...hiddenChapter, { file: manager.getSessionFile()!, sessionId: manager.getSessionId() }];
  const source = attempts(files);
  await source.scan();
  expect(listedLines(await notice(source, "gap", manager)), "the recovered call is listed").toEqual([expect.stringContaining("chapter 2, entry")]);
  answer(manager);
  const after = attempts(files);
  await after.scan();
  expect(after.pending(route), "its answer counts").toBe(false);
});

it("treats a notice with malformed references as answering nothing", async () => {
  let manager!: SessionManager;
  const file = await chapter(m => { manager = m; m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "x" }, { id: "x" })], { stopReason: "toolUse" })); });
  manager.appendCustomMessageEntry("tron.home-trigger.v1", "notice", true, { eventId: "interrupted-attempts:bad", references: "all" });
  answer(manager);
  const listing = attempts([file]);
  await listing.scan();
  const captured: InputMessage[] = [];
  await listing.admit(route, "mixed", "user", async message => { captured.push(message); }, async () => { throw new Error("unused"); });
  const details = captured[0]!.details;
  expect(details.references).toHaveLength(1);
  manager.appendCustomMessageEntry(captured[0]!.customType, captured[0]!.content, true, { ...details, references: [...details.references!, 5] });
  answer(manager);
  const source = attempts([file]);
  await source.scan();
  expect(source.pending(route)).toBe(true);
});

const wake = (manager: SessionManager, eventId: string) => manager.appendCustomMessageEntry("tron.home-task-result.v1", `result ${eventId}`, true, { eventId });

it("lists a message whose wake turn was cut before any executed reply, once, keeps a cut call's outcome unknown, and never lists its own notice", async () => {
  let manager!: SessionManager;
  const ids: Record<string, string> = {};
  const mark = (name: string) => { ids[name] = manager.getLeafId()!; };
  const first = await chapter(m => {
    manager = m;
    wake(m, "silent");
    m.appendMessage(fauxAssistantMessage("", { stopReason: "stop" }));
    wake(m, "retried");
    m.appendMessage(fauxAssistantMessage("", { stopReason: "error" }));
    m.appendMessage(fauxAssistantMessage("Retried.", { stopReason: "stop" }));
    wake(m, "acted");
    m.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "effect" }, { id: "effect" })], { stopReason: "toolUse" }));
    m.appendMessage({ role: "user", content: "meanwhile", timestamp: 1 });
    wake(m, "steered");
    m.appendMessage({ role: "user", content: "also", timestamp: 1 });
    m.appendMessage(fauxAssistantMessage("Done.", { stopReason: "stop" }));
    m.appendCustomMessageEntry("tron.home-trigger.v1", "notice", true, { eventId: "interrupted-attempts:own" });
    m.appendMessage(fauxAssistantMessage("", { stopReason: "error" }));
    wake(m, "cut"); mark("cut");
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    wake(m, "tail"); mark("tail");
  });
  const source = attempts([first]);
  await source.scan();
  const text = await notice(source, "wake-notice", manager);
  const lines = listedLines(text);
  expect(lines, "the cut and tail wakes and the call cut after a possible effect, nothing else").toHaveLength(3);
  expect(lines).toEqual(expect.arrayContaining([
    `- chapter 1, entry ${ids.cut}: a message that woke you; your turn for it was cut before you replied.`,
    expect.stringMatching(/^- chapter 1, entry \S+, call 0: bash: outcome unknown; nothing records whether it took effect\.$/u),
    `- chapter 1, entry ${ids.tail}: a message that woke you; your turn for it was cut before you replied.`,
  ]));
  expect(text).toContain("Each of these calls may or may not have taken effect");
  expect(text).toContain("Each such message is already in your history and is not delivered again");
  expect(source.pending(route), "one notice per scan").toBe(false);
  const rescanned = attempts([first]);
  await rescanned.scan();
  expect(rescanned.pending(route), "raised again until an executed reply follows the notice").toBe(true);
  manager.appendMessage(fauxAssistantMessage("", { stopReason: "stop" }));
  const answered = attempts([first]);
  for (let scan = 0; scan < 10; scan++) { await answered.scan(); expect(answered.pending(route), "told once; a silent reply answers it").toBe(false); }
  const next = await successor([first], m => { wake(m, "later"); m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" })); });
  const carried = attempts(next);
  await carried.scan();
  expect(listedLines(await notice(carried)), "a wake cut in the next chapter is listed; the carried ones stay answered").toEqual([expect.stringContaining("chapter 2, entry")]);
});

it("recomputes history behind a carry record written before wakes were carried", async () => {
  const first = await chapter(m => { wake(m, "hidden"); m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" })); });
  const directory = await mkdtemp(join(tmpdir(), "tron-interrupted-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  const sessionId = manager.getSessionId();
  manager.appendCustomEntry(INTERRUPTED_CARRY, { v: 1, chapter: sessionId, out: [], gaps: [],
    digest: createHash("sha256").update(JSON.stringify({ v: 1, chapter: sessionId, out: [], gaps: [] })).digest("hex").slice(0, 16) });
  manager.appendMessage({ role: "user", content: "next", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Unrelated.", { stopReason: "stop" }));
  const reads: string[] = [];
  const source = attempts([first, { file: manager.getSessionFile()!, sessionId }], undefined, reads);
  await source.scan();
  expect(listedLines(await notice(source)), "the older record cannot hide a cut wake behind it").toEqual([expect.stringContaining("chapter 1, entry")]);
  expect(reads, "history behind the older record is read").toContain(first.sessionId);
});

const terminal = (manager: SessionManager, operationId: string, errorCode: string) =>
  manager.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "terminal", operationId, errorCode });

it("settles only the wake whose own turn the user stopped, never an earlier cut wake or a later one", async () => {
  const ids: Record<string, string> = {};
  let manager!: SessionManager;
  const mark = (name: string) => { ids[name] = manager.getLeafId()!; };
  const file = await chapter(m => {
    manager = m;
    wake(m, "cut"); mark("cut");
    m.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "transition", operationId: "cut-op", lifecycle: "accepted" });
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    terminal(m, "cut-op", "runtime-disposed");
    m.appendMessage({ role: "user", content: "an unrelated request", timestamp: 1 });
    m.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "start", operationId: "user-op" });
    wake(m, "steered");
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    terminal(m, "user-op", "user-abort");
    wake(m, "stopped");
    m.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "transition", operationId: "stopped-op", lifecycle: "accepted" });
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    terminal(m, "stopped-op", "user-abort");
    wake(m, "later"); mark("later");
    m.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "transition", operationId: "later-op", lifecycle: "accepted" });
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    terminal(m, "later-op", "runtime-disposed");
  });
  const source = attempts([file]);
  await source.scan();
  const lines = listedLines(await notice(source));
  expect(lines, "the wakes a restart cut stay listed; the two the user stopped are settled").toHaveLength(2);
  expect(lines).toEqual(expect.arrayContaining([expect.stringContaining(`entry ${ids.cut}:`), expect.stringContaining(`entry ${ids.later}:`)]));
});

it("never lists a wake whose turn the user stopped, even when it is the chapter's last", async () => {
  const stopped = await chapter(m => {
    wake(m, "stopped");
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    m.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "terminal", operationId: "stopped-op", lifecycle: "interrupted", errorCode: "user-abort" });
  });
  const source = attempts([stopped]);
  await source.scan();
  expect(source.pending(route), "a user Stop is the user's decision, not a cut").toBe(false);
  const disposed = await chapter(m => {
    wake(m, "disposed");
    m.appendMessage(fauxAssistantMessage("", { stopReason: "aborted" }));
    m.appendCustomEntry("tron.chat-invocation.v1", { receiptKind: "terminal", operationId: "disposed-op", lifecycle: "outcomeUnknown", errorCode: "runtime-disposed" });
  });
  const cut = attempts([disposed]);
  await cut.scan();
  expect(listedLines(await notice(cut)), "a restart's disposal is still a cut").toEqual([expect.stringContaining("a message that woke you")]);
});
