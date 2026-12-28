import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { BrowserLiveViewRegistry } from "../../display/browser-live-view.js";
import { jpeg } from "../../../test-fixtures/browser-live.js";
import { homeOwnerOf } from "../../../test-support/gateway-registry.js";
import { startLockGateway, type LockGateway } from "../../../test-support/gateway-lock-harness.js";
import { droppingAnyTurnFrame } from "../../../test-support/turn-frame.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { DecisionStore, VIDEO_CHUNK_BYTES } from "./decision-store.js";
import { DecisionPush } from "./decision-push.js";
import { DecisionDelivery } from "./decision-delivery.js";
import { changeReview } from "../../kernel/settings/settings-types.js";
import { decisionPatterns, PATTERNS, type DecisionPostInput } from "./decision-admission.js";
import { patternAnswers } from "./decision-context.js";
import { decisionMetrics, ruleCandidates } from "./decision-metrics.js";

const CODE = { patterns: PATTERNS };

const preload = fileURLToPath(new URL("../../../test-support/source-ts-resolver-preload.mjs", import.meta.url));
const storeModule = fileURLToPath(new URL("./decision-store.ts", import.meta.url));
const poster = { sessionId: "worker-1", taskId: "task-1", toolCallId: "call-1", home: false };

function post(key: string, extra: Partial<DecisionPostInput> = {}): DecisionPostInput {
  return { key, kind: "choice", audience: "maintainer", category: "scope", pattern: "one-off", title: "Split the slice?",
    question: "Land S2 alone or with S3?", context: "S2 is green; S3 is half done.", evidence: [],
    options: [{ id: "alone", label: "Land alone", consequence: "S3 follows tomorrow" }, { id: "together", label: "Wait", consequence: "One landing" }],
    recommended: "alone", why: "Smaller reviews", blocks: { text: "The S2 landing" }, sources: [], ...extra };
}

async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tron-decisions-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("admits land and one-off on a fresh home, the patterns in context/decisions/patterns.json once written, refuses a malformed file by name and keeps loading every stored record", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  await expect(store.post(poster, post("rebuild", { category: "delivery", pattern: "mac-rebuild" }), [], await decisionPatterns(root))).rejects.toThrow("pattern mac-rebuild is not one of land, one-off");
  const kept = (await store.post(poster, post("kept", { category: "land", pattern: "land" }), [], await decisionPatterns(root))).decision;
  await mkdir(join(root, "context/decisions"), { recursive: true });
  await writeFile(join(root, "context/decisions/patterns.json"), JSON.stringify({ "mac-rebuild": { category: "delivery", meaning: "rebuild live Tron" } }));
  expect((await store.post(poster, post("rebuild", { category: "delivery", pattern: "mac-rebuild" }), [], await decisionPatterns(root))).decision.pattern).toBe("mac-rebuild");
  await expect(store.post(poster, post("wrong", { category: "scope", pattern: "mac-rebuild" }), [], await decisionPatterns(root))).rejects.toThrow("belongs to category delivery");
  await writeFile(join(root, "context/decisions/patterns.json"), JSON.stringify({ land: { category: "scope", meaning: "x" } }));
  await expect(store.post(poster, post("again", { category: "delivery", pattern: "mac-rebuild" }), [], await decisionPatterns(root))).rejects.toThrow("patterns.json must map new lowercase pattern names");
  await writeFile(join(root, "context/decisions/patterns.json"), "{");
  await expect(store.post(poster, post("again", { category: "delivery", pattern: "mac-rebuild" }), [], await decisionPatterns(root))).rejects.toThrow("patterns.json is unreadable");
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.list({ state: "open", limit: 50 }).items.map(item => item.pattern).sort()).toEqual(["land", "mac-rebuild"]);
  expect(reopened.get(kept.id).pattern).toBe("land");
});

it("two answers racing on one revision: exactly one wins, the loser is refused and a retried command id replays its receipt", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const { decision } = await store.post(poster, post("race"), [], CODE);
  const answers = await Promise.allSettled([
    store.answer({ by: "maintainer", deviceId: "phone", commandId: "command-a" }, decision.id, 1, "alone", undefined),
    store.answer({ by: "maintainer", deviceId: "mac", commandId: "command-b" }, decision.id, 1, "together", undefined),
  ]);
  expect(answers.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  const won = answers.findIndex(result => result.status === "fulfilled");
  expect((answers[1 - won] as PromiseRejectedResult).reason.message).toMatch(/is answered|changed/u);
  const stored = store.get(decision.id);
  expect(stored).toMatchObject({ state: "answered", revision: 2, delivery: { state: "pending" }, answer: { commandId: won === 0 ? "command-a" : "command-b" } });
  await expect(store.answer({ by: "maintainer", deviceId: "phone", commandId: stored.answer!.commandId }, decision.id, 1, "alone", undefined))
    .resolves.toEqual({ state: "answered", revision: 2 });
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.get(decision.id)).toEqual(stored);
});

it("retiring an invitation respects an earlier answer or replacement and a restart withdraws only open invitations without delivery", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  const invitation = (key: string) => post(key, { category: "hands-on", pattern: "handoff:invite",
    sources: [{ kind: "entry", sessionId: poster.sessionId, entryId: key, label: "Take over the Mac" }] });
  const invite = async (key: string) => (await store.post(poster, invitation(key), [], CODE)).decision.id;
  const answer = (id: string) => store.answer({ by: "maintainer", deviceId: "phone", commandId: id }, id, 1, "alone", undefined);
  const ended = await invite("ended");
  const [, late] = await Promise.allSettled([store.retireInvitation(ended), answer(ended)]);
  expect(late.status).toBe("rejected");
  const accepted = await invite("accepted");
  await Promise.all([answer(accepted), store.retireInvitation(accepted)]);
  for (let i = 0; i < 4; i++) await answer(await invite(`taken-${i}`));
  expect(patternAnswers(store.all(), "handoff:invite", ended)).toEqual([]);
  expect(ruleCandidates(store.all(), [], Date.parse(store.get(accepted).answer!.at))).toEqual([]);
  const old = await invite("old");
  const fresh = await store.supersede(poster, old, invitation("fresh"), [], CODE);
  await store.retireInvitation(old);
  expect(store.get(fresh.id).state).toBe("open");
  const other = (await store.post(poster, { ...invitation("other"), pattern: "one-off" }, [], CODE)).decision;
  await store.retireInvitation(other.id);
  store.dispose();
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  for (const id of [ended, fresh.id]) {
    const item = reopened.get(id);
    expect(item).toMatchObject({ state: "withdrawn", revision: 2, reason: "This hand-off has ended." });
    expect(item.delivery).toBeUndefined();
    expect(item.answer).toBeUndefined();
  }
  expect(reopened.get(old).state).toBe("superseded");
  expect(reopened.get(accepted)).toMatchObject({ state: "answered", answer: { commandId: accepted }, delivery: { state: "pending" } });
  expect(reopened.get(other.id)).toEqual(other);
});

it("an answer or expiry that reaches Home carries the typed decision event the app draws: question, chosen option and free text", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const orphan = { sessionId: "decisions-v1", toolCallId: "call-1", home: false };
  const answered = (await store.post(orphan, post("answered"), [], CODE)).decision;
  const expiring = (await store.post(orphan, post("expiring", { expiresAt: new Date(Date.now() + 1_500).toISOString() }), [], CODE)).decision;
  await store.answer({ by: "maintainer", deviceId: "phone", commandId: "answer" }, answered.id, 1, "together", "Keep one landing.");
  await waitFor(() => store.get(expiring.id).state === "expired", "the item expires");
  const delivery = new DecisionDelivery(store, { entries: async () => [], homeSession: () => "home", isHome: id => id === "home", workerTask: () => undefined,
    taskTitle: async () => undefined, deliverToTask: async () => false, prompt: async () => "gone", wakeHome: () => {}, log: () => {} });
  onTestFinished(() => delivery.dispose());
  delivery.start();
  const route = { homeId: "home", routeGeneration: 1, sessionId: "home", enabled: true };
  const appended: Array<{ details: { inbound?: unknown } }> = [];
  await waitFor(async () => {
    await delivery.admit(route, "operation", "user", async message => { appended.push(message); }, async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 }));
    return appended.length === 2;
  }, "both decisions offered to Home");
  expect(appended.map(message => message.details.inbound)).toEqual(expect.arrayContaining([
    { kind: "decision-answered", decisionId: answered.id, title: "Split the slice?", question: "Land S2 alone or with S3?", by: "maintainer",
      choice: { id: "together", label: "Wait" }, recommended: false, text: "Keep one landing." },
    { kind: "decision-expired", decisionId: expiring.id, title: "Split the slice?", question: "Land S2 alone or with S3?" },
  ]));
});

it("an action card is refused without numbered steps, and its steps with exact commands survive a restart", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const action = { kind: "action" as const, category: "hands-on" as const, options: [{ id: "done", label: "Done", consequence: "The runner restarts" }, { id: "later", label: "Not now", consequence: "It stays down" }], recommended: "done" };
  await expect(store.post(poster, post("no-steps", action), [], CODE)).rejects.toThrow(/steps is required/u);
  const command = "sudo launchctl kickstart -k system/com.example.runner\nsudo launchctl print system/com.example.runner | head";
  await expect(store.post(poster, post("blank-command", { ...action, steps: [{ text: "Restart it", command: " " }] }), [], CODE)).rejects.toThrow(/steps\[0\]\.command/u);
  const steps = [{ text: "Restart the runner", command }, { text: "Check it reads running" }];
  const { decision } = await store.post(poster, post("with-steps", { ...action, steps }), [], CODE);
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.get(decision.id).steps).toEqual(steps);
});

it("only Home reverses an answered decision, once; the reversal survives a restart", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const homeCaller = { sessionId: "home", toolCallId: "call-h", home: true };
  const { decision } = await store.post(poster, post("reverse"), [], CODE);
  const source = { kind: "decision" as const, id: decision.id, label: "The card" };
  await expect(store.reverse(homeCaller, decision.id, "Reverted", [source], [root])).rejects.toThrow(/is open; only an answered decision/u);
  await store.answer({ by: "maintainer", deviceId: "phone", commandId: "command-a" }, decision.id, 1, "alone", undefined);
  await expect(store.reverse(poster, decision.id, "Reverted", [], [root])).rejects.toThrow(/reverse is for Home/u);
  const reversed = await store.reverse(homeCaller, decision.id, "Reverted", [source], [root]);
  expect(reversed).toMatchObject({ state: "answered", revision: 3, reversed: { reason: "Reverted", sources: [source] } });
  expect(await store.reverse(homeCaller, decision.id, "Again", [], [root])).toEqual(reversed);
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.get(decision.id)).toEqual(reversed);
});

it("only Home records a miss; it survives a restart, counts in metrics and blocks its pattern's rule candidacy", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const homeCaller = { sessionId: "home", toolCallId: "call-h", home: true };
  const earlier = await store.miss(homeCaller, { reason: "Before these answers", pattern: "land", sources: [] }, [root], CODE);
  for (const index of [1, 2, 3, 4, 5]) {
    const { decision } = await store.post(poster, post(`land-${index}`, { category: "land", pattern: "land" }), [], CODE);
    await store.answer({ by: "maintainer", deviceId: "phone", commandId: `land-${index}` }, decision.id, 1, "alone", undefined);
  }
  const now = () => Date.now() + 1;
  expect(ruleCandidates(store.all(), store.misses(), now()).map(candidate => candidate.pattern)).toEqual(["land"]);
  await expect(store.miss(poster, { reason: "Left open", pattern: "land", sources: [] }, [root], CODE)).rejects.toThrow(/miss is for Home/u);
  await expect(store.miss(homeCaller, { reason: " ", pattern: "land", sources: [] }, [root], CODE)).rejects.toThrow(/reason is required/u);
  await expect(store.miss(homeCaller, { reason: "Wrong", category: "scope", pattern: "land", sources: [] }, [root], CODE)).rejects.toThrow(/belongs to category land/u);
  await expect(store.miss(homeCaller, { reason: "Unfiled", sources: [] }, [root], CODE)).rejects.toThrow(/needs its category/u);
  const source = { kind: "commit" as const, repo: ".", sha: "abcdef1", label: "Revert" };
  const miss = await store.miss(homeCaller, { reason: "Revert X", pattern: "land", sources: [source] }, [root], CODE);
  expect(miss).toMatchObject({ category: "land", pattern: "land", reason: "Revert X", sources: [{ ...source, repo: await realpath(root) }] });
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.misses().sort((a, b) => a.at.localeCompare(b.at))).toEqual([earlier, miss]);
  const metrics = decisionMetrics(reopened.all(), reopened.misses(), now() - 60_000, now());
  expect(metrics.patterns.find(row => row.key === "land")).toMatchObject({ posted: 5, tookRecommended: 5, missed: 2 });
  expect(metrics.categories.find(row => row.key === "land")?.missed).toBe(2);
  expect(ruleCandidates(reopened.all(), reopened.misses(), now())).toEqual([]);
});

it("an approved delete card removes exactly its listed workspace paths, once, only after the maintainer's own Delete answer", async () => {
  const root = await home();
  const files = join(root, "workspace", "files");
  const outside = join(root, "outside");
  await mkdir(join(files, "dir"), { recursive: true });
  await mkdir(outside);
  for (const name of ["a.txt", "kept.txt", "dir/c.txt", "moved.txt"]) await writeFile(join(files, name), name);
  await writeFile(join(outside, "secret.txt"), "secret");
  await symlink(outside, join(files, "link"));
  await symlink(outside, join(files, "escape"));
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const homeCaller = { sessionId: "home", toolCallId: "call-h", home: true };
  const other = { sessionId: "worker-2", toolCallId: "call-2", home: false };
  const card = (key: string, deletes: string[], extra: Partial<DecisionPostInput> = {}) => post(key, { category: "delete", deletes, summary: deletes.join("\n"),
    options: [{ id: "delete", label: "Delete", consequence: "The paths are removed" }, { id: "keep", label: "Keep", consequence: "Nothing changes" }], recommended: "delete", ...extra });
  const answered = async (key: string, deletes: string[], optionId: string, text?: string) => {
    const { decision } = await store.post(poster, card(key, deletes), [], CODE);
    await store.answer({ by: "maintainer", deviceId: "phone", commandId: `answer-${key}` }, decision.id, 1, optionId, text);
    return decision.id;
  };
  for (const [deletes, extra, problem] of [
    [["files/a.txt"], { category: "scope" }, /deletes needs category delete/u], [["files/a.txt"], { audience: "home" }, /deletes needs category delete/u],
    [["files/a.txt"], { options: [{ id: "delete", label: "Archive", consequence: "x" }, { id: "keep", label: "Keep", consequence: "y" }] }, /labelled Delete/u],
    [["files/a.txt"], { summary: "files/a.txt and more" }, /line of its own in summary/u], [["files"], {}, /not a normalized path/u], [["files/../files/a.txt"], {}, /not a normalized path/u],
    [[join(files, "a.txt")], {}, /not a normalized path/u], [["tmp/x"], {}, /not a normalized path/u], [["files/*.txt"], {}, /does not exist/u],
    [["files/link/secret.txt"], {}, /symlinked parent/u], [["files/a.txt", "files/a.txt"], {}, /distinct paths/u],
  ] as const) await expect(store.post(poster, card(`bad-${problem.source}-${deletes[0]}`, [...deletes], extra as Partial<DecisionPostInput>), [], CODE)).rejects.toThrow(problem);

  const open = (await store.post(poster, card("open", ["files/a.txt"]), [], CODE)).decision.id;
  await expect(store.delete(poster, open)).rejects.toThrow(/not a delete card the maintainer answered delete/u);
  await expect(store.answer({ by: "agent", caller: homeCaller, commandId: "home-answer" }, open, 1, "delete", undefined)).rejects.toThrow(/may not answer/u);
  await store.withdraw(poster, open, "Moot", () => false);
  await expect(store.delete(poster, open)).rejects.toThrow(/not a delete card/u);
  for (const id of [await answered("keep", ["files/a.txt"], "keep"), await answered("text", ["files/a.txt"], "delete", "but only the first")]) {
    await expect(store.delete(poster, id)).rejects.toThrow(/not a delete card/u);
  }
  const reversed = await answered("reversed", ["files/a.txt"], "delete");
  await store.reverse(homeCaller, reversed, "Undone", [], [root]);
  await expect(store.delete(homeCaller, reversed)).rejects.toThrow(/not a delete card/u);
  const plain = (await store.post(poster, post("plain"), [], CODE)).decision.id;
  await store.answer({ by: "maintainer", deviceId: "phone", commandId: "plain" }, plain, 1, "alone", undefined);
  await expect(store.delete(poster, plain)).rejects.toThrow(/not a delete card/u);

  const swapped = await answered("swapped", ["files/dir/c.txt"], "delete");
  await rename(join(files, "dir"), join(outside, "dir"));
  await symlink(join(outside, "dir"), join(files, "dir"));
  await expect(store.delete(poster, swapped)).rejects.toThrow(/symlinked parent/u);
  expect(store.get(swapped).deleted).toBeUndefined();

  const approved = await answered("approved", ["files/a.txt", "files/escape"], "delete");
  await expect(store.delete(other, approved)).rejects.toThrow(/poster or Home/u);
  expect(await store.delete(poster, approved)).toEqual({ id: approved, deleted: ["files/a.txt", "files/escape"], failed: [] });
  await expect(lstat(join(files, "a.txt"))).rejects.toThrow(/ENOENT/u);
  await expect(lstat(join(files, "escape"))).rejects.toThrow(/ENOENT/u);
  expect(await readFile(join(files, "kept.txt"), "utf8")).toBe("kept.txt");
  expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("secret");
  expect(await readFile(join(outside, "dir", "c.txt"), "utf8")).toBe("dir/c.txt");
  await writeFile(join(files, "a.txt"), "recreated");
  await expect(store.delete(homeCaller, approved)).rejects.toThrow(/already ran/u);
  expect(await readFile(join(files, "a.txt"), "utf8")).toBe("recreated");
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.get(approved)).toMatchObject({ deletes: ["files/a.txt", "files/escape"], deleted: { sessionId: poster.sessionId, toolCallId: poster.toolCallId } });
  await expect(reopened.delete(poster, approved)).rejects.toThrow(/already ran/u);
});

it("posting an open key again with new content replaces the poster session's card in place, survives a restart, and is refused for another session of the same task", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const first = (await store.post(poster, post("work"), [], CODE)).decision;
  expect(await store.post({ ...poster, toolCallId: "call-again" }, post("work"), [], CODE)).toMatchObject({ existing: true, decision: { id: first.id } });
  const resumed = { ...poster, taskId: "task-1.resume-1", toolCallId: "call-2" };
  const second = await store.post(resumed, post("work", { title: "Split the slice now?" }), [], CODE);
  expect(second).toMatchObject({ existing: false, replaced: first.id, decision: { supersedes: first.id, title: "Split the slice now?", state: "open" } });
  await expect(store.post({ sessionId: "worker-2", taskId: "task-1", toolCallId: "call-3", home: false }, post("work", { title: "Mine now?" }), [], CODE))
    .rejects.toThrow(/another poster's open decision/u);
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.list({ state: "open", limit: 50 }).items.map(item => item.id)).toEqual([second.decision.id]);
  expect(reopened.get(first.id)).toMatchObject({ state: "superseded", reason: `superseded by ${second.decision.id}` });
});

it("video evidence: a wrong codec, a non-movie and an oversize file are refused; an admitted one is stored, survives its source's deletion and a supersede, and reads back in chunks", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const movie = (codec: string) => {
    const box = (type: string, ...body: Buffer[]) => { const data = Buffer.concat(body); const head = Buffer.alloc(8); head.writeUInt32BE(data.length + 8); head.write(type, 4, "latin1"); return Buffer.concat([head, data]); };
    const hdlr = box("hdlr", Buffer.alloc(8), Buffer.from("vide", "latin1"), Buffer.alloc(12));
    const stsd = box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box(codec, Buffer.alloc(78)));
    return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0", "latin1")), box("moov", box("trak", box("mdia", hdlr, box("minf", box("stbl", stsd))))),
      box("mdat", Buffer.alloc(VIDEO_CHUNK_BYTES + 1000, 7))]);
  };
  const source = await home();
  const path = (name: string) => join(source, name);
  await writeFile(path("ok.mp4"), movie("avc1"));
  await writeFile(path("mpeg4.mp4"), movie("mp4v"));
  await writeFile(path("notes.mov"), "not a movie");
  await writeFile(path("ok.webm"), movie("avc1"));
  await writeFile(path("big.mov"), "");
  await truncate(path("big.mov"), 16 * 1024 * 1024 + 1);
  for (const [name, refusal] of [["mpeg4.mp4", /no H\.264 or HEVC video track \(mp4v\)/u], ["notes.mov", /could not be read as a movie/u], ["big.mov", /at most 16 MB/u], ["ok.webm", /must be \.mp4 or \.mov/u]] as const) {
    await expect(store.post(poster, post(`bad-${name}`, { evidence: [{ kind: "video", path: path(name) }] }), [source], CODE)).rejects.toThrow(refusal);
  }
  const three = [path("ok.mp4"), path("ok.mp4"), path("ok.mp4")].map(file => ({ kind: "video" as const, path: file }));
  await expect(store.post(poster, post("three", { evidence: three }), [source], CODE)).rejects.toThrow(/2 videos/u);
  const { decision } = await store.post(poster, post("video", { evidence: [{ kind: "video", path: path("ok.mp4") }] }), [source], CODE);
  await rm(path("ok.mp4"));
  expect(decision.evidence).toEqual([{ kind: "video", name: "1.mp4", mimeType: "video/mp4", bytes: movie("avc1").length }]);
  const next = await store.supersede(poster, decision.id, post("video", { title: "Split it now?", evidence: [{ kind: "stored", from: decision.id, name: "1.mp4" }] }), [source], CODE);
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.get(next.id).evidence).toEqual(decision.evidence);
  const first = await reopened.evidence(next.id, "1.mp4");
  const rest = await reopened.evidence(next.id, "1.mp4", VIDEO_CHUNK_BYTES);
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(rest.data, "base64")])).toEqual(movie("avc1"));
  await expect(reopened.evidence(next.id, "1.mp4", movie("avc1").length)).rejects.toThrow(/outside evidence/u);
});

it("an id prefix resolves only among the caller's own decisions and never names another session's id; Home withdraws a maintainer item only once its poster is not a running worker", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const other = { sessionId: "worker-2", toolCallId: "call-2", home: false };
  const mine = (await store.post(poster, post("mine"), [], CODE)).decision.id;
  const theirs = [(await store.post(other, post("theirs-1"), [], CODE)).decision.id, (await store.post(other, post("theirs-2"), [], CODE)).decision.id];
  expect(store.resolveId(poster, "dc-")).toBe(mine);
  const refusals = [() => store.resolveId(other, "dc-"), () => store.resolveId(poster, theirs[0]!.slice(0, 12))].map(attempt => {
    try { return attempt(); } catch (error) { return (error as Error).message; }
  });
  expect(refusals).toEqual([expect.stringMatching(/matches 2 of your decisions/u), expect.stringMatching(/no decision/u)]);
  for (const id of [mine, ...theirs]) expect(refusals.join(" ")).not.toContain(id);
  const homeCaller = { sessionId: "home", toolCallId: "call-h", home: true };
  await expect(store.withdraw(homeCaller, mine, "Moot", sessionId => sessionId === poster.sessionId)).rejects.toThrow(/belongs to a running task/u);
  await expect(store.withdraw(homeCaller, mine, "Moot", () => false)).resolves.toMatchObject({ state: "withdrawn", reason: "Moot" });
});

it("two posts racing the first push send exactly one push, naming the first item", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  let release!: () => void;
  const settings = new Promise<string>(resolve => { release = () => resolve(""); });
  const pushes: unknown[][] = [];
  const push = new DecisionPush(store, { quietHours: () => settings, push: async (...args) => { pushes.push(args); }, log: () => {} });
  onTestFinished(() => push.dispose());
  const { decision } = await store.post(poster, post("first"), [], CODE);
  await store.post(poster, post("second"), [], CODE);
  release();
  await settings;
  await new Promise(resolve => setImmediate(resolve));
  expect(pushes).toEqual([[`decision:${decision.id}`, "Decision Needed", decision.title, { id: decision.id }]]);
});

async function crashAt(root: string, cut: "answer-staged" | "supersede-half" | "supersede-fails" | "uncertain"): Promise<{ id: string }> {
  const program = join(root, "crash-child.mjs");
  await writeFile(program, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const [home, cut] = process.argv.slice(2);
const park = () => { process.stdout.write('parked\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
let armed = false, renames = 0;
const rename = fs.rename, open = fs.open;
fs.open = async function (path, flags, ...rest) {
  if (armed && cut === 'uncertain' && flags === 'r') throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
  return open.call(this, path, flags, ...rest);
};
fs.rename = async function (from, to) {
  if (armed && cut === 'answer-staged') park();
  if (armed && cut === 'supersede-fails' && ++renames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const result = await rename.call(this, from, to);
  if (armed && cut === 'supersede-half' && ++renames === 1) park();
  return result;
};
syncBuiltinESMExports();
const { DecisionStore } = await import(${JSON.stringify(pathToFileURL(storeModule).href)});
const input = ${JSON.stringify(post("crash"))};
const store = new DecisionStore(home);
await store.initialize();
const caller = { sessionId: 'worker-1', taskId: 'task-1', toolCallId: 'call-1', home: false };
const { decision } = await store.post(caller, input, [], ${JSON.stringify(CODE)});
process.stdout.write(JSON.stringify({ id: decision.id }) + '\\n');
armed = true;
if (cut === 'uncertain') {
  const first = await store.post(caller, { ...input, key: 'second' }, [], ${JSON.stringify(CODE)}).then(() => 'posted', error => error.message);
  armed = false;
  const retry = await store.post(caller, { ...input, key: 'second' }, [], ${JSON.stringify(CODE)}).then(() => 'posted', error => error.message);
  process.stdout.write(JSON.stringify({ first, retry }) + '\\nparked\\n'); park();
}
else if (cut === 'answer-staged') await store.answer({ by: 'maintainer', deviceId: 'phone', commandId: 'command-a' }, decision.id, 1, 'alone', undefined);
else {
  const failed = await store.supersede({ ...caller, toolCallId: 'call-2' }, decision.id, { ...input, title: 'Split the slice now?' }, [], ${JSON.stringify(CODE)}).then(() => false, () => true);
  if (cut === 'supersede-fails') { process.stdout.write(JSON.stringify({ failed, open: store.list({ state: 'open', limit: 50 }).items.map(item => item.id) }) + '\\nparked\\n'); park(); }
}
`);
  const child = spawn(process.execPath, ["--experimental-transform-types", "--import", pathToFileURL(preload).href, program, root, cut], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  onTestFinished(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`crash child exited before ${cut}: ${output}${errors}`);
    return output.includes("parked");
  }, `the crash child to reach ${cut}`);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  const lines = output.split("\n");
  const { id } = JSON.parse(lines[0]!) as { id: string };
  if (cut === "supersede-fails") expect(JSON.parse(lines[1]!)).toEqual({ failed: true, open: [id] });
  if (cut === "uncertain") expect(JSON.parse(lines[1]!)).toEqual({ first: "directory sync failed", retry: expect.stringMatching(/outcome is uncertain/u) });
  return { id };
}

it("a crash with an answer staged but not renamed restores the last committed record and removes the staged file", async () => {
  const root = await home();
  const { id } = await crashAt(root, "answer-staged");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  expect(store.get(id)).toMatchObject({ state: "open", revision: 1 });
  expect(store.get(id).answer).toBeUndefined();
  expect((await readdir(join(root, "state", "decisions"))).filter(name => name.endsWith(".tmp"))).toEqual([]);
  await expect(store.answer({ by: "maintainer", deviceId: "phone", commandId: "command-a" }, id, 1, "alone", undefined)).resolves.toEqual({ state: "answered", revision: 2 });
});

it("a crash between a supersede's two writes leaves exactly one open item: start closes the replaced one", async () => {
  const root = await home();
  const { id } = await crashAt(root, "supersede-half");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const open = store.list({ state: "open", limit: 50 }).items;
  expect(open).toHaveLength(1);
  expect(open[0]).toMatchObject({ supersedes: id, title: "Split the slice now?", state: "open" });
  expect(store.get(id)).toMatchObject({ state: "superseded", reason: `superseded by ${open[0]!.id}` });
});

it("a supersede whose second write fails rolls the first back: the old item stays the only open one, in memory and after restart", async () => {
  const root = await home();
  const { id } = await crashAt(root, "supersede-fails");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  expect(store.list({ state: "open", limit: 50 }).items.map(item => [item.id, item.revision, item.title])).toEqual([[id, 1, "Split the slice?"]]);
  expect(store.all()).toHaveLength(1);
});

it("a write whose publication is uncertain stops the store: the retry is refused, and the restart finds the item once", async () => {
  const root = await home();
  await crashAt(root, "uncertain");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  expect(store.list({ state: "open", limit: 50 }).items.map(item => item.key).sort()).toEqual(["crash", "second"]);
});

describe("decision authority at the real tool and RPC boundaries", () => {
  it("opens only a displayed poster window on a paired tap and retires the lease on settlement without following another window", async () => {
    const captures: string[] = [];
    const views = new BrowserLiveViewRegistry(undefined, async () => ({
      catalog: async () => (["window", "display"] as const).map(kind => ({ handle: kind, kind, title: "Fixture", applicationName: "Fixture", width: 1000, height: 800 })),
      start: async handle => { captures.push(handle); },
      pull: async () => ({ generation: "stream", sequence: "1", readSequence: 1, width: 1, height: 1, jpeg }),
      suspend: async () => ({ status: "joined" as const }),
      close: async () => ({ status: "joined" as const }),
    }));
    const gateway = await startLockGateway("decision-window", { liveViews: views });
    onTestFinished(() => gateway.dispose());
    const phone = await gateway.connect("phone", { clientRole: "mobile" });
    const local = await gateway.connect("local", { local: true });
    const sessionId = (await phone.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd })).result.sessionId as string;
    const opened = await phone.request("session.open", { sessionId });
    expect((await phone.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
    const register = async (handle: string, region?: { x: number; y: number; width: number; height: number }) => {
      await views.catalogNative(sessionId);
      const { viewId, generation } = await views.registerNative(sessionId, handle, region);
      return { kind: "native_live", viewId, generation };
    };
    const display = (source: object) => fauxToolCall("display", { source, title: "Fixture", altText: "Sample" });
    const ask = (key: string, source: object) => fauxToolCall("decision", { action: "post", ...post(key), sources: [source] }, { id: key });
    const turn = async (...calls: ReturnType<typeof fauxToolCall>[]) => {
      gateway.script([...calls.map(call => () => fauxAssistantMessage([call], { stopReason: "toolUse" })), () => fauxAssistantMessage("Done.")]);
      const sent = await phone.request("session.prompt", { commandId: gateway.commandId(), sessionId, text: "Inspect" });
      expect(sent.ok, JSON.stringify(sent.error)).toBe(true);
      await gateway.settled(sessionId);
    };
    const screen = await register("display");
    await turn(display(screen), ask("whole-screen", screen));
    const region = await register("display", { x: 10, y: 20, width: 300, height: 250 });
    await turn(display(region), ask("area", region));
    const window = await register("window");
    await turn(ask("undisplayed", window), display(window), ask("inspect", window), ask("second", window));
    const items = (await phone.request("decision.list", { state: "open" })).result.items;
    expect(items.map((item: { key: string }) => item.key).sort()).toEqual(["inspect", "second"]);
    const [item, other] = items;
    const { entryId } = item.sources[0];
    expect(item.sources).toEqual([{ kind: "entry", sessionId, entryId, label: "View Mac window" }]);
    const { id, revision } = item;
    const context = await phone.request("decision.context", { id });
    expect(context.result.sources).toEqual([{ kind: "native_live", label: "View Mac window" }]);
    const request = { id, revision, sessionId, entryId, index: 0 };
    expect((await local.request("decision.window", request)).ok).toBe(false);
    for (const change of [{ revision: revision + 1 }, { sessionId: "other" }, { entryId: "other" }, { index: 1 }, { viewId: window.viewId }]) {
      expect((await phone.request("decision.window", { ...request, ...change })).ok).toBe(false);
    }
    const manager = gateway.registry.liveRuntime(sessionId)!.sessionManager;
    const leaf = manager.getLeafId()!;
    manager.branch(manager.getEntry(entryId)!.parentId!);
    expect((await phone.request("decision.window", request)).ok).toBe(false);
    manager.branch(leaf);
    await turn(display(window), ask("ambiguous", window));
    expect((await phone.request("decision.list", { state: "open" })).result.items).toHaveLength(2);
    expect(captures).toEqual([]);
    const lease = await phone.request("decision.window", request);
    expect(lease.result?.descriptor, JSON.stringify(lease.error)).toMatchObject({ viewId: window.viewId, generation: window.generation });
    const path = new URL(`/v1/sessions/${sessionId}/live-views/${window.viewId}/frame`, gateway.socketUrl.replace("ws:", "http:"));
    const frame = (leaseId = lease.result.leaseId) => fetch(path, { headers: { authorization: `Bearer ${gateway.token}`, "x-tron-live-lease": leaseId,
      "x-tron-live-generation": window.generation } });
    await waitFor(async () => Buffer.from(await (await frame()).arrayBuffer()).equals(jpeg), "the decision window frame");
    const second = await gateway.connect("second");
    const concurrent = await second.request("decision.window", request);
    expect(concurrent.ok).toBe(true);
    await second.close();
    await waitFor(async () => (await frame(concurrent.result.leaseId)).status === 404, "retire only the disconnected socket’s lease");
    expect((await frame()).status).toBe(200);
    expect((await phone.request("decision.get", { id })).result.state).toBe("open");
    expect((await phone.request("decision.answer", { id, revision, optionId: "alone", commandId: gateway.commandId() })).ok).toBe(true);
    expect((await frame()).status).toBe(404);
    expect((await phone.request("decision.window", request)).ok).toBe(false);
    await register("window");
    expect((await phone.request("decision.window", { ...request, id: other.id })).ok).toBe(false);
    expect(captures).toEqual(["window"]);
  });

  it("only a paired device answers a maintainer item, at its current revision; no session answers its own post; Home answers only a home choice another session posted and withdraws only a maintainer item", async () => {
    const gateway = await startLockGateway("decisions", { root: await mkdtemp("/tmp/tron-decisions-lock-"), home: true });
    onTestFinished(() => gateway.dispose());
    const ids: Record<string, string> = {};
    const call = (id: string, args: Record<string, unknown>) => fauxAssistantMessage([fauxToolCall("decision", args, { id })], { stopReason: "toolUse" });
    const answer = (key: string, id: string) => call(id, { action: "answer", id: ids[key], revision: 1, optionId: "alone" });
    const posted = (key: string, audience: string) => ({ action: "post", ...post(key, { audience: audience as "home" }) });
    gateway.script(Array.from({ length: 24 }, () => (context: TranscriptContext) => {
      const last = droppingAnyTurnFrame(context.messages as Array<{ role: string; content?: unknown }>).at(-1)!;
      if (last.role !== "user") return fauxAssistantMessage("Done.");
      const said = typeof last.content === "string" ? last.content : (last.content as Array<{ text?: string }>).map(part => part.text ?? "").join("");
      if (said === "post") return fauxAssistantMessage([
        fauxToolCall("decision", posted("for-him", "maintainer"), { id: "post-maintainer" }),
        fauxToolCall("decision", posted("for-home", "home"), { id: "post-home" }),
        fauxToolCall("decision", posted("for-him-2", "maintainer"), { id: "post-maintainer-2" }),
      ], { stopReason: "toolUse" });
      if (said === "answer own") return answer("for-home", "own");
      if (said === "answer other") return fauxAssistantMessage([fauxToolCall("decision", { action: "answer", id: ids["for-home"], revision: 1, optionId: "alone" }, { id: "other-home" }),
        fauxToolCall("decision", { action: "answer", id: ids["for-him-2"], revision: 1, optionId: "alone" }, { id: "other-maintainer" }),
        fauxToolCall("decision", { action: "withdraw", id: ids["for-him-2"], reason: "Moot" }, { id: "other-withdraw" })], { stopReason: "toolUse" });
      if (said !== "home answers") return fauxAssistantMessage("Done.");
      return fauxAssistantMessage([fauxToolCall("decision", { action: "answer", id: ids["for-him-2"], revision: 1, optionId: "alone" }, { id: "home-maintainer" }),
        fauxToolCall("decision", { action: "withdraw", id: ids["for-home"], reason: "Moot" }, { id: "home-withdraw-home" }),
        fauxToolCall("decision", { action: "answer", id: ids["for-home"], revision: 1, optionId: "together", text: "Objective: keep one landing." }, { id: "home-home" }),
        fauxToolCall("decision", { action: "withdraw", id: ids["for-him-2"], reason: "Done by the reinstall" }, { id: "home-withdraw-maintainer" })], { stopReason: "toolUse" });
    }));
    const phone = await gateway.connect("phone", { clientRole: "mobile" });
    const mac = await gateway.connect("mac", { local: true });
    const results = async (sessionId: string) => (await gateway.registry.acquire(sessionId)).canonicalSessionEntries().flatMap(entry =>
      entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "decision"
        ? [{ id: entry.message.toolCallId, error: entry.message.isError, text: (entry.message.content as Array<{ text?: string }>).map(part => part.text).join("") }] : []);
    const turn = async (sessionId: string, text: string) => {
      const opened = await phone.request("session.open", { sessionId });
      expect((await phone.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
      const prompted = await phone.request("session.prompt", { commandId: gateway.commandId(), sessionId, text });
      expect(prompted.ok, JSON.stringify(prompted)).toBe(true);
      await waitFor(async () => (await results(sessionId)).length > 0 && !(await gateway.registry.acquire(sessionId)).isBusy, `${text} settled`);
      await gateway.settled(sessionId);
    };
    const session = async () => (await phone.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd })).result.sessionId as string;
    const poster = await session(), other = await session();

    await turn(poster, "post");
    for (const result of await results(poster)) ids[{ "post-maintainer": "for-him", "post-home": "for-home", "post-maintainer-2": "for-him-2" }[result.id]!] = JSON.parse(result.text).id;
    expect(Object.keys(ids).sort()).toEqual(["for-him", "for-him-2", "for-home"]);
    expect((await phone.request("decision.list", { state: "open" })).result.items.map((item: { poster: { sessionId: string } }) => item.poster.sessionId)).toEqual([poster, poster, poster]);

    await turn(poster, "answer own");
    await turn(other, "answer other");
    const refused = [...await results(poster), ...await results(other)].filter(result => result.error).map(result => [result.id, result.text]);
    expect(refused).toEqual([["own", expect.stringMatching(/may not answer/u)], ["other-home", expect.stringMatching(/no decision/u)], ["other-maintainer", expect.stringMatching(/no decision/u)],
      ["other-withdraw", expect.stringMatching(/no decision/u)]]);

    expect(await mac.request("decision.answer", { commandId: gateway.commandId(), id: ids["for-him"], revision: 1, optionId: "alone" })).toMatchObject({ ok: false, error: { code: "auth_required" } });
    expect(await mac.request("decision.context", { id: ids["for-him"] })).toMatchObject({ ok: false, error: { code: "auth_required" } });
    expect(await phone.request("decision.answer", { commandId: gateway.commandId(), id: ids["for-him"], revision: 2, optionId: "alone" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    const commandId = gateway.commandId();
    expect((await phone.request("decision.answer", { commandId, id: ids["for-him"], revision: 1, optionId: "alone", text: "Ship it." })).result).toEqual({ state: "answered", revision: 2 });
    expect((await phone.request("decision.answer", { commandId, id: ids["for-him"], revision: 1, optionId: "alone", text: "Ship it." })).result).toEqual({ state: "answered", revision: 2 });
    expect((await phone.request("decision.get", { id: ids["for-him"] })).result.answer).toMatchObject({ optionId: "alone", text: "Ship it.", by: "maintainer" });

    const settings = JSON.parse(await readFile(join(gateway.agentDir, "settings.json"), "utf8")) as { defaultProvider: string; defaultModel: string };
    expect((await phone.request("home.designate", { commandId: gateway.commandId(), model: { provider: settings.defaultProvider, id: settings.defaultModel } })).ok).toBe(true);
    const model = `${settings.defaultProvider}/${settings.defaultModel}`;
    expect((await phone.request("settings.change", { commandId: gateway.commandId(), target: { kind: "home" },
      changes: [{ key: "model.queue[role=background]", layer: "session", op: "set", value: [model] }] })).ok).toBe(true);
    const home = (await phone.request("home.open", {})).result.sessionId as string;
    const opened = await phone.request("session.open", { sessionId: home });
    expect((await phone.request("session.sync", { sessionId: home, syncToken: opened.result.syncToken })).ok).toBe(true);
    const prompted = await phone.request("home.prompt", { commandId: gateway.commandId(), text: "home answers" });
    expect(prompted.ok, JSON.stringify(prompted)).toBe(true);
    await waitFor(async () => (await results(home)).length === 4, "Home's four calls");
    expect((await results(home)).map(result => [result.id, result.error])).toEqual([["home-maintainer", true], ["home-withdraw-home", true], ["home-home", false], ["home-withdraw-maintainer", false]]);
    expect((await phone.request("decision.get", { id: ids["for-home"] })).result).toMatchObject({ state: "answered", answer: { optionId: "together", by: "home" } });
    expect((await phone.request("decision.get", { id: ids["for-him-2"] })).result).toMatchObject({ state: "withdrawn", reason: "Done by the reinstall" });
  });
});

describe("decision delivery across a restart", () => {
  it("an answer persisted while the Gateway is down is delivered once at start, and a crash after the append is not delivered again", async () => {
    const root = await mkdtemp("/tmp/tron-decisions-delivery-");
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const start = async () => {
      const gateway = await startLockGateway("decision-delivery", { root });
      gateway.script(Array.from({ length: 8 }, () => (context: TranscriptContext) => {
        const last = droppingAnyTurnFrame(context.messages as Array<{ role: string; content?: unknown }>).at(-1)!;
        const said = last.role === "user" ? typeof last.content === "string" ? last.content : (last.content as Array<{ text?: string }>).map(part => part.text ?? "").join("") : "";
        return said === "post" ? fauxAssistantMessage([fauxToolCall("decision", { action: "post", ...post("deliver") }, { id: "post" })], { stopReason: "toolUse" })
          : fauxAssistantMessage("Noted.");
      }));
      return gateway;
    };
    const delivered = async (gateway: LockGateway, sessionId: string) => (await gateway.registry.acquire(sessionId)).canonicalSessionEntries()
      .filter(entry => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("answered by the maintainer"));

    const first = await start();
    const phone = await first.connect("phone");
    const sessionId = (await phone.request("session.create", { commandId: first.commandId(), cwd: first.cwd })).result.sessionId as string;
    const opened = await phone.request("session.open", { sessionId });
    expect((await phone.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
    expect((await phone.request("session.prompt", { commandId: first.commandId(), sessionId, text: "post" })).ok).toBe(true);
    await waitFor(async () => (await phone.request("decision.list", { state: "open" })).result.items.length === 1, "the posted decision");
    await first.settled(sessionId);
    const id = (await phone.request("decision.list", { state: "open" })).result.items[0].id as string;
    await first.dispose({ keepRoot: true });

    const offline = new DecisionStore(join(root, "tron"));
    await offline.initialize();
    await offline.answer({ by: "maintainer", deviceId: "phone", commandId: "answer-while-down" }, id, 1, "alone", "Ship it.");
    offline.dispose();

    const second = await start();
    const stored = async () => (JSON.parse(await readFile(join(root, "tron", "state", "decisions", `${id}.json`), "utf8")) as { decision: { delivery?: { state: string; entryId?: string } } }).decision;
    await waitFor(async () => (await delivered(second, sessionId)).length === 1, "the answer delivered at start");
    await second.settled(sessionId);
    await waitFor(async () => (await stored()).delivery?.state === "delivered", "the delivery receipt");
    const receipt = (await stored()).delivery!;
    expect(receipt.entryId).toBe((await delivered(second, sessionId))[0]!.id);
    await second.dispose({ keepRoot: true });

    const path = join(root, "tron", "state", "decisions", `${id}.json`);
    const envelope = JSON.parse(await readFile(path, "utf8"));
    envelope.decision.delivery = { state: "pending" };
    await writeFile(path, JSON.stringify(envelope));

    const third = await start();
    onTestFinished(() => third.dispose());
    await waitFor(async () => (await stored()).delivery?.state === "delivered", "the receipt restored from canonical proof");
    expect((await delivered(third, sessionId)).map(entry => entry.id)).toEqual([receipt.entryId]);
  });
});

describe("decision delivery into a running Home turn", () => {
  it("two answers that arrive while Home is mid-turn reach it at that turn's next steer point, each exactly once", async () => {
    const gateway = await startLockGateway("decision-steer", { home: true });
    onTestFinished(() => gateway.dispose());
    const phone = await gateway.connect("phone", { clientRole: "mobile" });
    const textOf = (message: { content?: unknown }) => typeof message.content === "string" ? message.content
      : (message.content as Array<{ text?: string }>).map(part => part.text ?? "").join("");
    const ids: string[] = [];
    const answersSeen: number[] = [];
    const notified = vi.spyOn(homeOwnerOf(gateway.registry), "notifyTrigger");
    gateway.script(Array.from({ length: 12 }, () => async (context: TranscriptContext) => {
      const messages = droppingAnyTurnFrame(context.messages as Array<{ role: string; content?: unknown }>);
      const prompt = messages.findLast(message => message.role === "user" && ["post", "work"].includes(textOf(message)));
      const opening = messages.at(-1) === prompt;
      if (prompt && textOf(prompt) === "post") return opening ? fauxAssistantMessage([
        fauxToolCall("decision", { action: "post", ...post("steer-a") }, { id: "post-a" }),
        fauxToolCall("decision", { action: "post", ...post("steer-b") }, { id: "post-b" }),
      ], { stopReason: "toolUse" }) : fauxAssistantMessage("Posted.");
      if (!prompt) return fauxAssistantMessage("Noted.");
      const after = messages.slice(messages.indexOf(prompt)).map(textOf).join("\n");
      answersSeen.push(ids.filter(id => after.includes(`Decision ${id} answered by the maintainer`)).length);
      if (!opening) return fauxAssistantMessage("Done.");
      notified.mockClear();
      for (const id of ids) expect((await phone.request("decision.answer", { commandId: gateway.commandId(), id, revision: 1, optionId: "alone" })).ok).toBe(true);
      await waitFor(() => notified.mock.calls.length >= 2, "both answers routed to Home while it runs");
      return fauxAssistantMessage([fauxToolCall("decision", { action: "list" }, { id: "list" })], { stopReason: "toolUse" });
    }));
    const settings = JSON.parse(await readFile(join(gateway.agentDir, "settings.json"), "utf8")) as { defaultProvider: string; defaultModel: string };
    expect((await phone.request("home.designate", { commandId: gateway.commandId(), model: { provider: settings.defaultProvider, id: settings.defaultModel } })).ok).toBe(true);
    expect((await phone.request("settings.change", { commandId: gateway.commandId(), target: { kind: "home" },
      changes: [{ key: "model.queue[role=background]", layer: "session", op: "set", value: [`${settings.defaultProvider}/${settings.defaultModel}`] }] })).ok).toBe(true);
    const home = (await phone.request("home.open", {})).result.sessionId as string;
    const opened = await phone.request("session.open", { sessionId: home });
    expect((await phone.request("session.sync", { sessionId: home, syncToken: opened.result.syncToken })).ok).toBe(true);

    expect((await phone.request("home.prompt", { commandId: gateway.commandId(), text: "post" })).ok).toBe(true);
    await waitFor(async () => (await phone.request("decision.list", { state: "open" })).result.items.length === 2, "Home's two posts");
    await gateway.settled(home);
    ids.push(...(await phone.request("decision.list", { state: "open" })).result.items.map((item: { id: string }) => item.id));

    expect((await phone.request("home.prompt", { commandId: gateway.commandId(), text: "work" })).ok).toBe(true);
    const decisions = async () => Promise.all(ids.map(async id => (await phone.request("decision.get", { id })).result as { delivery?: { state: string; entryId?: string } }));
    await waitFor(async () => (await decisions()).every(decision => decision.delivery?.state === "delivered"), "both answers delivered");
    await gateway.settled(home);
    expect(answersSeen).toEqual([0, 2]);
    const entries = (await gateway.registry.acquire(home)).canonicalSessionEntries();
    const delivered = ids.map(id => entries.filter(entry => entry.type === "custom_message" && JSON.stringify(entry.content).includes(`Decision ${id} answered by the maintainer`)).map(entry => entry.id));
    expect(delivered.map(found => found.length)).toEqual([1, 1]);
    expect((await decisions()).map(decision => decision.delivery?.entryId)).toEqual(delivered.map(found => found[0]));
  });
});

describe("native change cards in the Decision Center", () => {
  it("indexes a card as a tap item that only its exact tap settles, and expires an orphaned card at start", async () => {
    const root = await mkdtemp("/tmp/tron-decisions-tap-");
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const first = await startLockGateway("decision-tap", { root });
    const phone = await first.connect("phone", { clientRole: "mobile" });
    const sessionId = (await phone.request("session.create", { commandId: first.commandId(), cwd: first.cwd })).result.sessionId as string;
    const opened = await phone.request("session.open", { sessionId });
    expect((await phone.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
    const applied: string[] = [];
    const raise = async (gateway: LockGateway, name: string) => {
      const review = changeReview(name, { title: `Create ${name}`, reason: "The card test", requiresTap: true, items: [{ label: "Project", before: "Absent", after: name }] });
      const result = (await gateway.registry.acquire(sessionId)).requestChange({ review, apply: async acceptance => { applied.push(acceptance.commandId); return name; } })
        .then(value => ({ value }), error => ({ error }));
      const item = await waitFor(async () => (await phone.request("decision.list", { state: "open" })).result.items.find((row: { kind: string; title: string }) => row.kind === "tap" && row.title === `Create ${name}`), "the indexed card");
      return { item, review, result };
    };
    const { item, review, result } = await raise(first, "first");
    expect(item).toMatchObject({ kind: "tap", audience: "maintainer", tap: { sessionId, review: { digest: review.digest, requiresTap: true } } });
    expect(await phone.request("decision.answer", { commandId: first.commandId(), id: item.id, revision: 1, optionId: "approve" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const respond = (value: Record<string, unknown>) => phone.request("extension.respond", { commandId: first.commandId(), sessionId,
      interactionId: item.tap.interactionId, hostEpoch: item.tap.hostEpoch, presentationRevision: item.tap.presentationRevision, value });
    expect(await respond({ digest: "0".repeat(64), approved: true })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect((await phone.request("decision.get", { id: item.id })).result.state).toBe("open");
    expect((await respond({ digest: review.digest, approved: true })).ok).toBe(true);
    expect(await result).toEqual({ value: "first" });
    expect(applied).toHaveLength(1);
    await waitFor(async () => (await phone.request("decision.get", { id: item.id })).result.state === "answered", "the approved card settles its item");
    expect((await phone.request("decision.get", { id: item.id })).result.answer).toMatchObject({ optionId: "approve", by: "maintainer" });

    const orphan = await raise(first, "orphan");
    await first.dispose({ keepRoot: true });
    expect(await orphan.result).toMatchObject({ error: expect.anything() });
    const second = await startLockGateway("decision-tap", { root });
    onTestFinished(() => second.dispose());
    const reader = await second.connect("phone", { clientRole: "mobile" });
    expect((await reader.request("decision.get", { id: orphan.item.id })).result).toMatchObject({ state: "expired", reason: "the card expired unanswered" });
    expect((await reader.request("decision.list", { state: "open" })).result.items).toEqual([]);
    expect(applied).toHaveLength(1);
  });
});

it("a tap item still open when its process dies is expired at the next start", async () => {
  const root = await home();
  const before = new DecisionStore(root);
  await before.initialize();
  const review = changeReview("orphan", { title: "Create orphan", requiresTap: true, items: [{ label: "Project", before: "Absent", after: "orphan" }] });
  await before.openCard({ sessionId: "session-1", interactionId: "interaction-1", hostEpoch: "epoch-1", presentationRevision: 1, review });
  const [opened] = before.all();
  before.dispose();
  expect(opened).toMatchObject({ kind: "tap", state: "open" });
  const after = new DecisionStore(root);
  await after.initialize();
  onTestFinished(() => after.dispose());
  expect(after.get(opened!.id)).toMatchObject({ state: "expired", reason: "the card expired unanswered", revision: 2 });
});

it("a phone reads a large posted evidence image through the real socket", async () => {
  const { crc32, deflateSync } = await import("node:zlib");
  const { randomBytes } = await import("node:crypto");
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const side = 720;
  const header = Buffer.alloc(13); header.writeUInt32BE(side, 0); header.writeUInt32BE(side, 4); header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])));
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
  expect(png.length).toBeGreaterThan(1_400_000);
  const gateway = await startLockGateway("decision-evidence", { root: await mkdtemp("/tmp/tron-decisions-evidence-") });
  onTestFinished(() => gateway.dispose());
  await writeFile(join(gateway.cwd, "shot.png"), png);
  gateway.script(Array.from({ length: 4 }, () => (context: TranscriptContext) => {
    const last = droppingAnyTurnFrame(context.messages as Array<{ role: string; content?: unknown }>).at(-1)!;
    return last.role === "user"
      ? fauxAssistantMessage([fauxToolCall("decision", { action: "post", ...post("evidence", { evidence: [{ kind: "image", path: join(gateway.cwd, "shot.png") }] }) }, { id: "post" })], { stopReason: "toolUse" })
      : fauxAssistantMessage("Posted.");
  }));
  const phone = await gateway.connect("phone", { clientRole: "mobile" });
  const sessionId = (await phone.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd })).result.sessionId as string;
  const opened = await phone.request("session.open", { sessionId });
  expect((await phone.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
  expect((await phone.request("session.prompt", { commandId: gateway.commandId(), sessionId, text: "post" })).ok).toBe(true);
  const item = await waitFor(async () => (await phone.request("decision.list", { state: "open" })).result.items[0], "the posted decision");
  await gateway.settled(sessionId);
  const image = item.evidence[0] as { name: string; bytes: number };
  const read = await phone.request("decision.evidence", { id: item.id, name: image.name });
  expect(read.ok, JSON.stringify(read.error)).toBe(true);
  expect(Buffer.from(read.result.data, "base64").length).toBe(image.bytes);
});
