import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { realpath } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { startLockGateway, type LockClient, type LockGateway } from "../../../test-support/gateway-lock-harness.js";
import { awaitsWithin, waitFor } from "../../../test-support/wait-for.js";
import { withoutTurnFrame } from "../../../test-support/turn-frame.js";
import { applyTranscriptDelta } from "../../protocol/transcript-delta.js";

const gateways: LockGateway[] = [];
afterEach(async () => { await Promise.all(gateways.splice(0).map((gateway) => gateway.dispose())); });

async function openAndSync(client: LockClient, sessionId: string, transcriptKey?: string): Promise<{ ok: boolean; result?: any }> {
  const opened = await client.request("session.open", { sessionId, ...(transcriptKey === undefined ? {} : { transcriptKey }) });
  expect(opened.ok, JSON.stringify(opened)).toBe(true);
  expect((await client.request("session.sync", { sessionId, syncToken: opened.result.syncToken })).ok).toBe(true);
  return opened;
}

function rows(snapshot: { transcript: Array<{ kind: string; role?: string; stopReason?: string; semantic?: { lifecycle?: string }; content?: Array<{ text?: string }> }> }): string[] {
  return snapshot.transcript.map((item) => [item.kind === "message" ? `${item.role}${item.stopReason ? `:${item.stopReason}` : ""}` : item.kind,
    item.semantic?.lifecycle ?? "", ...(item.content ?? []).map((part) => part.text)].join(" | "));
}

describe("gateway/transport kernel locks", () => {
  it("reconnect snapshot: a client that drops mid-run reopens to the live run, then to its settled result", async () => {
    const gateway = await startLockGateway("transport-reconnect-snapshot");
    gateways.push(gateway);
    let reach = (): void => {};
    let release = (): void => {};
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    gateway.script([
      async () => { reach(); await released; return fauxAssistantMessage("Answered after the reconnect."); },
    ]);

    const first = await gateway.connect("phone");
    const created = await first.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionId = created.result.sessionId as string;
    const before = (await openAndSync(first, sessionId)).result.session;
    const admitted = await first.request("session.prompt", { commandId: gateway.commandId(), sessionId, text: "survive my disconnect" });
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    await awaitsWithin(reached, "the held provider request");
    await first.close();

    const missed = await openAndSync(await gateway.connect("missed-updates"), sessionId, before.transcriptKey);
    const live = await openAndSync(await gateway.connect("reconnect-live"), sessionId);
    release();
    await gateway.settled(sessionId);
    const settled = await openAndSync(await gateway.connect("reconnect-settled"), sessionId);

    const steady = { cwd: await realpath(gateway.cwd), queueRevision: 0, queuedItems: [], toolExecutions: [], compactionQueued: false,
      automaticCompactionEnabled: false, availableThinkingLevels: ["off"], thinkingLevel: "off", diagnostics: [], liveActivityRevision: 0,
      compactionPolicy: { currentBudgets: { enabled: false, keepRecentTokens: 120, reserveTokens: 2048 } },
      model: { provider: "tron-lock-transport-reconnect-snapshot" },
      contextWindowPolicy: { default: 128_000, effective: 128_000, maximum: 128_000, minimum: 3192, override: 128_000, source: "session",
        model: { provider: "tron-lock-transport-reconnect-snapshot" } },
      extensionPresentation: { version: 3, pendingInteractions: [], surfaces: [],
        capabilities: ["semantic.dialogs", "tron.form.v1", "semantic.notifications", "semantic.status", "semantic.working", "semantic.hidden-thinking-label",
          "semantic.string-widgets", "semantic.title", "semantic.revisioned-editor", "semantic.tools-expanded", "surfaces.full-frame"],
        diagnostics: [
          { code: "remote-components.enabled", message: "Retained string widgets and bounded read-only component frames are presented through the general extension-content sheet; blocking custom and overlay UI remain deferred." },
          { code: "remote-components.overlay-deferred", message: "Overlay and interactive component UI remain deferred until native rendering and input leases are available." },
          { code: "theme.baseline-only", message: "Per-session process-global Pi theme synchronization is unavailable through the pinned public API." },
        ],
        semanticState: { editorRevision: 0, editorText: "", statusOwners: {}, statuses: {}, toolsExpanded: false, widgets: [],
          working: { indicator: { frames: [], kind: "default" }, visible: true } } } };
    expect(admitted.result.operationId).toEqual(expect.any(String));
    expect(missed.result.transcriptDelta, "opening the next window must not evict the offered base before lookup").toBeDefined();
    expect(applyTranscriptDelta(before, missed.result.transcriptDelta)).toEqual(live.result.session);
    expect(live.result.completionRevision).toBe(0);
    expect(live.result.session).toMatchObject({ ...steady, phase: "running", configurationBlocker: "running", acceptsQueuedPrompts: true, transcriptStart: 0, transcriptTotal: 3,
      operation: { id: admitted.result.operationId, kind: "prompt", lifecycle: "staged", invocationId: expect.any(String) },
      sessionId, activeToolSegmentId: expect.stringMatching(/^tool-segment:"/) });
    expect(live.result.session.contextWindowPolicy).not.toHaveProperty("warning");
    for (const snapshot of [live.result.session, settled.result.session]) {
      expect(snapshot.extensionPresentation.semanticState).toEqual(steady.extensionPresentation.semanticState);
    }
    expect(rows(live.result.session)).toEqual(["modelChange | ", "thinkingChange | ", "user | accepted | survive my disconnect"]);
    expect(settled.result.completionRevision).toBe(1);
    expect(settled.result.session).toMatchObject({ ...steady, sessionId, phase: "idle", configurationBlocker: null, acceptsQueuedPrompts: false, transcriptStart: 0, transcriptTotal: 4 });
    expect(settled.result.session.operation ?? null).toBeNull();
    expect(settled.result.session.activeToolSegmentId).toBeUndefined();
    expect(settled.result.session.contextWindowPolicy).not.toHaveProperty("warning");
    expect(rows(settled.result.session)).toEqual(["modelChange | ", "thinkingChange | ", "user | completed | survive my disconnect",
      "assistant:stop |  | Answered after the reconnect."]);

    const recorded = gateway.record();
    expect(recorded.providerRequests.map((request) => withoutTurnFrame(request.messages).map((message) => `${(message as { role: string }).role}:${(message as { text?: string }).text ?? ""}`)))
      .toEqual([["user:survive my disconnect"]]);
    
    expect(recorded.exchanges.map((exchange) => `${(exchange as { client: string }).client} ${(exchange as { method: string }).method}`)).toEqual([
      "phone session.create", "phone session.open", "phone session.sync", "phone session.prompt",
      "missed-updates session.open", "missed-updates session.sync",
      "reconnect-live session.open", "reconnect-live session.sync", "reconnect-settled session.open", "reconnect-settled session.sync",
    ]);
    const canonicalJsonl = await gateway.canonical(sessionId);
    
    expect(canonicalJsonl.flatMap((entry) => {
      const message = (entry as { message?: { role: string; content?: Array<{ text?: string }> } }).message;
      return message && message.role !== "system" ? [`${message.role}:${message.content?.map((part) => part.text).join("")}`] : [];
    })).toEqual(["user:survive my disconnect", "assistant:Answered after the reconnect."]);
    expect(canonicalJsonl.flatMap((entry) => {
      const record = entry as { customType?: string; data?: { receiptKind?: string; lifecycle?: string } };
      return record.customType === "tron.chat-invocation.v1" ? [`${record.data?.receiptKind}:${record.data?.lifecycle ?? ""}`] : [];
    })).toEqual(["start:staged", "transition:accepted", "binding:", "terminal:completed"]);
  });

  it("reopen delta: a device's remembered transcript key reopens with only what changed and rebuilds the full page; an unknown key, a rewritten branch or a new runtime gets the full page", async () => {
    const gateway = await startLockGateway("transport-reopen-delta", { maximumLiveRuntimes: 1 });
    gateways.push(gateway);
    gateway.script([() => fauxAssistantMessage("Answered between reopens."), () => fauxAssistantMessage("Second session answer.")]);
    const mac = await gateway.connect("mac", { local: true });
    const created = await mac.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd });
    const sessionId = created.result.sessionId as string;
    await openAndSync(mac, sessionId);
    const reopen = async (label: string, transcriptKey?: string): Promise<any> => {
      const phone = await gateway.connect(label);
      const opened = await openAndSync(phone, sessionId, transcriptKey);
      await phone.close();
      return opened.result;
    };
    const base = (await reopen("phone")).session;

    expect(base.transcriptKey, "a full page states its transcript key").toEqual(expect.any(String));
    const unchanged = await reopen("unchanged", base.transcriptKey);
    const full = await reopen("full");
    expect(unchanged.session, "an unchanged reopen carries no page").toBeUndefined();
    expect(unchanged.transcriptDelta.snapshot.transcript).toEqual([]);
    expect(unchanged.transcriptDelta.replaced).toEqual([]);
    expect(applyTranscriptDelta(base, unchanged.transcriptDelta), "the delta rebuilds exactly the full page").toEqual(full.session);

    expect((await mac.request("session.prompt", { commandId: gateway.commandId(), sessionId, text: "grow the transcript" })).ok).toBe(true);
    await gateway.settled(sessionId);
    const grown = await reopen("grown", base.transcriptKey);
    const fullAfter = await reopen("full-after");
    expect(grown.session).toBeUndefined();
    expect(rows(grown.transcriptDelta.snapshot)).toEqual(["user | completed | grow the transcript", "assistant:stop |  | Answered between reopens."]);
    expect(applyTranscriptDelta(base, grown.transcriptDelta)).toEqual(fullAfter.session);
    expect(fullAfter.session.transcriptKey).not.toBe(base.transcriptKey);

    const unknown = await reopen("unknown", "not-a-transcript-key");
    expect(unknown.transcriptDelta).toBeUndefined();
    expect(unknown.session).toEqual(fullAfter.session);

    const watcher = await gateway.connect("watcher");
    await openAndSync(watcher, sessionId, fullAfter.session.transcriptKey);
    expect((await mac.request("session.rename", { commandId: gateway.commandId(), sessionId, name: "Reopen delta" })).ok).toBe(true);
    const broadcast = await waitFor(() => watcher.events.map((event) => (event.payload as { data?: { snapshot?: { transcriptKey?: string } } }).data?.snapshot?.transcriptKey)
      .find((key) => key !== undefined), "a live delta to the mounted phone");
    await watcher.close();
    const renamed = await reopen("renamed");
    expect(broadcast, "a live delta states the key a full page of the same transcript states").toBe(renamed.session.transcriptKey);

    const navigated = await mac.request("session.navigate", { commandId: gateway.commandId(), sessionId, entryId: fullAfter.session.transcript[1].id });
    expect(navigated.ok, JSON.stringify(navigated)).toBe(true);
    const rewound = await reopen("rewound", renamed.session.transcriptKey);
    expect(rewound.transcriptDelta, "a shorter branch cannot extend the longer window").toBeUndefined();
    expect(rows(rewound.session)).toEqual(["modelChange | ", "thinkingChange | "]);

    await mac.close();
    const other = await gateway.connect("other", { local: true });
    const second = await other.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd });
    expect(second.ok, "the second session evicts the first runtime").toBe(true);
    const secondOpen = await openAndSync(other, second.result.sessionId);
    expect((await other.request("session.prompt", { commandId: gateway.commandId(), sessionId: second.result.sessionId, text: "persist the second session" })).ok).toBe(true);
    await gateway.settled(second.result.sessionId);
    expect((await other.request("session.close", { sessionId: second.result.sessionId, subscriptionToken: secondOpen.result.subscriptionToken })).ok).toBe(true);
    await other.close();
    const reloaded = await reopen("reloaded", rewound.session.transcriptKey);
    expect(reloaded.transcriptDelta, "a new runtime generation cannot extend the old window").toBeUndefined();
    expect(reloaded.session.runtimeGeneration).not.toBe(base.runtimeGeneration);
    expect(reloaded.session, "the fallback is exactly the full page").toEqual((await reopen("reloaded-full")).session);
  });
});
