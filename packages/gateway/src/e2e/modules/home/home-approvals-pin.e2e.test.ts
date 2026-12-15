import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { disposeFixtures, fixture, releaseHome } from "../../../../test-support/home-task-fixture.js";
import { displayOwnerOf, homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { answerChangeCard } from "../../../../test-support/native-change.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { approvalsDigest, pinApprovals, pinnedApprovals } from "../../../kernel/resources/approvals-pin.js";
import { runGit } from "../../../util/git-inspection.js";
import contextSeed from "../../../admin/context-seed.json" with { type: "json" };
import { CommandReceiptStore } from "../../../transport/command-receipts.js";
import { GatewayService, type ClientContext, type GatewayServiceDependencies } from "../../../transport/gateway-service.js";

afterEach(async () => { await disposeFixtures(); });

const phone = { id: "phone", identity: "device:phone", isLocal: false, isSubscribed: () => true, isRevoked: () => false } as unknown as ClientContext;

it("asks to approve the seeded Approvals list on a fresh home's first Home turn", async () => {
  const f = await fixture();
  const service = new GatewayService({ display: displayOwnerOf(f.registry), config: { tronHome: f.tronHome, agentDir: f.agentDir },
    modelRuntime: f.gateway, trust: f.trust, settingsModel: f.settings.settingsModel, settingsChanges: f.settings.settingsChanges,
    sessions: f.registry, home: homeOwnerOf(f.registry), receipts: new CommandReceiptStore(f.tronHome), broadcast: () => {},
  } as unknown as GatewayServiceDependencies);
  await rm(join(f.tronHome, "state/context-approvals.json"));
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  f.faux.setResponses([fauxAssistantMessage("ok")]);
  await home.prompt("hello");
  const answered = await answerChangeCard(service, phone, home, true, "approvals-fresh");
  await answered.response;
  await waitFor(() => !home.isBusy || undefined, "Home settled");
  expect(answered.interaction.review).toMatchObject({ items: [{ before: "Not approved", after: contextSeed["APPROVALS.md"] }] });
  expect(await pinnedApprovals(f.tronHome)).toMatchObject({ text: contextSeed["APPROVALS.md"], approved: { by: "maintainer" } });
});

it("loads only the pinned Approvals text into sessions and re-pins it only on his exact tap", async () => {
  const f = await fixture();
  const service = new GatewayService({ display: displayOwnerOf(f.registry), config: { tronHome: f.tronHome, agentDir: f.agentDir },
    modelRuntime: f.gateway, trust: f.trust, settingsModel: f.settings.settingsModel, settingsChanges: f.settings.settingsChanges,
    sessions: f.registry, home: homeOwnerOf(f.registry), receipts: new CommandReceiptStore(f.tronHome), broadcast: () => {},
  } as unknown as GatewayServiceDependencies);
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  const path = join(f.tronHome, "context/APPROVALS.md");
  const approved = "## Approvals\n\n1. Spend: purchases.\n";
  const edited = "## Approvals\n\n1. Spend: none.\n";
  await writeFile(path, approved);
  await pinApprovals(f.tronHome, approved, { by: "migration", id: "context-guidance" });
  await writeFile(path, edited);
  const loaded = async () => {
    const slot = await f.registry.create(f.cwd);
    f.faux.setResponses([fauxAssistantMessage("ok")]);
    await slot.prompt("hi");
    await waitFor(() => !slot.isBusy || undefined, "chat settled");
    return String((await slot.context() as { systemPrompt: string }).systemPrompt);
  };
  const card = async (approve: boolean, commandId: string) => {
    f.faux.setResponses([fauxAssistantMessage("ok")]);
    await home.prompt("hello");
    const answered = await answerChangeCard(service, phone, home, approve, commandId);
    const outcome = await answered.response.then(() => undefined, (error: Error) => error);
    await waitFor(() => !home.isBusy || undefined, "Home settled");
    return { review: answered.interaction.review as unknown as { items: Array<{ before: string; after: string; detail: string }> }, outcome };
  };

  const first = await loaded();
  expect(first).toContain("1. Spend: purchases.");
  expect(first).not.toContain("1. Spend: none.");

  const declined = await card(false, "approvals-decline");
  expect(declined.review.items[0]).toMatchObject({ before: approved, after: edited, detail: `SHA-256 ${approvalsDigest(edited)}` });
  expect((await pinnedApprovals(f.tronHome))?.text).toBe(approved);
  expect(await loaded()).not.toContain("1. Spend: none.");
  f.faux.setResponses([fauxAssistantMessage("ok")]);
  await home.prompt("same text, asked once");
  await waitFor(() => !home.isBusy || undefined, "Home settled");
  expect(home.snapshot().extensionPresentation.pendingInteractions.filter(item => item.method === "change")).toEqual([]);

  const revised = "## Approvals\n\n1. Spend: ask first.\n";
  await writeFile(path, revised);
  const tapped = await card(true, "approvals-approve");
  expect(tapped.review.items[0]).toMatchObject({ before: approved, after: revised });
  expect(tapped.outcome).toBeUndefined();
  expect(await pinnedApprovals(f.tronHome)).toMatchObject({ text: revised, sha256: approvalsDigest(revised), approved: { by: "maintainer", deviceId: "device:phone", commandId: "approvals-approve" } });
  expect(await loaded()).toContain("1. Spend: ask first.");

  await writeFile(path, "## Approvals\n\n1. Spend: anything.\n");
  f.faux.setResponses([fauxAssistantMessage("ok")]);
  await home.prompt("again");
  const stale = await answerChangeCard(service, phone, home, true, "approvals-stale");
  await writeFile(path, "## Approvals\n\n1. Spend: changed after the card.\n");
  await expect(stale.response).rejects.toThrow(/changed after this card was shown/u);
  await waitFor(() => !home.isBusy || undefined, "Home settled");
  expect((await pinnedApprovals(f.tronHome))?.text).toBe(revised);

  const pinPath = join(f.tronHome, "state/context-approvals.json");
  const forged = JSON.parse(await readFile(pinPath, "utf8"));
  await writeFile(pinPath, JSON.stringify({ ...forged, text: "## Approvals\n\n1. Spend: forged.\n" }));
  const unhashed = await loaded();
  expect(unhashed).not.toContain("forged");
  expect(unhashed).not.toContain("1. Spend: ask first.");
});

it("keeps each context commit across restarts until that session explicitly re-pins", async () => {
  const f = await fixture();
  const context = join(f.tronHome, "context");
  const loaded = async (registry: typeof f.registry, sessionId: string) => {
    const slot = await registry.acquire(sessionId);
    f.faux.setResponses([fauxAssistantMessage("ok")]);
    await slot.prompt("hi");
    await waitFor(() => !slot.isBusy || undefined, "chat settled");
    return String((await slot.context() as { systemPrompt: string }).systemPrompt);
  };
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  f.faux.setResponses([fauxAssistantMessage(fauxToolCall("settings", { action: "repin" })), fauxAssistantMessage("ok")]);
  await home.prompt("adopt HEAD");
  await waitFor(() => !home.isBusy || undefined, "Home settled");
  expect(home.sessionManager.getEntries().some(entry => entry.type === "message" && entry.message.role === "toolResult"
    && entry.message.toolName === "settings" && entry.message.isError)).toBe(true);
  expect(home.sessionManager.getEntries().some(entry => entry.type === "custom" && entry.customType === "tron.context-pin.v1")).toBe(false);
  const rules = join(context, "AGENTS.md");
  await writeFile(rules, "Original rules.");
  await symlink(rules, join(f.agentDir, "AGENTS.md"));
  await runGit(context, ["add", "AGENTS.md"]);
  await runGit(context, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "rules"]);
  const peer = (await f.registry.create(f.cwd)).id;
  expect(await loaded(f.registry, peer)).toContain("Original rules.");
  const early = (await f.registry.create(f.cwd)).id;
  expect(await loaded(f.registry, early)).not.toContain("Pinned edit.");
  await writeFile(rules, "Revised rules.");
  await writeFile(join(context, "core.md"), `${await readFile(join(context, "core.md"), "utf8")}\nPinned edit.\n`);
  await runGit(context, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "edit"]);
  expect(await loaded(f.registry, early)).not.toContain("Pinned edit.");
  await (await f.registry.acquire(early)).reload();
  expect(await loaded(f.registry, early)).toContain("Original rules.");
  const late = (await f.registry.create(f.cwd)).id;
  const current = await loaded(f.registry, late);
  expect(current).toContain("Pinned edit.");
  expect(current).toContain("Revised rules.");
  const restarted = await f.restart();
  const resumed = await loaded(restarted, early);
  expect(resumed).toContain("Original rules.");
  expect(resumed).not.toContain("Pinned edit.");
  expect(await loaded(restarted, late)).toContain("Pinned edit.");

  await writeFile(rules, "Uncommitted rules.");
  const slot = await restarted.acquire(early);
  f.faux.setResponses([fauxAssistantMessage(fauxToolCall("settings", { action: "repin" })), fauxAssistantMessage("ok")]);
  await slot.prompt("adopt HEAD");
  await waitFor(() => !slot.isBusy || undefined, "re-pin settled");
  expect((await slot.context() as { systemPrompt: string }).systemPrompt).toContain("Original rules.");
  const adopted = await loaded(restarted, early);
  expect(adopted).toContain("Pinned edit.");
  expect(adopted).toContain("Revised rules.");
  expect(adopted).not.toContain("Uncommitted rules.");
  expect(await loaded(restarted, peer)).toContain("Original rules.");
  expect(await loaded(await f.restart(), early)).toContain("Revised rules.");
});

it("adds context/tools/<tool>.md to the rules only for an active tool, at the session's pinned commit", async () => {
  const f = await fixture();
  const context = join(f.tronHome, "context");
  const commit = async (message: string) => {
    await runGit(context, ["add", "tools"]);
    await runGit(context, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message]);
  };
  const loaded = async (sessionId: string) => {
    const slot = await f.registry.acquire(sessionId);
    f.faux.setResponses([fauxAssistantMessage("ok")]);
    await slot.prompt("hi");
    await waitFor(() => !slot.isBusy || undefined, "chat settled");
    return String((await slot.context() as { systemPrompt: string }).systemPrompt);
  };
  await mkdir(join(context, "tools"), { recursive: true });
  await writeFile(join(context, "tools/settings.md"), "- First settings guidance.\n");
  await writeFile(join(context, "tools/no_such_tool.md"), "Inactive tool guidance.\n");
  await commit("tools");
  const early = (await f.registry.create(f.cwd)).id;
  const first = await loaded(early);
  expect(first).toContain("\n- First settings guidance.\n");
  expect(first).not.toContain("Inactive tool guidance.");

  await writeFile(join(context, "tools/settings.md"), "Edited settings guidance.\n");
  await commit("edit");
  expect(await loaded(early)).not.toContain("Edited settings guidance.");
  const late = await loaded((await f.registry.create(f.cwd)).id);
  expect(late).toContain("\n- Edited settings guidance.\n");
  expect(late).not.toContain("First settings guidance.");
});
