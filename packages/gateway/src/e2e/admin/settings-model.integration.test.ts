import { TEST_SETTINGS_SCHEMA } from "../../../test-support/settings-schema.js";
import { displayOwnerOf, createTestRegistry } from "../../../test-support/gateway-registry.js";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ModelQueueOwner } from "../../providers/model-queue.js";
import { ProviderUsageOwner } from "../../providers/provider-usage.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const publication = vi.hoisted(() => ({ failVisible: undefined as string | undefined, failBefore: undefined as string | undefined }));
vi.mock("../../foundation/durable-json.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../foundation/durable-json.js")>();
  const injected = <A extends [string, ...unknown[]]>(write: (...args: A) => Promise<void>) => async (...args: A) => {
    if (publication.failBefore !== undefined && args[0] === publication.failBefore) {
      publication.failBefore = undefined;
      throw new Error("injected write failure");
    }
    await write(...args);
    if (publication.failVisible !== undefined && args[0] === publication.failVisible) {
      publication.failVisible = undefined;
      throw Object.assign(new Error("injected directory synchronization failure"), { publicationVisible: true });
    }
  };
  return { ...actual, durableAtomicWriteText: injected(actual.durableAtomicWriteText), durableAtomicWriteJson: injected(actual.durableAtomicWriteJson) };
});
import { TrustService } from "../../kernel/resources/trust-service.js";
import { McpAdminService } from "../../admin/mcp-admin-service.js";
import { piCliBundle } from "../../kernel/pi/packages.js";
import { settingsInventorySource } from "../../../test-support/settings-dependencies.js";
import { createSettingsManager } from "../../kernel/settings/settings-sdk-manager.js";
import { SettingsStoreAdapter } from "../../admin/settings-model.js";
import { SettingsChangePath } from "../../kernel/settings/settings-change.js";
import { SettingsModel } from "../../kernel/settings/settings-model.js";
import { SettingsChangeRecord, type ChangeEntry } from "../../kernel/settings/settings-record.js";
import { maintainerChange as maintainerRpc } from "../../../test-support/native-change.js";
const { KEYS } = TEST_SETTINGS_SCHEMA;
import type { Resolution, ResolvedKey, SettingsTarget } from "../../kernel/settings/tool-contract.js";
import { PI_BUILTIN_TOOL_NAMES } from "../../kernel/settings/settings-types.js";
import { ScopeToolCatalog } from "../../admin/tool-catalog.js";
import { RuntimeRegistry } from "../../kernel/session/runtime-registry.js";
import { CommandReceiptStore } from "../../transport/command-receipts.js";
import { GatewayService, type ClientContext, type GatewayServiceDependencies } from "../../transport/gateway-service.js";
import { budgetTaskBackup, migrateBudgetTask } from "../../admin/budget-task-migration.js";
import { contextCoreBackup, contextGuidanceBackup, contextSeedBackup, contextToolsBackup, migrateContextCore, migrateContextGuidance, migrateContextSeed, migrateContextTools, migrateDecisionPatternsContext, decisionPatternsContextBackup } from "../../admin/context-seed-migration.js";
import contextSeed from "../../admin/context-seed.json" with { type: "json" };
import contextGuidance from "../../admin/context-guidance.json" with { type: "json" };
import { createHash } from "node:crypto";
import { layoutMarkersBackup, migrateLayoutMarkers } from "../../admin/layout-markers-migration.js";
import { decisionsV1Backup, migrateDecisionsV1 } from "../../admin/decisions-v1-migration.js";
import { decisionPatternsBackup, migrateDecisionPatterns } from "../../admin/decision-patterns-migration.js";
import { homeSummaryMemoryBackup, migrateHomeSummaryMemory } from "../../admin/home-summary-memory-migration.js";
import { browserDeclarationBackup, migrateBrowserDeclaration } from "../../admin/browser-declaration-migration.js";
import { migrateTaskQueuedAt, taskQueuedAtBackup } from "../../admin/task-queued-at-migration.js";
import { migrateNotificationsV4, notificationsV4Backup } from "../../admin/notifications-v4-migration.js";
import { NotificationGrantStore, notificationHash } from "../../notifications/grant-store.js";
import { pushRecipient } from "../../../test-support/push-seal-open.js";
import { DecisionStore } from "../../modules/decisions/decision-store.js";
import { decisionPatterns } from "../../modules/decisions/decision-admission.js";

const ARTIFACT = join(dirname(new URL(import.meta.url).pathname), "../../../test-results/settings-resolve.json");
const RENDERER_ARTIFACT = join(dirname(new URL(import.meta.url).pathname), "../../../test-results/settings-renderer.integration.json");
const roots: string[] = [];
const registries: RuntimeRegistry[] = [];
afterEach(async () => {
  await Promise.all(registries.splice(0).map(registry => registry.dispose().catch(() => {})));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function subscribed(sessionIds: string[] = []): ClientContext {
  return { id: "settings-client", identity: "device:settings-client", isLocal: false, isSubscribed: (id: string) => sessionIds.includes(id), isRevoked: () => false, revokeDevice: () => {} } as unknown as ClientContext;
}

function row(resolution: Resolution, key: string, qualifiers?: Record<string, string>): ResolvedKey {
  const found = resolution.keys.find(candidate => candidate.key === key
    && (!qualifiers || Object.entries(qualifiers).every(([name, value]) => candidate.qualifiers?.[name as "model"] === value)));
  if (!found) throw new Error(`${key} was not resolved`);
  return found;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tron-settings-model-"));
  roots.push(root);
  const tronHome = join(root, "tron");
  const agentDir = join(tronHome, "agent");
  const project = join(root, "project");
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(join(project, ".pi"), { recursive: true })]);
  const faux = fauxProvider({
    provider: "tron-settings-model", tokensPerSecond: 10_000,
    models: [{ id: "reasoner", name: "Reasoner Pro", reasoning: true, contextWindow: 200_000 }, { id: "plain", reasoning: false }],
  });
  const virtual = fauxProvider({ provider: "tron", api: "pi-virtual", models: [{ id: "subagent" }] });
  const model = faux.getModel();
  const modelKey = `${model.provider}/${model.id}`;
  const runtimeFactory = async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    runtime.registerNativeProvider(virtual.provider);
    return runtime;
  };
  const modelRuntime = await runtimeFactory();
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: model.provider,
    defaultModel: model.id,
    defaultThinkingLevel: "high",
    steeringMode: "all",
    retry: { maxRetries: 5 },
    defaultTools: ["read", "bash"],
    compaction: { reserveTokens: 20_000 },
    transport: "sse",
  }));
  await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({
    retry: { maxRetries: 7 },
    transport: "sse",
    defaultTools: ["+write"],
    defaultProjectTrust: "always",
    compaction: { modelOverrides: { [modelKey]: { reserveTokens: 30_000 } } },
  }));
  const trust = new TrustService(agentDir);
  const scopeTools = new ScopeToolCatalog(agentDir, trust);
  const registry = await createTestRegistry({ agentDir, tronHome, idleRuntimeMs: 60_000, modelRuntimeFactory: runtimeFactory, trust,
    broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {},
  });
  registries.push(registry);
  await registry.initialize();
  const settingsModel = new SettingsModel(new SettingsStoreAdapter({ schema: TEST_SETTINGS_SCHEMA,
    agentDir, tronHome, trust, modelRuntime,
    toolCatalog: async target => target.kind === "session" ? registry.liveToolCatalog(target.sessionId)
      : scopeTools.list(target.kind === "project" ? target.cwd : undefined),
  }));
  const settingsChanges = new SettingsChangePath(settingsModel, new SettingsChangeRecord(tronHome), {
    setTrust: async (project, decision) => trust.setAndApply(project, decision,
      async inspection => { await registry.reloadProject(inspection.projectDir, inspection.effectiveDecision === true, false); },
      async inspection => { await registry.commitProjectReload(inspection.projectDir); },
      async inspection => { await registry.abortProjectReload(inspection.projectDir); }),
  });
  const service = new GatewayService({ display: displayOwnerOf(registry),
    config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome, agentDir },
    modelRuntime, trust, settingsModel, settingsChanges, sessions: registry, receipts: new CommandReceiptStore(tronHome),
    broadcast: () => {}, globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation(), requestReload: () => {} },
  } as unknown as GatewayServiceDependencies);
  return { root, tronHome, agentDir, project, trust, registry, service, settingsModel, settingsChanges, modelRuntime, model, modelKey, faux };
}

function piEffective(manager: SettingsManager, model: { provider: string; id: string }): Record<string, unknown> {
  return {
    "model.thinking[role=chat]": manager.getModelThinkingLevel(model.provider, model.id) ?? manager.getDefaultThinkingLevel(),
    "run.retry.maxRetries": manager.getRetrySettings().maxRetries,
    "run.retry.enabled": manager.getRetrySettings().enabled,
    "run.retry.baseDelayMs": manager.getRetrySettings().baseDelayMs,
    "run.transport": manager.getTransport(),
    "run.queue.steeringMode": manager.getSteeringMode(),
    "run.queue.followUpMode": manager.getFollowUpMode(),
    "run.httpIdleTimeoutMs": manager.getHttpIdleTimeoutMs(),
    "run.cacheWarming": manager.getCacheWarmingMode(),
    "tools.active": manager.getDefaultTools(),
    "context.compaction.enabled": manager.getCompactionSettings(model as never).enabled,
    "context.compaction.reserveTokens": manager.getCompactionSettings(model as never).reserveTokens,
    "context.compaction.keepRecentTokens": manager.getCompactionSettings(model as never).keepRecentTokens,
    "context.branchSummary.reserveTokens": manager.getBranchSummarySettings().reserveTokens,
    "context.images.autoResize": manager.getImageAutoResize(),
    "context.images.block": manager.getBlockImages(),
    "permissions.defaultProjectTrust": manager.getDefaultProjectTrust(),
  };
}

describe("settings.resolve", () => {
  it("keeps agent-directory-only SDK settings independent of a trusted repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-settings-agent-dir-only-"));
    try {
      const agentDir = join(root, "agent");
      const project = join(root, "project");
      await mkdir(agentDir, { recursive: true });
      await mkdir(join(project, ".pi"), { recursive: true });
      await writeFile(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off", defaultProjectTrust: "never", httpProxy: "http://mac.invalid" }));
      await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ cacheWarming: "idle", defaultProjectTrust: "always", httpProxy: "http://project.invalid" }));
      const pi = SettingsManager.create(project, agentDir, { projectTrusted: true });
      expect([pi.getCacheWarmingMode(), pi.getDefaultProjectTrust(), pi.getGlobalSettings().httpProxy]).toEqual(["off", "never", "http://mac.invalid"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("changes bounded Home profile fields through the canonical change path and reads them from profile.json", async () => {
    const f = await fixture();
    const target = { kind: "home" };
    const response = await f.service.invoke(subscribed(), "settings.change", {
      commandId: "home-profile-worker-thinking", target,
      changes: [{ key: "model.thinking[role=worker]", layer: "session", op: "set", value: "high" }],
    }) as { status: string };
    expect(response.status).toBe("applied");
    const profile = JSON.parse(await readFile(join(f.tronHome, "state", "home", "profile.json"), "utf8"));
    expect(profile).toEqual({ thinking: { worker: "high" } });
    const resolution = await f.service.invoke(subscribed(), "settings.resolve", { target }) as Resolution;
    expect(row(resolution, "model.thinking[role=worker]")).toMatchObject({ value: "high", layer: "session" });

    await expect(f.service.invoke(subscribed(), "settings.change", {
      commandId: "home-profile-invalid-thinking", target,
      changes: [{ key: "model.thinking[role=worker]", layer: "session", op: "set", value: "unbounded" }],
    })).rejects.toThrow();
    expect(JSON.parse(await readFile(join(f.tronHome, "state", "home", "profile.json"), "utf8"))).toEqual(profile);

    await writeFile(join(f.tronHome, "state", "home", "profile.json"), JSON.stringify({ thinking: { worker: "unbounded" } }));
    await expect(f.service.invoke(subscribed(), "settings.resolve", { target })).rejects.toThrow("Home profile value for model.thinking[role=worker] is invalid");
    await writeFile(join(f.tronHome, "state", "home", "profile.json"), JSON.stringify({ oversized: "x".repeat(256 * 1024) }));
    await expect(f.service.invoke(subscribed(), "settings.resolve", { target })).rejects.toThrow("Home profile exceeds its 262144-byte limit");
  });
  it("resolves three scopes for every target, shows an untrusted project as not applied, and matches pi and a live chat", async () => {
    const { service, project, registry, model, modelKey, tronHome, agentDir, trust } = await fixture();
    const client = subscribed();
    const resolve = (target: Record<string, unknown>, c = client) => service.invoke(c, "settings.resolve", { target }) as Promise<Resolution>;

    const projectFile = join(await trust.canonicalDirectory(project), ".pi", "settings.json");
    const untrusted = await resolve({ kind: "project", cwd: project });
    for (const key of KEYS) {
      expect(key.writers.length, `${key.id} needs a writer`).toBeGreaterThan(0);
      expect(Object.keys(key.layers).length, `${key.id} needs a store binding`).toBeGreaterThan(0);
    }
    expect(untrusted.keys.map(key => key.key)).not.toContain("run.httpProxy");
    expect(untrusted.keys.map(key => key.key)).not.toContain("setup.sessionDir");
    const retries = row(untrusted, "run.retry.maxRetries");
    expect(retries).toMatchObject({ value: 5, layer: "global", applied: false, reason: "untrusted", display: "5 retries" });
    expect(retries.layers.find(layer => layer.layer === "project")).toMatchObject({ value: 7, applied: false, reason: "untrusted" });
    expect(retries.badges).toContainEqual(expect.objectContaining({ kind: "state", label: "Not applied (untrusted)" }));
    const piUntrusted = piEffective(await createSettingsManager(TEST_SETTINGS_SCHEMA, project, agentDir, false), model);
    for (const [key, expected] of Object.entries(piUntrusted)) expect(row(untrusted, key).value, key).toEqual(expected);
    expect(untrusted.diagnostics).toContainEqual({ key: "permissions.defaultProjectTrust", layer: "project", reason: "project-forbidden", path: "defaultProjectTrust", file: projectFile });
    expect(row(untrusted, "permissions.defaultProjectTrust").value).toBe("ask");

    await trust.set(project, true);
    const trusted = await resolve({ kind: "project", cwd: project });
    expect(row(trusted, "run.retry.maxRetries")).toMatchObject({ value: 7, layer: "project", applied: true, display: "7 retries" });
    const strip = (resolution: Resolution) => resolution.keys.filter(key => key.key !== "permissions.projectTrust").map(key => ({
      key: key.key, qualifiers: key.qualifiers,
      layers: key.layers.map(({ applied: _applied, reason: _reason, ...rest }) => rest),
    }));
    expect(strip(trusted)).toEqual(strip(untrusted));
    expect(row(trusted, "permissions.projectTrust")).toMatchObject({ value: true, display: "Trusted", qualifiers: { project: trusted.keys.find(k => k.key === "permissions.projectTrust")!.qualifiers!.project } });

    const piTrusted = piEffective(await createSettingsManager(TEST_SETTINGS_SCHEMA, project, agentDir, true), model);
    const admittedTools = piTrusted["tools.active"];
    for (const [key, expected] of Object.entries(piTrusted)) {
      const qualifiers = key.startsWith("context.compaction.") && key !== "context.compaction.enabled" ? { model: modelKey } : undefined;
      expect(row(trusted, key, qualifiers).value, key).toEqual(expected);
    }
    expect(admittedTools).toEqual(["read", "bash"]);
    expect(row(trusted, "tools.active").value).toEqual(admittedTools);
    expect(row(trusted, "context.compaction.reserveTokens", { model: modelKey })).toMatchObject({ value: 30_000, layer: "project" });
    expect(row(trusted, "context.compaction.reserveTokens", { model: modelKey })).toMatchObject({
      layer: "project", projectSetting: { file: projectFile, path: `compaction.modelOverrides["${modelKey}"].reserveTokens` },
    });

    const mac = await resolve({ kind: "global" });
    expect(mac.layers).toEqual(["global"]);
    expect(row(mac, "run.retry.maxRetries")).toMatchObject({ value: 5, layer: "global" });
    expect(row(mac, "run.retry.baseDelayMs")).toMatchObject({ value: 2_000, layer: "global" });
    expect(row(mac, "run.retry.maxRetries").layer).toBe("global");
    expect(row(mac, "run.retry.baseDelayMs").layer).toBe("global");

    const slot = await registry.create(project);
    expect(slot.sessionFile?.startsWith(join(agentDir, "sessions"))).toBe(true);
    const session = await resolve({ kind: "session", sessionId: slot.id }, subscribed([slot.id]));
    expect(session.layers).toEqual(["session", "project", "global"]);
    const context = await slot.context() as { activeTools: string[] };
    const snapshot = slot.snapshot();
    expect(row(session, "model.ref[role=chat]")).toMatchObject({ value: { provider: model.provider, id: model.id }, layer: "global" });
    expect(row(session, "model.ref[role=chat]").layer).toBe("global");
    expect(snapshot.model).toEqual(row(trusted, "model.ref[role=chat]").value);
    expect(row(session, "model.thinking[role=chat]", { model: modelKey }).value).toBe(snapshot.thinkingLevel);
    expect(snapshot.thinkingLevel).toBe(row(trusted, "model.thinking[role=chat]").value);
    expect([...row(session, "tools.active").value as string[]].sort()).toEqual([...context.activeTools].sort());
    for (const tool of row(trusted, "tools.active").value as string[]) expect(context.activeTools).toContain(tool);
    expect(row(session, "run.retry.maxRetries")).toMatchObject({ value: 7, layer: "project" });
    expect(session.keys.some(key => key.key === "model.thinking[role=worker]")).toBe(false);

    await mkdir(join(tronHome, "state", "home"), { recursive: true });
    await writeFile(join(tronHome, "state", "home", "profile.json"), JSON.stringify({ thinking: { worker: "low" } }));
    const home = await resolve({ kind: "home" });
    expect(home.layers).toEqual(["session", "global"]);
    expect(row(home, "model.queue[role=worker]")).toMatchObject({ value: [], layer: "global", display: "Same as Home" });
    expect(row(home, "model.queue[role=background]")).toMatchObject({ value: [], layer: "global", display: "Subagent queue" });
    expect(row(home, "model.thinking[role=worker]")).toMatchObject({ value: "low", layer: "session", overridden: true });

    await writeFile(join(agentDir, "settings.json"), "{}");
    const defaults = await resolve({ kind: "global" });
    const piDefaults = piEffective(await createSettingsManager(TEST_SETTINGS_SCHEMA, project, agentDir, false), model);
    for (const [key, expected] of Object.entries(piDefaults)) {
      if (expected !== undefined) expect(row(defaults, key), key).toMatchObject({ value: expected, layer: "global" });
    }
    await mkdir(dirname(ARTIFACT), { recursive: true });
    await writeFile(ARTIFACT, `${JSON.stringify({ untrusted, trusted, mac, session, home, defaults }, null, 2)}\n`);
  });

  it("clamps a thinking level the resolved model does not support, with a Clamped badge", async () => {
    const { service, agentDir } = await fixture();
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    const plain = runtime.getModels().find(candidate => !candidate.reasoning);
    if (!plain) throw new Error("the pinned catalog has no non-reasoning model");
    const document = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ ...document, defaultProvider: plain.provider, defaultModel: plain.id }));
    const mac = await service.invoke(subscribed(), "settings.resolve", { target: { kind: "global" } }) as Resolution;
    const thinking = row(mac, "model.thinking[role=chat]");
    expect(thinking.value).toBe("off");
    expect(thinking.badges).toContainEqual(expect.objectContaining({ kind: "state", label: "Clamped" }));
  });

  it("resolves a linked worktree's own .pi, not the main checkout's", async () => {
    const { root, service, trust } = await fixture();
    const main = join(root, "repo");
    const linked = join(root, "repo-linked");
    await mkdir(join(main, ".pi"), { recursive: true });
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    git(main, "init", "-q", "-b", "main");
    await writeFile(join(main, ".pi", "settings.json"), JSON.stringify({ retry: { maxRetries: 9 } }));
    git(main, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "add", ".");
    git(main, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init");
    git(main, "worktree", "add", "-q", "-b", "linked", linked);
    await writeFile(join(linked, ".pi", "settings.json"), JSON.stringify({ retry: { maxRetries: 2 } }));
    await trust.set(main, true);
    await trust.set(linked, true);
    const resolveFor = async (cwd: string) => row(await service.invoke(subscribed(), "settings.resolve", { target: { kind: "project", cwd } }) as Resolution, "run.retry.maxRetries");
    expect(await resolveFor(linked)).toMatchObject({ value: 2, layer: "project" });
    expect(await resolveFor(main)).toMatchObject({ value: 9, layer: "project" });
  });
});

describe("settings renderer contract", () => {
  const transcript: Array<{ case: string; response: unknown }> = [];

  it("offers canonical queue editors at Global and Home, preserving ordered saves, empty overrides and inheritance", async () => {
    const f = await fixture();
    const evidence: unknown[] = [];
    expect(f.modelRuntime.getModels().some(model => model.provider === "tron" && model.id === "subagent")).toBe(true);
    f.registry.setSettings(f.settingsModel, f.settingsChanges, settingsInventorySource({ agentDir: f.agentDir, trust: f.trust, modules: f.registry.moduleHost, mcp: new McpAdminService(f.agentDir, piCliBundle()) }));
    const queue = new ModelQueueOwner({ tronHome: f.tronHome, runtime: f.modelRuntime, usage: new ProviderUsageOwner(),
      queue: role => f.registry.modelQueueOf(role, "home") });
    f.faux.setResponses(Array.from({ length: 3 }, () => async (_context, _options, _state, model) =>
      fauxAssistantMessage(`Queue editor provider request: ${model.id}`)));
    for (const role of ["worker", "subagent", "background"] as const) {
      const key = `model.queue[role=${role}]`;
      const resolve = async (target: { kind: "global" | "home" }) => await f.service.invoke(subscribed(), "settings.resolve", {
        target, keys: [key],
      }) as unknown as Parameters<typeof row>[0];
      for (const kind of ["global", "home"] as const) {
        const initial = await resolve({ kind });
        expect(initial.keys.find(candidate => candidate.key === key), `${kind} ${role} queue`).toBeDefined();
        await expect(f.service.invoke(subscribed(), "settings.change", {
          commandId: `queue-virtual-${role}-${kind}`, target: { kind },
          changes: [{ key, layer: kind === "home" ? "session" : "global", op: "set", value: ["tron/subagent"] }],
        })).rejects.toMatchObject({ code: "invalid_request" });
        expect(row(await resolve({ kind }), key).value).toEqual([]);
      }
      const available = f.modelRuntime.getModels().filter(model => model.provider === f.model.provider);
      expect(available).toHaveLength(2);
      const values = available.map(model => `${model.provider}/${model.id}`);
      const change = async (kind: "global" | "home", op: "set" | "unset", value?: string[]) => {
        const result = await f.service.invoke(subscribed(), "settings.change", { commandId: `queue-editor-${role}-${kind}-${op}-${evidence.length}`,
          target: { kind }, changes: [{ key, layer: kind === "home" ? "session" : "global", op, ...(value ? { value } : {}) }],
        });
        evidence.push(result);
      };
      await change("global", "set", values);
      expect(row(await resolve({ kind: "home" }), key).value).toEqual(values);
      await change("home", "set", [...values].reverse());
      expect(await f.registry.modelQueueOf(role, "home")).toEqual([...values].reverse());
      const completion = await queue.complete(role, () => ({ context: {
        messages: [{ role: "user", content: "Verify saved queue routing", timestamp: Date.now() }],
      } }), { caller: { taskId: "queue-editor-test" }, kind: "background" });
      expect(`${completion.model.provider}/${completion.model.id}`).toBe(values[1]);
      expect(completion.message.content).toContainEqual({ type: "text", text: `Queue editor provider request: ${completion.model.id}` });
      evidence.push({ role, effectiveModel: completion.model.id, message: completion.message });
      expect(row(await resolve({ kind: "home" }), key).value).toEqual([...values].reverse());
      expect(row(await resolve({ kind: "global" }), key).value).toEqual(values);
      await change("home", "set", [values[1]!]);
      expect(row(await resolve({ kind: "home" }), key).value).toEqual([values[1]!]);
      await change("home", "set", []);
      expect(row(await resolve({ kind: "home" }), key)).toMatchObject({ value: [], overridden: true });
      await change("home", "unset");
      expect(row(await resolve({ kind: "home" }), key).value).toEqual(values);
      const file = JSON.parse(await readFile(join(f.tronHome, "state", "home", "profile.json"), "utf8"));
      expect(file.modelQueue?.[role]).toBeUndefined();
      evidence.push(await resolve({ kind: "home" }));
    }
    transcript.push({ case: "queue editor ordered save and inheritance", response: evidence });
  });

  it("summarizes queues and tools without losing ordered values or full change-history detail", async () => {
    const f = await fixture();
    const target = { kind: "global" } as const;
    const queue = "model.queue[role=worker]";
    const first = `${f.model.provider}/plain`;
    const second = f.modelKey;
    const resolve = async () => await f.service.invoke(subscribed(), "settings.resolve", {
      target, keys: [queue, "tools.active"],
    }) as unknown as Parameters<typeof row>[0];
    const initial = await resolve();
    expect(row(initial, queue)).toMatchObject({ value: [], display: "Same as Home" });
    expect(row(initial, "tools.active")).toMatchObject({ display: "2 tools", value: ["read", "bash"] });
    const change = async (id: string, key: string, value: unknown) => await maintainerRpc(f.service, subscribed(), "settings.change", {
      commandId: id, target, changes: [{ key, layer: "global", op: "set", value }],
    });
    await change("queue-two", queue, [first, second]);
    const configured = await resolve();
    expect(row(configured, queue)).toMatchObject({ display: "2 models", value: [first, second], group: "workers" });
    const history = await f.settingsChanges.history({ key: queue }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[] };
    expect(history.entries[0]).toMatchObject({ after: [first, second],
      presentation: { section: "workers", display: { after: `${first} → ${second}` } } });
    await change("queue-one", queue, [second]);
    await change("tools-one", "tools.active", ["read"]);
    const singular = await resolve();
    expect(row(singular, queue)).toMatchObject({ display: "1 model", value: [second] });
    expect(row(singular, "tools.active")).toMatchObject({ display: "1 tool", value: ["read"] });
    await f.service.invoke(subscribed(), "settings.change", {
      commandId: "tools-unset", target, changes: [{ key: "tools.active", layer: "global", op: "unset" }],
    });
    await change("tools-reordered", "tools.active", ["bash", "read", "web"]);
    expect(row(await resolve(), "tools.active")).toMatchObject({ display: "3 tools", value: ["bash", "read", "web"] });
    await f.service.invoke(subscribed(), "settings.change", {
      commandId: "queue-unset", target, changes: [{ key: queue, layer: "global", op: "unset" }],
    });
    expect(row(await resolve(), queue)).toMatchObject({ value: [], overridden: false, display: "Same as Home" });
    transcript.push({ case: "count summaries preserve full values", response: { initial, configured, singular, history } });
  });
  afterAll(async () => {
    await mkdir(dirname(RENDERER_ARTIFACT), { recursive: true });
    await writeFile(RENDERER_ARTIFACT, `${JSON.stringify(transcript, null, 2)}\n`);
  });

  let command = 0;
  const commandId = () => `settings-renderer-${String(++command).padStart(4, "0")}`;
  const macTarget: SettingsTarget = { kind: "global" };
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const resolveAt = (f: Fixture, target: Record<string, unknown>) =>
    f.service.invoke(subscribed(), "settings.resolve", { target }) as unknown as Promise<Parameters<typeof row>[0]>;
  const maintainerChange = (f: Fixture, changes: unknown[], dryRun = false) =>
    maintainerRpc(f.service, subscribed(), "settings.change", { commandId: commandId(), target: macTarget, changes, ...(dryRun ? { dryRun: true } : {}) });

  it("keeps Project tool selection read-only while Pi's built-in tools stay the base set", async () => {
    const f = await fixture();
    await f.trust.set(f.project, true);
    const changeAt = async (target: Record<string, unknown>, value: string[]) => {
      if (target.kind !== "project") return maintainerRpc(f.service, subscribed(), "settings.change", {
        commandId: commandId(), target, changes: [{ key: "tools.active", layer: target.kind, op: "set", value }],
      });
      const result = await f.settingsChanges.change({ kind: "project", cwd: String(target.cwd) },
        [{ key: "tools.active", layer: "project", op: "set", value }],
        { actor: { kind: "agent", id: "repository-agent" }, reason: "Choose repository tools" });
      if (result.status === "review") return f.settingsChanges.change({ kind: "project", cwd: String(target.cwd) },
        [{ key: "tools.active", layer: "project", op: "set", value }],
        { actor: { kind: "ui", id: "device:settings-client" }, reason: "Choose repository tools", confirmationDigest: result.review!.digest });
      return result;
    };
    const projectTarget = { kind: "project", cwd: f.project };

    const piDir = join(f.root, "pi-only");
    await mkdir(piDir, { recursive: true });
    const piSettings = SettingsManager.create(piDir, piDir);
    const loader = new DefaultResourceLoader({ cwd: piDir, agentDir: piDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true });
    await loader.reload();
    const { session: piSession } = await createAgentSession({ cwd: piDir, agentDir: piDir, sessionManager: SessionManager.inMemory(), settingsManager: piSettings, resourceLoader: loader });
    expect(piSession.getAllTools().map(tool => tool.name)).toEqual(PI_BUILTIN_TOOL_NAMES);
    piSession.dispose();
    const before = await readFile(join(f.project, ".pi", "settings.json"), "utf8");
    await expect(changeAt(projectTarget, ["read", "bash", "write", "codemode"]))
      .rejects.toThrow("Project settings are read-only");
    expect(await readFile(join(f.project, ".pi", "settings.json"), "utf8")).toBe(before);
  });

  it("resolves every routine key at Global and keeps it inspectable at each target", async () => {
    const f = await fixture();
    await f.trust.set(f.project, true);
    const routine = new Set([
      "context.branchSummary.reserveTokens",
      "context.compaction.enabled",
      "context.compaction.instructions",
      "context.compaction.keepRecentTokens",
      "context.compaction.reserveTokens",
      "context.images.autoResize",
      "model.contextWindow",
      "model.thinkingBudgets",
      "model.thinking[role=summarizer]",
      "model.thinking[role=worker]",
      "run.cacheWarming",
      "run.httpIdleTimeoutMs",
      "run.queue.followUpMode",
      "run.queue.steeringMode",
      "run.retry.baseDelayMs",
      "run.retry.enabled",
      "run.retry.maxRetries",
      "run.retry.provider.maxRetries",
      "run.retry.provider.timeoutMs",
      "run.transport",
      "run.websocketConnectTimeoutMs",
      "sources.prompts",
      "sources.skills",
      "sources.themes",
      "tools.codemode.inlineBudget"
]);
    const slot = await f.registry.create(f.project);
    const caller = subscribed([slot.id]);
    const targets = [macTarget, { kind: "session", sessionId: slot.id }, { kind: "project", cwd: f.project }];
    for (const target of targets) {
      const raw = await f.service.invoke(caller, "settings.resolve", { target }) as unknown as Parameters<typeof row>[0];
      const candidates = raw.keys.filter(key => routine.has(key.key));
      if (target.kind === "global") expect(new Set(candidates.map(key => key.key))).toEqual(routine);
      for (const original of candidates) expect(original.value, target.kind + ": " + original.key).not.toBeUndefined();
      transcript.push({ case: "routine inspection " + target.kind, response: raw });
    }
  });

  it("keeps false overrides resettable and Changes undoable", async () => {
    const f = await fixture();
    const key = "context.compaction.enabled";
    const resolve = () => resolveAt(f, macTarget);
    expect(row(await resolve(), key)).toMatchObject({ value: true, overridden: false });
    expect((await maintainerChange(f, [{ key, layer: "global", op: "set", value: false }])).status).toBe("applied");
    expect(row(await resolve(), key)).toMatchObject({ value: false, overridden: true });
    const reset = await maintainerChange(f, [{ key, layer: "global", op: "unset" }]);
    expect(row(await resolve(), key)).toMatchObject({ value: true, overridden: false });
    const history = await f.settingsChanges.history({ key }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[] };
    expect(history.entries.some(entry => entry.before === false)).toBe(true);
    await f.service.invoke(subscribed(), "settings.undo", { commandId: commandId(), changeId: reset.changes[0]!.changeId });
    expect(row(await resolve(), key)).toMatchObject({ value: false, overridden: true });
    expect(JSON.parse(await readFile(join(f.agentDir, "settings.json"), "utf8")).compaction.enabled).toBe(false);
    transcript.push({ case: "routine false reset and undo", response: { reset, history, restored: await resolve() } });
  });

  it("refuses an out-of-range value in a dry run, names the error, and changes nothing", async () => {
    const f = await fixture();
    const settingsFile = join(f.agentDir, "settings.json");
    const beforeFile = await readFile(settingsFile, "utf8");
    const dryRun = await maintainerChange(f, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 99 }], true);
    expect(dryRun).toMatchObject({ dryRun: true, changes: [{ key: "run.retry.maxRetries", layer: "global", status: "failed",
      error: { code: "invalid_request", message: expect.stringContaining("run.retry.maxRetries must be an integer from 0 through 20") } }] });
    expect(await readFile(settingsFile, "utf8")).toBe(beforeFile);
    const history = await f.settingsChanges.history({ limit: 50 }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[] };
    expect(history.entries).toEqual([]);
    transcript.push({ case: "dry run refused", response: dryRun });
  });
});

describe("retired task budget migration", () => {
  it("backs up first over a partial backup, removes only the task budget once, restores byte-exact and resumes after a crash before its manifest", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-budget-task-"));
    roots.push(home);
    const write = async (path: string, value: unknown) => {
      await mkdir(dirname(join(home, path)), { recursive: true, mode: 0o700 });
      await writeFile(join(home, path), `${JSON.stringify(value, null, 2)}\n`);
    };
    const task = { version: 1, taskId: "kept", budget: { outputTokens: 10 }, spend: null };
    await write("state/home/profile.json", { model: { chat: "a/b" }, budget: { task: { outputTokens: 5 } } });
    await write("state/settings/gateway.json", { homeWorkerLimit: 2, taskBudget: { inputTokens: 9 }, dailySpendCents: {} });
    await write("state/home/tasks/1791619489646-kept.json", task);
    await write("state/home/tasks/1791619489647-plain.json", { version: 1, taskId: "plain", spend: { budget: 1 } });
    const paths = ["state/home/profile.json", "state/settings/gateway.json", "state/home/tasks/1791619489646-kept.json", "state/home/tasks/1791619489647-plain.json"];
    const before = await Promise.all(paths.map(path => readFile(join(home, path))));
    await mkdir(join(budgetTaskBackup(home), "files", "state/home"), { recursive: true });
    await writeFile(join(budgetTaskBackup(home), "files", paths[0]!), before[0]!.subarray(0, 7));
    const migrated = await migrateBudgetTask(home);
    expect(migrated).toMatchObject({ backup: budgetTaskBackup(home), files: 3 });
    const read = async (path: string) => JSON.parse(await readFile(join(home, path), "utf8"));
    expect(await read(paths[0]!)).toEqual({ model: { chat: "a/b" } });
    expect(await read(paths[1]!)).toEqual({ homeWorkerLimit: 2, dailySpendCents: {} });
    expect(await read(paths[2]!)).toEqual({ version: 1, taskId: "kept", spend: null });
    expect(await readFile(join(home, paths[3]!))).toEqual(before[3]);
    for (const [index, path] of paths.slice(0, 3).entries()) expect(await readFile(join(budgetTaskBackup(home), "files", path))).toEqual(before[index]);
    expect(await migrateBudgetTask(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    for (const [index, path] of paths.entries()) expect(await readFile(join(home, path))).toEqual(before[index]);
    expect(await migrateBudgetTask(home)).toMatchObject({ files: 3 });
    await rm(join(budgetTaskBackup(home), "manifest.json"));
    await write(paths[0]!, JSON.parse(before[0]!.toString("utf8")));
    expect(await migrateBudgetTask(home)).toMatchObject({ files: 3 });
    expect(await readFile(join(budgetTaskBackup(home), "files", paths[0]!))).toEqual(before[0]);
    expect(await read(paths[1]!)).toEqual({ homeWorkerLimit: 2, dailySpendCents: {} });
    await rm(budgetTaskBackup(home), { recursive: true });
    for (const [index, path] of paths.entries()) await writeFile(join(home, path), before[index]!);
    await chmod(join(home, "state/settings"), 0o500);
    try { await expect(migrateBudgetTask(home)).rejects.toThrow(); }
    finally { await chmod(join(home, "state/settings"), 0o700); }
    for (const [index, path] of paths.entries()) expect(await readFile(join(home, path))).toEqual(before[index]);
    const manifest = join(budgetTaskBackup(home), "manifest.json");
    for (const [inject, target, message] of [["failVisible", paths[1]!, "injected directory synchronization failure"], ["failBefore", "manifest", "injected write failure"]] as const) {
      await rm(budgetTaskBackup(home), { recursive: true });
      publication[inject] = target === "manifest" ? manifest : join(home, target);
      await expect(migrateBudgetTask(home)).rejects.toThrow(message);
      for (const [index, path] of paths.entries()) expect(await readFile(join(home, path))).toEqual(before[index]);
      await expect(readFile(manifest)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await rm(budgetTaskBackup(home), { recursive: true });
    publication.failVisible = manifest;
    await expect(migrateBudgetTask(home)).rejects.toThrow("injected directory synchronization failure");
    expect(await read(paths[1]!)).toEqual({ homeWorkerLimit: 2, dailySpendCents: {} });
    expect(await migrateBudgetTask(home)).toBeUndefined();
  });
});

describe("retired task queuedAt migration", () => {
  it("backs up first, strips only the top-level queuedAt once leaving every other byte, restores byte-exact and is a no-op on rerun", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-task-queued-at-"));
    roots.push(home);
    const tasks = join(home, "state/home/tasks");
    await mkdir(tasks, { recursive: true });
    const queued = { version: 1, taskId: "queued", revision: 3, resumes: { taskId: "a", operationId: "b" }, queuedAt: "2026-11-01T00:00:00.000Z", intent: { text: "é \"queuedAt\": x" }, spend: null };
    const paths = ["1791619489646-queued.json", "1791619489647-mention.json", "1791619489648-plain.json"].map(name => join(tasks, name));
    const before = [queued, { version: 1, taskId: "mention", intent: { text: "{\"queuedAt\": 1}" } }, { version: 1, taskId: "plain" }]
      .map(value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
    for (const [index, path] of paths.entries()) await writeFile(path, before[index]!);
    const migrated = await migrateTaskQueuedAt(home);
    expect(migrated).toMatchObject({ backup: taskQueuedAtBackup(home), files: 1 });
    expect(await readFile(paths[0]!, "utf8")).toBe(before[0]!.toString("utf8").replace('  "queuedAt": "2026-11-01T00:00:00.000Z",\n', ""));
    for (const index of [1, 2]) expect(await readFile(paths[index]!)).toEqual(before[index]);
    expect(await readFile(join(taskQueuedAtBackup(home), "files/state/home/tasks/1791619489646-queued.json"))).toEqual(before[0]);
    const after = await readFile(paths[0]!);
    expect(await migrateTaskQueuedAt(home)).toBeUndefined();
    expect(await readFile(paths[0]!)).toEqual(after);
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    for (const [index, path] of paths.entries()) expect(await readFile(path)).toEqual(before[index]);
    publication.failBefore = join(taskQueuedAtBackup(home), "manifest.json");
    await expect(migrateTaskQueuedAt(home)).rejects.toThrow("injected write failure");
    for (const [index, path] of paths.entries()) expect(await readFile(path)).toEqual(before[index]);
    await writeFile(paths[0]!, JSON.stringify(queued));
    await expect(migrateTaskQueuedAt(home)).rejects.toThrow("is not in the task store's JSON form");
    expect(await readFile(paths[0]!, "utf8")).toBe(JSON.stringify(queued));
  });
});

describe("notifications-v4 migration", () => {
  it("backs up first, drops keyless grants with their targets and v3 tombstones once, settles version 4 so the store loads, restores byte-exact and is a no-op on rerun", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-notifications-v4-"));
    roots.push(home);
    const path = join(home, "state/notifications.json");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const at = "2026-12-18T00:00:00.000Z";
    const later = "2099-01-01T00:00:00.000Z";
    const secret = Buffer.alloc(32, 7).toString("base64url");
    const { sealKey } = pushRecipient();
    const grant = (name: string, extra: Record<string, unknown> = {}) => ({ deviceId: `device-${name}`, installationId: `installation-${name}`, grantId: `grant-${name}`,
      secret, previewsEnabled: true, relayOrigin: "https://relay.example.test", ...extra, active: true, createdAt: at, updatedAt: at });
    const target = (name: string) => ({ grantId: `grant-${name}`, requestId: `request-${name}`, relayEnvelope: "{}", message: "m", attempts: 0, nextAttemptAt: at, outcome: "pending" });
    const intent = (name: string, targets: string[]) => ({ id: `intent-${name}`, dedupeKey: notificationHash(name), sessionKey: notificationHash("session"), kind: "explicit",
      createdAt: at, expiresAt: later, targets: targets.map(target) });
    const receipt = (name: string, grantIds: string[]) => ({ dedupeKey: notificationHash(name), sessionKey: notificationHash("session"), grantIds, createdAt: at, expiresAt: later, result: "queued" });
    const inbox = (name: string) => ({ id: `intent-${name}`, dedupeKey: notificationHash(name), requestIds: [`request-${name}`], kind: "explicit", createdAt: at, updatedAt: at,
      title: "t", message: "m", sessionId: "session-1", outcome: "queued" });
    const tombstone = (name: string, extra: Record<string, unknown> = {}) => ({ grantId: `grant-${name}`, secret, requestId: `revoke-${name}`, createdAt: at, attempts: 2, nextAttemptAt: at, ...extra });
    const before = Buffer.from(`${JSON.stringify({ version: 3,
      grants: [grant("sealed", { sealKey }), grant("keyless")],
      pending: [intent("both", ["sealed", "keyless"]), intent("only", ["keyless"])],
      receipts: [receipt("both", ["grant-sealed", "grant-keyless"]), receipt("only", ["grant-keyless"])],
      revocations: [tombstone("old-v3"), tombstone("old-v4", { api: "v4" })],
      inbox: [inbox("both"), inbox("only")],
    }, null, 2)}\n`);
    await writeFile(path, before, { mode: 0o600 });
    const migrated = await migrateNotificationsV4(home);
    expect(migrated).toMatchObject({ backup: notificationsV4Backup(home), files: 1 });
    expect(await readFile(join(notificationsV4Backup(home), "files/state/notifications.json"))).toEqual(before);
    const after = await readFile(path);
    const document = JSON.parse(after.toString("utf8"));
    expect(document, "keyless grants, their targets and v3 tombstones are gone; an emptied intent fails").toEqual({ version: 4,
      grants: [grant("sealed", { sealKey })],
      pending: [intent("both", ["sealed"])],
      receipts: [receipt("both", ["grant-sealed", "grant-keyless"]), { ...receipt("only", ["grant-keyless"]), result: "failed" }],
      revocations: [tombstone("old-v4")],
      inbox: [inbox("both"), { ...inbox("only"), outcome: "failed", updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u) }],
    });
    await new NotificationGrantStore(home).initialize();
    expect((await new NotificationGrantStore(home).snapshot()).grants.map(item => item.grantId), "the store loads the migrated document").toEqual(["grant-sealed"]);
    expect(await migrateNotificationsV4(home)).toBeUndefined();
    expect(await readFile(path)).toEqual(after);
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(await readFile(path)).toEqual(before);
    await expect(new NotificationGrantStore(home).initialize(), "the current store refuses the restored v3 document").rejects.toThrow("Notification state is malformed or oversized");
    publication.failBefore = join(notificationsV4Backup(home), "manifest.json");
    await expect(migrateNotificationsV4(home)).rejects.toThrow("injected write failure");
    expect(await readFile(path)).toEqual(before);
  });
});

describe("decisions-v1 migration", () => {
  it("opens one action decision per owed obligation and strips retired task fields once after a backup, refuses past the cap and rolls back a failed write", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-decisions-v1-"));
    roots.push(home);
    const write = async (path: string, text: string) => {
      await mkdir(dirname(join(home, path)), { recursive: true, mode: 0o700 });
      await writeFile(join(home, path), text);
    };
    const chapter = "01a00000-0000-7000-8000-000000000001";
    const event = (id: string, action: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "custom", customType: "tron.home-obligation.v1", id: `e-${id}-${action}`,
      parentId: null, timestamp: "2026-11-01T00:00:00.000Z", data: { receiptId: `r-${id}-${action}`, id, action, source: { sessionId: chapter, entryId: "u1", quote: "q" }, ...extra } });
    const ledger = (requests: number) => [JSON.stringify({ type: "session", version: 3, id: chapter, timestamp: "2026-11-01T00:00:00.000Z", cwd: "/home" }),
      event("rotate", "request", { text: "Rotate the API key. Then confirm in Home.", issue: "https://github.com/acme/tron/issues/42" }),
      event("closed", "request", { text: "Closed item" }), event("closed", "reported-done"),
      event("reopened", "request", { text: "Reopened item" }), event("reopened", "verified"), event("reopened", "reopened"),
      ...Array.from({ length: requests }, (_, index) => event(`bulk-${index}`, "request", { text: `Bulk ${index}` }))].join("\n") + "\n";
    await write("state/home/home.json", JSON.stringify({ chapters: [{ sessionId: chapter }] }));
    await write(`agent/sessions/--home--/2026-11-01T00-00-00-000Z_${chapter}.jsonl`, ledger(199));
    const legacy = { version: 1, taskId: "t", lastAttentionAt: "x", attention: { wake: {} },
      checkins: [{ id: "c", step: "s", attention: "requested", needsAttention: true, waitFor: { home: "q?" } }, { id: "d", step: "s", waitFor: { heavy: true } }] };
    await write("state/home/tasks/1791619489646-t.json", `${JSON.stringify(legacy, null, 2)}\n`);
    await write("state/home/tasks/1791619489647-plain.json", `${JSON.stringify({ version: 1, taskId: "plain" }, null, 2)}\n`);
    const taskPath = join(home, "state/home/tasks/1791619489646-t.json");
    const original = await readFile(taskPath);
    const plain = await readFile(join(home, "state/home/tasks/1791619489647-plain.json"));

    await expect(migrateDecisionsV1(home)).rejects.toThrow("201 owed obligations and 0 open decisions exceed");
    expect(await readFile(taskPath)).toEqual(original);
    await expect(readFile(join(decisionsV1Backup(home), "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });

    await write(`agent/sessions/--home--/2026-11-01T00-00-00-000Z_${chapter}.jsonl`, ledger(1));
    publication.failBefore = join(decisionsV1Backup(home), "manifest.json");
    await expect(migrateDecisionsV1(home)).rejects.toThrow("injected write failure");
    expect(await readFile(taskPath)).toEqual(original);
    expect(await readdir(join(home, "state/decisions")).catch(() => [])).toEqual([]);

    const migrated = await migrateDecisionsV1(home);
    expect(migrated).toMatchObject({ backup: decisionsV1Backup(home), files: 4 });
    expect(JSON.parse(await readFile(taskPath, "utf8"))).toEqual({ version: 1, taskId: "t", checkins: [{ id: "c", step: "s" }, { id: "d", step: "s", waitFor: { heavy: true } }] });
    expect(await readFile(join(home, "state/home/tasks/1791619489647-plain.json"))).toEqual(plain);
    expect(await readFile(join(decisionsV1Backup(home), "files/state/home/tasks/1791619489646-t.json"))).toEqual(original);
    const store = new DecisionStore(home);
    await store.initialize();
    const open = store.list({ state: "open", limit: 50 }).items;
    store.dispose();
    expect(open.map(item => item.key).sort()).toEqual(["obligation:bulk-0", "obligation:reopened", "obligation:rotate"]);
    expect(open.find(item => item.key === "obligation:rotate")).toMatchObject({ kind: "action", audience: "maintainer", category: "hands-on", title: "Rotate the API key.",
      options: [{ id: "done", label: "Done" }, { id: "not-now", label: "Not now" }],
      sources: [{ kind: "entry", sessionId: chapter, entryId: "u1" }, { kind: "issue", repo: "acme/tron", number: 42 }] });
    expect(await migrateDecisionsV1(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(await readFile(taskPath)).toEqual(original);
    expect(await readdir(join(home, "state/decisions")).then(names => names.filter(name => name.endsWith(".json")))).toEqual([]);
  });
});

describe("decision-patterns migration", () => {
  it("moves every queue item's free pattern onto the closed vocabulary once after a backup, so the store starts, and restores or rolls back byte-exact", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-decision-patterns-"));
    roots.push(home);
    await mkdir(join(home, "state/decisions/evidence"), { recursive: true, mode: 0o700 });
    const option = (id: string) => ({ id, label: id, consequence: `Chooses ${id}` });
    const record = (id: string, kind: string, category: string, pattern: string, title: string, options: string[]) => ({ version: 1, storeRevision: 1, decision: {
      id: `dc-0000000${id}-0000-4000-8000-000000000000`, revision: 1, key: `key-${id}`, kind, audience: "maintainer", category, pattern, title, question: "Go?", context: "",
      evidence: [], options: options.map(option), recommended: options[0], why: "Because", blocks: { text: "Work" }, sources: [],
      poster: { sessionId: "s", toolCallId: `c-${id}` }, state: "open", createdAt: "2026-12-01T00:00:00.000Z" } });
    const records = [record("1", "choice", "device-test", "ios-branch-phone-test-then-merge", "Test the stack", ["merge", "changes"]),
      record("2", "choice", "device-test", "ios-device-test", "Phone check: corners", ["works", "broken"]),
      record("3", "action", "device-test", "device-install-check", "Install build", ["works", "broken"]),
      record("4", "choice", "land", "ios-phone-test-then-merge", "Test, then merge?", ["merge", "changes"]),
      record("5", "choice", "land", "land-land-feat-x", "Land x", ["land", "wait"]),
      record("6", "choice", "scope", "review-round-after-3-rejects", "4th round?", ["fix", "stop"]),
      record("7", "choice", "scope", "ios-worker-timebox-renewal", "More time?", ["renew", "stop"]),
      record("8", "choice", "taste", "taste-swipe", "Swipe?", ["a", "b"]),
      record("9", "choice", "scope", "extend-timebox", "Already closed", ["renew", "stop"]),
      record("a", "tap", "other", "change-card", "Replace Tron", ["approve", "decline"])];
    for (const item of records) await writeFile(join(home, "state/decisions", `${item.decision.id}.json`), `${JSON.stringify(item, null, 2)}\n`);
    const path = (index: number) => join(home, "state/decisions", `${records[index]!.decision.id}.json`);
    const before = await Promise.all(records.map((_, index) => readFile(path(index))));

    publication.failBefore = path(3);
    await expect(migrateDecisionPatterns(home)).rejects.toThrow("injected write failure");
    for (const [index] of records.entries()) expect(await readFile(path(index))).toEqual(before[index]);
    await expect(readFile(join(decisionPatternsBackup(home), "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const migrated = await migrateDecisionPatterns(home);
    expect(migrated).toMatchObject({ backup: decisionPatternsBackup(home), files: 8 });
    const read = async (index: number) => (JSON.parse(await readFile(path(index), "utf8")) as { decision: { category: string; pattern: string } }).decision;
    expect(await Promise.all(records.map((_, index) => read(index).then(item => `${item.category}/${item.pattern}`)))).toEqual(["device-test/phone-test-and-merge",
      "device-test/phone-test-and-merge", "device-test/device-install", "device-test/phone-test-and-merge", "land/land", "scope/review-after-rejections",
      "scope/extend-timebox", "taste/one-off", "scope/extend-timebox", "other/change-card"]);
    for (const index of [8, 9]) expect(await readFile(path(index))).toEqual(before[index]);
    expect(await readFile(join(decisionPatternsBackup(home), "files/state/decisions", `${records[0]!.decision.id}.json`))).toEqual(before[0]);
    const store = new DecisionStore(home);
    await store.initialize();
    expect(store.list({ state: "open", limit: 50 }).openCount).toBe(10);
    store.dispose();
    expect(await migrateDecisionPatterns(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    for (const [index] of records.entries()) expect(await readFile(path(index))).toEqual(before[index]);
  });
});

describe("home summary memory migration", () => {
  it("moves the retired summary store and its marker into the backup once, keeps everything else and restores byte-exact", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-home-summary-memory-"));
    roots.push(home);
    const put = async (path: string, text: string) => {
      await mkdir(dirname(join(home, path)), { recursive: true, mode: 0o700 });
      await writeFile(join(home, path), text);
    };
    await put("workspace/state/episodic/home-1/nodes.jsonl", "{\"index\":0}\n");
    await put("workspace/state/episodic/home-1/state.json", "{\"version\":2}\n");
    await put("state/workspace-state/episodic-initialized.json", "{\"version\":1}\n");
    await put("state/workspace-state/profile-initialized.json", "{\"version\":1}\n");
    await put("workspace/state/x-library/keep.json", "{}\n");
    const ledger = JSON.stringify({ version: 2, homeId: "home-1", enabled: true, memory: { paused: true } });
    await put("state/home/home.json", ledger);
    const migrated = await migrateHomeSummaryMemory(home);
    expect(migrated).toMatchObject({ backup: homeSummaryMemoryBackup(home), files: 2 });
    expect(await readFile(join(home, "state/home/home.json"), "utf8")).toBe(ledger);
    await expect(readFile(join(home, "workspace/state/episodic/home-1/nodes.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(home, "state/workspace-state/episodic-initialized.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "state/workspace-state/profile-initialized.json"), "utf8")).toBe("{\"version\":1}\n");
    expect(await readFile(join(home, "workspace/state/x-library/keep.json"), "utf8")).toBe("{}\n");
    expect(await readFile(join(homeSummaryMemoryBackup(home), "files/workspace/state/episodic/home-1/state.json"), "utf8")).toBe("{\"version\":2}\n");
    expect(await migrateHomeSummaryMemory(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(await readFile(join(home, "workspace/state/episodic/home-1/nodes.jsonl"), "utf8")).toBe("{\"index\":0}\n");
    expect(await readFile(join(home, "state/workspace-state/episodic-initialized.json"), "utf8")).toBe("{\"version\":1}\n");
    expect(await readFile(join(home, "state/home/home.json"), "utf8")).toBe(ledger);
    await mkdir(join(homeSummaryMemoryBackup(home), "files/state/workspace-state"), { recursive: true });
    await chmod(join(homeSummaryMemoryBackup(home), "files/state/workspace-state"), 0o500);
    try { await expect(migrateHomeSummaryMemory(home)).rejects.toThrow(); }
    finally { await chmod(join(homeSummaryMemoryBackup(home), "files/state/workspace-state"), 0o700); }
    await expect(readFile(join(homeSummaryMemoryBackup(home), "files/workspace/state/episodic/home-1/nodes.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "workspace/state/episodic/home-1/nodes.jsonl"), "utf8")).toBe("{\"index\":0}\n");
    expect(await readFile(join(home, "state/workspace-state/episodic-initialized.json"), "utf8")).toBe("{\"version\":1}\n");
  });
});

describe("layout-2 marker migration", () => {
  it("backs up and removes only exact marker files once, leaves anything else and restores byte-exact", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-layout-markers-"));
    roots.push(home);
    const marker = "retired by layout 2; merge main\n";
    await writeFile(join(home, "gateway"), marker);
    await writeFile(join(home, "mac-terminal"), marker.trimEnd());
    await mkdir(join(home, "ios-builds"));
    await mkdir(join(home, "state"));
    await writeFile(join(home, "state/layout.json"), '{"version":2}\n');
    const migrated = await migrateLayoutMarkers(home);
    expect(migrated).toMatchObject({ backup: layoutMarkersBackup(home), files: 1 });
    await expect(readFile(join(home, "gateway"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "mac-terminal"), "utf8")).toBe(marker.trimEnd());
    expect(await readFile(join(home, "state/layout.json"), "utf8")).toBe('{"version":2}\n');
    expect(await readFile(join(layoutMarkersBackup(home), "files", "gateway"), "utf8")).toBe(marker);
    expect(await migrateLayoutMarkers(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(await readFile(join(home, "gateway"), "utf8")).toBe(marker);
    expect(await migrateLayoutMarkers(home)).toMatchObject({ files: 1 });
    await rm(layoutMarkersBackup(home), { recursive: true });
    await writeFile(join(home, "gateway"), marker);
    await mkdir(join(layoutMarkersBackup(home), "files"), { recursive: true });
    await chmod(layoutMarkersBackup(home), 0o500);
    try { await expect(migrateLayoutMarkers(home)).rejects.toThrow(); }
    finally { await chmod(layoutMarkersBackup(home), 0o700); }
    expect(await readFile(join(home, "gateway"), "utf8")).toBe(marker);
  });
});

describe("browser declaration migration", () => {
  it("backs up first, removes only the exact retired source once, restores byte-exact and rolls back a failed write", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-browser-declaration-"));
    roots.push(home);
    const retired = "git:github.com/fitchmultz/pi-agent-browser-native@d6cde09af8d7757bbfba5a4ffaf83381bb392683";
    const kept = ["npm:pi-agent-browser-native@1.0.0", { source: retired, extensions: [] }, "git:github.com/example/provider@0123456789abcdef0123456789abcdef01234567"];
    const path = join(home, "agent/settings.json");
    await mkdir(dirname(path), { recursive: true });
    const before = Buffer.from(`${JSON.stringify({ defaultModel: "m", packages: [retired, ...kept], extensions: ["-x"] }, null, 2)}\n`);
    await writeFile(path, before);
    const migrated = await migrateBrowserDeclaration(home);
    expect(migrated).toMatchObject({ backup: browserDeclarationBackup(home), files: 1 });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ defaultModel: "m", packages: kept, extensions: ["-x"] });
    expect(await readFile(join(browserDeclarationBackup(home), "files/agent/settings.json"))).toEqual(before);
    expect(await migrateBrowserDeclaration(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(await readFile(path)).toEqual(before);
    await rm(browserDeclarationBackup(home), { recursive: true });
    publication.failBefore = join(browserDeclarationBackup(home), "manifest.json");
    await expect(migrateBrowserDeclaration(home)).rejects.toThrow("injected write failure");
    expect(await readFile(path)).toEqual(before);
    const other = Buffer.from(JSON.stringify({ packages: kept }));
    await writeFile(path, other);
    expect(await migrateBrowserDeclaration(home)).toBeUndefined();
    expect(await readFile(path)).toEqual(other);
    expect(await migrateBrowserDeclaration(home)).toBeUndefined();
  });
});

describe("context seed migration", () => {
  it("backs up first, moves the live Home rules into a git-tracked context folder once, restores byte-exact and rolls back a failed write", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-context-seed-"));
    roots.push(home);
    const rules = Buffer.from("## Tron Home\nLive rules edited after the seed.\n");
    const task = Buffer.from("Live task contract.\n");
    const lessons = Buffer.from(`${JSON.stringify({ moved: { path: join(home, "state/home/rules.md"), before: "x" }, other: { path: join(home, "agent/AGENTS.md") } }, null, 2)}\n`);
    await mkdir(join(home, "state/home"), { recursive: true });
    await writeFile(join(home, "state/home/rules.md"), rules);
    await writeFile(join(home, "state/home/task.md"), task);
    await writeFile(join(home, "state/home/lessons.json"), lessons);
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "context"), ...args], { encoding: "utf8" }).trim();

    const migrated = await migrateContextSeed(home);
    expect(migrated).toMatchObject({ backup: contextSeedBackup(home), files: 2 });
    expect(await readFile(join(home, "context/home/rules.md"))).toEqual(rules);
    expect(await readFile(join(home, "context/home/task.md"))).toEqual(task);
    await expect(readFile(join(home, "state/home/rules.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(home, "state/home/task.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "state/home/lessons.json"))).toEqual(lessons);
    for (const [path, bytes] of [["state/home/rules.md", rules], ["state/home/task.md", task]] as const) {
      expect(await readFile(join(contextSeedBackup(home), "files", path))).toEqual(bytes);
    }
    expect(git("log", "--format=%s")).toBe("seed");
    expect(git("status", "--porcelain")).toBe("");
    expect(git("ls-files").split("\n")).toEqual(["core.md", "home/rules.md", "home/task.md", "workspace-unavailable.md", "workspace.md"]);

    await writeFile(join(home, "context/home/rules.md"), "Edited in the folder\n");
    expect(await migrateContextSeed(home)).toBeUndefined();
    expect(await readFile(join(home, "context/home/rules.md"), "utf8")).toBe("Edited in the folder\n");

    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(await readFile(join(home, "state/home/rules.md"))).toEqual(rules);
    expect(await readFile(join(home, "state/home/task.md"))).toEqual(task);
    expect(await readFile(join(home, "state/home/lessons.json"))).toEqual(lessons);
    await expect(readFile(join(home, "context/home/rules.md"))).rejects.toMatchObject({ code: "ENOENT" });

    await rm(contextSeedBackup(home), { recursive: true });
    publication.failBefore = join(contextSeedBackup(home), "manifest.json");
    await expect(migrateContextSeed(home)).rejects.toThrow("injected write failure");
    expect(await readFile(join(home, "state/home/rules.md"))).toEqual(rules);
    expect(await readFile(join(home, "state/home/task.md"))).toEqual(task);
    expect(await readFile(join(home, "state/home/lessons.json"))).toEqual(lessons);
    await expect(readdir(join(home, "context"))).rejects.toMatchObject({ code: "ENOENT" });

    await mkdir(join(home, "context"));
    await expect(migrateContextSeed(home)).rejects.toThrow("exists but the context-seed migration has not finished");
    expect(await readFile(join(home, "state/home/rules.md"))).toEqual(rules);
    await rm(join(home, "context"), { recursive: true });
    await writeFile(join(home, "state/home/task.md"), Buffer.from([0xff, 0xfe]));
    await expect(migrateContextSeed(home)).rejects.toThrow("task.md is not UTF-8");
    expect(await readFile(join(home, "state/home/rules.md"))).toEqual(rules);
    await expect(readdir(join(home, "context"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("seeds a fresh home with the whole guidance tree and agent links in one commit, and leaves a migrated home byte-identical", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-context-seed-fresh-"));
    roots.push(home);
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "context"), ...args], { encoding: "utf8" }).trim();
    const migrated = await migrateContextSeed(home);
    expect(migrated).toMatchObject({ files: 0 });
    for (const file of Object.keys(contextSeed) as Array<keyof typeof contextSeed>) {
      expect(await readFile(join(home, "context", file), "utf8")).toBe(contextSeed[file]);
    }
    expect(await readFile(join(home, "agent/AGENTS.md"), "utf8")).toBe(contextGuidance["AGENTS.md"]);
    expect(await readdir(join(home, "agent/prompts"))).toEqual([]);
    for (const name of ["AGENTS.md", "skills", "prompts"]) expect(await readlink(join(home, "agent", name))).toBe(`../context/${name}`);
    expect(git("log", "--format=%s")).toBe("seed");
    expect(git("status", "--porcelain")).toBe("");
    expect(git("ls-files").split("\n")).toEqual([".gitignore", "AGENTS.md", ...Object.keys(contextSeed)].sort());
    expect(await migrateContextSeed(home)).toBeUndefined();
    expect(await migrateContextCore(home)).toBeUndefined();
    expect(await migrateContextTools(home)).toBeUndefined();
    expect(await migrateContextGuidance(home)).toBeUndefined();
    await expect(readFile(join(home, "state/context-approvals.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const tree = async (root: string): Promise<Record<string, string>> => Object.fromEntries(await Promise.all((await readdir(root, { recursive: true })).sort().map(async path => {
      const info = await lstat(join(root, path));
      return [path, info.isSymbolicLink() ? `link ${await readlink(join(root, path))}` : info.isDirectory() ? `dir ${info.mode}` : `${info.mode} ${(await readFile(join(root, path))).toString("base64")}`];
    })));
    await writeFile(join(home, "context/APPROVALS.md"), "His own list\n");
    await rm(join(home, "context/skills/display-and-computer"), { recursive: true });
    const before = await tree(home);
    expect(await migrateContextSeed(home)).toBeUndefined();
    expect(await migrateContextCore(home)).toBeUndefined();
    expect(await migrateContextGuidance(home)).toBeUndefined();
    expect(await tree(home)).toEqual(before);

    await rm(join(contextSeedBackup(home), "manifest.json"));
    await expect(migrateContextSeed(home)).rejects.toThrow(migrated!.restore);
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    for (const path of ["context", "agent/AGENTS.md", "agent/skills", "agent/prompts", "state/migrations/context-guidance/manifest.json"]) await expect(lstat(join(home, path))).rejects.toMatchObject({ code: "ENOENT" });

    publication.failBefore = join(contextGuidanceBackup(home), "manifest.json");
    await expect(migrateContextSeed(home)).rejects.toThrow("injected write failure");
    await expect(readdir(join(home, "context"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(home, "agent"))).toEqual([]);
    expect(await migrateContextSeed(home)).toMatchObject({ files: 0 });
  });

  it("adds the core text to a seeded folder once, keeps an existing file, restores and rolls back a failed manifest", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-context-core-"));
    roots.push(home);
    await mkdir(join(home, "agent/prompts"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "context"), ...args], { encoding: "utf8" }).trim();
    await migrateContextSeed(home);
    await rm(join(home, "context/core.md"));
    await rm(join(home, "context/workspace.md"));
    await rm(join(home, "context/workspace-unavailable.md"));
    git("-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "-m", "seed", "--", "core.md", "workspace.md", "workspace-unavailable.md");
    await writeFile(join(home, "context/home/rules.md"), "Uncommitted edit\n");

    const migrated = await migrateContextCore(home);
    expect(migrated).toMatchObject({ backup: contextCoreBackup(home), files: 3 });
    expect(await readFile(join(home, "context/core.md"), "utf8")).toBe(contextSeed["core.md"]);
    expect(await readFile(join(home, "context/workspace.md"), "utf8")).toBe(contextSeed["workspace.md"]);
    expect(git("log", "--format=%s")).toBe("core\nseed");
    expect(git("status", "--porcelain")).toBe("M home/rules.md");
    expect(await migrateContextCore(home)).toBeUndefined();

    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    await expect(readFile(join(home, "context/core.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(git("ls-files").split("\n")).toEqual(["home/rules.md", "home/task.md"]);
    expect(git("status", "--porcelain")).toBe("M home/rules.md");

    publication.failBefore = join(contextCoreBackup(home), "manifest.json");
    await expect(migrateContextCore(home)).rejects.toThrow("injected write failure");
    await expect(readFile(join(home, "context/core.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(git("ls-files").split("\n")).toEqual(["home/rules.md", "home/task.md"]);
    expect(git("status", "--porcelain")).toBe("M home/rules.md");

    await writeFile(join(home, "context/core.md"), "His own core\n");
    expect(await migrateContextCore(home)).toMatchObject({ files: 2 });
    expect(await readFile(join(home, "context/core.md"), "utf8")).toBe("His own core\n");
    expect(await readFile(join(home, "context/workspace.md"), "utf8")).toBe(contextSeed["workspace.md"]);
    expect(git("ls-files", "core.md")).toBe("");

    await rm(contextCoreBackup(home), { recursive: true });
    await rm(join(home, "context"), { recursive: true });
    await expect(migrateContextCore(home)).rejects.toThrow("is missing or not a directory");
  });

  it("adds the seeded tool guidance to a migrated home once, keeps an edited file and restores", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-context-tools-"));
    roots.push(home);
    await mkdir(join(home, "agent/prompts"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "context"), "-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    await migrateContextSeed(home);
    const tools = Object.keys(contextSeed).filter(file => file.startsWith("tools/"));
    await expect(readdir(join(home, "context/tools"))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(home, "context/tools"));
    await writeFile(join(home, "context/tools/settings.md"), "His own settings guidance.\n");
    git("add", "tools");
    git("commit", "-q", "-m", "live");
    const head = git("rev-parse", "HEAD");

    const migrated = await migrateContextTools(home);
    expect(migrated).toMatchObject({ backup: contextToolsBackup(home), files: tools.length - 1 });
    for (const file of tools) expect(await readFile(join(home, "context", file), "utf8")).toBe(file === "tools/settings.md" ? "His own settings guidance.\n" : contextSeed[file as keyof typeof contextSeed]);
    expect(git("log", "-1", "--format=%s")).toBe("tools");
    expect(git("status", "--porcelain")).toBe("");
    expect(await migrateContextTools(home)).toBeUndefined();

    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(git("ls-files", "tools")).toBe("tools/settings.md");
    expect(git("diff", head, "--stat")).toBe("");
  });

  it("writes the maintainer's decision patterns into a migrated home once, keeps an existing file and restores", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-decision-patterns-context-"));
    roots.push(home);
    await mkdir(join(home, "agent/prompts"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "context"), "-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    await migrateContextSeed(home);
    await expect(readFile(join(home, "context/decisions/patterns.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const migrated = await migrateDecisionPatternsContext(home);
    expect(migrated).toMatchObject({ backup: decisionPatternsContextBackup(home), files: 1 });
    expect(Object.keys(JSON.parse(await readFile(join(home, "context/decisions/patterns.json"), "utf8"))).sort()).toEqual(["automation", "device-install", "extend-timebox",
      "improvement-landed", "instruction-change", "mac-rebuild", "phone-test-and-merge", "review-after-rejections"]);
    expect(git("log", "-1", "--format=%s")).toBe("decision patterns");
    expect(git("status", "--porcelain")).toBe("");
    const store = new DecisionStore(home);
    await store.initialize();
    await store.post({ sessionId: "s", toolCallId: "c", home: false }, { key: "k", kind: "choice", audience: "maintainer", category: "delivery", pattern: "mac-rebuild",
      title: "Replace?", question: "Replace now?", context: "Green main", evidence: [], options: [{ id: "a", label: "A", consequence: "A" }, { id: "b", label: "B", consequence: "B" }],
      recommended: "a", why: "Because", blocks: { text: "Work" }, sources: [] }, [], await decisionPatterns(home));
    store.dispose();
    expect(await migrateDecisionPatternsContext(home)).toBeUndefined();
    execFileSync("/bin/sh", ["-c", migrated!.restore]);
    expect(git("ls-files", "decisions")).toBe("");

    await rm(decisionPatternsContextBackup(home), { recursive: true });
    await mkdir(join(home, "context/decisions"), { recursive: true });
    await writeFile(join(home, "context/decisions/patterns.json"), "{}\n");
    expect(await migrateDecisionPatternsContext(home)).toBeUndefined();
    expect(await readFile(join(home, "context/decisions/patterns.json"), "utf8")).toBe("{}\n");
  });

  it("moves global guidance and the Approvals list into context once, pins the moved list, restores byte-exact and rolls back a failed write", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-context-guidance-"));
    roots.push(home);
    await mkdir(join(home, "agent/prompts"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "context"), "-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    await migrateContextSeed(home);
    const [coreBefore, coreAfter] = contextGuidance["core.md"];
    const [rulesBefore, rulesAfter] = contextGuidance["home/rules.md"];
    await writeFile(join(home, "context/core.md"), `Identity.\n\n${coreBefore}\n\nStewardship.\n`);
    await writeFile(join(home, "context/home/rules.md"), `## Tron Home\nProfile holds facts. ${rulesBefore} An inferred note is evidence.\n`);
    git("commit", "-q", "-am", "live text");
    const head = git("rev-parse", "HEAD");
    const approvals = "## Approvals\n\nAct on reversible work without asking.\n\n1. Spend: purchases.\n";
    const agents = Buffer.from(`# Global agent rules\n\n## Scope and tracking\n\n- Keep work scoped.\n\n${approvals}\n## Operating the Mac\n\n- Do on-screen work yourself.\n`);
    const lessons = Buffer.from("{}\n");
    await mkdir(join(home, "agent/skills/foo/node_modules/dep"), { recursive: true });
    await mkdir(join(home, "agent/prompts"), { recursive: true });
    await mkdir(join(home, "state/home"), { recursive: true });
    await writeFile(join(home, "agent/AGENTS.md"), agents);
    await writeFile(join(home, "agent/skills/foo/SKILL.md"), "---\nname: foo\ndescription: Foo.\n---\nBody\n");
    await writeFile(join(home, "agent/skills/foo/node_modules/dep/index.js"), "module.exports = 1;\n");
    await writeFile(join(home, "agent/prompts/deeper.md"), "Go deeper.\n");
    await writeFile(join(home, "state/home/lessons.json"), lessons);
    const live = async () => ({ agents: await readFile(join(home, "agent/AGENTS.md")), skill: await readFile(join(home, "agent/skills/foo/SKILL.md"), "utf8"),
      prompt: await readFile(join(home, "agent/prompts/deeper.md"), "utf8"), links: await Promise.all(["AGENTS.md", "skills", "prompts"].map(async name => (await lstat(join(home, "agent", name))).isSymbolicLink())),
      core: await readFile(join(home, "context/core.md"), "utf8"), rules: await readFile(join(home, "context/home/rules.md"), "utf8"), files: git("ls-files") });
    const original = await live();

    const migrated = await migrateContextGuidance(home);
    expect(migrated).toMatchObject({ backup: contextGuidanceBackup(home), files: 7 });
    for (const name of ["AGENTS.md", "skills", "prompts"]) expect(await readlink(join(home, "agent", name))).toBe(`../context/${name}`);
    expect(await readFile(join(home, "agent/AGENTS.md"), "utf8")).toBe(`# Global agent rules\n\n## Scope and tracking\n\n- Keep work scoped.\n\n${contextGuidance["AGENTS.md"]}## Operating the Mac\n\n- Do on-screen work yourself.\n`);
    expect(await readFile(join(home, "context/APPROVALS.md"), "utf8")).toBe(approvals);
    expect(await readFile(join(home, "agent/skills/foo/SKILL.md"), "utf8")).toBe(original.skill);
    expect(await readFile(join(home, "context/core.md"), "utf8")).toBe(`Identity.\n\n${coreAfter}\n\nStewardship.\n`);
    expect(await readFile(join(home, "context/home/rules.md"), "utf8")).toBe(`## Tron Home\nProfile holds facts. ${rulesAfter} An inferred note is evidence.\n`);
    const pin = JSON.parse(await readFile(join(home, "state/context-approvals.json"), "utf8"));
    expect(pin).toEqual({ version: 1, sha256: createHash("sha256").update(approvals).digest("hex"), text: approvals, approved: { by: "migration", id: "context-guidance" } });
    await expect(readFile(join(home, "state/home/lessons.json"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const [path, bytes] of [["agent/AGENTS.md", agents], ["state/home/lessons.json", lessons], ["context/core.md", Buffer.from(original.core)]] as const) {
      expect(await readFile(join(contextGuidanceBackup(home), "files", path))).toEqual(bytes);
    }
    expect(git("log", "-1", "--format=%s")).toMatch(/^Move global guidance and the Approvals list into context/u);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("ls-files").split("\n")).toEqual([".gitignore", "AGENTS.md", "APPROVALS.md", "core.md", "home/rules.md", "home/task.md", "prompts/deeper.md", "skills/foo/SKILL.md", "workspace-unavailable.md", "workspace.md"]);
    expect(await migrateContextGuidance(home)).toBeUndefined();

    expect(await readFile(join(contextGuidanceBackup(home), "restore"), "utf8")).toBe(`${migrated!.restore}\n`);
    execFileSync("/bin/sh", [join(contextGuidanceBackup(home), "restore")]);
    expect(await live()).toEqual(original);
    expect(await readFile(join(home, "agent/skills/foo/node_modules/dep/index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(await readFile(join(home, "state/home/lessons.json"))).toEqual(lessons);
    await expect(readFile(join(home, "state/context-approvals.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(git("status", "--porcelain")).toBe("");

    await rm(contextGuidanceBackup(home), { recursive: true });
    git("reset", "-q", "--hard", head);
    publication.failBefore = join(contextGuidanceBackup(home), "manifest.json");
    await expect(migrateContextGuidance(home)).rejects.toThrow("injected write failure");
    expect(await live()).toEqual(original);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");
    await expect(readFile(join(home, "state/context-approvals.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "state/home/lessons.json"))).toEqual(lessons);

    for (const failure of [join(home, "context/AGENTS.md"), join(home, "state/context-approvals.json")]) {
      await rm(contextGuidanceBackup(home), { recursive: true, force: true });
      publication.failBefore = failure;
      await expect(migrateContextGuidance(home)).rejects.toThrow("injected write failure");
      expect(await live()).toEqual(original);
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(git("status", "--porcelain")).toBe("");
      await expect(readFile(join(home, "state/context-approvals.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }

    await writeFile(join(home, "context/.gitignore"), "node_modules/\n");
    await writeFile(join(home, "context/APPROVALS.md"), approvals);
    await writeFile(join(home, "context/AGENTS.md"), "partial\n");
    await writeFile(join(home, "context/core.md"), "partial\n");
    await rename(join(home, "agent/skills"), join(home, "context/skills"));
    await expect(migrateContextGuidance(home)).rejects.toThrow(`run: sh '${join(contextGuidanceBackup(home), "restore")}'`);
    execFileSync("/bin/sh", [join(contextGuidanceBackup(home), "restore")]);
    expect(await live()).toEqual(original);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");

    await writeFile(join(home, "context/.gitignore"), "mine\n");
    await expect(migrateContextGuidance(home)).rejects.toThrow(".gitignore already exists");
    expect(await readFile(join(home, "context/.gitignore"), "utf8")).toBe("mine\n");
    await rm(join(home, "context/.gitignore"));

    await rm(contextGuidanceBackup(home), { recursive: true, force: true });
    await rm(join(home, "agent/prompts"), { recursive: true });
    await symlink("../context/prompts", join(home, "agent/prompts"));
    await expect(migrateContextGuidance(home)).rejects.toThrow("is already a link");
    expect(await readFile(join(home, "agent/AGENTS.md"))).toEqual(agents);
    expect(await readFile(join(home, "context/core.md"), "utf8")).toBe(original.core);
    expect(git("rev-parse", "HEAD")).toBe(head);
  });

});
