import { createTestRegistry } from "../../../test-support/gateway-registry.js";
import type { RunPersistence } from "../../kernel/run/run-persistence.js";
import { performance as nodePerformance } from "node:perf_hooks";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrustService } from "../../kernel/resources/trust-service.js";
import type { ExtensionRunActivity, SessionSummaryUpdate } from "../../protocol/types.js";
import { updateExtensionActivity } from "../../kernel/delegation/extension-activity.js";
import { GatewayWorkRegistry } from "../../kernel/run/gateway-work-registry.js";
import { RestartDrainProgress } from "../../sessions/restart-drain.js";
import { INVOCATION_RECEIPT_TYPE, makeInvocationReceipt } from "../../kernel/receipts/invocation-receipts.js";
import type { RuntimeRegistry } from "../../kernel/session/runtime-registry.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { createColdRegistryFixture, initializeRegistry, temporaryRoot } from "../../../test-support/runtime-registry-fixture.js";

describe("RuntimeRegistry with the pinned agent runtime", { concurrent: false }, () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const registries: RuntimeRegistry[] = [];

  const coldFixture = createColdRegistryFixture.bind(undefined, registries);

  afterEach(async () => {
    await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
    vi.restoreAllMocks();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  it("runs distinct sessions concurrently and keeps a run alive after its client disconnects", async () => {
    const root = await temporaryRoot("tron-runtime-integration-");
    const agentDir = join(root, "agent");
    const tronHome = join(root, "tron");
    const firstCwd = join(root, "first");
    const secondCwd = join(root, "second");
    await Promise.all([mkdir(agentDir), mkdir(tronHome), mkdir(firstCwd), mkdir(secondCwd)]);
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const faux = fauxProvider({ provider: "tron-test", tokensPerSecond: 10_000 });
    const runtimes: ModelRuntime[] = [];
    const summaryUpdates: SessionSummaryUpdate[] = [];
    const createModels = async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      runtimes.push(runtime);
      return runtime;
    };
    let releaseTurns!: () => void;
    const turns = new Promise<void>((resolve) => { releaseTurns = resolve; });
    faux.setResponses([
      async () => { await turns; return fauxAssistantMessage("first complete"); },
      async () => { await turns; return fauxAssistantMessage("second complete"); },
    ]);

    const registry = await createTestRegistry({
      agentDir,
      tronHome,
      idleRuntimeMs: 60_000,
      modelRuntimeFactory: createModels,
      trust: new TrustService(agentDir),
      broadcast: () => {},
      sessionSummaryChanged: (summary) => summaryUpdates.push(summary),
      sessionListChanged: () => {},
    });
    registries.push(registry);
    await initializeRegistry(registry);

    const [first, second] = await Promise.all([registry.create(firstCwd), registry.create(secondCwd)]);
    expect(first.modelRuntime).not.toBe(second.modelRuntime);
    expect(runtimes).toHaveLength(2);
    const model = faux.getModel();
    await Promise.all([first.setModel(model.provider, model.id), second.setModel(model.provider, model.id)]);
    registry.subscribe("phone", first.id);
    registry.subscribe("phone", second.id);

    await Promise.all([first.prompt("one"), second.prompt("two")]);
    await waitFor(() => first.isBusy && second.isBusy && faux.state.callCount === 2, "both slots running their first turn");
    expect(faux.state.callCount).toBe(2);
    expect(summaryUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: first.id, phase: "running", foregroundPhase: "running",
      }),
      expect.objectContaining({
        sessionId: second.id, phase: "running", foregroundPhase: "running",
      }),
    ]));
    const beforeHeartbeat = summaryUpdates.findLast((update) => update.sessionId === first.id)!;
    expect(beforeHeartbeat.activeSince).toBeDefined();
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    try {
      vi.setSystemTime(Date.parse(beforeHeartbeat.updatedAt) + 1_000);
      (first as unknown as { publishActivityHeartbeat: () => void }).publishActivityHeartbeat();
    } finally { vi.useRealTimers(); }
    const afterHeartbeat = summaryUpdates.findLast((update) => update.sessionId === first.id)!;
    expect(Date.parse(afterHeartbeat.updatedAt)).toBeGreaterThan(Date.parse(beforeHeartbeat.updatedAt));
    expect(afterHeartbeat.activeSince).toBe(beforeHeartbeat.activeSince);

    registry.unsubscribeClient("phone", "closed");
    expect(first.isBusy).toBe(true);
    expect(second.isBusy).toBe(true);
    let drainCompleted = false;
    const drainPasses = vi.spyOn(registry, "administrativeDrainSnapshot");
    const drain = registry.waitUntilIdle().then(() => { drainCompleted = true; });
    await waitFor(() => drainCompleted || drainPasses.mock.calls.length >= 4, "the drain keeps waiting on both running slots");
    expect(drainCompleted).toBe(false);

    releaseTurns();
    await waitFor(() => !first.isBusy && !second.isBusy, "both slots to go idle");
    await drain;
    expect(drainCompleted).toBe(true);
    const hasCompletion = (slot: typeof first) => slot.snapshot().transcript.some(
      (item) => item.kind === "message" && item.role === "assistant" && item.content.some(
        (part) => part.type === "text" && part.text.includes("complete"),
      ),
    );
    expect(hasCompletion(first)).toBe(true);
    expect(hasCompletion(second)).toBe(true);
    expect(summaryUpdates.filter((update) => update.phase === "idle").map((update) => update.sessionId)).toEqual(
      expect.arrayContaining([first.id, second.id]),
    );
    expect(summaryUpdates.filter((update) => update.phase === "idle").every(
      (update) => update.activeSince === undefined,
    )).toBe(true);
  });

  it("lets accepted follow-up queue work execute naturally during administrative drain", async () => {
    const root = await temporaryRoot("tron-restart-queue-drain-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    await Promise.all([mkdir(agentDir), mkdir(cwd)]);
    let releaseFirst!: () => void;
    const firstBarrier = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const faux = fauxProvider({ provider: "tron-queue-drain", tokensPerSecond: 10_000 });
    faux.setResponses([
      async () => { await firstBarrier; return fauxAssistantMessage("first"); },
      fauxAssistantMessage("queued complete"),
    ]);
    const registry = await createTestRegistry({
      agentDir, tronHome: join(root, "tron"), idleRuntimeMs: 60_000,
      modelRuntimeFactory: async () => {
        const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
        runtime.registerNativeProvider(faux.provider);
        return runtime;
      },
      trust: new TrustService(agentDir), broadcast: () => {},
      sessionSummaryChanged: () => {}, sessionListChanged: () => {},
    });
    registries.push(registry);
    await initializeRegistry(registry);
    const slot = await registry.create(cwd);
    const model = faux.getModel();
    await slot.setModel(model.provider, model.id);
    await slot.prompt("first");
    await waitFor(() => slot.isBusy, "the slot to take work");
    const queued = await slot.prompt("accepted follow up", [], "followUp");
    expect(slot.snapshot().queuedItems).toMatchObject([{ id: queued.operationId, behavior: "followUp" }]);
    let drained = false;
    const drainPasses = vi.spyOn(registry, "administrativeDrainSnapshot");
    const drain = registry.waitUntilIdle().then(() => { drained = true; });
    await waitFor(() => drained || drainPasses.mock.calls.length >= 4, "the drain keeps waiting on the queued follow-up");
    expect(drained).toBe(false);
    expect(slot.snapshot().queuedItems).toHaveLength(1);
    releaseFirst();
    await waitFor(() => faux.state.callCount === 2, "the second model call");
    await drain;
    expect(drained).toBe(true);
    expect(slot.snapshot().queuedItems).toEqual([]);
    expect(slot.snapshot().transcript.some((item) => item.kind === "message" && item.role === "assistant"
      && item.content.some((part) => part.type === "text" && part.text.includes("queued complete")))).toBe(true);
  });

  it("settles foreground completion without a second derived token", async () => {
    const root = await temporaryRoot("tron-completion-capacity-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    await Promise.all([mkdir(agentDir), mkdir(cwd)]);
    let releaseResponse!: () => void;
    const responseBarrier = new Promise<void>((resolve) => { releaseResponse = resolve; });
    const faux = fauxProvider({ provider: "tron-completion-capacity", tokensPerSecond: 10_000 });
    faux.setResponses([async () => { await responseBarrier; return fauxAssistantMessage("complete"); }]);
    const workRegistry = new GatewayWorkRegistry("epoch", 4);
    const registry = await createTestRegistry({
      agentDir, tronHome: join(root, "tron"), idleRuntimeMs: 60_000, workRegistry,
      modelRuntimeFactory: async () => {
        const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
        runtime.registerNativeProvider(faux.provider);
        return runtime;
      },
      trust: new TrustService(agentDir), broadcast: () => {},
      sessionSummaryChanged: () => {}, sessionListChanged: () => {},
    });
    registries.push(registry);
    await initializeRegistry(registry);
    const slot = await registry.create(cwd);
    const model = faux.getModel();
    await slot.setModel(model.provider, model.id);
    await slot.prompt("finish while derived capacity is full");
    await waitFor(() => slot.catalogPhase === "running", "the catalog phase to run");
    const derived = [0, 1].map(() => workRegistry.beginDerived({
      kind: "administrative-provider-package-operation",
      hostEpoch: workRegistry.runtimeEpoch,
    }));

    releaseResponse();
    await waitFor(() => slot.catalogPhase === "idle", "the catalog phase to go idle");
    expect(workRegistry.facts().filter((fact) => fact.sessionId === slot.id)).toEqual([]);
    for (const owner of derived) owner.settle();
  });

  it("includes runtime creation admitted before administrative drain", async () => {
    const root = await temporaryRoot("tron-restart-create-drain-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    await Promise.all([mkdir(agentDir), mkdir(cwd)]);

    const trust = new TrustService(agentDir);
    const resolveTrust = trust.requireResolved.bind(trust);
    let markTrustEntered!: () => void;
    const trustEntered = new Promise<void>((resolve) => { markTrustEntered = resolve; });
    let releaseTrust!: () => void;
    const trustBarrier = new Promise<void>((resolve) => { releaseTrust = resolve; });
    vi.spyOn(trust, "requireResolved").mockImplementation(async (input) => {
      markTrustEntered();
      await trustBarrier;
      return resolveTrust(input);
    });
    const registry = await createTestRegistry({
      agentDir,
      tronHome: join(root, "tron"),
      idleRuntimeMs: 60_000,
      modelRuntimeFactory: async () => ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }),
      trust,
      broadcast: () => {},
      sessionSummaryChanged: () => {},
      sessionListChanged: () => {},
    });
    registries.push(registry);
    await initializeRegistry(registry);

    const creating = registry.create(cwd);
    try {
      await trustEntered;
      expect(registry.administrativeDrainSnapshot().blockerCount).toBe(1);
      const initialDrain = registry.beginAdministrativeDrain();
      expect(initialDrain).toMatchObject({
        phase: "preparing",
        blockerCount: 1,
        blockerCounts: { "slot-admission": 1 },
        omittedCount: 0,
        suspectProjectionCount: 0,
      });
      expect(initialDrain.blockers).toHaveLength(1);
      expect(initialDrain.blockers[0]?.id).toMatch(/^blocker-[0-9a-f]{20}$/u);
      expect(JSON.stringify(initialDrain)).not.toContain(cwd);
      const repeatedDrain = registry.beginAdministrativeDrain();
      expect(repeatedDrain.drainId).toBe(initialDrain.drainId);
      expect(repeatedDrain.revision).toBeGreaterThanOrEqual(initialDrain.revision);
      let drainSettled = false;
      const drain = registry.waitUntilIdle().then(() => { drainSettled = true; });
      await expect(registry.create(cwd)).rejects.toMatchObject({ code: "busy", retryable: true });
      expect(drainSettled).toBe(false);
      expect(registry.administrativeDrainSnapshot().blockerCount).toBe(1);

      releaseTrust();
      const slot = await creating;
      await drain;
      expect(drainSettled).toBe(true);
      expect(slot.isDrainBusy).toBe(false);
      await expect(slot.prompt("post-cutoff prompt")).rejects.toMatchObject({ code: "busy" });
      expect(slot.snapshot().queuedItems).toEqual([]);
      expect(registry.administrativeDrainSnapshot()).toMatchObject({ phase: "complete", blockerCount: 0 });
    } finally { releaseTrust(); await creating.catch(() => {}); }
  });

  it("never reports a canonical receipt as durable when Pi only staged it in memory", async () => {
    const fixture = await coldFixture("canonical-receipt-staged-only");
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const internal = slot as unknown as {
      runtime: { session: { sessionManager: SessionManager; abort: () => Promise<void> } };
      persistCanonicalCustomEntry: (customType: string, data: unknown, identity: string) => Promise<void>;
      runPersistence: RunPersistence;
    };
    const manager = internal.runtime.session.sessionManager;
    const sessionFile = manager.getSessionFile()!;
    const receipt = makeInvocationReceipt({
      version: 1, receiptId: "staged-only-receipt", receiptKind: "start",
      invocationId: "staged-invocation", operationId: "staged-operation", sessionId: slot.id,
      source: "plain", lifecycle: "staged", origin: { kind: "user", confidence: "boundary" },
      sequence: 1, createdAt: "2026-01-01T00:00:00.000Z",
    });
    const staged = (): boolean => manager.getBranch().some((entry) =>
      entry.type === "custom" && (entry.data as { receiptId?: unknown })?.receiptId === "staged-only-receipt");

    const aside = `${sessionFile}.aside`;
    await rename(sessionFile, aside);
    await mkdir(sessionFile);
    try {
      await expect(internal.persistCanonicalCustomEntry(INVOCATION_RECEIPT_TYPE, receipt, "staged-only-receipt"))
        .rejects.toMatchObject({ details: { outcomeUnknown: true } });
      expect(staged()).toBe(false);
      await expect(internal.persistCanonicalCustomEntry(INVOCATION_RECEIPT_TYPE, receipt, "staged-only-receipt"))
        .rejects.toMatchObject({ details: { outcomeUnknown: true } });
    } finally {
      await rm(sessionFile, { recursive: true, force: true });
      await rename(aside, sessionFile);
    }
    expect(await readFile(sessionFile, "utf8")).not.toContain("staged-only-receipt");

    try {
      expect(slot.isBusy).toBe(true);
      expect(slot.isEvictionProtected).toBe(true);
      expect(slot.isDrainBusy).toBe(true);
      expect(slot.administrativeDrainBlockers()).toContainEqual(expect.objectContaining({ category: "terminal-receipt-persistence", state: "suspect" }));
      await expect(slot.prompt("must not execute")).rejects.toMatchObject({ details: { outcomeUnknown: true } });
      await expect(slot.dispose()).rejects.toMatchObject({ details: { outcomeUnknown: true } });
      const stop = vi.spyOn(internal.runtime.session, "abort");
      await slot.abort();
      expect(stop).toHaveBeenCalledOnce();
      expect(slot.isDrainBusy).toBe(true);
      stop.mockRestore();
      await expect(internal.persistCanonicalCustomEntry(INVOCATION_RECEIPT_TYPE, { receiptId: "healthy-receipt", version: 1 }, "healthy-receipt"))
        .rejects.toMatchObject({ details: { outcomeUnknown: true } });
      expect(await readFile(sessionFile, "utf8")).not.toContain("healthy-receipt");
    } finally {
      internal.runPersistence.durableWrites.clear();
    }
  });

  it("probes the bound session's file when a rebind lands between a failed receipt append and its retry", async () => {
    const fixture = await coldFixture("canonical-receipt-rebind-retry");
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const internal = slot as unknown as {
      sessionManager: SessionManager;
      persistCanonicalCustomEntry: (customType: string, data: unknown, identity: string) => Promise<void>;
    };
    const bound = internal.sessionManager;
    const replacementDirectory = join(fixture.root, "rebind-replacement");
    await mkdir(replacementDirectory, { recursive: true });
    const replacement = SessionManager.create(fixture.cwd, replacementDirectory);
    replacement.appendMessage({ role: "user", content: "replacement prompt", timestamp: Date.now() });
    replacement.appendMessage(fauxAssistantMessage("replacement answer"));
    const receipt = makeInvocationReceipt({
      version: 1, receiptId: "rebind-receipt", receiptKind: "start",
      invocationId: "rebind-invocation", operationId: "rebind-operation", sessionId: slot.id,
      source: "plain", lifecycle: "staged", origin: { kind: "user", confidence: "boundary" },
      sequence: 1, createdAt: "2026-01-01T00:00:00.000Z",
    });
    vi.spyOn(bound, "appendCustomEntry").mockImplementationOnce(() => {
      internal.sessionManager = replacement;
      throw new Error("append refused before any byte was written");
    });
    try {
      await internal.persistCanonicalCustomEntry(INVOCATION_RECEIPT_TYPE, receipt, "rebind-receipt");
    } finally {
      internal.sessionManager = bound;
    }
    expect(await readFile(bound.getSessionFile()!, "utf8")).toContain("rebind-receipt");
    expect(await readFile(replacement.getSessionFile()!, "utf8")).not.toContain("rebind-receipt");
  });

  it("retains the exact extension receipt owner when Pi stages its terminal receipt but disk append fails", async () => {
    const workRegistry = new GatewayWorkRegistry();
    const fixture = await coldFixture("extension-staged-receipt", { workRegistry });
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const internal = slot.ownedTurns;
    const activity: ExtensionRunActivity = {
      activityId: "staged-extension", toolCallId: "tool-staged-extension",
      source: { source: "pi-subagents" }, title: "Fixture", status: "completed", children: [],
      startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z",
      lifecycle: { version: 1, state: "completed", attention: "none", sequence: 1, observedAt: "2026-01-01T00:00:01.000Z" },
    };
    const owner = internal.claimExtensionReceiptOwnership(activity.activityId);
    const file = slot.runtime.session.sessionManager.getSessionFile()!;
    const aside = `${file}.aside`;
    await rename(file, aside);
    await mkdir(file);
    try {
      internal.extensionActivities.set(activity.toolCallId, activity);
      updateExtensionActivity(internal, activity.toolCallId, "fixture", { source: "project" }, "completed", activity.startedAt, activity.updatedAt, undefined);
      await waitFor(() => slot.isDrainBusy, "the staged extension receipt to hold the slot");
      expect(workRegistry.facts().some(fact => fact.token === owner!.token)).toBe(true);
      expect(slot.isEvictionProtected).toBe(true);
      expect(slot.isDrainBusy).toBe(true);
      await expect(slot.disposeIf(() => true)).rejects.toMatchObject({ details: { outcomeUnknown: true } });
      expect(await readFile(aside, "utf8")).not.toContain("staged-extension");
    } finally {
      await rm(file, { recursive: true, force: true });
      await rename(aside, file);
      slot.runPersistence.durableWrites.clear();
      internal.releaseExtensionReceiptOwnership(activity.activityId, owner);
    }
  });

  it.each(["rejecting", "stalled"])("bounds the %s persistence waiter without releasing its unresolved owner", async (failure) => {
    const fixture = await coldFixture(`ownership-write-${failure}`);
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const internal = slot as unknown as {
      runPersistence: RunPersistence;
    };
    let finish!: () => void;
    const stalled = new Promise<void>(resolve => { finish = resolve; });
    let attempts = 0;
    vi.useFakeTimers();
    const clock = vi.spyOn(nodePerformance, "now").mockImplementation(() => Date.now());
    try {
      const operation = async () => {
        attempts += 1;
        if (failure === "stalled") return stalled;
        throw new Error("synthetic storage failure");
      };
      const pending = internal.runPersistence.retryDurableWrite("test:storage-fault", operation);
      const rejected = expect(pending).rejects.toMatchObject({ details: { outcomeUnknown: true } });
      await vi.advanceTimersByTimeAsync(20_000);
      await rejected;
      if (failure === "stalled") expect(attempts).toBe(1);
      else expect(attempts).toBeGreaterThan(1);
      expect(slot.isEvictionProtected).toBe(true);
      expect(slot.isDrainBusy).toBe(true);
      await expect(slot.prompt("must remain fenced")).rejects.toMatchObject({ details: { outcomeUnknown: true } });
      await expect(slot.dispose()).rejects.toMatchObject({ details: { outcomeUnknown: true } });
      finish();
      await stalled;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(slot.isDrainBusy).toBe(true);
      await expect(internal.runPersistence.retryDurableWrite("test:storage-fault", operation)).rejects.toMatchObject({ details: { outcomeUnknown: true } });
    } finally {
      finish();
      clock.mockRestore();
      vi.useRealTimers();
      internal.runPersistence.durableWrites.clear();
    }
  });

  it("lists the oldest admitted blocker within the 64-blocker cap ahead of blockers with no admission time (#2682)", async () => {
    const workRegistry = new GatewayWorkRegistry();
    const fixture = await coldFixture("drain-cap-oldest", { workRegistry });
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const admitted = workRegistry.begin({ kind: "rpc-mutation", method: "session.prompt", hostEpoch: workRegistry.runtimeEpoch });
    try {
      vi.spyOn(slot, "administrativeDrainBlockers").mockReturnValue(Array.from({ length: 70 }, (_, index) => ({
        category: "extension-command-prompt-ui" as const, key: `unadmitted-${index}`, state: "active" as const,
      })));
      const snapshot = fixture.registry.administrativeDrainSnapshot();
      expect(snapshot).toMatchObject({ blockerCount: 71, omittedCount: 7 });
      const oldest = snapshot.blockers.find((entry) => entry.category === "rpc-mutation");
      expect(oldest).toMatchObject({ method: "session.prompt", admittedAt: expect.any(String) });
      const limit = 180_000;
      expect(new RestartDrainProgress().evaluate(snapshot, Date.parse(oldest!.progressAt!) + limit, limit))
        .toMatchObject({ outcome: "stalled", blocker: { id: oldest!.id }, ageMs: limit });
    } finally {
      admitted.settle();
    }
  });

  it("judges a listed blocker by its session's progress even when the progressing blocker is past the 64 cap (#2682)", async () => {
    const fixture = await coldFixture("drain-cap-session-progress");
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const base = Date.now() - 3_600_000;
    const at = (offset: number) => new Date(base + offset).toISOString();
    vi.spyOn(slot, "administrativeDrainBlockers").mockReturnValue(Array.from({ length: 70 }, (_, index) => ({
      category: "extension-command-prompt-ui" as const, key: `run-${index}`, state: "active" as const,
      admittedAt: at(index), progressAt: at(index === 69 ? 600_000 : index),
    })));
    const snapshot = fixture.registry.administrativeDrainSnapshot();
    expect(snapshot).toMatchObject({ blockerCount: 70, omittedCount: 6 });
    const limit = 180_000;
    expect(new RestartDrainProgress().evaluate(snapshot, base + 200_000, limit)).toEqual({ outcome: "waiting" });
    expect(new RestartDrainProgress().evaluate(snapshot, base + 600_000 + limit, limit))
      .toMatchObject({ outcome: "stalled", ageMs: limit });
  });

  it("does not treat terminal attention presentation as drain work", async () => {
    const fixture = await coldFixture("terminal-attention-presentation");
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const observedAt = new Date().toISOString();
    const internal = slot.ownedTurns;
    internal.extensionActivities.set("terminal-tool", {
      activityId: "terminal-activity", runId: "terminal-run", toolCallId: "terminal-tool",
      source: { source: "pi-subagents" }, title: "Pi Subagents", status: "failed",
      startedAt: observedAt, updatedAt: observedAt, children: [],
      lifecycle: {
        version: 1, state: "failed", attention: "needsAttention", sequence: 1,
        observedAt, terminalAt: observedAt,
      },
    });

    expect(slot.administrativeDrainBlockers()).toEqual([]);
    expect(slot.isDrainBusy).toBe(false);
  });


  it("disposes a runtime whose ownership write completed while the event loop was stalled past its deadline", async () => {
    const fixture = await coldFixture("ownership-write-stall");
    try {
      const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
      const write = slot.enqueueMarkerOwnership("stalled-ownership-operation");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 21_000);
      await expect(write).resolves.toBeUndefined();
      expect(slot.runPersistence.hasBlockedOwnershipWrite).toBe(false);
      await slot.clearMarkerOwnership("stalled-ownership-operation");
    } finally {
      await fixture.registry.dispose();
      registries.splice(registries.indexOf(fixture.registry), 1);
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 60_000);
});
