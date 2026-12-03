import type { RunPersistence } from "../../kernel/run/run-persistence.js";
import * as fsPromises from "node:fs/promises";
import { appendFile, mkdir, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RequestSpan, runInRequestSpan } from "../../util/request-span.js";
import { CATALOG_EVENT_DEBOUNCE_MS, type SessionCatalogOptions, type SessionCatalogWatchRequest } from "../../sessions/session-catalog.js";
import {
  HEAP_REFUSAL_RETRY_AFTER_MS,
  RuntimeRegistry,
  type CapacityShedRecord,
  type RuntimeLifecycleRecord,
} from "../../kernel/session/runtime-registry.js";
import { RuntimeSlot } from "../../kernel/run/runtime-slot.js";
import { AutomationAdmissionError, AutomationScheduler, type AutomationExecutionResult, type AutomationExecutor } from "../../automations/automation-scheduler.js";
import { AutomationStore } from "../../automations/automation-store.js";
import { GatewayAutomationExecutor } from "../../automations/automation-executor.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { catalogOwner, createColdRegistryFixture, settleCatalog, temporaryRoot } from "../../../test-support/runtime-registry-fixture.js";
function subscribeAudience(registry: RuntimeRegistry, sessionId: string): void {
  registry.subscribe("test-audience", sessionId);
}

function coldLoadQueue(registry: object): number {
  return (registry as unknown as { coldLoadGate: { waiters: unknown[] } }).coldLoadGate.waiters.length;
}

describe("RuntimeRegistry with the pinned agent runtime", { concurrent: false }, () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const registries: RuntimeRegistry[] = [];
  const syntheticTranscriptSizes = new Map<string, number>();

  const coldFixture = createColdRegistryFixture.bind(undefined, registries);

  afterEach(async () => {
    try {
      const transcripts = [...syntheticTranscriptSizes];
      await Promise.all(transcripts.map(([path, size]) => truncate(path, size)));
      for (const [path, size] of transcripts) {
        expect((await fsPromises.stat(path)).size).toBe(size);
      }
      syntheticTranscriptSizes.clear();
    } finally {
      await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
      vi.restoreAllMocks();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });
  it("rejects imports when live runtime capacity is full", async () => {
    const { root, cwd, registry } = await coldFixture("import-capacity", { maximumLiveRuntimes: 1 });
    await registry.create(cwd);

    await expect(registry.importFromJsonl(join(root, "import.jsonl"), cwd)).rejects.toMatchObject({
      code: "busy",
      retryable: true,
    });
  });

  it("admits direct Bash after proving idle without tripping on its own work token", async () => {
    const { manager, registry } = await coldFixture("bash-work-registry");
    const slot = await registry.acquire(manager.getSessionId());
    const internal = slot as unknown as {
      runtime: { session: { executeBash: (...arguments_: unknown[]) => Promise<unknown> } };
      activityHeartbeat?: NodeJS.Timeout;
    };
    const session = internal.runtime.session;
    let releaseBash!: () => void;
    const bashBarrier = new Promise<void>((resolve) => { releaseBash = resolve; });
    const execute = vi.spyOn(session, "executeBash").mockImplementation(async () => {
      await bashBarrier;
      return { output: "ok" };
    });
    const markerStore = (slot as unknown as {
      dependencies: { markers: { clear: (sessionId: string, operationId?: string) => Promise<void> } };
    }).dependencies.markers;
    const clearMarker = vi.spyOn(markerStore, "clear").mockRejectedValueOnce(new Error("transient clear failure"));

    const bash = slot.executeBash("printf ok", true);
    await waitFor(() => execute.mock.calls.length === 1, "the tool execution");
    expect(internal.activityHeartbeat).toBeDefined();
    expect(slot.snapshot().processActivities ?? []).toEqual([]);
    const markerPath = join((registry as unknown as { options: { tronHome: string } }).options.tronHome,
      "state", "runtime-markers", `${slot.id}.json`);
    expect(JSON.parse(await readFile(markerPath, "utf8")).operations).toHaveLength(1);
    let drained = false;
    const drain = registry.waitUntilIdle().then(() => { drained = true; });
    await waitFor(() => registry.administrativeDrainSnapshot().phase === "waiting", "the drain waits on the running Bash");
    expect(drained).toBe(false);
    releaseBash();
    await expect(bash).resolves.toEqual({ output: "ok" });
    await drain;
    expect(clearMarker.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(registry.administrativeWorkRegistry.size).toBe(0);
    expect(internal.activityHeartbeat).toBeUndefined();
    expect(slot.snapshot()).toMatchObject({ phase: "idle" });
    expect(slot.snapshot().processActivities ?? []).toEqual([]);
  });

  it("filters Gateway-private environment from a real session Bash command", async () => {
    const { manager, registry } = await coldFixture("bash-command-environment");
    const slot = await registry.acquire(manager.getSessionId());
    const names = ["PI_SUBAGENTS_TEMP_ROOT", "PI_CODING_AGENT_DIR", "PI_SESSION_FILE", "PI_SUBAGENT_PARENT_SESSION", "TRON_GATEWAY_SUPERVISED", "TRON_GATEWAY_PAYLOAD_ROOT"] as const;
    const previous = new Map(names.map(name => [name, process.env[name]]));
    process.env.PI_SUBAGENTS_TEMP_ROOT = join(homedir(), ".tron", "state", "subagents");
    process.env.PI_CODING_AGENT_DIR = join(homedir(), ".tron", "agent");
    process.env.PI_SESSION_FILE = join(homedir(), ".tron", "sessions", "private.jsonl");
    process.env.PI_SUBAGENT_PARENT_SESSION = "supervision-parent";
    process.env.TRON_GATEWAY_SUPERVISED = "1";
    process.env.TRON_GATEWAY_PAYLOAD_ROOT = join(homedir(), ".tron", "payload");
    try {
      await slot.executeBash("env | sort", true);
      const bash = slot.snapshot().transcript.find((item) => item.kind === "bash");
      expect(bash).toMatchObject({ kind: "bash" });
      if (!bash || bash.kind !== "bash") throw new Error("expected canonical Bash projection");
      expect(bash.output).toContain(`PI_SESSION_ID=${manager.getSessionId()}`);
      for (const name of names) expect(bash.output).not.toContain(`${name}=`);
      const nonPath = bash.output.split("\n").filter((line) => !line.startsWith("PATH=")).join("\n");
      expect(nonPath).not.toContain(`${homedir()}/.tron/`);
      expect(nonPath).not.toContain(`${homedir()}/.tron-dev/`);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("retains exact direct Bash timing for canonical projection", async () => {
    const { manager, registry } = await coldFixture("bash-canonical-timing");
    const slot = await registry.acquire(manager.getSessionId());

    await slot.executeBash("printf ok", true);

    const bash = slot.snapshot().transcript.find((item) => item.kind === "bash");
    expect(bash).toMatchObject({
      kind: "bash",
      command: "printf ok",
      output: "ok",
      startedAt: expect.any(String),
      completedAt: expect.any(String),
      durationMs: expect.any(Number),
    });
    if (!bash || bash.kind !== "bash") throw new Error("expected canonical Bash projection");
    expect(bash.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("does not commit idle eviction while canonical receipt persistence is unsettled", async () => {
    const { manager, registry } = await coldFixture("idle-eviction-receipt-barrier");
    const sessionId = manager.getSessionId();
    const slot = await registry.acquire(sessionId);
    vi.spyOn(slot, "touchedAt", "get").mockReturnValue(0);

    let settleReceipt!: () => void;
    const receipt = new Promise<void>((resolve) => { settleReceipt = resolve; });
    const internals = slot as unknown as { runPersistence: RunPersistence };
    internals.runPersistence.pendingReceiptWrites.add(receipt);

    const eviction = (registry as unknown as { evictIdle: () => Promise<void> }).evictIdle();
    const outcome = await Promise.race([
      eviction.then(() => "settled" as const),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    settleReceipt();
    internals.runPersistence.pendingReceiptWrites.delete(receipt);
    await eviction;

    expect(outcome).toBe("settled");
    expect(await registry.acquire(sessionId)).toBe(slot);
    expect(slot.isDisposed).toBe(false);
  });

  it("force-invalidates an extension runtime whose idle-eviction shutdown never settles", async () => {
    const timedOut = vi.fn(() => { throw new Error("instrumentation failed"); });
    const { manager, registry } = await coldFixture("idle-eviction-shutdown-timeout", { runtimeDisposeTimeout: timedOut });
    const sessionId = manager.getSessionId();
    const slot = await registry.acquire(sessionId);
    vi.spyOn(slot, "touchedAt", "get").mockReturnValue(0);

    const internals = slot as unknown as {
      runtime: { dispose: () => Promise<void>; session: { dispose: () => void } };
    };
    let settleDisposal!: () => void;
    const gracefulDispose = vi.spyOn(internals.runtime, "dispose")
      .mockImplementation(() => new Promise<void>((resolve) => { settleDisposal = resolve; }));
    const forceDispose = vi.spyOn(internals.runtime.session, "dispose");

    const eviction = (registry as unknown as { evictIdle: () => Promise<void> }).evictIdle();
    await waitFor(() => gracefulDispose.mock.calls.length === 1, "the graceful disposal");
    let disposedWhenAcquired: boolean | undefined;
    const acquisition = registry.acquire(sessionId).finally(() => { disposedWhenAcquired = slot.isDisposed; });

    await eviction;
    const reopened = await acquisition;
    expect(disposedWhenAcquired, "the acquisition settles only after the forced eviction disposed the old slot").toBe(true);
    expect(timedOut).toHaveBeenCalledWith(5_000);
    expect(forceDispose).toHaveBeenCalledOnce();
    expect(slot.isDisposed).toBe(true);
    expect(reopened).not.toBe(slot);
    expect(reopened.id).toBe(sessionId);
    settleDisposal();
  });

  it("cancels an idle eviction when a selected slot is acquired or subscribed before disposal", async () => {
    const { manager, registry } = await coldFixture("idle-eviction-acquire-subscribe");
    const sessionId = manager.getSessionId();
    const slot = await registry.acquire(sessionId);
    vi.spyOn(slot, "touchedAt", "get").mockReturnValue(0);

    let releaseLane!: () => void;
    let laneEntered!: () => void;
    const laneHeld = new Promise<void>((resolve) => { releaseLane = resolve; });
    const laneEnteredPromise = new Promise<void>((resolve) => { laneEntered = resolve; });
    const lane = (slot as unknown as { lane: { run: (operation: () => Promise<void>) => Promise<void> } }).lane;
    const blockedLane = lane.run(async () => {
      laneEntered();
      await laneHeld;
    });
    await laneEnteredPromise;

    const eviction = (registry as unknown as { evictIdle: () => Promise<void> }).evictIdle();
    await waitFor(() => (registry as unknown as { idleEvictions: Map<string, { slot: unknown }> }).idleEvictions.get(sessionId)?.slot === slot, "the idle eviction of the exact slot");

    const [acquired] = await Promise.all([
      registry.acquire(sessionId),
      Promise.resolve().then(() => registry.subscribe("race-client", sessionId)),
    ]);
    releaseLane();
    await Promise.all([blockedLane, eviction]);

    expect(acquired).toBe(slot);
    expect(await registry.acquire(sessionId)).toBe(slot);
    expect(registry.isSubscribed("race-client", sessionId)).toBe(true);
  });

  function resourceRecorder() {
    return {
      recordTopicFrame: vi.fn(),
      recordCatalogWalk: vi.fn(),
      recordOutboundBytes: vi.fn(),
      recordRuntimeLoaded: vi.fn(),
      recordRuntimeEvicted: vi.fn(),
    };
  }

  it("answers the resource sample with live runtimes, their audience and their transitions", async () => {
    const recorded = resourceRecorder();
    const fixture = await coldFixture("resource-inventory", { resources: recorded });
    const slot = await fixture.registry.acquire(fixture.manager.getSessionId());
    expect(recorded.recordRuntimeLoaded).toHaveBeenCalledTimes(1);
    expect(recorded.recordRuntimeEvicted).not.toHaveBeenCalled();

    const snapshot = vi.spyOn(slot, "snapshot");
    fixture.registry.subscribe("phone", slot.id);
    const withSubscriber = fixture.events.length;
    slot.publishSnapshot();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(fixture.events.slice(withSubscriber).some(({ topic }) => topic === "session.snapshot")).toBe(true);

    const inventory = await fixture.registry.resourceInventory();
    expect(inventory).toHaveLength(1);
    expect(inventory[0]).toMatchObject({ sessionId: slot.id, subscribers: 1 });
    expect((inventory[0] as { bytes: number }).bytes).toBeGreaterThan(0);

    fixture.registry.unsubscribe("phone", slot.id);
    const published = fixture.events.length;
    const summaries = fixture.summaries.length;
    await slot.rename("SYNTHETIC_RENAME_WITHOUT_AN_AUDIENCE");
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(fixture.events.slice(published).some(({ topic }) => topic === "session.snapshot")).toBe(false);
    expect(fixture.summaries.length).toBeGreaterThan(summaries);
    expect(fixture.summaries.at(-1)).toMatchObject({ sessionId: slot.id, name: "SYNTHETIC_RENAME_WITHOUT_AN_AUDIENCE" });

    await slot.dispose();
    expect(recorded.recordRuntimeEvicted).toHaveBeenCalledTimes(1);
  });

  function runtimeLifecycleRecords() {
    const records: RuntimeLifecycleRecord[] = [];
    return { records, record: (record: RuntimeLifecycleRecord) => records.push(record) };
  }

  const mebibyte = 1_024 * 1_024;

  async function resizeSyntheticTranscript(path: string, bytes: number): Promise<void> {
    if (!syntheticTranscriptSizes.has(path)) {
      syntheticTranscriptSizes.set(path, (await fsPromises.stat(path)).size);
    }
    await truncate(path, bytes);
  }

  async function growTranscript(path: string, bytes: number): Promise<void> {
    await resizeSyntheticTranscript(path, bytes - 1);
    await appendFile(path, "\n");
  }

  it("admits a cold load beside an idle transcript past 1.5 GiB while the measured heap is small", async () => {
    const lifecycle = runtimeLifecycleRecords();
    const fixture = await coldFixture("measured-heap-admission", {
      heapSample: () => ({ usedBytes: 100 * mebibyte, limitBytes: 1_000 * mebibyte }),
      runtimeLifecycleRecord: lifecycle.record,
    });
    const large = SessionManager.create(fixture.cwd, dirname(fixture.sessionFile));
    large.appendMessage(fauxAssistantMessage("large idle transcript"));
    await settleCatalog(fixture.registry);
    await fixture.registry.catalog("all");
    const largeSlot = await fixture.registry.acquire(large.getSessionId());
    await growTranscript(largeSlot.sessionFile!, 1_600 * mebibyte);

    const opened = await fixture.registry.acquire(fixture.manager.getSessionId());
    expect(opened.id).toBe(fixture.manager.getSessionId());
    expect(largeSlot.isDisposed).toBe(false);
    expect(lifecycle.records.filter((record) => record.event === "runtime.evicted")).toEqual([]);
  });

  it("records runtime.loaded and runtime.evicted with the reason and transcript bytes", async () => {
    const lifecycle = runtimeLifecycleRecords();
    let heapUsedBytes = 100 * mebibyte;
    const fixture = await coldFixture("runtime-lifecycle-records", {
      heapSample: () => ({ usedBytes: heapUsedBytes, limitBytes: 1_000 * mebibyte }),
      runtimeLifecycleRecord: lifecycle.record,
    });
    const idle = SessionManager.create(fixture.cwd, dirname(fixture.sessionFile));
    idle.appendMessage(fauxAssistantMessage("idle transcript"));
    await settleCatalog(fixture.registry);
    await fixture.registry.catalog("all");
    const idleSlot = await fixture.registry.acquire(idle.getSessionId());
    await growTranscript(idleSlot.sessionFile!, 800 * mebibyte);

    const loaded = lifecycle.records.find((record) => record.event === "runtime.loaded");
    expect(loaded).toMatchObject({ sessionId: idleSlot.id, reason: "open" });
    expect(loaded!.transcriptBytes).toBeGreaterThan(0);

    heapUsedBytes = 900 * mebibyte;
    await fixture.registry.acquire(fixture.manager.getSessionId());
    const evicted = lifecycle.records.find((record) => record.event === "runtime.evicted");
    expect(evicted).toMatchObject({ sessionId: idleSlot.id, reason: "heap" });
    expect(evicted!.transcriptBytes).toBe(800 * mebibyte);
  });

  it("records a slot disposed outside the registry as disposed, not closed", async () => {
    const lifecycle = runtimeLifecycleRecords();
    const fixture = await coldFixture("runtime-eviction-disposed", { runtimeLifecycleRecord: lifecycle.record });
    const sessionId = fixture.manager.getSessionId();
    const disposed = await fixture.registry.acquire(sessionId);
    await disposed.dispose();

    const reacquired = await fixture.registry.acquire(sessionId);
    expect(reacquired.isDisposed).toBe(false);
    expect(lifecycle.records.find((record) => record.event === "runtime.evicted")).toMatchObject({
      sessionId,
      reason: "disposed",
    });
  });

  it("keeps a transported subscription across a closed slot and snapshots the re-acquired session", async () => {
    const fixture = await coldFixture("closed-slot-subscription");
    const sessionId = fixture.manager.getSessionId();
    const slot = await fixture.registry.acquire(sessionId);
    fixture.registry.subscribe("phone", sessionId);

    (slot as unknown as { requestExtensionShutdown: () => void }).requestExtensionShutdown();
    await waitFor(() => fixture.events.some(({ topic }) => topic === "session.closed"), "the session closed event");
    await waitFor(() => slot.isDisposed, "the slot disposal");
    expect(fixture.registry.isSubscribed("phone", sessionId)).toBe(true);

    const reacquired = await fixture.registry.acquire(sessionId);
    const published = fixture.events.length;
    reacquired.publishSnapshot();
    expect(fixture.events.slice(published).some(({ topic }) => topic === "session.snapshot")).toBe(true);
  });

  it("does not count an eviction for a start that was never published", async () => {
    const recorded = resourceRecorder();
    const fixture = await coldFixture("unpublished-start", { resources: recorded });
    const internals = fixture.registry as unknown as {
      dependencies: () => Parameters<typeof RuntimeSlot.create>[1];
      hooks: () => Parameters<typeof RuntimeSlot.create>[2];
    };
    const slot = await RuntimeSlot.create(fixture.manager, internals.dependencies(), internals.hooks(), false);
    expect(recorded.recordRuntimeLoaded).not.toHaveBeenCalled();

    await slot.dispose();
    expect(recorded.recordRuntimeEvicted).not.toHaveBeenCalled();
  });

  it("counts no request-path walk while the reader joins the owner's cut", async () => {
    const recorded = resourceRecorder();
    const fixture = await coldFixture("request-path-walk", { resources: recorded });
    await settleCatalog(fixture.registry);
    const backgroundWalks = recorded.recordCatalogWalk.mock.calls.length;

    await runInRequestSpan(new RequestSpan(), () => fixture.registry.delete(fixture.manager.getSessionId()));

    const requestWalks = recorded.recordCatalogWalk.mock.calls.slice(backgroundWalks);
    expect(requestWalks).toEqual([]);
    expect(recorded.recordCatalogWalk.mock.calls.every((call) => call[2] === false)).toBe(true);

    const evidenceSeam = fixture.registry as unknown as { catalogStructureEvidence: () => Promise<unknown> };
    await evidenceSeam.catalogStructureEvidence();
    expect(recorded.recordCatalogWalk).toHaveBeenLastCalledWith(expect.any(Number), expect.any(Number), false);
  });

  it("publishes an external append to a catalog row without a walk", async () => {
    const recorded = resourceRecorder();
    let watchRequest: SessionCatalogWatchRequest | undefined;
    const fixture = await coldFixture("external-append", {
      resources: recorded,
      beforeInitialize: async (_sessionFile, registry) => {
        (catalogOwner(registry) as unknown as { watchCatalog: SessionCatalogOptions["watchCatalog"] }).watchCatalog = (request) => {
          watchRequest = request;
          return { close: () => {} };
        };
      },
    });
    onTestFinished(() => rm(fixture.root, { recursive: true, force: true }));
    const catalog = catalogOwner(fixture.registry);
    await catalog.settled();

    const child = join(await realpath(join(fixture.agentDir, "sessions")),
      "workspace", "parent", "producer", "run-1", "session.jsonl");
    await mkdir(dirname(child), { recursive: true });
    await writeFile(child, `${JSON.stringify({
      type: "session", version: 3, id: "id-child", timestamp: "2026-09-27T00:00:00.000Z", cwd: fixture.cwd,
    })}\n`);
    expect(watchRequest?.root).toBe(await realpath(join(fixture.agentDir, "sessions")));
    const deliverHint = async (): Promise<void> => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        watchRequest!.onEvent(relative(watchRequest!.root, child));
        await vi.advanceTimersByTimeAsync(CATALOG_EVENT_DEBOUNCE_MS);
        await catalog.awaitQueuedChanges();
      } finally {
        vi.useRealTimers();
      }
    };
    await deliverHint();
    expect(catalog.row(child)?.id).toBe("id-child");
    expect(catalog.row(child)?.delegated).toBe(true);

    const walksBeforeAppend = recorded.recordCatalogWalk.mock.calls.length;
    await appendFile(child, `${JSON.stringify({
      type: "message", id: "m1", timestamp: Date.parse("2026-09-27T00:00:01.000Z"), message: { role: "user", content: "external" },
    })}\n`);
    await deliverHint();

    expect(catalog.row(child)?.messageCount).toBe(1);
    expect(catalog.row(child)?.size).toBe((await fsPromises.stat(child)).size);
    expect(recorded.recordCatalogWalk.mock.calls.length).toBe(walksBeforeAppend);
  });

  it("queues cold runtime loads and drops a queued one whose client disconnects", async () => {
    const fixture = await coldFixture("cold-load-queue");
    const directory = dirname(fixture.sessionFile);
    const queued = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000002" });
    queued.appendMessage(fauxAssistantMessage("queued cold load"));
    const abandonedSession = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000003" });
    abandonedSession.appendMessage(fauxAssistantMessage("abandoned cold load"));
    await settleCatalog(fixture.registry);
    const loads: string[] = [];
    const releaseLoads: Array<() => void> = [];
    const realCreate = RuntimeSlot.create.bind(RuntimeSlot);
    vi.spyOn(RuntimeSlot, "create").mockImplementation(async (...args) => {
      loads.push(args[0].getSessionId());
      await new Promise<void>((resolve) => { releaseLoads.push(resolve); });
      return await realCreate(...args);
    });

    const first = fixture.registry.acquire(fixture.manager.getSessionId());
    const second = fixture.registry.acquire(queued.getSessionId());
    await waitFor(() => loads.length === 2, "the second catalog load");
    const controller = new AbortController();
    const abandoned = fixture.registry.acquire(abandonedSession.getSessionId(), controller.signal);
    await waitFor(() => coldLoadQueue(fixture.registry) === 1, "the third load queued behind the two running");
    expect(loads).toHaveLength(2);
    controller.abort(new Error("the client left"));
    await expect(abandoned).rejects.toThrow("the client left");
    expect(coldLoadQueue(fixture.registry), "the departed load leaves the queue").toBe(0);
    for (const release of releaseLoads.splice(0)) release();
    await Promise.all([first, second]);
    expect([...loads].sort()).toEqual([fixture.manager.getSessionId(), queued.getSessionId()].sort());
  });

  it("keeps a queued cold load for the waiters that are still there when one leaves", async () => {
    const fixture = await coldFixture("cold-load-shared");
    const directory = dirname(fixture.sessionFile);
    const shared = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000004" });
    shared.appendMessage(fauxAssistantMessage("shared cold load"));
    const filler = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000005" });
    filler.appendMessage(fauxAssistantMessage("filler cold load"));
    const other = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000006" });
    other.appendMessage(fauxAssistantMessage("other cold load"));
    await settleCatalog(fixture.registry);
    const loads: string[] = [];
    const releaseLoads: Array<() => void> = [];
    const realCreate = RuntimeSlot.create.bind(RuntimeSlot);
    vi.spyOn(RuntimeSlot, "create").mockImplementation(async (...args) => {
      loads.push(args[0].getSessionId());
      await new Promise<void>((resolve) => { releaseLoads.push(resolve); });
      return await realCreate(...args);
    });
    const held = [fixture.registry.acquire(fixture.manager.getSessionId()), fixture.registry.acquire(filler.getSessionId())];
    await waitFor(() => loads.length === 2, "the second catalog load");
    const firstLeaving = new AbortController();
    const secondLeaving = new AbortController();
    const firstWaiter = fixture.registry.acquire(shared.getSessionId(), firstLeaving.signal);
    const secondWaiter = fixture.registry.acquire(shared.getSessionId(), secondLeaving.signal);
    await waitFor(() => coldLoadQueue(fixture.registry) === 1, "the shared load queued once for both waiters");
    expect(loads).toHaveLength(2);

    firstLeaving.abort(new Error("the first connection left"));
    expect(coldLoadQueue(fixture.registry), "the shared load stays queued for the remaining waiter").toBe(1);
    expect(loads).toHaveLength(2);

    secondLeaving.abort(new Error("the second connection left"));
    await expect(secondWaiter).rejects.toThrow("the second connection left");
    await expect(firstWaiter).rejects.toThrow("the second connection left");
    expect(coldLoadQueue(fixture.registry), "the abandoned shared load leaves the queue").toBe(0);

    const thirdLeaving = new AbortController();
    const thirdWaiter = fixture.registry.acquire(shared.getSessionId(), thirdLeaving.signal);
    await waitFor(() => coldLoadQueue(fixture.registry) === 1, "the retried shared load queued");
    expect(loads).toHaveLength(2);
    releaseLoads.shift()!();
    await waitFor(() => loads.length === 3, "the third catalog load");
    expect(loads[2]).toBe(shared.getSessionId());
    const otherWaiter = fixture.registry.acquire(other.getSessionId());
    await waitFor(() => coldLoadQueue(fixture.registry) === 1, "the other load queued behind the shared one");
    expect(loads).toHaveLength(3);

    await waitFor(() => {
      for (const release of releaseLoads.splice(0)) release();
      return loads.length === 4;
    }, "the other load starts once a running load finishes");
    for (const release of releaseLoads.splice(0)) release();
    await Promise.all([...held, thirdWaiter, otherWaiter]);
    expect([...loads].sort()).toEqual([
      fixture.manager.getSessionId(),
      filler.getSessionId(),
      shared.getSessionId(),
      other.getSessionId(),
    ].sort());
  });

  it("reclaims the largest idle runtime under heap pressure and refuses a cold load when only a protected one is left", async () => {
    const mebibyte = 1_024 * 1_024;
    const records: RuntimeLifecycleRecord[] = [];
    const sheds: CapacityShedRecord[] = [];
    let heapUsedBytes = 100 * mebibyte;
    const fixture = await coldFixture("heap-pressure", {
      heapSample: () => ({ usedBytes: heapUsedBytes, limitBytes: 1_000 * mebibyte }),
      runtimeLifecycleRecord: (record) => records.push(record),
      capacityShedRecord: (record) => sheds.push(record),
    });
    const directory = dirname(fixture.sessionFile);
    const large = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000010" });
    large.appendMessage(fauxAssistantMessage("large idle runtime"));
    const survivor = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000013" });
    survivor.appendMessage(fauxAssistantMessage("idle runtime the pass must leave alone"));
    const target = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000011" });
    target.appendMessage(fauxAssistantMessage("refused cold load"));
    await settleCatalog(fixture.registry);
    const protectedSlot = await fixture.registry.acquire(fixture.manager.getSessionId());
    const largeSlot = await fixture.registry.acquire(large.getSessionId());
    const survivorSlot = await fixture.registry.acquire(survivor.getSessionId());
    subscribeAudience(fixture.registry, fixture.manager.getSessionId());
    await growTranscript(protectedSlot.sessionFile!, 4 * mebibyte);
    await growTranscript(largeSlot.sessionFile!, 250 * mebibyte);
    await growTranscript(survivorSlot.sessionFile!, 10 * mebibyte);

    heapUsedBytes = 900 * mebibyte;
    const admitted = await fixture.registry.acquire(target.getSessionId());
    expect(admitted.id).toBe(target.getSessionId());
    expect(records.filter((record) => record.event === "runtime.evicted").map((record) => [record.sessionId, record.reason])).toEqual([
      [large.getSessionId(), "heap"],
    ]);
    expect(largeSlot.isDisposed).toBe(true);
    expect(survivorSlot.isDisposed).toBe(false);
    expect(protectedSlot.isDisposed).toBe(false);

    const another = SessionManager.create(fixture.cwd, directory, { id: "40000000-0000-4000-8000-000000000012" });
    another.appendMessage(fauxAssistantMessage("second refused cold load"));
    await settleCatalog(fixture.registry);
    await expect(fixture.registry.acquire(another.getSessionId())).rejects.toMatchObject({
      code: "busy",
      details: { retryAfterMs: HEAP_REFUSAL_RETRY_AFTER_MS },
    });
    expect(records.filter((record) => record.event === "runtime.evicted").map((record) => [record.sessionId, record.reason])).toEqual([
      [large.getSessionId(), "heap"],
      [survivor.getSessionId(), "heap"],
      [target.getSessionId(), "heap"],
    ]);
    expect(sheds).toEqual([{
      reason: "heap",
      admission: "open",
      heapUsedBytes: 900 * mebibyte,
      heapLimitBytes: 1_000 * mebibyte,
      retryAfterMs: HEAP_REFUSAL_RETRY_AFTER_MS,
    }]);
    expect(protectedSlot.isDisposed).toBe(false);
  });
  it("holds an automation refused for heap pressure for exactly the refusal's retryAfterMs", async () => {
    const mebibyte = 1_024 * 1_024;
    const fixture = await coldFixture("automation-heap-busy", { heapSample: () => ({ usedBytes: 900 * mebibyte, limitBytes: 1_000 * mebibyte }) });
    const store = new AutomationStore(join(fixture.root, "tron"));
    await store.initialize();
    const created = await store.create({
      name: "Heap busy", target: { kind: "existingSession", sessionId: fixture.manager.getSessionId() },
      trigger: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() }, action: { kind: "sessionPrompt", text: "heap busy" }, provenance: { kind: "local" },
    });
    vi.spyOn(Math, "random").mockReturnValue(1);
    const work = fixture.registry.administrativeWorkRegistry;
    const scheduler = new AutomationScheduler(store, new GatewayAutomationExecutor(fixture.registry, work, undefined, undefined), { hostEpoch: work.runtimeEpoch, hostMemory: async () => ({ freeBytes: 1, totalBytes: 2, pressure: "normal" as const }) });
    try {
      scheduler.start();
      const before = Date.now();
      await scheduler.runNow(created.id, created.revision);
      const run = await waitFor(() => store.get(created.id).currentRun?.state === "waiting" && store.get(created.id).currentRun, "the busy admission to wait");
      const after = Date.now();
      expect({ reason: run.reason, attempts: run.preAdmissionAttemptCount }).toEqual({ reason: "target-busy", attempts: 0 });
      const wait = Date.parse(run.retryAt!);
      expect(wait - after, "no later than the refusal's retryAfterMs").toBeLessThanOrEqual(HEAP_REFUSAL_RETRY_AFTER_MS);
      expect(wait - before, "no sooner than the refusal's retryAfterMs").toBeGreaterThanOrEqual(HEAP_REFUSAL_RETRY_AFTER_MS);
    } finally {
      await scheduler.dispose();
    }
  });
  it("settles a cancel that lands while a retryable admission refusal is being recorded (#2787)", async () => {
    const root = await temporaryRoot("tron-automation-cancel-admission-");
    const store = new AutomationStore(join(root, "tron"));
    await store.initialize();
    const created = await store.create({
      name: "Cancel during retry", target: { kind: "existingSession", sessionId: "cancel-during-retry" },
      trigger: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() }, action: { kind: "sessionPrompt", text: "retry" }, provenance: { kind: "local" },
    });
    let refused = false;
    const executor: AutomationExecutor = { start: async () => {
      refused = true;
      throw new AutomationAdmissionError("target busy", true, "target-busy", true, false, 60_000);
    } };
    const scheduler = new AutomationScheduler(store, executor, { hostEpoch: "host-cancel", hostMemory: async () => ({ freeBytes: 1, totalBytes: 2, pressure: "normal" as const }) });
    const mutate = store.mutateState.bind(store);
    let cancelled: Promise<unknown> | undefined;
    let issued = false;
    vi.spyOn(store, "mutateState").mockImplementation((id, update) => {
      const recorded = mutate(id, update);
      if (refused && !issued) {
        issued = true;
        cancelled = scheduler.cancel(id, run.runId).then(value => value, error => error);
      }
      return recorded;
    });
    let run!: Awaited<ReturnType<AutomationScheduler["runNow"]>>;
    try {
      scheduler.start();
      run = await scheduler.runNow(created.id, created.revision);
      await waitFor(() => cancelled, "the cancel to land in the admission-refusal window");
      const outcome = await cancelled as { state?: string; reason?: string };
      expect({ state: outcome.state, reason: outcome.reason }).toEqual({ state: "cancelled", reason: "user-cancelled" });
      const record = store.get(created.id);
      expect(record.currentRun).toBeUndefined();
      expect({ runId: record.lastRun?.runId, state: record.lastRun?.state }).toEqual({ runId: run.runId, state: "cancelled" });
    } finally {
      await scheduler.dispose();
    }
  });
  it("admits due automations on host memory pressure alone: five start together, and critical pressure holds them until a normal reading", async () => {
    const root = await temporaryRoot("tron-automation-host-admission-");
    const store = new AutomationStore(join(root, "tron"));
    await store.initialize();
    let pressure: "normal" | "critical" = "critical";
    const started: string[] = [];
    let finish!: () => void;
    const held = new Promise<AutomationExecutionResult>(resolve => { finish = () => resolve({ state: "succeeded" }); });
    const executor: AutomationExecutor = { start: async (_record, run) => { started.push(run.runId); return { completion: held, cancel: async () => {} }; } };
    const scheduler = new AutomationScheduler(store, executor, { hostEpoch: "host-admission", hostMemory: async () => ({ freeBytes: 1, totalBytes: 2, pressure }) });
    try {
      scheduler.start();
      const runs = [];
      for (const index of [1, 2, 3, 4, 5]) {
        const created = await store.create({
          name: `Due ${index}`, target: { kind: "existingSession", sessionId: `host-admission-${index}` },
          trigger: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() }, action: { kind: "sessionPrompt", text: `due ${index}` }, provenance: { kind: "local" },
        });
        runs.push((await scheduler.runNow(created.id, created.revision)).runId);
      }
      await scheduler.scan();
      const elapsed = store.snapshot()[0]!;
      await store.mutateState(elapsed.id, current => ({ ...current, currentRun: { ...current.currentRun!, state: "waiting", reason: "target-busy", retryAt: new Date(Date.now() - 1_000).toISOString() } }));
      await scheduler.scan();
      expect(started).toEqual([]);
      expect(store.snapshot().map(record => record.currentRun?.retryAt)).toEqual(runs.map(() => undefined));
      expect(store.snapshot().map(record => [record.currentRun?.state, record.currentRun?.reason])).toEqual(runs.map(() => ["waiting", "memory-pressure"]));
      pressure = "normal";
      scheduler.wake();
      await waitFor(() => started.length === 5, "all five due automations to start on a normal reading");
      expect(started.sort()).toEqual([...runs].sort());
    } finally {
      finish();
      await scheduler.dispose();
    }
  });
});
