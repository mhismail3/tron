import { admitToolDisplayProjection } from "../display/display-contract.js";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore } from "../sessions/blob-store.js";
import { projectTranscriptPage } from "../kernel/projection/projection.js";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, type Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_WINDOW_ENTRY, contextModelKey, contextWindowExtension, SessionContextWindowPolicy } from "./context-window-policy.js";
import { createTestRegistry } from "../../test-support/gateway-registry.js";
import { TrustService } from "../kernel/resources/trust-service.js";
import { RuntimeRegistry } from "../kernel/session/runtime-registry.js";
import { waitFor } from "../../test-support/wait-for.js";
const astra = {
  id: "gpt-6-astra", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api",
  name: "GPT-6 Astra", reasoning: true, input: ["text"], contextWindow: 272_000, maxTokens: 128_000,
  cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 0, tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 0 }] },
} satisfies Model<any>;

describe("context window policy", () => {
  const sessions: AgentSession[] = [];
  const roots: string[] = [];
  afterEach(async () => {
    for (const session of sessions.splice(0)) await session.dispose();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture(preferences: unknown = {}, manager = SessionManager.inMemory(), catalogModel: Model<any> = astra) {
    const root = await mkdtemp(join(tmpdir(), "tron-context-window-"));
    roots.push(root);
    const faux = fauxProvider({ provider: catalogModel.provider, api: catalogModel.api, tokensPerSecond: 100_000,
      models: [{ ...catalogModel }, { id: "other", contextWindow: 128_000, maxTokens: 8_000 }] });
    Object.assign(faux.getModel(), catalogModel);
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({ modelContextWindows: preferences } as any);
    let policy: SessionContextWindowPolicy | undefined;
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [{ name: "context-window", factory: contextWindowExtension(() => policy) }],
    });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: root, agentDir: root, sessionManager: manager,
      modelRuntime, settingsManager, resourceLoader: loader, model: faux.getModel(), tools: [] });
    sessions.push(session);
    policy = new SessionContextWindowPolicy(session);
    await session.bindExtensions({ mode: "rpc" });
    return { session, policy, faux, modelRuntime, settingsManager };
  }

  it("preserves catalog context and output capacity in real SDK session policy copies", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    for (const [provider, id, contextWindow] of [
      ["anthropic", "claude-sonnet-5-5", 1_000_000], ["openai-codex", "gpt-6.1-sol", 500_000],
    ] as const) {
      const catalogModel = runtime.getModel(provider, id)!;
      expect(catalogModel).toMatchObject({ contextWindow, maxTokens: 128_000 });
      const { session, policy } = await fixture({}, SessionManager.inMemory(), catalogModel);
      expect(session.model).toMatchObject({ contextWindow, maxTokens: 128_000 });
      expect(policy.snapshot()).toMatchObject({ default: contextWindow, effective: contextWindow });
    }
  });

  it("applies endpoint-qualified capacity without alias guessing in real SDK sessions", async () => {
    for (const [model, maximum, minimum] of [
      [astra, 1_050_000, 37_408],
      [{ ...astra, provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }, 1_050_000, 37_408],
      [{ ...astra, id: "gpt-6-astra-copy" }, 272_000, 37_408],
      [{ ...astra, provider: "proxy" }, 272_000, 37_408],
      [{ ...astra, baseUrl: "https://proxy.invalid" }, 272_000, 37_408],
      [{ ...astra, id: "custom", contextWindow: 2_000_000 }, 2_000_000, 37_408],
      [{ ...astra, id: "tiny", contextWindow: 4_096 }, 4_096, 4_096],
    ] as const) {
      const { session, policy } = await fixture({}, SessionManager.inMemory(), model);
      expect(policy.snapshot()).toMatchObject({ maximum, minimum, default: model.contextWindow });
      if (maximum === 1_050_000) {
        expect(policy.snapshot()?.warning).toBeUndefined();
        policy.set(model, 272_001);
        expect(policy.snapshot()?.warning).toContain("pricing");
      }
      policy.set(model, maximum);
      expect(session.model?.contextWindow).toBe(maximum);
    }
    const { policy } = await fixture({}, SessionManager.inMemory(), { ...astra, contextWindow: 0 });
    expect(policy.snapshot()).toBeUndefined();
  });

  it("rejects invalid overrides and canonical preferences at real SDK session admission", async () => {
    const { session, policy } = await fixture();
    const before = session.sessionManager.getBranch();
    for (const value of [undefined, "1000000", NaN, Infinity, 1.5, 100_000.5, 0, -1, 1_050_001, 16_384]) {
      expect(() => policy.set(astra, value as number)).toThrow();
      expect(session.model?.contextWindow).toBe(272_000);
      expect(session.sessionManager.getBranch()).toEqual(before);
    }
    policy.set(astra, 1_050_000);
    expect(session.model?.contextWindow).toBe(1_050_000);
    for (const preferences of [null, [], { bad: 1000 }, { "provider/id": 0 }, { "provider/id": "1000" }]) {
      await expect(fixture(preferences).then(() => "accepted")).rejects.toThrow();
    }
  });

  it("uses the SDK-routed physical model's limits while preserving virtual selection", async () => {
    const { session, policy, modelRuntime, faux } = await fixture();
    const physical = modelRuntime.getModel("openai-codex", "other")!;
    await modelRuntime.setRuntimeApiKey(physical.provider, "fixture-only-key");
    const routes: Array<{ reason: string; model: string }> = [];
    modelRuntime.registerVirtualModel({
      provider: physical.provider, id: "router", name: "Fixture router", contextWindow: 0,
      route: request => {
        const model = request.reason === "direct" ? modelRuntime.getModel(physical.provider, "gpt-6-astra")! : physical;
        routes.push({ reason: request.reason, model: model.id });
        return { model, thinkingLevel: "off", state: { count: ((request.state as { count?: number } | undefined)?.count ?? 0) + 1 } };
      },
    });
    await session.setModel(modelRuntime.getModel(physical.provider, "router")!);
    expect(session.model?.id).toBe("router");
    expect(policy.snapshot()).toBeUndefined();
    faux.setResponses([(_context, _options, _state, model) => fauxAssistantMessage("physical reply", { provider: model.provider, model: model.id })]);
    await session.prompt("route this");
    expect(session.model?.id).toBe("router");
    expect(session.routedModel?.model.id).toBe("other");
    expect(policy.snapshot()).toMatchObject({ model: { provider: physical.provider, id: "router" }, maximum: 128_000 });
    expect(routes).toEqual([{ reason: "user", model: "other" }]);
    await modelRuntime.resolveModel(session.model!, [], { reason: "retry", thinkingLevel: "off", failed: fauxAssistantMessage("failed", { stopReason: "error" }) });
    await modelRuntime.resolveModel(session.model!, [], { reason: "direct", thinkingLevel: "off" });
    expect(routes).toEqual([
      { reason: "user", model: "other" },
      { reason: "retry", model: "other" },
      { reason: "direct", model: "gpt-6-astra" },
    ]);
    expect(session.sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === "pi.virtual-model-state")).toBe(true);
    const transcript = projectTranscriptPage(admitToolDisplayProjection, session.sessionManager, new BlobStore()).items;
    const assistant = transcript.find(item => item.kind === "message" && item.role === "assistant");
    expect(assistant).toMatchObject({ provider: physical.provider, modelId: "other", thinkingLevel: "off" });
    expect(transcript.some(item => item.kind === "message" && item.role === "assistant" && item.modelId === "router")).toBe(false);
    const artifactRoot = join(process.cwd(), "test-results");
    await mkdir(artifactRoot, { recursive: true });
    await writeFile(join(artifactRoot, "pi-sdk-099-virtual-models.json"), JSON.stringify({
      selected: session.model?.id, routed: session.routedModel?.model.id, routes, assistant, transcript,
    }, null, 2));
  });

  it("applies defaults and session overrides without changing catalog, output, costs or reasoning", async () => {
    const { session, policy, modelRuntime } = await fixture({ [contextModelKey(astra)]: 500_000 });
    expect(policy.snapshot()).toMatchObject({ effective: 500_000, default: 500_000, source: "global", override: null });
    session.setThinkingLevel("high");
    policy.set(astra, 1_050_000);
    expect(session.model).toMatchObject({ contextWindow: 1_050_000, maxTokens: 128_000, cost: astra.cost });
    expect(session.thinkingLevel).toBe("high");
    expect(modelRuntime.getModels().find(model => model.provider === astra.provider && model.id === astra.id)?.contextWindow).toBe(272_000);
    expect(session.getContextUsage()?.contextWindow).toBe(1_050_000);
    expect(policy.snapshot()).toMatchObject({ effective: 1_050_000, override: 1_050_000, source: "session", warning: expect.stringContaining("pricing") });
    policy.set(astra, null);
    expect(session.model?.contextWindow).toBe(500_000);
    expect(session.thinkingLevel).toBe("high");
  });

  it("uses branch-local canonical state and restores override/reset after reconstruction", async () => {
    const { session, policy } = await fixture();
    const before = session.sessionManager.appendMessage({ role: "user", content: "before budget", timestamp: 1 });
    policy.set(astra, 1_000_000);
    const overridden = session.sessionManager.getLeafId()!;
    policy.set(astra, null);
    expect(policy.snapshot()?.source).toBe("model");
    session.sessionManager.branch(overridden);
    policy.restore();
    expect(session.model?.contextWindow).toBe(1_000_000);
    session.sessionManager.branch(before);
    policy.restore();
    expect(session.model?.contextWindow).toBe(272_000);
    expect(session.sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === CONTEXT_WINDOW_ENTRY)).toHaveLength(2);
    expect(session.sessionManager.buildSessionContext().messages).toHaveLength(1);
  });

  it("rejects stale identities and unsafe reductions without appending or altering the model", async () => {
    const { session, policy } = await fixture();
    policy.set(astra, 1_050_000);
    const message = fauxAssistantMessage("prior response");
    message.usage.input = 400_000;
    session.sessionManager.appendMessage(message);
    const append = vi.spyOn(session.sessionManager, "appendCustomEntry");
    expect(() => policy.set({ provider: astra.provider, id: "other" }, 100_000)).toThrow(/model changed/);
    expect(() => policy.set(astra, 200_000)).toThrow(/Compact/);
    expect(() => policy.set(astra, null)).toThrow(/Compact/);
    expect(append).not.toHaveBeenCalled();
    expect(session.model?.contextWindow).toBe(1_050_000);
  });

  it("does not change the live model when canonical append fails", async () => {
    const { session, policy } = await fixture();
    vi.spyOn(session.sessionManager, "appendCustomEntry").mockImplementation(() => { throw new Error("disk unavailable"); });
    expect(() => policy.set(astra, 1_000_000)).toThrow(/disk/);
    expect(session.model?.contextWindow).toBe(272_000);
    expect(policy.snapshot()?.override).toBeNull();
  });

  it("reports uncertain persistence after the SDK staged an entry without inventing rollback", async () => {
    const { session, policy } = await fixture();
    const append = session.sessionManager.appendCustomEntry.bind(session.sessionManager);
    const spy = vi.spyOn(session.sessionManager, "appendCustomEntry").mockImplementationOnce((type, value) => {
      append(type, value);
      throw new Error("disk append failed after staging");
    });
    try { policy.set(astra, 1_000_000); throw new Error("expected uncertain persistence"); }
    catch (error) { expect(error).toMatchObject({ code: "conflict", details: { outcomeUnknown: true } }); }
    expect(policy.snapshot()).toMatchObject({ override: 1_000_000, effective: 1_000_000 });
    policy.set(astra, 1_000_000);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("uses the larger window at provider and compaction boundaries, and keeps it on resource reload", async () => {
    const { session, policy, faux } = await fixture();
    policy.set(astra, 1_050_000);
    const response = fauxAssistantMessage("large prior request");
    response.provider = astra.provider;
    response.model = astra.id;
    response.usage.input = 300_000;
    session.sessionManager.appendMessage({ role: "user", content: "history ".repeat(20_000), timestamp: 1 });
    session.sessionManager.appendMessage(response);
    session.agent.state.messages = session.sessionManager.buildSessionContext().messages;
    const seen: number[] = [];
    faux.setResponses([(_context, _options, _state, model) => { seen.push(model.contextWindow); return fauxAssistantMessage("done"); }]);
    await session.reload();
    expect(session.model?.contextWindow).toBe(1_050_000);
    await session.prompt("continue");
    expect(seen).toEqual([1_050_000]);
    expect(faux.state.callCount).toBe(1);
    expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
  });

  it("uses current compaction headroom for both projection and validation", async () => {
    const { policy, settingsManager } = await fixture();
    settingsManager.applyOverrides({ compaction: { reserveTokens: 200_000, keepRecentTokens: 100_000 } });
    policy.restore();
    expect(policy.snapshot()).toMatchObject({ minimum: 301_024, default: 301_024, effective: 301_024, warning: expect.stringContaining("bounded") });
    expect(() => policy.set(astra, 300_000)).toThrow(/301024/);
    policy.set(astra, 301_024);
    expect(policy.snapshot()?.effective).toBe(301_024);
  });

  it("projects actual usage while changed metadata is awaiting application", async () => {
    const { session, policy, faux, modelRuntime } = await fixture();
    await session.setModel(faux.getModel("other")!);
    const model = session.model!;
    policy.set(model, 100_000);
    modelRuntime.getModels().find(value => value.id === "other")!.contextWindow = 64_000;
    expect(policy.snapshot()).toMatchObject({ maximum: 64_000, effective: 100_000, override: 100_000, warning: expect.stringContaining("next turn") });
    expect(session.getContextUsage()?.contextWindow).toBe(100_000);
    policy.apply();
    expect(policy.snapshot()).toMatchObject({ maximum: 64_000, effective: 64_000, override: 100_000, warning: expect.stringContaining("bounded") });
  });

  it("bounds stale persisted preferences to changed capacity and reports the adjustment", async () => {
    const { policy } = await fixture({ [contextModelKey(astra)]: 2_000_000 });
    expect(policy.snapshot()).toMatchObject({ effective: 1_050_000, default: 1_050_000, source: "global", warning: expect.stringContaining("bounded") });
  });
});

describe("runtime-context-window", () => {
  async function awaitCatalogCut(registry: RuntimeRegistry): Promise<void> {
    await (registry as unknown as { sessionCatalog: { whenPublished(): Promise<void> } })
      .sessionCatalog.whenPublished();
  }

  describe("Gateway session context windows", { concurrent: false }, () => {
    const roots: string[] = [];
    const registries: RuntimeRegistry[] = [];
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    afterEach(async () => {
      await Promise.all(registries.splice(0).map(registry => registry.dispose()));
      await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    });

    async function fixture() {
      const root = await mkdtemp(join(tmpdir(), "tron-runtime-context-"));
      roots.push(root);
      const agentDir = join(root, "agent");
      const cwd = join(root, "workspace");
      await Promise.all([mkdir(agentDir), mkdir(join(cwd, ".pi"), { recursive: true })]);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const faux = fauxProvider({ provider: "context-test", tokensPerSecond: 100_000,
        models: [{ id: "large", contextWindow: 1_050_000, reasoning: true }, { id: "small", contextWindow: 128_000 }] });
      const settingsPath = join(agentDir, "settings.json");
      const settings = { defaultProvider: "context-test", defaultModel: "large", modelContextWindows: { "context-test/large": 272_000 } };
      await writeFile(settingsPath, JSON.stringify(settings));
      const trust = new TrustService(agentDir);
      await trust.set(cwd, true);
      const options = {
        agentDir, tronHome: join(root, "tron"), idleRuntimeMs: 60_000, trust,
        modelRuntimeFactory: async () => {
          const runtime = await ModelRuntime.create({ modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false });
          runtime.registerNativeProvider(faux.provider);
          return runtime;
        },
        broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {},
      };
      const registry = await createTestRegistry({ ...options });
      registries.push(registry);
      await registry.initialize();
      await awaitCatalogCut(registry);
      const slot = await registry.create(cwd);
      return { registry, slot, faux, cwd, settingsPath, settings, options };
    }

    it("persists overrides through cold resume and isolates sessions, models and live defaults", async () => {
      const { registry, slot, faux, cwd, settingsPath, settings, options } = await fixture();
      expect(slot.snapshot().contextWindowPolicy).toMatchObject({ source: "global", effective: 272_000, override: null });
      await slot.setThinking("high");
      await slot.setContextWindow("context-test", "large", 1_000_000, slot.snapshot().revision, slot.snapshot().runtimeGeneration);
      expect(slot.snapshot()).toMatchObject({ thinkingLevel: "high", contextUsage: { contextWindow: 1_000_000 }, contextWindowPolicy: { source: "session", effective: 1_000_000, warning: expect.stringContaining("not yet saved to disk") } });
      await expect(readFile(slot.sessionFile!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const other = await registry.create(cwd);
      expect(other.snapshot().contextWindowPolicy?.effective).toBe(272_000);
      await writeFile(settingsPath, JSON.stringify({ ...settings, modelContextWindows: { "context-test/large": 500_000 } }));
      expect(other.snapshot().contextWindowPolicy?.effective).toBe(272_000);
      await other.reload();
      expect(other.snapshot().contextWindowPolicy?.effective).toBe(500_000);
      await slot.setModel("context-test", "small");
      expect(slot.snapshot().contextWindowPolicy?.effective).toBe(128_000);
      await slot.setModel("context-test", "large");
      expect(slot.snapshot().contextWindowPolicy?.effective).toBe(1_000_000);
      faux.setResponses([fauxAssistantMessage("materialize canonical session")]);
      await slot.prompt("remember this choice");
      await waitFor(() => !slot.isBusy, "the slot to go idle");
      expect(slot.snapshot().contextWindowPolicy?.warning).toBeUndefined();
      await slot.setContextWindow("context-test", "large", 900_000, slot.snapshot().revision, slot.snapshot().runtimeGeneration);
      const id = slot.id;
      const generation = slot.snapshot().runtimeGeneration;
      const file = slot.sessionFile!;
      const entries = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(entries.filter(entry => entry.type === "custom" && entry.customType === CONTEXT_WINDOW_ENTRY)).toHaveLength(2);
      await registry.dispose();
      registries.splice(registries.indexOf(registry), 1);
      const cold = await createTestRegistry({ ...options });
      registries.push(cold);
      await cold.initialize();
      await awaitCatalogCut(cold);
      const resumed = await cold.acquire(id);
      expect(resumed.snapshot().contextWindowPolicy).toMatchObject({ source: "session", effective: 900_000, default: 500_000 });
      await expect(resumed.setContextWindow("context-test", "large", null, resumed.snapshot().revision, generation)).rejects.toMatchObject({ code: "conflict" });
      await resumed.setContextWindow("context-test", "large", null, resumed.snapshot().revision, resumed.snapshot().runtimeGeneration);
      expect(resumed.snapshot().contextWindowPolicy).toMatchObject({ source: "global", effective: 500_000, override: null });
    });

    it("rejects changes during accepted work and stale model requests without changing context", async () => {
      const { slot, faux } = await fixture();
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      faux.setResponses([async () => { await barrier; return fauxAssistantMessage("settled"); }]);
      await slot.prompt("hold until test releases");
      try {
        await expect(slot.setContextWindow("context-test", "large", 1_000_000, slot.snapshot().revision, slot.snapshot().runtimeGeneration)).rejects.toMatchObject({ code: "busy" });
        expect(slot.snapshot().contextWindowPolicy?.effective).toBe(272_000);
      } finally { release(); }
      await waitFor(() => !slot.isBusy, "the slot to go idle");
      const revision = slot.snapshot().revision;
      await slot.setModel("context-test", "small");
      await expect(slot.setContextWindow("context-test", "large", 1_000_000, slot.snapshot().revision, slot.snapshot().runtimeGeneration)).rejects.toMatchObject({ code: "conflict" });
      expect(slot.snapshot().contextWindowPolicy?.effective).toBe(128_000);
      await slot.setModel("context-test", "large");
      await expect(slot.setContextWindow("context-test", "large", 1_000_000, revision, slot.snapshot().runtimeGeneration)).rejects.toMatchObject({ code: "conflict" });
      const current = slot.snapshot().revision;
      await slot.setContextWindow("context-test", "large", 1_000_000, current, slot.snapshot().runtimeGeneration);
      await expect(slot.setContextWindow("context-test", "large", 500_000, current, slot.snapshot().runtimeGeneration)).rejects.toMatchObject({ code: "conflict" });
      expect(slot.snapshot().contextWindowPolicy?.effective).toBe(1_000_000);
    });

    it("restores project inheritance and fork-local overrides with canonical SDK branching", async () => {
      const { registry, slot, faux, cwd } = await fixture();
      await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ modelContextWindows: { "context-test/large": 600_000 } }));
      await slot.reload();
      expect(slot.snapshot().contextWindowPolicy).toMatchObject({ source: "project", effective: 600_000 });
      await slot.setContextWindow("context-test", "large", 1_000_000, slot.snapshot().revision, slot.snapshot().runtimeGeneration);
      faux.setResponses([fauxAssistantMessage("checkpoint")]);
      await slot.prompt("create branch point");
      await waitFor(() => !slot.isBusy, "the slot to go idle");
      const parentId = slot.id;
      const leaf = slot.snapshot().leafEntryId!;
      const forked = await slot.fork(leaf);
      expect(forked.sessionId).not.toBe(parentId);
      expect(slot.snapshot().contextWindowPolicy).toMatchObject({ effective: 1_000_000, source: "session" });
      await slot.setContextWindow("context-test", "large", null, slot.snapshot().revision, slot.snapshot().runtimeGeneration);
      expect(slot.snapshot().contextWindowPolicy).toMatchObject({ effective: 600_000, source: "project" });
      const parent = await registry.acquire(parentId);
      expect(parent.snapshot().contextWindowPolicy).toMatchObject({ effective: 1_000_000, source: "session" });
    });
  });
});
