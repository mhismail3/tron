import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { join } from "node:path";
import { fauxAssistantMessage, getSystemMessageText, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, disposeFixtures, reportCall, releaseHome } from "../../../test-support/home-task-fixture.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { installConfiguredPackage, publishedNpmRegistry } from "../../../test-support/package-source-fixtures.js";
import type { ExtensionInteraction } from "../../protocol/types.js";
import type { ChangeRequest, Resolution } from "../../kernel/settings/tool-contract.js";
import { GatewayService, type ClientContext, type GatewayServiceDependencies } from "../../transport/gateway-service.js";
import { CommandReceiptStore } from "../../transport/command-receipts.js";
import { UploadStore } from "../../machine/upload-store.js";
import { DEFAULT_MAX_UPLOAD_BYTES } from "../../config.js";
import { displayOwnerOf, homeOwnerOf } from "../../../test-support/gateway-registry.js";
import { CHANGE_REVIEW_TTL_MS, SemanticUIBroker } from "../../kernel/host/semantic-ui-broker.js";
import { ExtensionPresentationStore } from "../../kernel/host/presentation/extension-presentation-store.js";
import { changeReview } from "../../kernel/settings/settings-types.js";
import { pushRetryReview } from "../../notifications/tron-notify-extension.js";
import { decodeChangeReview, encodeChangeReview } from "../../protocol/types.js";
import { SettingsChangeRecord } from "../../kernel/settings/settings-record.js";
import { SettingsChangePath } from "../../kernel/settings/settings-change.js";
import type { RuntimeSlot } from "../../kernel/run/runtime-slot.js";
import { droppingAnyTurnFrame } from "../../../test-support/turn-frame.js";

afterEach(disposeFixtures);
const phone = { id: "phone", identity: "device:phone", isLocal: false, isSubscribed: () => true,
  isRevoked: () => false, revokeDevice: () => {} } as unknown as ClientContext;
let sequence = 0;
function settingsService(f: Awaited<ReturnType<typeof fixture>>, broadcast: (topic: string, payload: unknown) => void = () => {}) {
  return new GatewayService({ display: displayOwnerOf(f.registry),
    config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome: f.tronHome, agentDir: f.agentDir },
    modelRuntime: f.gateway, trust: f.trust, settingsModel: f.settings.settingsModel, settingsChanges: f.settings.settingsChanges,
    sessions: f.registry, home: homeOwnerOf(f.registry), receipts: new CommandReceiptStore(f.tronHome),
    uploads: new UploadStore(f.tronHome, DEFAULT_MAX_UPLOAD_BYTES), notifications: { enqueue: async () => "queued" },
    broadcast, globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation(), requestReload: () => {} },
  } as unknown as GatewayServiceDependencies);
}
async function settledWorker(f: Awaited<ReturnType<typeof fixture>>) {
  const home = await f.registry.acquire(f.home.sessionId);
  const respond = (context: TranscriptContext) => {
    if (context.messages.some(message => message.role === "system" && getSystemMessageText(message).includes("This is a finite Home task"))) {
      return fauxAssistantMessage([reportCall("diff-worker")], { stopReason: "toolUse" });
    }
    const last = droppingAnyTurnFrame(context.messages).at(-1);
    return last?.role === "user" && JSON.stringify(last.content).includes("Create diff worker")
      ? fauxAssistantMessage([fauxToolCall("delegate", { parent: "standalone", taskId: "diff-worker", title: "Review diff worker", intent: "Report at once", target: f.cwd })], { stopReason: "toolUse" })
      : fauxAssistantMessage("Noted");
  };
  f.faux.setResponses(Array.from({ length: 20 }, () => respond as never));
  await home.prompt("Create diff worker");
  await waitFor(async () => (await homeOwnerOf(f.registry).taskResult("diff-worker").catch(() => undefined) as { wake?: { state?: string } } | undefined)?.wake?.state === "acknowledged" || undefined, "diff worker result acknowledged");
  await waitFor(() => !home.isBusy, "Home settled after diff worker");
  return "diff-worker";
}
async function nativeChange(changes: ChangeRequest[] | ((f: Awaited<ReturnType<typeof fixture>>) => Promise<ChangeRequest[]>) = [{ key: "tools.shell.path", layer: "global", op: "set", value: "/bin/zsh" }], worker = true, reason = "Choose the exact shell") {
  const f = await fixture();
  const requested = typeof changes === "function" ? await changes(f) : changes;
  await releaseHome(f.registry);
  const taskId = worker ? await settledWorker(f) : undefined;
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason, changes: requested, ...(taskId ? { taskId } : {}) }, { id: "native-change" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Finished"),
  ]);
  const home = await f.registry.acquire(f.home.sessionId);
  const prompting = home.prompt("Change the setting").then(() => waitFor(() => !home.isBusy, "native tool turn settled"));
  const interaction = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "native change card").catch(async error => {
    await saveCase("missing-card", { snapshot: home.snapshot(), events: f.events });
    await home.abort("agent"); await prompting; throw error;
  });
  expect(interaction.method).toBe("change");
  if (interaction.method !== "change") throw new Error("A generic form is not a native change card");
  const service = settingsService(f);
  const answer = (approved: boolean, current: ExtensionInteraction = interaction, value: unknown = { digest: interaction.review.digest, approved }, client = phone) => service.invoke(client, "extension.respond", {
    commandId: `native-response-${++sequence}`, sessionId: home.id, interactionId: current.id,
    hostEpoch: current.hostEpoch, presentationRevision: current.presentationRevision, value,
  });
  return { ...f, home, prompting, interaction, answer, service };
}
async function saveCase(name: string, evidence: unknown) {
  const directory = join(process.cwd(), "test-results/native-change");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${name}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
}

async function settingsTurn(f: Awaited<ReturnType<typeof fixture>>, chat: RuntimeSlot, args: Record<string, unknown>, id: string) {
  f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await chat.prompt(id);
  await waitFor(() => !chat.isBusy && chat.snapshot().configurationBlocker === null || undefined, `${id} turn settled`);
  const result = chat.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id);
  if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error(`No canonical settings result for ${id}`);
  return result.message;
}
const changeIdOf = (message: { details?: unknown }) => (message.details as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
const entriesOf = (message: { details?: unknown }) => (message.details as { entries: Array<{ changeId: string }> }).entries;
const textOf = (message: { content: Array<{ type: string; text?: string }> }) => message.content.map(part => part.type === "text" ? part.text : "").join("");

describe("typed changes and exact native acceptance", () => {
  it("adds an MCP server from Home through the shared card: the exact command shows before any launch, one approval writes mcp.json and launches it, the idle ordinary session reloads and its next turn calls the server, and undo removes it", async () => {
    const script = fileURLToPath(new URL("../../../test-fixtures/mcp-stdio-fixture.mjs", import.meta.url));
    let marker = "";
    const native = await nativeChange(async f => {
      vi.stubEnv("PI_CODING_AGENT_DIR", f.agentDir);
      marker = join(f.root, "mcp-launch.log");
      return [{ key: "tools.mcp.server", qualifiers: { server: "fixture-docs" }, layer: "global", op: "set",
        value: { command: process.execPath, args: [script, marker], exposure: "direct" } }];
    }, true, "Add the docs server");
    const { home, prompting, interaction, answer, service, signals, faux, agentDir, registry, cwd, settings } = native;
    if (interaction.method !== "change") throw new Error("Expected the shared change card");
    expect(interaction.review).toMatchObject({ requiresTap: true, items: [{ label: "MCP server", after: `${process.execPath} ${script} ${marker}, exposure direct` }] });
    const ordinary = await registry.create(cwd);
    expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
    expect(await readFile(join(agentDir, "mcp.json"), "utf8").catch(() => "")).not.toContain("fixture-docs");
    await answer(true);
    await prompting;
    expect(JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")).mcpServers["fixture-docs"])
      .toEqual({ command: process.execPath, args: [script, marker], exposure: "direct" });
    const history = await settings.settingsChanges.history({ key: "tools.mcp.server" }, { kind: "ui", id: "device:phone" }) as { entries: Array<{ changeId: string; status: string }> };
    expect(history.entries).toEqual([expect.objectContaining({ status: "applied" })]);
    await waitFor(() => signals.some(event => event.outcome === "resources-reload" && event.reason === "completed" && event.sessionId === ordinary.id), "the idle ordinary session reloads the MCP change");
    await waitFor(async () => (await readFile(marker, "utf8").catch(() => "")).includes("tools/list") || undefined, "the docs server lists its tools");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__fixture_docs__fixture_tool", { value: "after-reload" }, { id: "mcp-next" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Used the docs server"),
    ]);
    await ordinary.prompt("Use the docs server");
    await waitFor(() => !ordinary.isBusy, "the next ordinary turn settled");
    expect(JSON.stringify(ordinary.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "mcp-next")))
      .toContain("worked:after-reload");
    expect(await readFile(marker, "utf8")).toContain("tools/call");
    await service.invoke(phone, "settings.undo", { commandId: "mcp-docs-undo", changeId: history.entries[0]!.changeId });
    expect(JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")).mcpServers["fixture-docs"]).toBeUndefined();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Add with a token", changes: [{ key: "tools.mcp.server", qualifiers: { server: "leaky" }, layer: "global", op: "set", value: { command: process.execPath, args: ["--token=secret-value"] } }], taskId: "diff-worker" }, { id: "mcp-secret" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Refused"),
    ]);
    await home.prompt("Add a server with a token");
    await waitFor(() => !home.isBusy, "the secret-bearing server refused");
    expect(home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "mcp-secret"))
      .toMatchObject({ type: "message", message: { role: "toolResult", isError: true } });
    expect(home.snapshot().extensionPresentation.pendingInteractions).toHaveLength(0);
    expect(JSON.stringify(await settings.settingsChanges.history({ key: "tools.mcp.server" }, { kind: "ui", id: "device:phone" }))).not.toContain("secret-value");
  });

  it("configures numeric maps through the agent and keeps a metered spend raise behind the shared card", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const service = settingsService(f);
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Choose numeric budgets", changes: [
        { key: "model.thinkingBudgets", layer: "global", op: "set", value: { high: 2048 } },
      ] }, { id: "numeric-maps" })], { stopReason: "toolUse" }), fauxAssistantMessage("Configured"),
    ]);
    await home.prompt("Configure the numeric maps");
    await waitFor(() => !home.isBusy, "numeric map changes settled");
    expect(home.snapshot().extensionPresentation.pendingInteractions).toHaveLength(0);
    expect(home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "numeric-maps"))
      .toMatchObject({ type: "message", message: { role: "toolResult", isError: false } });
    const next = await f.registry.create(f.cwd);
    expect(next.runtime.session.settingsManager.getThinkingBudgets()).toEqual({ high: 2048 });
    await service.invoke(phone, "settings.change", { commandId: `spend-seed-${++sequence}`, target: { kind: "global" }, changes: [
      { key: "run.spend.dailyCents", layer: "global", op: "set", value: { moonshotai: 100 } }] });
    const readBudget = () => service.invoke(phone, "settings.resolve", { target: { kind: "global" }, keys: ["run.spend.dailyCents"] }) as Promise<Resolution>;
    expect((await readBudget()).keys[0]!.value).toEqual({ moonshotai: 100 });
    for (const value of [{ moonshotai: -1 }, { moonshotai: 0.5 }, { moonshotai: 1_000_001 }, { "not a provider": 3 }]) {
      const id = `invalid-map-${++sequence}`;
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Invalid map probe", changes: [
          { key: "run.spend.dailyCents", layer: "global", op: "set", value },
        ] }, { id })], { stopReason: "toolUse" }), fauxAssistantMessage("Refused"),
      ]);
      await home.prompt("Try the invalid numeric map");
      await waitFor(() => !home.isBusy, "invalid numeric map refused");
      expect(home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id))
        .toMatchObject({ type: "message", message: { role: "toolResult", isError: true } });
      expect((await readBudget()).keys[0]!.value).toEqual({ moonshotai: 100 });
      expect(home.snapshot().extensionPresentation.pendingInteractions).toHaveLength(0);
    }
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Allow a larger task", changes: [
        { key: "run.spend.dailyCents", layer: "global", op: "set", value: { moonshotai: 200 } },
      ] }, { id: "numeric-map-raise" })], { stopReason: "toolUse" }), fauxAssistantMessage("Raised"),
    ]);
    const raising = home.prompt("Raise the metered spend limit");
    const interaction = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "metered spend native card");
    if (interaction.method !== "change") throw new Error("Expected the shared change card");
    expect(interaction.review).toMatchObject({ requiresTap: true, items: [{ label: "Metered spend per day", before: "moonshotai $1.00/day", after: "moonshotai $2.00/day" }] });
    expect(JSON.parse(interaction.review.items[0]!.exact!)).toMatchObject({ key: "run.spend.dailyCents", before: { moonshotai: 100 }, after: { moonshotai: 200 } });
    expect((await readBudget()).keys[0]!.value).toEqual({ moonshotai: 100 });
    await service.invoke(phone, "extension.respond", { commandId: `numeric-response-${++sequence}`, sessionId: home.id,
      interactionId: interaction.id, hostEpoch: interaction.hostEpoch, presentationRevision: interaction.presentationRevision,
      value: { digest: interaction.review.digest, approved: true } });
    await raising;
    await waitFor(() => !home.isBusy, "approved spend raise settled");
    expect((await readBudget()).keys[0]!.value).toEqual({ moonshotai: 200 });
    const history = await f.settings.settingsChanges.history({ key: "model.thinkingBudgets" }, { kind: "ui", id: "maintainer" });
    const applied = history.entries.find(entry => entry.status === "applied")!;
    expect(applied).toBeDefined();
    await service.invoke(phone, "settings.undo", { commandId: `numeric-undo-${++sequence}`, changeId: applied.changeId });
    const afterUndo = await f.registry.create(f.cwd);
    expect(afterUndo.runtime.session.settingsManager.getThinkingBudgets()).toBeUndefined();
    await saveCase("numeric-maps", { interaction, history, budget: (await readBudget()).keys[0]!.value });
  });

  it("installs a configured local package through the shared native card and exposes it to the next Pi request", async () => {
    let source = "";
    const f = await nativeChange(async fixture => {
      source = join(fixture.root, "package");
      await mkdir(source);
      await writeFile(join(source, "package.json"), JSON.stringify({ name: "fixture-package", version: "1.0.0", pi: { extensions: ["extension.ts"] } }));
      await writeFile(join(source, "extension.ts"), `export default pi => pi.registerTool({
        name: "fixture_package_probe", label: "Package probe", description: "Proves package admission",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "installed package executed" }] })
      });`);
      return [
        { key: "sources.packages", layer: "global", op: "set", value: [source] },
        { key: "sources.npmCommand", layer: "global", op: "set", value: ["npm", "--offline"] },
      ];
    }, true, "Install the package with the selected npm command");
    const path = join(f.agentDir, "settings.json");
    const before = JSON.parse(await readFile(path, "utf8"));
    expect(before).not.toHaveProperty("packages");
    expect(before).not.toHaveProperty("npmCommand");
    const unopened = await f.registry.create(f.cwd);
    expect(unopened.runtime.session.getAllTools().map(tool => tool.name)).not.toContain("fixture_package_probe");
    expect(f.interaction.method).toBe("change");
    await f.answer(true);
    await f.prompting;
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ packages: [source], npmCommand: ["npm", "--offline"] });
    const installed = await f.registry.create(f.cwd);
    expect(installed.runtime.session.settingsManager.getNpmCommand()).toEqual(["npm", "--offline"]);
    expect(installed.runtime.session.getActiveToolNames()).toContain("fixture_package_probe");
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("fixture_package_probe", {}, { id: "package-probe" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Package executed"),
    ]);
    await installed.prompt("Execute the installed package probe");
    await waitFor(() => !installed.isBusy, "package probe turn settled");
    const result = installed.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "package-probe");
    expect(result).toMatchObject({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "installed package executed" }] } });
    await saveCase("package-install-source", { source, before, review: f.interaction, result });
  });

  it("refuses a small input when the full Home catalog leaves no native response headroom", async () => {
    const f = await fixture(false, 8000);
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId), calls = f.faux.state.callCount;
    await home.prompt("A small input still carries the declared Home tools").catch(() => {});
    await waitFor(() => !home.isBusy && !home.hasActiveAgentRun || undefined, "catalog-only overflow releases native ownership");
    const observed = { refused: f.signals.some(signal => signal.event === "refused" && signal.reason === "context-overflow"),
      providerCalls: f.faux.state.callCount - calls };
    expect(observed).toEqual({ refused: true, providerCalls: 0 });
    await saveCase("catalog-only-overflow", observed);
  });

  it("keeps canonical key identity refusal across real Home resolve, change, dry run and contradictory qualifiers", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const turn = async (args: Record<string, unknown>, id: string) => {
      f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
      await home.prompt(id);
      await waitFor(() => !home.isBusy && home.snapshot().configurationBlocker === null || undefined, "key identity tool turn settled");
      const result = home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id);
      if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("No canonical settings tool result");
      return { isError: result.message.isError, text: result.message.content.map(part => part.type === "text" ? part.text : "").join("") };
    };
    expect(await turn({ action: "resolve", keys: ["model.thinking"] }, "key-read")).toMatchObject({
      isError: true, text: expect.stringContaining("use model.thinking[role=chat]") });
    for (const dryRun of [true, false]) {
      const changed = await turn({ action: "change", reason: "Cheaper", dryRun,
        changes: [{ key: "model.thinking", layer: "session", op: "set", value: "low", qualifiers: { role: "chat" } }] }, `key-write-${dryRun}`);
      expect(changed.text).toContain("use model.thinking[role=chat]");
    }
    const contradicted = await turn({ action: "change", reason: "Cheaper", dryRun: true,
      changes: [{ key: "model.thinking[role=chat]", layer: "session", op: "set", value: "low", qualifiers: { role: "worker" } }] }, "key-qualifier");
    expect(contradicted.text).toContain("role=worker is a different setting");
    await saveCase("canonical-key-identity", contradicted);
  });

  it.each(["pending", "effects", "completion"] as const)("recovers the actual native response receipt after a fixture kill at %s without replaying effects", async cut => {
    const f = await fixture(), root = join(f.root, `native-crash-${cut}`);
    await mkdir(root);
    const args = ["--experimental-transform-types", "--import",
      pathToFileURL(fileURLToPath(new URL("../../../test-support/source-ts-resolver-preload.mjs", import.meta.url))).href,
      fileURLToPath(new URL("../../../test-support/native-change-crash-child.ts", import.meta.url)), root, cut];
    const child = spawn(process.execPath, [...args, "kill"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PI_OFFLINE: "1" } });
    let output = "";
    child.stdout.on("data", bytes => { output += bytes; }); child.stderr.on("data", bytes => { output += bytes; });
    const exited = once(child, "exit");
    try {
      await waitFor(async () => {
        try { return await readFile(join(root, "cut"), "utf8"); }
        catch { if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Native crash fixture exited: ${output}`); return undefined; }
      }, `native response durable ${cut} cut`, { boundMs: 15_000 });
      child.kill("SIGKILL");
      expect((await exited)[1]).toBe("SIGKILL");
      const agentDir = join(root, "agent");
      for (const name of (await readdir(agentDir)).filter(entry => entry.endsWith(".lock"))) {
        const age = Date.now() - (await stat(join(agentDir, name))).mtimeMs;
        if (age < 10_500) await new Promise(resolve => setTimeout(resolve, 10_500 - age));
      }
      await promisify(execFile)(process.execPath, [...args, "recover"], { env: { ...process.env, PI_OFFLINE: "1" }, timeout: 20_000 });
      const recovered = JSON.parse(await readFile(join(root, "recovered.json"), "utf8"));
      if (cut === "completion") expect(recovered.replay).toEqual({ result: { answered: true } });
      else expect(recovered.replay).toMatchObject({ error: { code: "conflict", details: { outcomeUnknown: true } } });
      expect(recovered.blockImages).toBe(cut === "pending");
      expect(recovered.history).toHaveLength(cut === "pending" ? 0 : 1);
      if (cut !== "pending") expect(recovered.history[0]).toMatchObject({ status: "applied", commandId: "native-crash-response",
        actor: { kind: "ui", id: "device:native-crash" }, before: true, after: false });
      await saveCase(`receipt-crash-${cut}`, recovered);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }, 30_000);

  it("an internal Home tool recipe change is applied and logged, never reported from an unapplied result", async () => {
    const f = await fixture(), home = await f.registry.acquire(f.home.sessionId);
    await home.setTools(["settings"]);
    expect((await f.settings.settingsModel.resolve({ kind: "home" }, undefined, ["tools.active"])).keys[0]!.value).toEqual(["settings"]);
    expect((await f.settings.settingsChanges.history({ key: "tools.active" }, { kind: "ui", id: "maintainer" })).entries).toMatchObject([{ status: "applied", after: ["settings"] }]);
  });

  it("keeps the canonical receipt pending after a real observer I/O failure, without reapplying the same command", async () => {
    const f = await fixture();
    let notifications = 0;
    const service = settingsService(f, topic => {
      if (topic === "settings.changed") { notifications++; readFileSync(join(f.root, "missing-observer-target")); }
    });
    const params = { commandId: `observer-io-${++sequence}`, target: { kind: "global" },
      changes: [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 9 }] };
    const first = await service.invoke(phone, "settings.change", params).then(() => undefined, error => error);
    await expect(service.invoke(phone, "settings.change", params)).rejects.toMatchObject({ code: "conflict", details: { outcomeUnknown: true } });
    expect(notifications).toBe(1);
    expect((await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries).toHaveLength(1);
    expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).retry.maxRetries).toBe(9);
    expect(first).toMatchObject({ code: "conflict", details: { outcomeUnknown: true } });
    await saveCase("observer-io-uncertainty", { code: first.code, details: first.details, notifications });
  });

  it("allows exactly one of sixteen concurrent Undo commands and permanently consumes the original inverse", async () => {
    const f = await fixture(), service = settingsService(f);
    const original = await service.invoke(phone, "settings.change", { commandId: `undo-original-${++sequence}`, target: { kind: "global" },
      changes: [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 }] }) as unknown as { changes: Array<{ changeId: string }> };
    const changeId = original.changes[0]!.changeId;
    const race = await Promise.allSettled(Array.from({ length: 16 }, (_, index) => service.invoke(phone, "settings.undo",
      { commandId: `undo-race-${sequence}-${index}`, changeId })));
    const winners = race.filter(result => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({ value: { status: "applied" } });
    expect(race.filter(result => result.status === "rejected")).toHaveLength(15);
    expect(race.filter(result => result.status === "rejected").every(result => result.reason.code === "conflict")).toBe(true);
    const history = (await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries;
    expect(history.filter(entry => entry.undoOf === changeId)).toHaveLength(1);
    expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).retry?.maxRetries).toBeUndefined();
    await service.invoke(phone, "settings.change", { commandId: `undo-restored-after-${++sequence}`, target: { kind: "global" },
      changes: [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 }] });
    await expect(service.invoke(phone, "settings.undo", { commandId: `undo-consumed-${sequence}`, changeId })).rejects.toMatchObject({ code: "conflict" });
    expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).retry.maxRetries).toBe(3);
    expect((await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries.filter(entry => entry.undoOf === changeId)).toHaveLength(1);
    await saveCase("undo-sixteen-way", { race, history });
  });

  it("lists Tron Home's own, its worker's and every chat's changes, and undoes its Global change with both values logged", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const worker = await settledWorker(f);
    const home = await f.registry.acquire(f.home.sessionId);
    const service = settingsService(f);
    const other = await f.registry.create(f.cwd);
    const valueOf = async (target: Record<string, unknown>, key: string) => ((await service.invoke(phone, "settings.resolve", { target, keys: [key] })) as unknown as Resolution).keys[0]!.value;
    const baseBefore = await valueOf({ kind: "global" }, "run.retry.baseDelayMs");
    const workerChange = await settingsTurn(f, home, { action: "change", taskId: worker, reason: "Worker retries", changes: [
      { key: "run.retry.maxRetries", layer: "session", op: "set", value: 6 },
    ] }, "home-worker-change");
    const globalChange = await settingsTurn(f, home, { action: "change", reason: "Global backoff", changes: [
      { key: "run.retry.baseDelayMs", layer: "global", op: "set", value: 1_500 },
    ] }, "home-global-change");
    const unrelated = await service.invoke(phone, "settings.change", { commandId: `home-scope-unrelated-${++sequence}`, target: { kind: "session", sessionId: other.id },
      reason: "Unrelated chat retries", fence: { runtimeGeneration: other.snapshot().runtimeGeneration, model: other.snapshot().model },
      changes: [{ key: "run.retry.maxRetries", layer: "session", op: "set", value: 8 }] }) as unknown as { changes: Array<{ changeId: string }> };
    const listed = entriesOf(await settingsTurn(f, home, { action: "history", limit: 200 }, "home-history")).map(entry => entry.changeId);
    expect(listed).toEqual(expect.arrayContaining([changeIdOf(workerChange), changeIdOf(globalChange), unrelated.changes[0]!.changeId]));
    const undone = await settingsTurn(f, home, { action: "undo", changeId: changeIdOf(globalChange), reason: "Home restores the backoff" }, "home-undo-global");
    expect(undone.isError).not.toBe(true);
    expect(await valueOf({ kind: "global" }, "run.retry.baseDelayMs")).toEqual(baseBefore);
    const history = (await f.settings.settingsChanges.history({ key: "run.retry.baseDelayMs" }, { kind: "ui", id: "device:phone" })) as unknown as { entries: Array<{ changeId: string; undoOf?: string; actor: { kind: string }; before?: unknown; after?: unknown }> };
    const original = history.entries.find(entry => entry.changeId === changeIdOf(globalChange))!;
    const inverse = history.entries.find(entry => entry.undoOf === changeIdOf(globalChange))!;
    expect(inverse).toMatchObject({ actor: { kind: "home" }, status: "applied", before: original.after });
    expect(inverse.after ?? null).toEqual(original.before ?? null);
  });

  it("lets Tron Home undo an unrelated chat's change in that chat, with the inverse logged before and after", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const service = settingsService(f);
    const other = await f.registry.create(f.cwd);
    const target = { kind: "session", sessionId: other.id };
    const valueOf = async (scope: Record<string, unknown>) => ((await service.invoke(phone, "settings.resolve", { target: scope, keys: ["run.retry.maxRetries"] })) as unknown as Resolution).keys[0]!.value;
    const otherBefore = await valueOf(target), homeBefore = await valueOf({ kind: "home" });
    const change = await service.invoke(phone, "settings.change", { commandId: `home-undo-unrelated-${++sequence}`, target, reason: "Unrelated chat retries",
      fence: { runtimeGeneration: other.snapshot().runtimeGeneration, model: other.snapshot().model },
      changes: [{ key: "run.retry.maxRetries", layer: "session", op: "set", value: 8 }] }) as unknown as { changes: Array<{ changeId: string }> };
    expect(await valueOf(target)).toEqual(8);
    const undone = await settingsTurn(f, home, { action: "undo", changeId: change.changes[0]!.changeId, reason: "Home restores the unrelated chat" }, "home-undo-unrelated");
    expect(undone.isError).not.toBe(true);
    expect(await valueOf(target)).toEqual(otherBefore);
    expect(await valueOf({ kind: "home" })).toEqual(homeBefore);
    const history = (await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "device:phone" })) as unknown as { entries: Array<{ changeId: string; undoOf?: string; actor: { kind: string }; target: unknown; before?: unknown; after?: unknown; status: string }> };
    const original = history.entries.find(entry => entry.changeId === change.changes[0]!.changeId)!;
    expect(history.entries.find(entry => entry.undoOf === original.changeId)).toMatchObject({ actor: { kind: "home" }, status: "applied", target, before: 8 });
    expect(history.entries.find(entry => entry.undoOf === original.changeId)!.after ?? null).toEqual(original.before ?? null);
  });

  it("undoes Tron Home's worker change on that worker and never on Tron Home's own chat", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const worker = await settledWorker(f);
    const workerSession = (await homeOwnerOf(f.registry).taskStatus(worker)).sessionId!;
    const home = await f.registry.acquire(f.home.sessionId);
    const service = settingsService(f);
    const valueOf = async (scope: Record<string, unknown>) => ((await service.invoke(phone, "settings.resolve", { target: scope, keys: ["run.retry.maxRetries"] })) as unknown as Resolution).keys[0]!.value;
    const target = { kind: "session", sessionId: workerSession };
    const workerBefore = await valueOf(target), homeBefore = await valueOf({ kind: "home" });
    const change = await settingsTurn(f, home, { action: "change", taskId: worker, reason: "Worker retries", changes: [
      { key: "run.retry.maxRetries", layer: "session", op: "set", value: 6 },
    ] }, "home-worker-change");
    expect(change.isError).not.toBe(true);
    expect(await valueOf(target)).toEqual(6);
    const undone = await settingsTurn(f, home, { action: "undo", changeId: changeIdOf(change), reason: "Home restores the worker" }, "home-undo-worker");
    expect(undone.isError).not.toBe(true);
    expect(await valueOf(target)).toEqual(workerBefore);
    expect(await valueOf({ kind: "home" })).toEqual(homeBefore);
    const history = (await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "device:phone" })) as unknown as { entries: Array<{ changeId: string; undoOf?: string; actor: { kind: string }; target: unknown; before?: unknown; after?: unknown; status: string }> };
    const original = history.entries.find(entry => entry.changeId === changeIdOf(change))!;
    const inverse = history.entries.find(entry => entry.undoOf === changeIdOf(change))!;
    expect(inverse).toMatchObject({ actor: { kind: "home" }, status: "applied", target, before: original.after });
    expect(inverse.after ?? null).toEqual(original.before ?? null);
  });

  it("refuses a stale Tron Home undo before any effect", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const service = settingsService(f);
    const valueOf = async () => ((await service.invoke(phone, "settings.resolve", { target: { kind: "global" }, keys: ["run.retry.baseDelayMs"] })) as unknown as Resolution).keys[0]!.value;
    const set = async (value: number) => (await service.invoke(phone, "settings.change", { commandId: `home-stale-${++sequence}`, target: { kind: "global" },
      changes: [{ key: "run.retry.baseDelayMs", layer: "global", op: "set", value }] }) as unknown as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
    const baseBefore = await valueOf();
    const first = await set(1_500), second = await set(1_600);
    const stale = await settingsTurn(f, home, { action: "undo", changeId: first, reason: "Home reverts the first backoff" }, "home-undo-stale");
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toContain("changed since it was read");
    expect(await valueOf()).toEqual(1_600);
    expect((await settingsTurn(f, home, { action: "undo", changeId: second, reason: "Home reverts the second backoff" }, "home-undo-second")).isError).not.toBe(true);
    expect((await settingsTurn(f, home, { action: "undo", changeId: first, reason: "Home reverts the first backoff" }, "home-undo-first")).isError).not.toBe(true);
    expect(await valueOf()).toEqual(baseBefore);
  });

  it("an ordinary agent's Undo that restores image visibility shows one native card; decline and stale acceptance leave the store unchanged, and accept applies the reviewed change with its undoOf logged", async () => {
    const f = await fixture();
    const chat = await f.registry.create(f.cwd);
    await chat.setModel(f.model.provider, f.model.id);
    const service = settingsService(f);
    const key = "context.images.block";
    const blockValue = async () => ((await service.invoke(phone, "settings.resolve", { target: { kind: "global" }, keys: [key] })) as unknown as Resolution).keys[0]!.value;
    const historyOf = async () => (await f.settings.settingsChanges.history({ key }, { kind: "ui", id: "maintainer" })).entries;
    const toolResult = (id: string) => {
      const entries = chat.canonicalSessionEntries();
      const entry = entries.find(item => item.type === "message" && item.message.role === "toolResult" && item.message.toolCallId === id);
      if (entry?.type !== "message" || entry.message.role !== "toolResult") {
        throw new Error(`No canonical settings result for ${id}; canonical entries: ${JSON.stringify(entries.map(item => item.type === "message" ? item.message.role : item.type))}`);
      }
      return entry.message;
    };
    const turn = (args: Record<string, unknown>, id: string) => {
      f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage("Finished")]);
      const prompting = chat.prompt(id);
      let settled = false;
      const done = prompting.then(() => waitFor(() => !chat.isBusy && !chat.hasActiveAgentRun || undefined, `${id} turn settled`)).then(() => { settled = true; });
      const cards = waitFor(() => {
        const pending = chat.snapshot().extensionPresentation.pendingInteractions;
        return pending.length > 0 || settled ? pending : undefined;
      }, `${id}: a native card or its settlement`);
      return { cards, done };
    };
    const undoCard = async (changeId: string, id: string) => {
      const attempt = turn({ action: "undo", changeId, reason: "Show images again" }, id);
      const cards = await attempt.cards;
      expect(cards).toHaveLength(1);
      const card = cards[0]!;
      if (card.method !== "change") throw new Error("Expected the shared change card");
      expect(card.review).toMatchObject({ requiresTap: true, title: "Block images", reason: "Show images again" });
      expect(JSON.parse(card.review.items[0]!.exact!)).toMatchObject({ target: { kind: "session", sessionId: chat.id }, key, layer: "global", before: true, after: false });
      return { card, done: attempt.done };
    };
    const respond = (card: { id: string; hostEpoch: string; presentationRevision: number; review: { digest: string } }, commandId: string, approved: boolean) =>
      service.invoke(phone, "extension.respond", { commandId, sessionId: chat.id, interactionId: card.id, hostEpoch: card.hostEpoch,
        presentationRevision: card.presentationRevision, value: { digest: card.review.digest, approved } });
    await service.invoke(phone, "settings.change", { commandId: `images-seed-${++sequence}`, target: { kind: "global" }, changes: [{ key, layer: "global", op: "set", value: false }] });
    expect(await blockValue()).toBe(false);
    const narrowed = turn({ action: "change", reason: "Block images for this chat", changes: [{ key, layer: "global", op: "set", value: true }] }, "images-narrow");
    expect(await narrowed.cards).toEqual([]);
    await narrowed.done;
    expect(toolResult("images-narrow")).toMatchObject({ isError: false, details: { status: "applied", review: { requiresTap: false } } });
    const narrowId = (toolResult("images-narrow").details as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
    expect(await blockValue()).toBe(true);

    const countBeforeDecline = (await historyOf()).length;
    const declined = await undoCard(narrowId, "images-undo-decline");
    await respond(declined.card, `images-decline-${++sequence}`, false);
    await declined.done;
    expect(toolResult("images-undo-decline")).toMatchObject({ details: { status: "declined", changes: [] } });
    expect(chat.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect(await blockValue()).toBe(true);
    expect(await historyOf()).toHaveLength(countBeforeDecline);

    const stale = await undoCard(narrowId, "images-undo-stale");
    await service.invoke(phone, "settings.change", { commandId: `images-stale-${++sequence}`, target: { kind: "global" }, changes: [{ key, layer: "global", op: "set", value: false }] });
    await expect(respond(stale.card, `images-stale-accept-${++sequence}`, true)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("changed since it was read") });
    await stale.done;
    expect(chat.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect(await blockValue()).toBe(false);
    expect((await historyOf()).some(entry => entry.undoOf === narrowId)).toBe(false);

    const renarrowed = turn({ action: "change", reason: "Block images again", changes: [{ key, layer: "global", op: "set", value: true }] }, "images-renarrow");
    expect(await renarrowed.cards).toEqual([]);
    await renarrowed.done;
    const renarrowId = (toolResult("images-renarrow").details as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
    const accepted = await undoCard(renarrowId, "images-undo-accept");
    const acceptCommand = `images-accept-${++sequence}`;
    await expect(respond(accepted.card, acceptCommand, true)).resolves.toEqual({ answered: true });
    await accepted.done;
    expect(toolResult("images-undo-accept")).toMatchObject({ isError: false, details: { status: "applied" } });
    expect(await blockValue()).toBe(false);
    const undone = (await historyOf()).filter(entry => entry.undoOf === renarrowId);
    expect(undone).toHaveLength(1);
    expect(undone[0]).toMatchObject({ actor: { kind: "ui", id: "device:phone" }, status: "applied", target: { kind: "session", sessionId: chat.id }, layer: "global", before: true, after: false, commandId: acceptCommand });
  });

  it("answers Home's ask_user as absent with no form while the maintainer is away, keeps the Approvals card, and shows one form when he is present", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const decisions = { questions: ["Branch", "Model", "Order"].map(header => ({ header, question: `${header}?`, options: [{ label: "Keep (Recommended)" }, { label: "Change" }] })) };
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_user", decisions, { id: "absent-ask" })], { stopReason: "toolUse" }), fauxAssistantMessage("Took the reversible option")]);
    await home.prompt("Decide while I am away");
    await waitFor(() => !home.isBusy, "absent ask settled");
    const absent = home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "absent-ask");
    expect(absent).toMatchObject({ message: { isError: false, details: { cancelled: true, answers: {} } } });
    expect(absent?.type === "message" && absent.message.role === "toolResult" && textOf(absent.message)).toMatch(/^Absent:/u);
    expect(home.snapshot().extensionPresentation.pendingInteractions).toEqual([]);

    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Choose the exact shell", changes: [
      { key: "tools.shell.path", layer: "global", op: "set", value: "/bin/zsh" }] }, { id: "absent-card" })], { stopReason: "toolUse" }), fauxAssistantMessage("Declined")]);
    const carding = home.prompt("Change the shell while I am away");
    const card = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "Approvals card while absent");
    expect(card.method).toBe("change");
    await settingsService(f).invoke(phone, "extension.respond", { commandId: `absent-card-${++sequence}`, sessionId: home.id, interactionId: card.id,
      hostEpoch: card.hostEpoch, presentationRevision: card.presentationRevision, value: { digest: card.method === "change" ? card.review.digest : "", approved: false } });
    await carding;
    await waitFor(() => !home.isBusy, "declined card settled");

    f.registry.subscribe("phone", home.id);
    f.registry.setPresentationVisibility({ clientId: "phone", sessionId: home.id, subscriptionToken: "subscription", revision: 1, visible: true });
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_user", decisions, { id: "present-ask" })], { stopReason: "toolUse" }), fauxAssistantMessage("Answered")]);
    const asking = home.prompt("Decide while I watch");
    const form = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "one form while present");
    expect(home.snapshot().extensionPresentation.pendingInteractions).toHaveLength(1);
    expect(form.method === "form" && form.form.questions.map(question => question.options[0]!.label)).toEqual(["Keep (Recommended)", "Keep (Recommended)", "Keep (Recommended)"]);
    home.respondToInteraction(form.id, form.hostEpoch, form.presentationRevision,
      { version: 1, answers: [0, 1, 2].map(index => ({ questionId: `question-${index}`, optionIds: [`question-${index}-option-0`] })) }, false);
    await asking;
    await waitFor(() => !home.isBusy, "present ask settled");
    expect(home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "present-ask"))
      .toMatchObject({ message: { isError: false, details: { cancelled: false } } });
  });

  it("prepares a Replace checkpoint only when ready, then sends one notify and one Replace card whose tap starts the replace once", async () => {
    const plan = { startable: true, path: "full", reason: "Full signed build", revision: "b".repeat(40), running: "a".repeat(40), migrations: ["budget-task"],
      iphoneBuild: null as null | { id: string; page: string } };
    const started: unknown[] = [];
    const f = await fixture(false, undefined, undefined, { delivery: { plan: async () => plan, start: async expected => { started.push(expected); return { operationId: "replace-1" }; } } });
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const result = (id: string) => home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id);
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("task", { action: "checkpoint" }, { id: "not-ready" })], { stopReason: "toolUse" }), fauxAssistantMessage("Not ready")]);
    await home.prompt("Prepare the rebuild checkpoint");
    await waitFor(() => !home.isBusy, "not-ready checkpoint settled");
    expect(result("not-ready")).toMatchObject({ message: { isError: false, details: { ready: false, blockers: ["no iPhone build of bbbbbbbbb is published"] } } });
    expect(home.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect(f.notifications.filter(input => String(input.sourceId).startsWith("replace-ready:"))).toEqual([]);

    plan.iphoneBuild = { id: "build-1", page: "https://fixture.invalid/" };
    const copy = "Ready to update Tron to bbbbbbbbb: 0 workers parked, iPhone build ready, 1 migration (backup first). Replace now?";
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("task", { action: "checkpoint" }, { id: "ready" })], { stopReason: "toolUse" }), fauxAssistantMessage("Asked")]);
    const asking = home.prompt("Prepare the rebuild checkpoint again");
    const card = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "Replace card");
    if (card.method !== "change") throw new Error("Expected the shared change card");
    expect(card.review).toMatchObject({ title: "Replace Tron", requiresTap: true, reason: copy });
    expect(f.notifications.filter(input => String(input.sourceId).startsWith("replace-ready:")).map(input => input.message)).toEqual([copy]);
    expect(started).toEqual([]);
    await settingsService(f).invoke(phone, "extension.respond", { commandId: `replace-card-${++sequence}`, sessionId: home.id, interactionId: card.id,
      hostEpoch: card.hostEpoch, presentationRevision: card.presentationRevision, value: { digest: card.review.digest, approved: true } });
    await asking;
    await waitFor(() => !home.isBusy, "approved checkpoint settled");
    expect(started).toEqual([{ revision: "b".repeat(40), migrations: ["budget-task"] }]);
    expect(result("ready")).toMatchObject({ message: { isError: false, details: { ready: true, started: true, text: copy } } });
  });

  async function checkpointFixture() {
    let starts = 0;
    const f = await fixture(false, undefined, undefined, { delivery: {
      plan: async () => ({ path: "full", reason: "Signed", revision: "b".repeat(40), iphoneBuild: { id: "build", page: "https://fixture.invalid/" } }),
      start: async () => ++starts,
    } });
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const task = (input: Record<string, unknown>, id: string) => fauxToolCall("task", input, { id });
    const checkpoint = (id: string) => task({ action: "checkpoint" }, id);
    const result = (id: string) => home.canonicalSessionEntries().flatMap(entry =>
      entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id ? [entry.message.details] : [])[0];
    const service = settingsService(f);
    const card = () => home.snapshot().extensionPresentation.pendingInteractions[0];
    const approve = async (change: ExtensionInteraction) => {
      if (change.method !== "change") throw new Error("Expected a change card");
      await service.invoke(phone, "extension.respond", { commandId: `replace-card-${++sequence}`, sessionId: home.id, interactionId: change.id,
        hostEpoch: change.hostEpoch, presentationRevision: change.presentationRevision, value: { digest: change.review.digest, approved: true } });
    };
    const question = fauxAssistantMessage([fauxToolCall("decision", { action: "post", key: "release", category: "scope", pattern: "one-off",
      title: "Release", question: "Which branch?", context: "Both are ready", recommended: "main", why: "Current", blocks: { text: "Build" },
      options: [{ id: "main", label: "Main", consequence: "Ship main" }, { id: "release", label: "Release", consequence: "Ship release" }] }, { id: "select" })],
      { stopReason: "toolUse" });
    const answer = (decisionId: string) => f.registry.moduleHost.rpc("decision.answer")!.handle({ id: decisionId, revision: 1, commandId: decisionId, optionId: "main" },
      { client: "phone", identity: "maintainer", isLocal: false });
    return { f, home, task, checkpoint, result, card, approve, question, answer, starts: () => starts };
  }

  it.each(["before", "during"])("requires a fresh disposition for work ready %s Replace approval", async when => {
    const { f, home, task, checkpoint, result, card, approve, question, answer, starts } = await checkpointFixture();
    let decisionId: string | undefined;
    if (when === "during") {
      f.faux.setResponses([question, fauxAssistantMessage("Waiting")]);
      await home.prompt("Ask about delivery");
      await waitFor(() => !home.isBusy, "decision posted");
      decisionId = (result("select") as { id: string }).id;
    }
    const { outcomeRef } = await homeOwnerOf(f.registry).taskTool(home.id, { action: "outcome", finish: "Verify delivery", text: "Choose branch",
      ...(decisionId ? { disposition: "wait", decisionId } : { disposition: "direct" }) }) as { outcomeRef: string };
    if (when === "before") {
      f.faux.setResponses([fauxAssistantMessage("Waiting"), fauxAssistantMessage("Still waiting")]);
      await home.prompt("Review outstanding work");
      await waitFor(() => !home.isBusy, "prior turn settled");
      expect(home.canonicalSessionEntries()).toContainEqual(expect.objectContaining({ customType: "tron.home-return.v1", details: [outcomeRef] }));
    }
    f.faux.setResponses([fauxAssistantMessage([checkpoint("check")], { stopReason: "toolUse" }), fauxAssistantMessage("Noted"), fauxAssistantMessage("Ready")]);
    const checking = home.prompt("Prepare delivery");
    if (decisionId) {
      const pending = await waitFor(card, "waiting on approval");
      await answer(decisionId);
      await approve(pending);
    } else {
      await waitFor(() => card() || result("check"), "checkpoint response");
      expect(card()).toBeUndefined();
      expect(f.notifications.filter(item => String(item.sourceId).startsWith("replace-ready:"))).toEqual([]);
    }
    await checking;
    await waitFor(() => !home.isBusy, "checkpoint blocked");
    expect(starts()).toBe(0);
    expect(result("check")).toMatchObject({ ready: false, blockers: [expect.stringContaining(outcomeRef)] });
    f.faux.setResponses([fauxAssistantMessage([task({ action: "outcome", outcomeRef, disposition: "direct", text: "Replace then verify" }, "direct"),
      checkpoint("retry")], { stopReason: "toolUse" }), fauxAssistantMessage("Started"), fauxAssistantMessage("Noted")]);
    const retry = home.prompt("Verify after Replace");
    const fresh = await waitFor(card, "fresh approval");
    expect(starts()).toBe(0);
    await approve(fresh);
    await retry;
    expect(starts()).toBe(1);
  });

  it("refuses a Replace tap if a parked worker resumed while approval was open", async () => {
    const { f, home, checkpoint, result, card, approve, question, answer, starts } = await checkpointFixture();
    const owner = homeOwnerOf(f.registry);
    let decision!: string;
    f.faux.setResponses([question, context => {
      const posted = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "select");
      if (posted?.role !== "toolResult") throw new Error("Worker decision missing");
      decision = (posted.details as { id: string }).id;
      return fauxAssistantMessage([fauxToolCall("checkin", { step: "Select", done: "Asked", next: "Build", waitFor: { decision } })], { stopReason: "toolUse" });
    }]);
    const run = await owner.dispatchTask(home.id, { taskId: "release-worker", target: f.cwd, intent: "Build the selection" });
    const worker = await f.registry.acquire(run.sessionId);
    await waitFor(() => worker.ownedTurns.waitingTask, "worker parked");
    const working = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.faux.setResponses([fauxAssistantMessage([checkpoint("check")], { stopReason: "toolUse" }), async () => {
      working.resolve();
      await finish.promise;
      return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" });
    }, fauxAssistantMessage("Still working"), fauxAssistantMessage("Worker finished")]);
    const checking = home.prompt("Prepare delivery");
    try {
      const pending = await waitFor(card, "approval with a parked worker");
      await answer(decision);
      await working.promise;
      await approve(pending);
      await checking;
      expect(starts()).toBe(0);
      expect(result("check")).toMatchObject({ ready: false, blockers: [expect.stringContaining(run.taskId)] });
    } finally { finish.resolve(); }
    expect((await run.completion).terminalEvidence?.outcome).toBe("final");
  });

  it("applies a reversible routine edit in its original real tool turn without any approval reader or form", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Retry transient failures", changes: [
      { key: "run.retry.maxRetries", layer: "session", op: "set", value: 3 },
    ] })], { stopReason: "toolUse" }), fauxAssistantMessage("Finished")]);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Change retries");
    expect(home.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect(await waitFor(() => home.snapshot().transcript.find(item => item.kind === "message" && item.role === "toolResult"), "routine tool result"))
      .toMatchObject({ isError: false, details: { status: "applied", review: { requiresTap: false }, changes: [expect.objectContaining({ before: null, after: 3 })] } });
    const service = settingsService(f);
    await expect(service.invoke(phone, "settings.approvals", {})).rejects.toMatchObject({ code: "not_found" });
    await expect(service.invoke(phone, "settings.decide", { commandId: "retired-decision" })).rejects.toMatchObject({ code: "not_found" });
    expect((await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries).toHaveLength(1);
  });

  it("publishes the exact built-in card, refuses local/generic/stale answers without consuming it, then applies once under the response receipt", async () => {
    const f = await nativeChange();
    try {
      expect(f.interaction.review).toMatchObject({ requiresTap: true, title: "Shell", reason: "Choose the exact shell" });
      expect(f.interaction.review.items[0]).toMatchObject({ label: "Shell", after: "/bin/zsh", detail: expect.stringContaining("Global stored value") });
      await expect(f.answer(true, f.interaction, { digest: f.interaction.review.digest, approved: true }, { ...phone, isLocal: true })).rejects.toMatchObject({ code: "invalid_request" });
      await expect(f.answer(true, f.interaction, { version: 1, answers: [] })).rejects.toMatchObject({ code: "invalid_request" });
      await expect(f.answer(true, f.interaction, { digest: "0".repeat(64), approved: true })).rejects.toMatchObject({ code: "invalid_request" });
      await expect(f.answer(true, { ...f.interaction, hostEpoch: "retired" })).rejects.toMatchObject({ code: "conflict" });
      await expect(f.answer(true, { ...f.interaction, presentationRevision: f.interaction.presentationRevision + 1 })).rejects.toMatchObject({ code: "conflict" });
      expect(f.home.snapshot().extensionPresentation.pendingInteractions).toHaveLength(1);
      expect((await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries).toEqual([]);
      const answers = await Promise.allSettled([f.answer(true), f.answer(true)]);
      expect(answers.filter(answer => answer.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { answered: true } }]);
      expect(answers.filter(answer => answer.status === "rejected")).toEqual([{ status: "rejected", reason: expect.objectContaining({ code: "not_found" }) }]);
      await f.prompting;
      expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).shellPath).toBe("/bin/zsh");
      const history = (await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries;
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ actor: { kind: "ui", id: "device:phone" }, status: "applied", after: "/bin/zsh", commandId: expect.stringMatching(/^native-response-/) });
      await expect(f.service.invoke(phone, "extension.respond", { commandId: history[0]!.commandId, sessionId: f.home.id,
        interactionId: f.interaction.id, hostEpoch: f.interaction.hostEpoch, presentationRevision: f.interaction.presentationRevision,
        value: { digest: f.interaction.review.digest, approved: true } })).resolves.toEqual({ answered: true });
      expect((await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries).toHaveLength(1);
      expect(f.home.snapshot().transcript.find(item => item.kind === "message" && item.role === "toolResult" && item.toolCallId === "native-change"))
        .toMatchObject({ isError: false, details: { status: "applied" } });
      await expect(f.service.invoke(phone, "settings.undo", { commandId: `undo-tapped-${++sequence}`, changeId: history[0]!.changeId }))
        .resolves.toMatchObject({ status: "applied" });
      expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).shellPath).toBeUndefined();
      expect((await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries.filter(entry => entry.undoOf === history[0]!.changeId)).toHaveLength(1);
      await saveCase("accepted", { interaction: f.interaction, history });
    } finally { await f.home.abort("agent"); await f.prompting; }
  });

  it.each([false, true])("decline or Stop before acceptance has no effect (Stop=%s)", async stop => {
    const f = await nativeChange();
    try {
      if (stop) await f.home.abort("agent"); else await f.answer(false);
      await f.prompting;
      expect(f.home.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
      expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).shellPath).toBeUndefined();
      expect((await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries).toEqual([]);
      await expect(f.answer(true)).rejects.toMatchObject({ code: "not_found" });
    } finally { await f.home.abort("agent"); await f.prompting; }
  });

  it("replans the actual store after the human wait and refuses a stale exact review", async () => {
    const f = await nativeChange();
    try {
      await expect(f.service.invoke(phone, "settings.change", { commandId: "other-shell-accepted", target: { kind: "global" }, changes: [{ key: "tools.shell.path", layer: "global", op: "set", value: "/bin/bash" }] }))
        .resolves.toMatchObject({ status: "applied", review: { requiresTap: true } });
      await expect(f.answer(true)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("stale") });
      await f.prompting;
      expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).shellPath).toBe("/bin/bash");
      expect((await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries).toHaveLength(1);
    } finally { await f.home.abort("agent"); await f.prompting; }
  });

  it("refuses a worker removed after native review instead of applying through a retired source", async () => {
    const f = await nativeChange();
    try {
      const workerID = (await homeOwnerOf(f.registry).taskStatus("diff-worker")).sessionId!;
      (f.registry as any).options.idleRuntimeMs = 0;
      await waitFor(async () => { await (f.registry as any).evictIdle(); return !(f.registry as any).slots.has(workerID); }, "the settled worker's runtime is evicted");
      await rm((await f.registry.sessionFile(workerID))!);
      await waitFor(async () => !(await f.registry.catalog("all")).sessions.some(row => row.id === workerID), "the removed worker leaves the catalog");
      await expect(f.answer(true)).rejects.toBeDefined();
      await f.prompting;
      expect((await f.settings.settingsChanges.history({ key: "tools.shell.path" }, { kind: "ui", id: "maintainer" })).entries).toEqual([]);
      expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).shellPath).toBeUndefined();
    } finally { await f.home.abort("agent"); await f.prompting; }
  });

  it.each([false, true])("refuses an own-session SDK edit before a card or write (dryRun=%s)", async dryRun => {
    const f = await fixture();
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId), before = home.snapshot().thinkingLevel;
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", { action: "change", dryRun, reason: "Less thinking", changes: [
      { key: "model.thinking[role=chat]", layer: "session", op: "set", value: "low" },
    ] })], { stopReason: "toolUse" }), fauxAssistantMessage("Noted")]);
    await home.prompt("Change own thinking");
    const result = await waitFor(() => home.snapshot().transcript.find(item => item.kind === "message" && item.role === "toolResult"), "own SDK refusal");
    if (dryRun) expect(result).toMatchObject({ isError: false, details: { dryRun: true, status: "failed", changes: [expect.objectContaining({ status: "failed", error: { code: "busy", message: expect.stringContaining("between runs") } })] } });
    else expect(result).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining("between runs") })] });
    expect(home.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect((await f.settings.settingsChanges.history({ key: "model.thinking" }, { kind: "ui", id: "maintainer" })).entries).toEqual([]);
    expect(home.snapshot().thinkingLevel).toBe(before);
  });

  it("a mixed valid/refused dry run fails the whole bundle just like its live call", async () => {
    const f = await fixture();
    await releaseHome(f.registry);
    const changes = [{ key: "run.retry.maxRetries", layer: "session", op: "set", value: 3 }, { key: "model.thinking[role=chat]", layer: "session", op: "set", value: "low" }];
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("settings", { action: "change", dryRun: true, reason: "Mixed preview", changes }, { id: "mixed-dry" })], { stopReason: "toolUse" }), fauxAssistantMessage("Noted"),
      fauxAssistantMessage([fauxToolCall("settings", { action: "change", reason: "Mixed live", changes }, { id: "mixed-live" })], { stopReason: "toolUse" }), fauxAssistantMessage("Noted")]);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Preview mixed request");
    expect(await waitFor(() => home.snapshot().transcript.find(item => item.kind === "message" && item.role === "toolResult" && item.toolCallId === "mixed-dry"), "mixed preview result"))
      .toMatchObject({ isError: false, details: { dryRun: true, status: "failed" } });
    await waitFor(() => !home.isBusy, "mixed preview settled");
    await home.prompt("Make mixed request");
    expect(await waitFor(() => home.snapshot().transcript.find(item => item.kind === "message" && item.role === "toolResult" && item.toolCallId === "mixed-live"), "mixed live result"))
      .toMatchObject({ isError: true });
    expect(home.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect((await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries).toEqual([]);
  });

  it("the shared card retains complete long text, raw tool selections and exact target scope", async () => {
    const instructions = "Keep every detail " + "x".repeat(120) + " [label](https://example.test/full-target) ![image](https://example.test/raw.png)";
    const tools = ["read", "write", "edit", "bash", "settings"];
    const f = await nativeChange([{ key: "context.compaction.instructions", layer: "session", op: "set", value: instructions }, { key: "tools.active", layer: "session", op: "set", value: tools },
      { key: "context.images.block", layer: "session", op: "set", value: false }], true);
    try {
      const exact = f.interaction.review.items.map(item => JSON.parse(item.exact!));
      expect(exact.find(item => item.key === "context.compaction.instructions").after).toBe(instructions);
      expect(exact.find(item => item.key === "tools.active").after).toEqual(tools);
      expect(exact.every(item => item.target.kind === "session" && item.target.sessionId)).toBe(true);
      await f.answer(false); await f.prompting;
      await saveCase("complete-diff", { interaction: f.interaction });
    } finally { await f.home.abort("agent"); await f.prompting; }
  });

  it.each([
    ["prefix\u009dnot-hidden\u009cafter\u007f\u0085\u2028\u2029", "\\u009dnot-hidden\\u009cafter\\u007f\\u0085\\u2028\\u2029", "Reason\u009dnot-hidden\u007ftail", "\\u009dnot-hidden\\u007ftail"],
    ["visible\u061c\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\ufeffend", "visible\\u061c\\u200b\\u200c\\u200d\\u200e\\u200f\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069\\ufeffend", "Visible reason", "Visible reason"],
    ["visible\u{e0041}\u2060\u00ad\u180e\u115f\u1160\u3164\ufff9\ufffa\ufffbend", "visible\\udb40\\udc41\\u2060\\u00ad\\u180e\\u115f\\u1160\\u3164\\ufff9\\ufffa\\ufffbend", "Reason\u{e0041}\u2060tail", "Reason\\udb40\\udc41\\u2060tail"],
  ])("discloses controls, bidi and astral tags without hiding exact value or reason (%s)", async (value, expected, reason, expectedReason) => {
    const f = await nativeChange([{ key: "context.compaction.instructions", layer: "session", op: "set", value }, { key: "context.images.block", layer: "session", op: "set", value: false }], true, reason);
    try {
      expect(f.interaction.review.reason).toContain(expectedReason);
      expect(f.interaction.review.items[0]!.after).toContain(expected);
      expect(JSON.parse(f.interaction.review.items[0]!.exact!).key).toBe("context.compaction.instructions");
      await f.answer(false); await f.prompting;
    } finally { await f.home.abort("agent"); await f.prompting; }
  });

  it("the real kernel retains accepted callback/response ownership through abort and retirement, without early acknowledgement", async () => {
    const f = await fixture();
    const store = new ExtensionPresentationStore(() => {}), broker = new SemanticUIBroker(store), controller = new AbortController();
    let release!: () => void, requestSettled = false, acknowledged = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const effect = join(f.root, "native-effect.json");
    const review = changeReview("kernel-effect", { title: "Exact file effect", requiresTap: true, items: [{ label: "File", before: "Absent", after: "Accepted command" }] });
    const requested = broker.requestChange({ review, signal: controller.signal, apply: async accepted => {
      await writeFile(effect, JSON.stringify(accepted)); await gate; return accepted.commandId;
    } }).then(value => { requestSettled = true; return value; });
    const interaction = broker.interactions()[0]!;
    const response = Promise.resolve(broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision, { digest: review.digest, approved: true }, false, { deviceId: phone.identity, commandId: "held-effect-command" }))
      .then(() => { acknowledged = true; });
    try {
      await waitFor(async () => readFile(effect, "utf8").catch(() => undefined), "actual accepted effect");
      controller.abort(); broker.retire();
      expect(requestSettled).toBe(false); expect(acknowledged).toBe(false);
      expect(JSON.parse(await readFile(effect, "utf8"))).toEqual({ deviceId: phone.identity, commandId: "held-effect-command" });
      release(); await expect(requested).resolves.toBe("held-effect-command"); await response;
      expect(acknowledged).toBe(true);
    } finally { release(); await Promise.allSettled([requested, response]); broker.retire(); }
  });

  it("refuses a truncated indexed closed group instead of restoring only its surviving members", async () => {
    const f = await fixture(), record = f.settings.settingsChanges.record;
    const seed = { at: new Date().toISOString(), actor: { kind: "ui" as const, id: phone.identity }, target: { kind: "home" as const }, layer: "session" as const,
      key: "home.profile.item", op: "set" as const, before: "before", after: "after", status: "applied" as const };
    await record.append(Array.from({ length: 499 }, (_, index) => ({ ...seed, changeId: `seed-${index}` })));
    await record.append(["member-a", "member-b"].map(changeId => ({ ...seed, changeId, group: { id: "complete-group", size: 2 } })));
    await record.append([{ ...seed, changeId: "tail" }]);
    expect((await record.group("complete-group", 2)).map(entry => entry.changeId)).toEqual(["member-a", "member-b"]);
    const path = join(record.path, "000000.jsonl"), original = await readFile(path, "utf8");
    await writeFile(path, original.split("\n").slice(0, 499).join("\n") + "\n");
    await expect(record.recover()).rejects.toMatchObject({ code: "conflict" });
    await expect(record.group("complete-group", 2)).rejects.toMatchObject({ code: "conflict" });
    await saveCase("truncated-group", { indexedRows: 500, actualRows: 499, missing: "member-a" });
  });

  it("reads pre-retirement audit rows, including approval facts, as immutable history without an Undo", async () => {
    const f = await fixture(), directory = join(f.root, "stable-home", "state", "settings", "changes");
    const rows = [
      "{\"changeId\":\"00000005-0000-4000-8000-000000000000\",\"at\":\"2026-01-01T00:00:00.000Z\",\"actor\":{\"kind\":\"agent\",\"id\":\"01a00000-0000-7000-8000-00000000c0a1\",\"sessionId\":\"01a00000-0000-7000-8000-00000000c0a1\"},\"target\":{\"kind\":\"global\"},\"layer\":\"global\",\"key\":\"run.retry.maxRetries\",\"op\":\"set\",\"before\":6,\"after\":2,\"reason\":\"Corpus: an agent asks to retry less\",\"tier\":\"approve\",\"tierBasis\":{\"direction\":\"widen\",\"floor\":\"approve\",\"floorSource\":\"override\",\"web\":false,\"risk\":null},\"status\":\"pending\",\"requestId\":\"00000006-0000-4000-8000-000000000000\"}",
      "{\"changeId\":\"00000007-0000-4000-8000-000000000000\",\"at\":\"2026-01-01T00:00:00.000Z\",\"actor\":{\"kind\":\"agent\",\"id\":\"01a00000-0000-7000-8000-00000000c0a1\",\"sessionId\":\"01a00000-0000-7000-8000-00000000c0a1\"},\"target\":{\"kind\":\"global\"},\"layer\":\"global\",\"key\":\"context.images.block\",\"op\":\"set\",\"before\":true,\"after\":false,\"reason\":\"Corpus: an agent asks to allow images\",\"tier\":\"approve\",\"tierBasis\":{\"direction\":\"widen\",\"floor\":\"approve\",\"floorSource\":\"code\",\"web\":false,\"risk\":null},\"status\":\"pending\",\"requestId\":\"00000008-0000-4000-8000-000000000000\"}",
      "{\"changeId\":\"00000009-0000-4000-8000-000000000000\",\"at\":\"2026-01-01T00:00:00.000Z\",\"actor\":{\"kind\":\"agent\",\"id\":\"01a00000-0000-7000-8000-00000000c0a1\",\"sessionId\":\"01a00000-0000-7000-8000-00000000c0a1\"},\"target\":{\"kind\":\"global\"},\"layer\":\"global\",\"key\":\"run.retry.maxRetries\",\"op\":\"set\",\"before\":6,\"after\":2,\"reason\":\"Corpus: an agent asks to retry less\",\"tier\":\"approve\",\"tierBasis\":{\"direction\":\"widen\",\"floor\":\"approve\",\"floorSource\":\"override\",\"web\":false,\"risk\":null},\"status\":\"declined\",\"requestId\":\"00000006-0000-4000-8000-000000000000\",\"refersTo\":\"00000005-0000-4000-8000-000000000000\",\"decidedBy\":{\"kind\":\"ui\",\"id\":\"device:corpus-phone\"}}",
    ];
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "000000.jsonl"), rows.map(row => row + "\n").join(""));
    await writeFile(join(directory, "index.json"), JSON.stringify({ version: 1, segments: [{ name: "000000", count: rows.length }] }));
    const record = new SettingsChangeRecord(join(f.root, "stable-home"));
    expect((await record.page({ limit: 10 })).entries).toEqual(rows.map(row => JSON.parse(row)).reverse());
    const pending = JSON.parse(rows[0]!) as { changeId: string };
    expect(await record.entry(pending.changeId)).toEqual({ entry: JSON.parse(rows[0]!), facts: [JSON.parse(rows[2]!)] });
    const changes = new SettingsChangePath(f.settings.settingsModel, record, {});
    await expect(changes.undo(pending.changeId, { actor: { kind: "ui", id: phone.identity }, commandId: "stable-pending-undo" })).rejects.toMatchObject({ code: "conflict", message: "Only an applied change can be undone" });
    await record.append([{ ...JSON.parse(rows[0]!), changeId: "after-retirement", status: "applied", tier: undefined, tierBasis: undefined, requestId: undefined }]);
    expect((await record.page({ limit: 10 })).entries.map(entry => entry.changeId)).toEqual(["after-retirement", ...rows.map(row => JSON.parse(row).changeId).reverse()]);
  });

  it("history reads observe one published audit cut while real appends replace the tail segment", async () => {
    const f = await fixture(), record = f.settings.settingsChanges.record;
    const seed = { at: new Date().toISOString(), actor: { kind: "ui" as const, id: phone.identity }, target: { kind: "global" as const }, layer: "global" as const,
      key: "run.retry.maxRetries", op: "set" as const, before: 1, after: 2, status: "applied" as const };
    await record.append([{ ...seed, changeId: "race-seed" }]);
    let writing = true, reads = 0;
    const writer = (async () => {
      try { for (let index = 0; index < 150; index += 1) await record.append([{ ...seed, changeId: `race-${index}` }]); }
      finally { writing = false; }
    })();
    const readers = Array.from({ length: 4 }, async () => {
      while (writing) {
        await record.find("race-absent"); await record.entry("race-seed"); reads += 2;
      }
    });
    await Promise.all([writer, ...readers]);
    expect(reads).toBeGreaterThan(0);
    expect((await record.page({ limit: 200, filter: entry => entry.changeId.startsWith("race-") })).entries).toHaveLength(151);
  });

  it("an unanswered exact change card expires after a day, applies nothing and refuses a late tap", async () => {
    vi.useFakeTimers();
    const broker = new SemanticUIBroker(new ExtensionPresentationStore(() => {}));
    let applied = 0;
    try {
      const review = changeReview("expiring", { title: "Expiring change", requiresTap: true, items: [{ label: "Effect", before: "Absent", after: "Present" }] });
      const requested = broker.requestChange({ review, apply: async () => { applied += 1; return "applied"; } }).then(value => ({ value }), error => ({ error }));
      const interaction = broker.interactions()[0]!;
      expect(Date.parse(interaction.expiresAt!) - Date.now()).toBe(CHANGE_REVIEW_TTL_MS);
      await vi.advanceTimersByTimeAsync(CHANGE_REVIEW_TTL_MS - 1);
      expect(broker.interactions()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await requested).toMatchObject({ error: { code: "conflict", message: expect.stringContaining("expired") } });
      expect(broker.interactions()).toEqual([]);
      expect(() => broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision, { digest: review.digest, approved: true }, false,
        { deviceId: phone.identity, commandId: "late-tap" })).toThrow();
      expect(applied).toBe(0);
    } finally { broker.retire(); vi.useRealTimers(); }
  });

  it("a synchronous trusted callback throw settles both the original request and the response", async () => {
    const broker = new SemanticUIBroker(new ExtensionPresentationStore(() => {}));
    const review = changeReview("throw", { title: "Throwing callback", requiresTap: true, items: [{ label: "Effect", before: "Absent", after: "Attempt" }] });
    const requested = broker.requestChange({ review, apply: () => { throw new Error("synchronous effect failure"); } });
    const settled = requested.then(value => value, error => error);
    const interaction = broker.interactions()[0]!;
    try {
      await expect(broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision, { digest: review.digest, approved: true }, false, { deviceId: phone.identity, commandId: "throwing-effect-command" })).rejects.toThrow("synchronous effect failure");
      expect(await settled).toMatchObject({ message: "synchronous effect failure" });
      expect(broker.interactions()).toEqual([]);
    } finally { broker.retire(); }
  });
});

describe("package update through the registered settings tool", () => {
  it("applies one Home npm update behind its exact native card and refuses an ordinary chat's attempt", async () => {
    const f = await fixture();
    const name = `tron-update-e2e-${Date.now()}`;
    const registry = await publishedNpmRegistry(f.root, [{ name, versions: ["1.0.0", "1.2.0", "1.3.0"], latest: "1.0.0" }]);
    try {
      const source = `npm:${name}`;
      const settingsPath = join(f.agentDir, "settings.json");
      const existing = JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}"));
      await writeFile(settingsPath, JSON.stringify({ ...existing, packages: [source] }));
      await installConfiguredPackage(f.agentDir, f.cwd, source);
      const installedVersion = async (configured = source) => {
        const installedPath = (await f.packages.list(f.cwd)).packages.find(row => row.source === configured)?.installedPath;
        return installedPath ? JSON.parse(await readFile(join(installedPath, "package.json"), "utf8")).version as string : undefined;
      };
      expect(await installedVersion()).toBe("1.0.0");
      await releaseHome(f.registry);

      const home = await f.registry.acquire(f.home.sessionId);
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", { action: "update", source, version: "1.2.0", reason: "Home requested the exact fixture update" }, { id: "package-update" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Package updated"),
      ]);
      const prompting = home.prompt("Update the fixture package").then(() => waitFor(() => !home.isBusy, "package update turn settled"));
      const interaction = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "package update card");
      if (interaction.method !== "change") throw new Error("Expected the shared native install card");
      expect(interaction.review).toMatchObject({ requiresTap: true, title: `Update ${name} to exactly 1.2.0`, items: [
        expect.objectContaining({ label: `Package ${name}`, before: "1.0.0", after: "1.2.0" }),
        expect.objectContaining({ label: "Configured source", before: source, after: `npm:${name}@1.2.0` }),
      ] });
      expect(await installedVersion()).toBe("1.0.0");
      registry.state.latest[name] = "1.3.0";

      const service = settingsService(f);
      const respond = (commandId: string) => service.invoke(phone, "extension.respond", { commandId, sessionId: home.id,
        interactionId: interaction.id, hostEpoch: interaction.hostEpoch, presentationRevision: interaction.presentationRevision,
        value: { digest: interaction.review.digest, approved: true } });
      await respond("package-update-response-1");
      await prompting;
      expect(await installedVersion(`npm:${name}@1.2.0`)).toBe("1.2.0");
      expect(JSON.parse(await readFile(settingsPath, "utf8")).packages).toEqual([`npm:${name}@1.2.0`]);
      await respond("package-update-response-2").catch(() => undefined);
      expect(await installedVersion(`npm:${name}@1.2.0`)).toBe("1.2.0");
      const audited = (await f.settings.settingsChanges.history({ key: "package.update" }, { kind: "ui", id: "maintainer" })).entries;
      expect(audited.map(entry => entry.status).sort()).toEqual(["applied", "started"]);
      expect(audited.find(entry => entry.status === "applied")).toMatchObject({ action: true, reason: "Home requested the exact fixture update" });

      const chat = await f.registry.create(f.cwd);
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", { action: "update", source: `npm:${name}@1.2.0`, version: "1.3.0", reason: "Ordinary chat attempt" }, { id: "chat-update" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Refused"),
      ]);
      await chat.prompt("Try to update the package from chat");
      await waitFor(() => !chat.isBusy, "ordinary chat update settled");
      expect(chat.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "chat-update"))
        .toMatchObject({ type: "message", message: { role: "toolResult", isError: true } });
      expect(chat.snapshot().extensionPresentation.pendingInteractions).toHaveLength(0);
      expect(await installedVersion(`npm:${name}@1.2.0`)).toBe("1.2.0");
    } finally {
      await registry.close();
    }
  });

  it("refuses an approval made stale by an out-of-band change to the installed package and installs nothing", async () => {
    const f = await fixture();
    const name = `tron-update-stale-${Date.now()}`;
    const registry = await publishedNpmRegistry(f.root, [{ name, versions: ["1.0.0", "1.2.0"], latest: "1.0.0" }]);
    try {
      const source = `npm:${name}`;
      const settingsPath = join(f.agentDir, "settings.json");
      const existing = JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}"));
      await writeFile(settingsPath, JSON.stringify({ ...existing, packages: [source] }));
      await installConfiguredPackage(f.agentDir, f.cwd, source);
      await releaseHome(f.registry);

      const home = await f.registry.acquire(f.home.sessionId);
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", { action: "update", source, version: "1.2.0", reason: "Home requested the stale fixture update" }, { id: "package-update-stale" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Refused"),
      ]);
      const prompting = home.prompt("Update the stale fixture package").then(() => waitFor(() => !home.isBusy, "stale package update settled"));
      const interaction = await waitFor(() => home.snapshot().extensionPresentation.pendingInteractions[0], "stale package update card");
      if (interaction.method !== "change") throw new Error("Expected the shared native install card");

      const installedPath = (await f.packages.list(f.cwd)).packages.find(row => row.source === source)!.installedPath!;
      const manifest = join(installedPath, "package.json");
      await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), version: "0.9.9" }));

      const service = settingsService(f);
      await expect(service.invoke(phone, "extension.respond", { commandId: "package-update-stale-response", sessionId: home.id,
        interactionId: interaction.id, hostEpoch: interaction.hostEpoch, presentationRevision: interaction.presentationRevision,
        value: { digest: interaction.review.digest, approved: true } })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("changed since review") });
      await prompting;

      expect(JSON.parse(await readFile(manifest, "utf8")).version).toBe("0.9.9");
      expect(JSON.parse(await readFile(settingsPath, "utf8")).packages).toEqual([source]);
      expect((await f.settings.settingsChanges.history({ key: "package.update" }, { kind: "ui", id: "maintainer" })).entries).toEqual([]);
      expect(home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "package-update-stale"))
        .toMatchObject({ type: "message", message: { role: "toolResult", isError: true } });
      expect(JSON.stringify(home.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "package-update-stale")))
        .toContain("The package changed since review; nothing was applied");
    } finally {
      await registry.close();
    }
  });
});

describe("push registration retry card is a typed native intent", () => {
  it("presents the exact intent, applies only on the exact tap, and refuses a duplicate or stale digest", async () => {
    const review = pushRetryReview({ sessionId: "session-retry", toolCallId: "call-retry", reason: "Alerts stopped" });
    expect(decodeChangeReview(JSON.parse(encodeChangeReview(review)))).toEqual(review);
    const broker = new SemanticUIBroker(new ExtensionPresentationStore(() => {}));
    let applied: Array<{ deviceId: string; commandId: string }> = [];
    try {
      const requested = broker.requestChange({ review, apply: async acceptance => { applied.push(acceptance); return { status: "requested" as const, deviceId: acceptance.deviceId }; } });
      const settled = requested.then(value => ({ value }), error => ({ error }));
      const interaction = broker.interactions()[0]!;
      expect(interaction.method).toBe("change");
      if (interaction.method !== "change") throw new Error("the push retry card is not a change review");
      expect(interaction.review).toMatchObject({ intent: "push-registration-retry", requiresTap: true, digest: review.digest });
      expect(() => broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision,
        { digest: "0".repeat(64), approved: true }, false, { deviceId: phone.identity, commandId: "stale-digest" })).toThrow(expect.objectContaining({ code: "invalid_request" }) as never);
      expect(applied).toEqual([]);
      await broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision,
        { digest: review.digest, approved: true }, false, { deviceId: phone.identity, commandId: "exact-tap" });
      expect(await settled).toEqual({ value: { status: "requested", deviceId: phone.identity } });
      expect(() => broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision,
        { digest: review.digest, approved: true }, false, { deviceId: phone.identity, commandId: "duplicate-tap" })).toThrow(expect.objectContaining({ code: "not_found" }) as never);
      expect(applied).toEqual([{ deviceId: phone.identity, commandId: "exact-tap" }]);
      expect(pushRetryReview({ sessionId: "session-retry", toolCallId: "call-retry", reason: "Other reason" }).digest).toBe(review.digest);
      expect(pushRetryReview({ sessionId: "session-other", toolCallId: "call-retry", reason: "Alerts stopped" }).digest).not.toBe(review.digest);
    } finally { broker.retire(); }
  });

  it("a provider-api-key card takes the typed key only in its approving answer and hands it to apply, never to the projection", async () => {
    expect(() => decodeChangeReview({ ...JSON.parse(encodeChangeReview(pushRetryReview({ sessionId: "s", toolCallId: "c", reason: "r" }))), intent: "unknown-intent" })).toThrow();
    const typed = "sk-typed-key-fixture";
    const review = changeReview({ provider: "keyed" }, { title: "Custom model provider", requiresTap: true, intent: "provider-api-key",
      items: [{ label: "Custom model provider", before: "(not set)", after: "https://keyed.invalid/v1, Keychain API key" }] });
    expect(decodeChangeReview(JSON.parse(encodeChangeReview(review)))).toEqual(review);
    const broker = new SemanticUIBroker(new ExtensionPresentationStore(() => {}));
    const applied: Array<{ commandId: string; secret?: string }> = [];
    try {
      const requested = broker.requestChange({ review, apply: async (acceptance, secret) => { applied.push({ commandId: acceptance.commandId, ...(secret === undefined ? {} : { secret }) }); return "stored"; } });
      const interaction = broker.interactions()[0]!;
      if (interaction.method !== "change") throw new Error("not a change review");
      const answer = (value: unknown, commandId: string) => broker.respond(interaction.id, interaction.hostEpoch, interaction.presentationRevision, value, false, { deviceId: phone.identity, commandId });
      for (const value of [{ digest: review.digest, approved: true }, { digest: review.digest, approved: true, secret: "" }, { digest: review.digest, approved: true, secret: "two\nlines" }]) {
        expect(() => answer(value, "missing-key")).toThrow(expect.objectContaining({ code: "invalid_request" }) as never);
      }
      await answer({ digest: review.digest, approved: true, secret: typed }, "typed-tap");
      expect(await requested).toBe("stored");
      expect(JSON.stringify([broker.interactions(), broker.state()])).not.toContain(typed);
      expect(applied).toEqual([{ commandId: "typed-tap", secret: typed }]);
      const retry = pushRetryReview({ sessionId: "session-retry", toolCallId: "call-secret", reason: "Alerts stopped" });
      const other = broker.requestChange({ review: retry, apply: async () => "requested" });
      const card = broker.interactions()[0]!;
      expect(() => broker.respond(card.id, card.hostEpoch, card.presentationRevision, { digest: retry.digest, approved: true, secret: typed }, false,
        { deviceId: phone.identity, commandId: "secret-on-retry" })).toThrow(expect.objectContaining({ code: "invalid_request" }) as never);
      await broker.respond(card.id, card.hostEpoch, card.presentationRevision, { digest: retry.digest, approved: false }, false, { deviceId: phone.identity, commandId: "decline" });
      expect(await other).toBeUndefined();
    } finally { broker.retire(); }
  });
});
