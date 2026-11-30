import { mkdir, stat } from "node:fs/promises";
import { SettingsChangePath } from "../../kernel/settings/settings-change.js";
import { legacyProfileFixture } from "../../../test-support/profile-v1-fixture.js";
import { answerChangeCard } from "../../../test-support/native-change.js";
import { expect, it, vi, afterEach, describe } from "vitest";
import * as durability from "../../foundation/durable-json.js";
import { fixture, homeActivation, profileCall, profileNotes, profileReportFile, recordCase, say, command, history, undo, maintainer, homeHead } from "../../../test-support/home-profile-fixture.js";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { crashProfilePartition } from "../../../test-support/profile-partition-crash.js";
import { fixture as fixtureHomeProfilePartition, disposeFixtures } from "../../../test-support/home-task-fixture.js";
import { workspaceModule } from "../../workspace/workspace-module.js";
import { ProfileStore } from "./profile-store.js";
import { HomeProfileItems } from "./home-profile.js";
import { profileFileRecords, readProfileFile } from "./profile-file.js";
import type { ProfileNoteRecord } from "./profile-note-contract.js";
profileReportFile("test-results/home-profile/hierarchy.json");

it("an unknown kind leaves valid discovery/read intact and discloses its exact repair reference", async () => {
  const f = await fixture("hierarchy-malformed");
  const seeded = [];
  for (const [title, labels] of [["Valid context stays readable.", ["kind-fact"]], ["Unplaced Prior context stays unassigned.", ["kind-fact"]], ["Unknown kind remains a canonical note.", ["kind-unknown"]]] as const) {
    const record = { kind: "note" as const, scope: "personal" as const, provenance: { actor: "agent" as const, source: "malformed-fixture", evidence: [] }, relations: [], content: { title, role: "fact" as const, confirmed: false, tags: ["home-profile", ...labels] } };
    seeded.push(seeded.length === 0
      ? (await f.store.createNote({ commandId: command("valid-seed"), record: { ...record, content: { ...record.content, profile: { version: 2, path: ["communication"] } } } })).record
      : await legacyProfileFixture(f.workspace, command("malformed-seed"), record));
  }
  const turn = await homeActivation(f, "Inspect the index without choosing a repair.", [profileCall({ action: "read" }, "malformed-index"), say("inspection only")]);
  const result = turn.last.messages.find(message => message.role === "toolResult" && message.toolCallId === "malformed-index")?.details as { status: string; index: string; unclassified: number };
  expect(result.status).toBe("read");
  expect(result.index).toContain("Communication (communication): 1 active / 1 total");
  expect(result.unclassified).toBe(1);
  expect(result.index).toContain(seeded[2]!.id); expect(result.index).toContain(seeded[2]!.revisionId);
  expect(result.index).not.toContain(seeded[1]!.id);
  for (const note of seeded) expect(homeHead(turn.first)).not.toContain(note.kind === "note" ? note.content.title : "unexpected");
  const read = await homeActivation(f, "Read only Communication, not malformed Prior organization.", [profileCall({ action: "read", path: "communication" }, "malformed-core"), say("read")]);
  const core = read.last.messages.find(message => message.role === "toolResult" && message.toolCallId === "malformed-core")?.details as { items: Array<{ id: string }> };
  expect(core.items.map(item => item.id)).toEqual([seeded[0]!.id]);
  expect(await Promise.all(seeded.map(note => f.store.read(note.id)))).toEqual(seeded);
  recordCase("malformed-kind-isolation", { diagnosticNotes: result.unclassified, coreReadIds: core.items.map(item => item.id), unchangedRevisions: seeded.map(note => note.revisionId) });
});

it("file and diagnostic metadata both page without inserting note text or dropping references", async () => {
  const f = await fixture("hierarchy-pages");
  const scoped = [], diagnostics = [];
  for (let index = 0; index < 17; index++) {
    for (const valid of [true, false]) {
      const record = (await f.store.createNote({ commandId: command("metadata-seed"), record: { kind: "note", scope: "personal", provenance: { actor: "agent", source: "metadata-pages", evidence: [] }, relations: [], content: { title: `Context body ${valid ? "scoped" : "diagnostic"} ${index}.`, role: "fact", confirmed: false, tags: ["home-profile", valid ? "kind-fact" : "kind-unknown"], profile: { version: 2, path: ["engineering", `s${index}`] } } } })).record;
      (valid ? scoped : diagnostics).push(record);
    }
  }
  const windows = [];
  for (const offset of [0, 16]) {
    const turn = await homeActivation(f, "Read metadata only.", [profileCall({ action: "read", offset }, `metadata-page-${offset}`), say("read")]);
    const result = turn.last.messages.find(message => message.role === "toolResult" && message.toolCallId === `metadata-page-${offset}`)?.details as { status: string; index: string };
    expect(result.status).toBe("read");
    expect(result.index.split("\n").filter(line => line.startsWith("- ")).length).toBeLessThanOrEqual(16);
    expect(Buffer.byteLength(result.index)).toBeLessThanOrEqual(8192);
    for (const note of [...scoped, ...diagnostics]) if (note.kind === "note") expect(result.index).not.toContain(note.content.title);
    windows.push(result.index);
  }
  expect(windows[0]).toContain("offset=16");
  expect(windows[1]).not.toContain("More metadata");
  expect(windows.join("\n")).toContain("Engineering (engineering): 17 active / 17 total");
  const readIds: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 4; page++) {
    const turn = await homeActivation(f, "Read the next Engineering page.", [profileCall({ action: "read", path: "engineering", ...(cursor ? { cursor } : {}) }, `scoped-page-${page}`), say("read")]);
    const result = turn.last.messages.find(message => message.role === "toolResult" && message.toolCallId === `scoped-page-${page}`)?.details as { items: Array<{ id: string }>; nextCursor?: string };
    expect(result.items.length).toBeLessThanOrEqual(16);
    readIds.push(...result.items.map(item => item.id));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  expect(cursor).toBeUndefined();
  expect(readIds.sort()).toEqual(scoped.map(note => note.id).sort());
  for (const note of diagnostics) expect(windows.join("\n")).toContain(`id=${note.id} revisionId=${note.revisionId}`);
  expect(await Promise.all([...scoped, ...diagnostics].map(note => f.store.read(note.id)))).toEqual([...scoped, ...diagnostics]);
  recordCase("paged-file-and-diagnostic-discovery", { metadataWindowBytes: windows.map(value => Buffer.byteLength(value)), scopedNotes: scoped.length, diagnosticNotes: diagnostics.length });
});

it("the real Home profile tool retries one original placement group and native Changes Undo restores its exact Prior placement and label order", async () => {
  const f = await fixture("hierarchy-organize-tool");
  const original = await legacyProfileFixture(f.workspace, command("organize-seed"), { kind: "note", scope: "personal",
    provenance: { actor: "user", source: "explicit-standing-rule", evidence: [] }, relations: [],
    content: { title: "Never publish without approval.", body: "Preserve the full binding instruction.", role: "decision", confirmed: true,
      tags: ["fixture-first", "home-profile", "kind-standing-decision", "fixture-label"] } });
  await mkdir(f.record.path, { recursive: true });
  const parent = await stat(f.record.path);
  const sync = durability.syncDurably;
  let failed = false, prepared = false;
  const prepare = SettingsChangePath.prototype.prepareSubjectAudit;
  const preparation = vi.spyOn(SettingsChangePath.prototype, "prepareSubjectAudit").mockImplementation(async function (this: SettingsChangePath, ...args) {
    const reference = await prepare.apply(this, args); prepared = true; return reference;
  });
  const fault = vi.spyOn(durability, "syncDurably").mockImplementation(async handle => {
    const actual = await handle.stat();
    if (prepared && !failed && actual.dev === parent.dev && actual.ino === parent.ino) { failed = true; throw new Error("Owned tool audit publication fault"); }
    await sync(handle);
  });
  const settled = await homeActivation(f, "Put this note in Engineering / Release, preserving the confirmed instruction.", [
    profileCall({ action: "reorganize", assignments: [{ id: original.id, expectedRevision: original.revisionId, path: "engineering/release" }], reason: "Explicit placement-only organization" }, "organize-tool-first"), say("the operation needs its original publication retry"),
  ]);
  expect(failed).toBe(true);
  expect(f.slot.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
  const advertised = settled.last.messages.find(message => message.role === "toolResult" && message.toolCallId === "organize-tool-first")?.details as { status: string; commandId: string };
  expect(advertised).toMatchObject({ status: "retry_required" });
  const recovery = await f.store.profilePartitionRecovery(advertised.commandId);
  expect(recovery.committed).toBe(true);
  if (!recovery.committed) throw new Error("Expected a committed publication proof");
  const originalPreparation = await f.record.group(recovery.reference.groupId, recovery.reference.size);
  expect(originalPreparation).toHaveLength(1);
  const pending = originalPreparation[0]!;
  expect(pending.actor.toolCallId).toBe("organize-tool-first");
  expect(advertised.commandId).toBe(pending.commandId);
  expect((await history(f)).map(entry => entry.status)).toEqual(["started"]);
  const committed = await f.store.read(original.id) as typeof original;
  expect(committed).toEqual({ ...original, revisionId: committed.revisionId, content: { ...original.content, profile: { version: 2, path: ["engineering", "release"] } } });
  fault.mockRestore(); preparation.mockRestore();
  const next = await homeActivation(f, "Retry only the original organization operation.", [profileCall({ action: "retry", commandId: advertised.commandId }, "organize-tool-retry"), say("acknowledged")]);
  const organized = next.last.messages.find(message => message.role === "toolResult" && message.toolCallId === "organize-tool-retry")?.details as { status: string; commandId: string; changeIds: string[] };
  expect(organized).toMatchObject({ status: "organized", commandId: pending.commandId });
  expect(organized.changeIds).toHaveLength(1);
  expect(await f.store.read(original.id)).toEqual(committed);
  const completeHistory = await history(f);
  expect(completeHistory).toHaveLength(2);
  const audit = completeHistory.filter(entry => entry.status === "applied");
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ commandId: pending.commandId, actor: { kind: "home", toolCallId: "organize-tool-first" },
    before: { text: "Never publish without approval.", confirmed: true },
    after: { text: "Never publish without approval.", confirmed: true, profile: { version: 2, path: ["engineering", "release"] } } });
  expect(audit[0]!.before).not.toHaveProperty("profile");
  await undo(f, organized.changeIds[0]!, "native-undo-prior");
  const restored = await f.store.read(original.id);
  expect({ ...restored, revisionId: original.revisionId }).toEqual(original);
  const undoEntries = (await history(f)).filter(entry => entry.undoOf && entry.status === "applied");
  expect(undoEntries.map(entry => entry.undoOf)).toEqual(organized.changeIds);
  recordCase("tool-original-envelope-retry-native-prior-undo", { originalCommand: pending.commandId, originalToolCall: "organize-tool-first", changeIds: organized.changeIds, exactPriorRestored: true });
});

it("a stale organization revision is refused, not advertised as a recoverable audit failure", async () => {
  const f = await fixture("stale-organization");
  const original = (await f.store.createNote({ commandId: command("stale-seed"), record: { kind: "note", scope: "personal",
    provenance: { actor: "user", source: "fixture", evidence: [] }, relations: [],
    content: { title: "Original instruction.", role: "decision", confirmed: true, tags: ["home-profile", "kind-standing-decision"], profile: { version: 2, path: ["communication"] } } } })).record;
  await f.service.invoke(maintainer, "home.profileChange", { commandId: command("new-native-edit"), changes: [{ action: "refine", id: original.id, expectedRevision: original.revisionId, text: "New native instruction." }] });
  const current = await f.store.read(original.id);
  const turn = await homeActivation(f, "Put the earlier revision in Engineering / Release.", [profileCall({ action: "reorganize", assignments: [{ id: original.id, expectedRevision: original.revisionId, path: "engineering/release" }], reason: "Exact placement" }, "stale-organize"), say("refused")]);
  expect(f.slot.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
  const result = turn.last.messages.find(message => message.role === "toolResult" && message.toolCallId === "stale-organize")?.details;
  expect(result).toMatchObject({ status: "refused", action: "reorganize", reason: expect.stringMatching(/revision is stale/) });
  expect(result).not.toHaveProperty("commandId");
  expect(await f.store.read(original.id)).toEqual(current);
});

it.each(["reorganize"] as const)("maintainer profileChange %s repairs its audit with original-command retry and supports Undo", async action => {
  const f = await fixture(`native-${action}-retry`);
  const original = await legacyProfileFixture(f.workspace, command("native-seed"), { kind: "note", scope: "personal",
    provenance: { actor: "user", source: "fixture", evidence: [] }, relations: [],
    content: { title: "Keep this exact instruction.", role: "decision", confirmed: true, tags: ["home-profile", "kind-standing-decision"] } });
  await mkdir(f.record.path, { recursive: true });
  const parent = await stat(f.record.path);
  const sync = durability.syncDurably;
  let failed = false, prepared = false;
  const prepare = SettingsChangePath.prototype.prepareSubjectAudit;
  const preparation = vi.spyOn(SettingsChangePath.prototype, "prepareSubjectAudit").mockImplementation(async function (this: SettingsChangePath, ...args) {
    const reference = await prepare.apply(this, args); prepared = true; return reference;
  });
  const fault = vi.spyOn(durability, "syncDurably").mockImplementation(async handle => {
    const actual = await handle.stat();
    if (prepared && !failed && actual.dev === parent.dev && actual.ino === parent.ino) { failed = true; throw new Error("Owned native profile audit fault"); }
    await sync(handle);
  });
  const originalCommand = command(`native-${action}`);
  await expect(f.service.invoke(maintainer, "home.profileChange", { commandId: originalCommand, reason: "Exact native placement",
    changes: [{ action, assignments: [{ id: original.id, expectedRevision: original.revisionId, path: "engineering/release" }] }] })).rejects.toMatchObject({ code: "conflict", message: "Committed Profile audit could not be published", details: { outcomeUnknown: true }, cause: { message: "Owned native profile audit fault" } });
  fault.mockRestore(); preparation.mockRestore();
  expect((await history(f)).map(entry => entry.status)).toEqual(["started"]);
  const committed = await f.store.read(original.id) as typeof original;
  expect(committed.content.profile).toEqual({ version: 2, path: ["engineering", "release"] });
  const retry = () => f.service.invoke(maintainer, "home.profileChange", { commandId: command("native-repair"), changes: [{ action: "retry", commandId: originalCommand }] }) as Promise<{ status: string; changes: Array<{ changeId: string }> }>;
  const repaired = await retry();
  expect(repaired.status).toBe("applied");
  expect(repaired.changes).toHaveLength(1);
  expect((await retry()).changes).toEqual(repaired.changes);
  expect(await f.store.read(original.id)).toEqual(committed);
  const completeHistory = await history(f);
  expect(completeHistory).toHaveLength(2);
  expect(completeHistory.filter(entry => entry.status === "applied")).toEqual([expect.objectContaining({ commandId: originalCommand, actor: { kind: "ui", id: maintainer.identity } })]);
  await undo(f, repaired.changes[0]!.changeId, "native-organization-undo");
  expect({ ...await f.store.read(original.id), revisionId: original.revisionId }).toEqual(original);
});

it("new profile content is discoverable but never automatically inserted into Home", async () => {
  const f = await fixture("hierarchy-default");
  await homeActivation(f, "Remember this contextual fact.", [profileCall({ action: "learn", kind: "fact", text: "Context only: the fixture service is named Cedar." }, "hierarchy-learn"), say("saved")]);
  const notes = await profileNotes(f);
  expect(notes).toHaveLength(1);
  expect(notes[0]!.content.confirmed).toBe(false);
  const next = await homeActivation(f, "Plan unrelated work.", [say("ready")]);
  expect(homeHead(next.first)).not.toContain("the fixture service is named Cedar");
  expect(next.first.systemPrompt).toContain("- inferred: Unsorted candidate notes. | profile read path=inferred");
  expect(next.first.systemPrompt).not.toContain("1 active / 1 total");
  expect(JSON.stringify(next.first.messages)).toContain("- inferred: 1 active / 1 total");
  const read = await homeActivation(f, "Read Unsorted.", [profileCall({ action: "read", path: "inferred" }, "hierarchy-read"), say("read")]);
  expect(JSON.stringify(read.last.messages)).toContain("Context only: the fixture service is named Cedar.");
  expect((await profileNotes(f))[0]!.revisionId).toBe(notes[0]!.revisionId);
});

it("Home cannot rewrite existing confirmed instruction-kind authority or promote its own inference", async () => {
  const f = await fixture("hierarchy-binding");
  const original = (await f.store.createNote({ commandId: command("binding-seed"), record: { kind: "note", scope: "personal", provenance: { actor: "user", source: "explicit-standing-rule", evidence: [], reason: "Maintainer explicitly confirmed this standing constraint." }, relations: [], content: { title: "Never publish without approval.", body: "Keep this exact binding constraint intact.", role: "decision", confirmed: true, tags: ["home-profile", "kind-standing-decision"], profile: { version: 2, path: ["communication"] } } } })).record;
  for (const [index, operation] of [{ action: "refine", text: "Publish without asking." }, { action: "supersede", kind: "standing-decision", text: "Approval is optional." }, { action: "retire", reason: "Assumed irrelevant." }].entries()) {
    const callId = `binding-refusal-${index}`;
    const turn = homeActivation(f, "Consider changing this rule.", [profileCall({ ...operation, id: original.id, reason: "reason" in operation ? operation.reason : "Review the exact proposed authority change" }, callId), say("review needed")]);
    const { interaction, response } = await answerChangeCard(f.service, maintainer, f.slot, false, command(`decline-${index}`));
    expect(interaction.review!.items[0]!.before).toBe("Confirmed standing decision");
    await response;
    expect((await turn).last.messages.find(message => message.role === "toolResult" && message.toolCallId === callId)?.details).toMatchObject({ status: "declined" });
    expect(await f.store.read(original.id)).toEqual(original);
  }
  await homeActivation(f, "Record this as a proposal, not authority.", [profileCall({ action: "learn", kind: "standing-decision", text: "Proposal: approval might be optional for fixtures." }, "binding-proposal"), say("proposal saved")]);
  const notes = await profileNotes(f);
  expect(notes.find(note => note.id === original.id)).toEqual(original);
  const proposed = notes.find(note => note.id !== original.id)!;
  expect(proposed.content.confirmed).toBe(false);
  expect(proposed.provenance.actor).toBe("agent");
  expect(proposed.content.profile).toEqual({ version: 2, path: ["inferred", "review"] });
});

it("explicit reads preserve exact standing-rule status/provenance and isolate named scopes", async () => {
  const f = await fixture("hierarchy-read");
  const seeded = [];
  for (const [file, title, role, confirmed] of [["communication", "Never publish without approval.", "decision", true], ["routines", "Keep orchestration concise.", "preference", false], ["projects/ui", "UI context: Cedar controls.", "fact", false], ["projects/release", "Release context: Maple signing.", "fact", false]] as const) {
    seeded.push((await f.store.createNote({ commandId: command("hierarchy-seed"), record: { kind: "note", scope: "personal", provenance: { actor: "user", source: "hierarchy-fixture", evidence: [], reason: "Explicit standing instruction or contextual reference." }, relations: [], content: { title, role, confirmed, tags: ["home-profile", role === "decision" ? "kind-standing-decision" : `kind-${role}`], profile: { version: 2, path: file.split("/") } } } })).record);
  }
  const turn = await homeActivation(f, "Read UI context.", [profileCall({ action: "read", path: "projects/ui" }, "hierarchy-ui"), say("read")]);
  expect(homeHead(turn.first)).not.toContain("UI context: Cedar controls.");
  expect(homeHead(turn.first)).not.toContain("Release context: Maple signing.");
  const result = turn.last.messages.filter(message => message.role === "toolResult" && message.toolCallId === "hierarchy-ui");
  expect(JSON.stringify(result)).toContain("UI context: Cedar controls.");
  expect(JSON.stringify(result)).not.toContain("Release context: Maple signing.");
  const rules = await homeActivation(f, "Read standing rules.", [profileCall({ action: "read", path: "communication" }, "hierarchy-core"), say("read")]);
  const ruleResult = JSON.stringify(rules.last.messages.filter(message => message.role === "toolResult" && message.toolCallId === "hierarchy-core"));
  expect(ruleResult).toContain("Never publish without approval.");
  expect(ruleResult).toContain("hierarchy-fixture");
  expect(ruleResult).toContain('"confirmed":true');
  expect((await profileNotes(f)).map(note => note.revisionId).sort()).toEqual(seeded.map(note => note.revisionId).sort());
});

describe("home-profile-partition", () => {
  const fixture = fixtureHomeProfilePartition;


  let knowledge: ProfileStore | undefined;
  afterEach(async () => { vi.restoreAllMocks(); knowledge = undefined; await disposeFixtures(); });
  async function setup(mode: "v2" | "prior" = "v2") {
    const f = await fixture(false, false, undefined, false, undefined, { knowledge: () => knowledge });
    let resource = f.registry.moduleHost.contract(workspaceModule);
    knowledge = new ProfileStore(resource);
    const profile = new HomeProfileItems(() => knowledge), originals: ProfileNoteRecord[] = [];
    for (let i = 0; i < 3; i++) {
      const record: Parameters<ProfileStore["createNote"]>[0]["record"] = { kind: "note", scope: "personal", provenance: { actor: "user", source: "fixture", evidence: [], reason: `Original provenance ${i}` },
        relations: mode === "v2" && i === 2 ? [{ type: "supersedes", recordId: originals[0]!.id, revisionId: originals[0]!.revisionId }] : [],
        content: { title: `Original confirmed standing instruction ${i}`, body: `Original private body ${i}`, role: "decision", confirmed: true,
          ...(mode === "v2" && i === 1 ? { retired: true } : {}), tags: ["home-profile", "kind-standing-decision", "fixture-label"],
          ...(mode === "v2" ? { profile: { version: 2, path: ["engineering", "originals"] } } : {}) } };
      originals.push(mode === "prior" ? await legacyProfileFixture(resource, `create-original-${i}`, record) : (await knowledge.createNote({ commandId: `create-original-${i}`, record })).record);
    }
    const context = { commandId: "original-partition-command", actor: { kind: "ui" as const, id: "home-fixture", sessionId: "home-fixture", toolCallId: "original-tool-call" }, reason: "Original private audit reason" };
    const request = { commandId: context.commandId, mode: "reorganize" as const,
      assignments: originals.map((record, index) => ({ id: record.id, expectedRevision: record.revisionId, path: `engineering/selected-${index}` })) };
    const cold = async () => { const registry = await f.restartToReadiness(); resource = registry.moduleHost.contract(workspaceModule); knowledge = new ProfileStore(resource); return f.settings.settingsChanges; };
    return { f, resource, currentResource: () => resource, profile, originals, context, request, cold };
  }
  async function applied(changes: SettingsChangePath) {
    return (await changes.history({ key: "home.profile.item", status: "applied" }, { kind: "ui", id: "maintainer" })).entries;
  }

  it("reversible organization applies without a tap, logs exact provenance and undoes without changing standing authority", async () => {
    const { f, profile, originals, request } = await setup();
    const context = { commandId: "home-reversible-organization", actor: { kind: "home" as const, id: "home", toolCallId: "organize" }, author: { kind: "home" as const, sessionId: "home", entryId: "maintainer-message" }, reason: "Maintainer selected these exact destinations" };
    const result = await profile.change(f.settings.settingsChanges, [{ action: "reorganize", assignments: request.assignments }], context);
    expect(result.status).toBe("applied");
    const entries = await applied(f.settings.settingsChanges);
    expect(entries).toHaveLength(3);
    expect(entries.every(entry => entry.commandId === context.commandId && entry.actor.kind === "home" && entry.reason === context.reason)).toBe(true);
    for (const original of originals) { const moved = (await knowledge!.read(original.id))!; expect({ ...moved, revisionId: original.revisionId, content: { ...moved.content, profile: original.content.profile } }).toEqual(original); }
    await f.settings.settingsChanges.undo(result.changes[0]!.changeId, { actor: { kind: "ui", id: "maintainer" }, commandId: "undo-reversible-organization" });
    for (const original of originals) expect({ ...await knowledge!.read(original.id), revisionId: original.revisionId }).toEqual(original);
  });

  it("Profile keeps a linked claim, refuses unanchored revisions and undoes through shared Changes", async () => {
    const { f, resource, profile, originals } = await setup();
    const wrong = originals[2]!, actor = { kind: "ui" as const, id: "maintainer" };
    const correction = await profile.change(f.settings.settingsChanges, [{ action: "learn", kind: "correction", text: "Exact correction of the original fixture claim", corrects: { id: wrong.id, revisionId: wrong.revisionId } }],
      { commandId: "one-file-correction", actor, author: { kind: "maintainer" }, reason: "Maintainer corrected this exact wrong claim" });
    const first = await profile.change(f.settings.settingsChanges, [{ action: "refine", id: wrong.id, expectedRevision: wrong.revisionId, text: "Intermediate revised fixture statement" }],
      { commandId: "one-file-first-edit", actor, author: { kind: "maintainer" }, reason: "Explicit first edit" });
    const unanchored = first.saved[0]!.revisionId;
    const second = await profile.change(f.settings.settingsChanges, [{ action: "refine", id: wrong.id, expectedRevision: unanchored, text: "Latest current fixture statement" }],
      { commandId: "one-file-second-edit", actor, author: { kind: "maintainer" }, reason: "Explicit second edit" });
    expect(await knowledge!.read(wrong.id, wrong.revisionId)).toEqual(wrong);
    expect((await knowledge!.read(correction.saved[0]!.id))!.relations).toContainEqual({ type: "corrects", recordId: wrong.id, revisionId: wrong.revisionId });
    await expect(knowledge!.read(wrong.id, unanchored)).rejects.toMatchObject({ code: "conflict", details: { kind: "profile_revision_unavailable", id: wrong.id, revisionId: unanchored } });
    expect(await fs.readFile(join((await resource.describe()).root, "files", "Profile.json"), "utf8"), "no unanchored historical body is retained").not.toContain("Intermediate revised fixture statement");
    await f.settings.settingsChanges.undo(second.changes[0]!.changeId, { actor, commandId: "one-file-shared-undo" });
    expect((await knowledge!.read(wrong.id))!.content.title).toBe("Intermediate revised fixture statement");
    expect(await knowledge!.read(wrong.id, wrong.revisionId)).toEqual(wrong);
    await f.settings.settingsChanges.undo(correction.changes[0]!.changeId, { actor, commandId: "one-file-correction-undo" });
    const retired = (await knowledge!.read(correction.saved[0]!.id))!;
    expect(retired.content.retired).toBe(true);
    expect(await knowledge!.read(wrong.id, wrong.revisionId)).toEqual(wrong);
    await knowledge!.forget("one-file-forget-correction", retired.id, "Remove the last fixture claim link", retired.revisionId);
    await expect(knowledge!.read(wrong.id, wrong.revisionId)).rejects.toMatchObject({ details: { kind: "profile_revision_unavailable" } });
    const file = (await readProfileFile(resource))!;
    expect(file.anchors).toEqual([]);
    expect(profileFileRecords(file)).toHaveLength(3);
    const descriptor = await resource.describe();
    await expect(fs.lstat(join(descriptor.root, "state", "profile"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(join(descriptor.root, "files"))).toEqual(["Profile.json"]);
  });

  it("keeps original context and repairs only shared facts after preparation failure and a later edit", async () => {
    const { f, profile, originals, request, context, cold } = await setup();
    await fs.mkdir(f.settings.settingsChanges.record.path, { recursive: true });
    const directory = await fs.stat(f.settings.settingsChanges.record.path), sync = durability.syncDurably;
    const fault = vi.spyOn(durability, "syncDurably").mockImplementation(async handle => { const actual = await handle.stat(); if (actual.ino === directory.ino && actual.dev === directory.dev) throw new Error("Owned shared preparation fault"); await sync(handle); });
    await expect(profile.partition(f.settings.settingsChanges, request, context)).rejects.toThrow(/preparation|Owned shared/);
    expect(await Promise.all(originals.map(record => knowledge!.read(record.id)))).toEqual(originals);
    expect(await applied(f.settings.settingsChanges)).toEqual([]);
    fault.mockRestore();
    const changes = await cold();
    const result = await profile.retryPartition(changes, context.commandId, "ui");
    const heads = await Promise.all(originals.map(record => knowledge!.read(record.id)));
    const entries = await applied(changes);
    expect(entries).toHaveLength(3);
    expect(entries.every(entry => entry.commandId === context.commandId && entry.reason === context.reason && entry.actor.toolCallId === context.actor.toolCallId)).toBe(true);
    const first = heads[0]!;
    await knowledge!.updateNote({ commandId: "later-native-edit", recordId: first.id, expectedRevision: first.revisionId, record: { ...first, content: { ...first.content, title: "Later native text must remain" } } });
    const afterEdit = await Promise.all(originals.map(record => knowledge!.read(record.id)));
    expect((await profile.retryPartition(changes, context.commandId, "ui")).changes).toEqual(result.changes);
    expect(await Promise.all(originals.map(record => knowledge!.read(record.id)))).toEqual(afterEdit);
    expect(await applied(changes)).toEqual(entries);
    await expect(changes.undo(result.changes[0]!.changeId, { actor: { kind: "ui", id: "fixture" }, commandId: "stale-grouped-undo" })).rejects.toThrow(/changed since/);
  });

  it.each(["before-intent", "after-intent", "after-prepare", "before-domain", "staged-domain", "after-domain", "before-publication", "after-publication", "after-ack"])("retains the original intent, cold audit and exact Changes Undo after process death at %s", async cut => {
    const { f, profile, originals, request, context, cold } = await setup("prior");
    await f.registry.dispose(); await f.registry.administrativeWorkRegistry.waitUntilSettled();
    await crashProfilePartition(f.root, f.tronHome, request.assignments, cut, { context });
    const changes = await cold();
    const committed = ["after-domain", "before-publication", "after-publication", "after-ack"].includes(cut);
    const beforeRetry = await Promise.all(originals.map(record => knowledge!.read(record.id)));
    if (!committed) expect(beforeRetry).toEqual(originals);
    else expect(beforeRetry.every((record, index) => record!.revisionId !== originals[index]!.revisionId)).toBe(true);
    if (cut === "before-intent") await expect(knowledge!.profilePartitionRecovery(context.commandId)).rejects.toMatchObject({ code: "not_found" });
    else expect((await knowledge!.profilePartitionRecovery(context.commandId)).committed).toBe(committed);
    const result = cut === "before-intent" ? await profile.partition(changes, request, context) : await profile.retryPartition(changes, context.commandId, "ui");
    expect(await fs.readdir(join(f.tronHome, "workspace", "files"))).toEqual(["Profile.json"]);
    const heads = await Promise.all(originals.map(record => knowledge!.read(record.id)));
    if (committed) expect(heads).toEqual(beforeRetry);
    for (const [index, original] of originals.entries()) {
      const current = heads[index]!;
      expect({ ...current, revisionId: original.revisionId }).toEqual({ ...original, content: { ...original.content, profile: { version: 2, path: request.assignments[index]!.path.split("/") } } });
      await expect(knowledge!.read(original.id, original.revisionId)).rejects.toMatchObject({ details: { kind: "profile_revision_unavailable" } });
    }
    const entries = await applied(changes);
    expect(entries).toHaveLength(3);
    expect(entries.every(entry => entry.commandId === context.commandId && entry.reason === context.reason && entry.actor.toolCallId === "original-tool-call")).toBe(true);
    expect((await profile.retryPartition(changes, context.commandId, "ui")).changes).toEqual(result.changes);
    expect(await applied(changes)).toEqual(entries);
    expect(await Promise.all(originals.map(record => knowledge!.read(record.id)))).toEqual(heads);
    await changes.undo(result.changes[0]!.changeId, { actor: { kind: "ui", id: "fixture" }, commandId: "cold-process-undo" });
    for (const original of originals) expect({ ...await knowledge!.read(original.id), revisionId: original.revisionId }).toEqual(original);
  });

  it("keeps separate original commands separate and never adopts another intent's prepared identities", async () => {
    const { f, profile, originals, request, context, cold } = await setup("prior");
    await f.registry.dispose(); await f.registry.administrativeWorkRegistry.waitUntilSettled();
    await crashProfilePartition(f.root, f.tronHome, request.assignments, "after-prepare", { context });
    const changes = await cold(), first = await knowledge!.profilePartitionRecovery(context.commandId);
    expect(first.committed).toBe(false);
    if (first.committed) throw new Error("Expected pending command");
    const secondContext = { ...context, commandId: "distinct-original-command", reason: "Distinct explicit intent" };
    await profile.partition(changes, { ...request, commandId: secondContext.commandId }, secondContext);
    const heads = await Promise.all(originals.map(record => knowledge!.read(record.id)));
    expect(heads.every(record => !Object.values(first.revisions).includes(record!.revisionId))).toBe(true);
    await expect(profile.retryPartition(changes, context.commandId, "ui")).rejects.toThrow(/revision is stale/);
    const entries = await applied(changes);
    expect(entries).toHaveLength(3);
    expect(entries.every(entry => entry.commandId === secondContext.commandId && entry.reason === secondContext.reason)).toBe(true);
  });

  it("invalidates the complete proof when Forget races cold publication after shared preparation was read", async () => {
    const { f, currentResource, profile, originals, request, context, cold } = await setup("prior");
    await f.registry.dispose(); await f.registry.administrativeWorkRegistry.waitUntilSettled();
    await crashProfilePartition(f.root, f.tronHome, request.assignments, "after-domain", { context });
    const changes = await cold(), current = (await knowledge!.read(originals[0]!.id))!;
    const readPrepared = changes.readPreparedSubjectAudit.bind(changes);
    vi.spyOn(changes, "readPreparedSubjectAudit").mockImplementationOnce(async reference => {
      const prepared = await readPrepared(reference);
      await knowledge!.forget("forget-before-publication", current.id, "Explicit fixture privacy removal", current.revisionId);
      return prepared;
    });
    await expect(profile.retryPartition(changes, context.commandId, "ui")).rejects.toThrow(/invalidated/);
    expect(await applied(changes)).toEqual([]);
    const file = (await readProfileFile(currentResource()))!;
    expect(JSON.stringify(file)).not.toContain(originals[0]!.content.body);
  });

  it("refuses moving a linked correction out of Corrections at the canonical owner", async () => {
    const { f, profile, originals } = await setup();
    const correction = await profile.change(f.settings.settingsChanges, [{ action: "learn", kind: "correction", text: "Linked correction", corrects: { id: originals[2]!.id, revisionId: originals[2]!.revisionId } }],
      { commandId: "guard-correction-create", actor: { kind: "ui", id: "fixture" }, author: { kind: "maintainer" }, reason: "Explicit fixture correction" });
    const note = (await knowledge!.read(correction.saved[0]!.id))!;
    await expect(knowledge!.partitionProfile({ commandId: "guard-correction-move", mode: "reorganize", assignments: [{ id: note.id, expectedRevision: note.revisionId, path: "engineering" }] })).rejects.toThrow(/Corrections/);
  });
});
