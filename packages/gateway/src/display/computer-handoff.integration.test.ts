import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { CommandReceiptStore } from "../transport/command-receipts.js";
import { ConsoleGate, ConsoleUnavailableError } from "../machine/console-probe.js";
import { LockedUse } from "../machine/locked-use.js";
import type { HandoffTarget } from "../machine/chrome-handoff.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChromeHandoffTarget, encodeJpeg } from "../machine/chrome-handoff.js";
import { verifyChrome } from "../machine/app-identity.js";
import { NativeWindowHandoffTarget } from "../machine/native-handoff.js";
import { ComputerExecution } from "./computer-execution.js";
import { ComputerHandoff, handoffGuide } from "./computer-handoff.js";
import { handoffRpc } from "./computer-handoff-rpc.js";
import { waitFor } from "../../test-support/wait-for.js";

const guide = handoffGuide({ task: "Review test window", action: "Tap", target: "the blue sample", landmark: "left column", until: "the sample opens.", resume: "check the sample and finish the review." });
const offerOf = (handoff: ComputerHandoff, sessionId: string, offerId: string) => handoff.offered(sessionId, offerId)?.generation ?? "no-offer";

describe("iPhone hand-off of the Tron Chrome window", () => {
  type Window = { app_name: string; pid: number; window_id: number; is_on_screen: boolean; bounds: { x: number; y: number; width: number; height: number } };
  const shown: Window = { app_name: "Google Chrome", pid: 1, window_id: 2, is_on_screen: true, bounds: { x: 0, y: 0, width: 1000, height: 800 } };
  const session = { sessionId: () => "chat", taskStopSignal: () => undefined, requestChange: undefined } as never;
  function rig() {
    const sent: string[] = [];
    const state = { activeTab: 7, windows: [shown] as Window[], clicks: [] as Array<Record<string, unknown>>,
      url: "https://example.com/", documentId: "doc-1", webArea: true, origin: { x: 0, y: 0 }, axRelative: false, truncated: false, locked: false, focused: true, hold: false,
      webIn: "elements" as "elements" | "observations" | "both", observationsTruncated: false, malformedWeb: false };
    const bridge = { request: async (op: string) => {
      sent.push(op);
      if (op === "offer") {
        if (state.activeTab !== 7) throw new Error("That tab is not the active Tron tab");
        return { tab: 7, windowId: 100, groupId: 5, documentId: state.documentId, origin: new URL(state.url).origin };
      }
      if (op === "peek") return { dataUrl: "data:image/jpeg;base64,cGVlaw==" };
      if (op === "prepare") { if (state.locked) throw new Error("locked"); state.focused = true; return {}; }
      if (op !== "binding") throw new Error(`unexpected ${op}`);
      if (state.activeTab !== 7 || state.locked || !state.focused) throw new Error("The Tron tab is not the active, focused tab");
      return { tab: 7, windowId: 100, groupId: 5, documentId: state.documentId, url: state.url, window: { left: state.origin.x, top: state.origin.y, width: 1000, height: 800 },
        innerWidth: 1000, innerHeight: 700, zoom: 1 };
    } };
    let captures = 0;
    const cua = async (tool: string, args: Record<string, unknown>) => {
      sent.push(`cua:${tool}`);
      if (tool === "list_windows") state.locked = false;
      if (tool === "list_windows") return { status: "completed", output: { windows: state.windows.map(entry => ({ ...entry, bounds: { ...entry.bounds, x: entry.bounds.x + state.origin.x, y: entry.bounds.y + state.origin.y } })) } };
      if (tool === "get_window_state") {
        const snapshot = ++captures;
        const at = state.axRelative ? { x: 0, y: 0 } : state.origin;
        const web = { role: "AXWebArea", frame: state.malformedWeb ? { x: at.x, y: at.y + 100, w: "wide", h: 700 } : { x: at.x, y: at.y + 100, w: 1000, h: 700 } };
        const elements = state.webArea && state.webIn !== "observations" ? [web] : [];
        const observations = state.webArea && state.webIn !== "elements" ? [{ ...web, label: "Example" }] : [];
        return { status: "completed", output: { capture_id: `c${snapshot}`, screenshot_width: 2000, screenshot_height: 1600, elements, observations, elements_complete: false,
          truncated: state.truncated, ...(state.observationsTruncated ? { observations_truncated: true } : {}) },
          ...(args.include_screenshot === false ? {} : { image: { data: "AAAA", mimeType: "image/png" } }) };
      }
      if (tool === "click") state.clicks.push(args);
      return { status: "completed", output: {} };
    };
    const work: Array<{ cancel: () => void; settled: boolean }> = [];
    const execution = new ComputerExecution((_session, cancel) => {
      const entry = { cancel, settled: false };
      work.push(entry);
      return { settle() { entry.settled = true; } };
    });
    const leases: Array<() => void> = [];
    const offers: Array<() => void> = [];
    const caps: Array<() => void> = [];
    const pauses: Array<() => void> = [];
    const handoff = new ComputerHandoff(execution, (expire, kind) => { const list = { lease: leases, offer: offers, cap: caps, pause: pauses }[kind]; list.push(expire); return () => { const at = list.indexOf(expire); if (at >= 0) list.splice(at, 1); }; });
    const expire = () => { for (const fire of leases.splice(0)) fire(); };
    const expireOffers = () => { for (const fire of offers.splice(0)) fire(); };
    const offer = async (cancel = new AbortController()) => {
      const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, cancel.signal, encode, chromeApp), cancel.signal);
      return { ended, cancel, ...handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone") };
    };
    const expireCap = () => { for (const fire of caps.splice(0)) fire(); };
    const expirePauses = () => { for (const fire of pauses.splice(0)) fire(); };
    return { sent, state, bridge, cua, execution, handoff, offer, work, expire, leases, expireOffers, expireCap, caps, pauses, expirePauses };
  }
  const encode = async (png: Buffer) => ({ data: png, mimeType: "image/jpeg", width: 1000, height: 800 });
  const chromeApp = async () => {};
  const agent = (execution: ComputerExecution, source = Symbol()) =>
    execution.run(session, source, new AbortController().signal, undefined, async (_signal, continuing) => continuing);

  it("pauses the agent's offer, excludes every agent operation while the iPhone holds the Mac and continues once after Hand Back", async () => {
    const { execution, handoff, offer, state } = rig();
    const source = Symbol();
    expect(await agent(execution, source)).toBe(false);
    expect(() => handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone")).toThrow("not offering");
    const { controlId, ended } = await offer();
    expect(() => handoff.start("chat", "call-0", offerOf(handoff, "chat", "call-0"), "other")).toThrow();
    await expect(agent(execution, source)).rejects.toThrow("user has control");
    await expect(agent(execution)).rejects.toThrow("user has control");
    expect(() => handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "other")).toThrow("Another iPhone");
    await expect(handoff.frame(controlId, "other")).rejects.toThrow("does not have control");
    const frame = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 100, y: 250 })).toBe("completed");
    expect(state.clicks).toEqual([{ pid: 1, window_id: 2, capture_id: frame.capture, x: 200, y: 500 }]);
    handoff.end(controlId, "phone", "handBack");
    expect(() => handoff.end(controlId, "phone", "handBack")).toThrow("does not have control");
    expect(await ended).toBe("handBack");
    expect(await agent(execution, source)).toBe(false);
  });

  it("will not take the Mac from an agent operation in flight", async () => {
    const { execution, handoff, bridge, cua } = rig();
    void handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    let finish!: () => void;
    const running = execution.run(session, Symbol(), new AbortController().signal, undefined, () => new Promise<void>(resolve => { finish = resolve; }));
    expect(() => handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone")).toThrow("busy");
    finish();
    await running;
    expect(handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone").controlId).toBeTypeOf("string");
  });

  it("binds every input to the latest frame and needs a new frame after each input", async () => {
    const { sent, handoff, offer } = rig();
    const { controlId } = await offer();
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: "c0", x: 10, y: 150 })).rejects.toThrow("no longer current");
    const first = await handoff.frame(controlId, "phone");
    const second = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: first.capture, x: 10, y: 150 })).rejects.toThrow("no longer current");
    const third = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: third.capture, x: 2000, y: 1 })).rejects.toThrow("outside the frame");
    const fourth = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: fourth.capture, x: 10, y: 150 })).toBe("completed");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: fourth.capture, x: 10, y: 150 })).rejects.toThrow("nothing was queued");
    const fifth = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: fourth.capture, x: 10, y: 150 })).rejects.toThrow("no longer current");
    expect(fifth.capture).not.toBe(fourth.capture);
    expect(second.capture).not.toBe(first.capture);
    expect(sent.filter(entry => entry === "cua:click")).toHaveLength(1);
  });
  it("refuses input after a tab switch or window change and reports a switch after input as uncertain", async () => {
    const { bridge, cua, sent, state, handoff, offer } = rig();
    const { controlId, ended } = await offer();
    let frame = await handoff.frame(controlId, "phone");
    state.activeTab = 8;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).rejects.toThrow("not the active, focused tab");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("not the active, focused tab");
    state.activeTab = 7;
    frame = await handoff.frame(controlId, "phone");
    state.windows = [{ ...shown, window_id: 3 }];
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).rejects.toThrow("window changed");
    state.windows = [shown, { ...shown, pid: 9 }];
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("Several Chrome windows");
    state.windows = [shown];
    handoff.end(controlId, "phone", "stop");
    expect(await ended).toBe("stop");
    const target = await ChromeHandoffTarget.bind(bridge, async (tool, args) => {
      const result = await cua(tool, args);
      if (tool === "click") state.activeTab = 8;
      return result;
    }, 7, new AbortController().signal, encode, chromeApp);
    void handoff.offer("chat", "call-1", guide, target, new AbortController().signal);
    const again = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    frame = await handoff.frame(again.controlId, "phone");
    expect(await handoff.input(again.controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).toBe("outcomeUnknown");
    expect(sent.filter(entry => entry === "cua:click")).toHaveLength(1);
    expect(() => handoff.end(again.controlId, "phone", "handBack")).toThrow("does not have control");
  });

  it("keeps the reservation until Hand Back rechecks the bound document, failing closed on drift or revocation", async () => {
    for (const change of ["document", "revoke"] as const) {
      const { handoff, offer, state, execution } = rig();
      const { controlId, ended } = await offer();
      await handoff.frame(controlId, "phone");
      if (change === "document") state.documentId = "doc-2";
      const returning = handoff.end(controlId, "phone", "handBack");
      const blocked = agent(execution);
      if (change === "revoke") handoff.revoke("phone");
      await expect(blocked).rejects.toThrow("user has control");
      await expect(returning).rejects.toThrow("could not be verified");
      expect(await ended).toBe("unverified");
    }
  });

  it("fails closed when the iPhone goes silent or the agent is stopped, never resuming as handed back", async () => {
    const { execution, handoff, offer, expire, expirePauses } = rig();
    const silent = await offer();
    const frame = await handoff.frame(silent.controlId, "phone");
    expire();
    await expect(handoff.input(silent.controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).rejects.toThrow("does not have control");
    await expect(agent(execution)).rejects.toThrow("user has control");
    expirePauses();
    expect(await silent.ended).toBe("disconnected");
    expect(await agent(execution)).toBe(false);
    const idle = await offer();
    expire(); expirePauses();
    expect(await idle.ended).toBe("disconnected");
    const stopped = await offer();
    stopped.cancel.abort();
    expect(await stopped.ended).toBe("cancelled");
    await expect(handoff.frame(stopped.controlId, "phone")).rejects.toThrow("does not have control");
    expect(await agent(execution)).toBe(false);
  });

  it("keeps the agent excluded until an in-flight iPhone input settles, lets Stop interrupt it and never lets the lease cut it", async () => {
    const { execution, handoff, bridge, cua, work, expire, leases } = rig();
    let finish!: () => void, started!: () => void;
    const clicking = new Promise<void>(resolve => { started = resolve; });
    const slow = await ChromeHandoffTarget.bind(bridge, async (tool, args, signal) => {
      if (tool === "click") {
        started();
        await new Promise<void>(resolve => { finish = resolve; signal?.addEventListener("abort", () => resolve(), { once: true }); });
      }
      return cua(tool, args);
    }, 7, new AbortController().signal, encode, chromeApp);
    const ended = handoff.offer("chat", "call-1", guide, slow, new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    let frame = await handoff.frame(controlId, "phone");
    let tapping = handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 });
    await clicking;
    expire();
    expect(leases).toHaveLength(1);
    expect(() => handoff.end(controlId, "phone", "handBack")).toThrow("in flight");
    finish();
    expect(await tapping).toBe("completed");
    frame = await handoff.frame(controlId, "phone");
    const second = new Promise<void>(resolve => { started = resolve; });
    tapping = handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 });
    await second;
    handoff.end(controlId, "phone", "stop");
    await expect(agent(execution)).rejects.toThrow("user has control");
    await tapping;
    expect(await ended).toBe("stop");
    expect(work.every(entry => entry.settled)).toBe(true);
    expect(await agent(execution)).toBe(false);
  });

  it("expires an offer no iPhone takes, without touching control an iPhone already holds", async () => {
    const { handoff, bridge, cua, execution, expireOffers } = rig();
    const unclaimed = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    expireOffers();
    expect(await unclaimed).toBe("expired");
    expect(() => handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone")).toThrow("not offering");
    const held = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    expireOffers();
    await expect(agent(execution)).rejects.toThrow("user has control");
    handoff.end(controlId, "phone", "handBack");
    expect(await held).toBe("handBack");
  });

  it("lets Gateway Stop or drain cancel iPhone control through its registered work", async () => {
    const { handoff, offer, work, execution } = rig();
    const { controlId, ended } = await offer();
    work.at(-1)!.cancel();
    expect(await ended).toBe("cancelled");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("does not have control");
    expect(await agent(execution)).toBe(false);
  });

  it("refuses keyboard input and taps outside the page before any dispatch, including forged requests", async () => {
    const { handoff, offer, state, sent } = rig();
    const rpc = handoffRpc(handoff, { log: () => {} });
    const { controlId } = await offer();
    const next = async () => (await handoff.frame(controlId, "phone")).capture;
    for (const forged of [{ kind: "text", x: 150, y: 210, text: "CANARY-forged" }, { kind: "key", x: 150, y: 210, key: "return" }]) {
      await expect(rpc["computer.handoff.input"]!.handle({ commandId: `forged-${forged.kind}`, controlId, input: { ...forged, capture: await next() } },
        { client: "c", identity: "phone", isLocal: false })).rejects.toThrow();
      await expect(handoff.input(controlId, "phone", { ...forged, capture: await next() } as never)).rejects.toThrow("Only taps and scrolls");
    }
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 50 })).rejects.toThrow("not in the page");
    state.webArea = false;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 150 })).rejects.toThrow("not in the page");
    state.webArea = true; state.truncated = true;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 150 })).rejects.toThrow("not in the page");
    state.truncated = false;
    await expect(handoff.input(controlId, "phone", { kind: "scroll", capture: await next(), x: 10, y: 150, dx: 1, dy: 1 })).rejects.toThrow("one axis");
    expect(await handoff.input(controlId, "phone", { kind: "scroll", capture: await next(), x: 10, y: 150, dx: 0, dy: -3 })).toBe("completed");
    expect(sent.filter(op => op === "cua:type_text" || op === "cua:press_key")).toEqual([]);
    expect(JSON.stringify(sent)).not.toContain("CANARY");
  });
  it("locates the page only when Cua's web area matches the binding's viewport in screen points, wherever the window is", async () => {
    const { handoff, offer, state } = rig();
    state.origin = { x: 200, y: 100 };
    const { controlId } = await offer();
    const next = async () => (await handoff.frame(controlId, "phone")).capture;
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 150, y: 210 })).toBe("completed");
    expect(state.clicks.at(-1)).toMatchObject({ x: 300, y: 420 });
    state.axRelative = true;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 150, y: 210 })).rejects.toThrow("not in the page");
  });
  it("reports a driver failure after dispatch as an unknown effect, never as an error to retry", async () => {
    const { handoff, bridge, cua } = rig();
    const failing = await ChromeHandoffTarget.bind(bridge, async (tool, args) => {
      if (tool === "click") throw new Error("driver went away");
      return cua(tool, args);
    }, 7, new AbortController().signal, encode, chromeApp);
    void handoff.offer("chat", "call-1", guide, failing, new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const frame = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 150, y: 210 })).toBe("outcomeUnknown");
  });

  it("refuses input after a same-tab navigation, and never publishes a frame captured as control ended", async () => {
    const { handoff, offer, state, bridge, cua } = rig();
    const { controlId } = await offer();
    const frame = await handoff.frame(controlId, "phone");
    state.url = "https://elsewhere.example/login";
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 150, y: 210 })).rejects.toThrow("page changed");
    expect(state.clicks).toEqual([]);
    handoff.end(controlId, "phone", "stop");
    let release!: () => void, asked!: () => void;
    const asking = new Promise<void>(resolve => { asked = resolve; });
    let bindings = 0;
    const late = await ChromeHandoffTarget.bind({ request: async op => {
      if (op === "binding" && ++bindings === 3) { asked(); await new Promise<void>(resolve => { release = resolve; }); }
      return bridge.request(op);
    } }, cua, 7, new AbortController().signal, encode, chromeApp);
    void handoff.offer("chat", "call-1", guide, late, new AbortController().signal);
    const second = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const pending = handoff.frame(second.controlId, "phone");
    await asking;
    handoff.end(second.controlId, "phone", "stop");
    release();
    await expect(pending).rejects.toThrow("does not have control");
  });

  it("continues the task only after Hand Back; any other ending aborts the turn and refuses the chat's computer use until its next turn", async () => {
    const { handoff, bridge, cua, execution } = rig();
    const chrome = (action: string, sessionId = "chat", fail = false, tab = 7) => execution.run({ ...session, sessionId: () => sessionId } as never, Symbol(), new AbortController().signal, undefined,
      async () => { if (fail) throw new Error("snapshot failed"); return action; }, { action, tab, disconnected: new AbortController().signal });
    let aborted = 0;
    const stopped = handoff.run("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal, () => { execution.halt("chat"); aborted += 1; });
    handoff.end(handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone").controlId, "phone", "stop");
    await expect(stopped).rejects.toThrow("without Hand Back (stop)");
    expect(aborted).toBe(1);
    await expect(chrome("snapshot")).rejects.toThrow("without Hand Back");
    await expect(agent(execution)).rejects.toThrow("without Hand Back");
    expect(await chrome("snapshot", "other-chat")).toBe("snapshot");
    execution.resume("chat");
    const back = handoff.run("chat", "call-2", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal, () => { aborted += 1; });
    handoff.end(handoff.start("chat", "call-2", offerOf(handoff, "chat", "call-2"), "phone").controlId, "phone", "handBack");
    expect(await back).toContain("handed the task back");
    expect(aborted).toBe(1);
    await expect(chrome("press")).rejects.toThrow("new Chrome snapshot");
    expect(await chrome("snapshot", "other-chat")).toBe("snapshot");
    const other = handoff.run("other-chat", "call-3", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal, () => {});
    handoff.end(handoff.start("other-chat", "call-3", offerOf(handoff, "other-chat", "call-3"), "phone").controlId, "phone", "handBack");
    await other;
    await expect(chrome("press")).rejects.toThrow("new Chrome snapshot");
    expect(await chrome("snapshot", "chat", false, 8)).toBe("snapshot");
    await expect(chrome("press")).rejects.toThrow("new Chrome snapshot");
    await expect(chrome("snapshot", "chat", true)).rejects.toThrow("snapshot failed");
    await expect(chrome("open")).rejects.toThrow("new Chrome snapshot");
    expect(await chrome("tabs")).toBe("tabs");
    expect(await chrome("snapshot")).toBe("snapshot");
    expect(await chrome("open")).toBe("open");
  });

  it("refuses a Take Over naming a stale offer, and a frame whose page changed during capture", async () => {
    const { handoff, bridge, cua, state } = rig();
    void handoff.offer("chat", "call-new", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    expect(() => handoff.start("chat", "call-old", offerOf(handoff, "chat", "call-old"), "phone")).toThrow("not offering");
    const moving = await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, async png => {
      state.documentId = "doc-2";
      return encode(png);
    }, chromeApp);
    await expect(moving.frame(new AbortController().signal)).rejects.toThrow("offered page changed");
  });

  it("offers a cold, unfocused Tron tab without touching Chrome, and prepares it only after takeover: wake, focus, then strict pinning", async () => {
    const { bridge, cua, sent, state, handoff } = rig();
    state.activeTab = 8;
    await expect(ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp)).rejects.toThrow("not the active Tron tab");
    state.activeTab = 7; state.focused = false; state.locked = true;
    sent.length = 0;
    const target = await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp);
    expect(sent).toEqual(["offer"]);
    void handoff.offer("chat", "call-1", guide, target, new AbortController().signal);
    expect(sent).toEqual(["offer"]);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const frame = await handoff.frame(controlId, "phone");
    expect(sent.slice(1, 5)).toEqual(["offer", "cua:list_windows", "prepare", "binding"]);
    state.locked = true; state.focused = false;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).rejects.toThrow("not the active, focused tab");
    state.focused = true;
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: (await handoff.frame(controlId, "phone")).capture, x: 10, y: 150 })).toBe("completed");
    expect(sent.filter(op => op === "prepare")).toHaveLength(1);
    expect(() => handoff.admit("call-1/2")).toThrow("top-level tool call");
  });

  it("controls only a window whose process is the signed Google Chrome, checked once after takeover", async () => {
    const { bridge, cua, handoff, sent } = rig();
    const finder = Number(execFileSync("/usr/bin/pgrep", ["-x", "Finder"], { encoding: "utf8" }).trim().split("\n")[0]);
    expect(finder, "needs a logged-in GUI session").toBeGreaterThan(1);
    for (const [name, identify] of [
      ["Finder through the real codesign requirement", (_pid: number, signal: AbortSignal) => verifyChrome(finder, signal)],
      ["unverifiable", async () => { throw new Error("codesign failed"); }],
    ] as const) {
      const ended = handoff.offer("chat", name, guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, identify), new AbortController().signal);
      const { controlId } = handoff.start("chat", name, offerOf(handoff, "chat", name), "phone");
      await expect(handoff.frame(controlId, "phone"), name).rejects.toThrow("verified Google Chrome");
      handoff.end(controlId, "phone", "stop");
      expect(await ended).toBe("stop");
    }
    expect(sent.filter(op => op === "cua:get_window_state" || op === "cua:click")).toEqual([]);
  });

  it("never retargets: a tab substituted before takeover refuses preparation once and for all", async () => {
    const { bridge, cua, sent, state, handoff } = rig();
    const target = await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp);
    void handoff.offer("chat", "call-1", guide, target, new AbortController().signal);
    state.activeTab = 8;
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("not the active Tron tab");
    state.activeTab = 7;
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("could not be prepared");
    expect(sent.filter(op => op === "prepare" || op === "cua:click")).toEqual([]);
  });

  it.each(["replacement document", "different origin"])("rejects a %s in the same active tab before the first capture and on resume", async change => {
    for (const resume of [false, true]) {
      const { bridge, cua, sent, state, handoff } = rig();
      const connection = new AbortController();
      const target = await ChromeHandoffTarget.bind(bridge, cua, 7, connection.signal, encode, chromeApp);
      const ended = handoff.offer("chat", "call", guide, target, new AbortController().signal);
      const generation = offerOf(handoff, "chat", "call");
      if (resume) {
        const first = handoff.start("chat", "call", generation, "phone", connection.signal);
        await handoff.frame(first.controlId, "phone");
        connection.abort();
      }
      sent.length = 0;
      if (change === "replacement document") state.documentId = "doc-2";
      else state.url = "https://elsewhere.example/login";
      const { controlId } = handoff.start("chat", "call", generation, "phone");
      await expect(handoff.frame(controlId, "phone")).rejects.toThrow("page changed");
      expect(sent).not.toContain("cua:get_window_state");
      handoff.end(controlId, "phone", "stop");
      expect(await ended).toBe("stop");
    }
  });

  it("refuses a frame whose preparation finishes after control ended", async () => {
    const { bridge, cua, handoff } = rig();
    let release!: () => void, asked!: () => void;
    const asking = new Promise<void>(resolve => { asked = resolve; });
    const slow = await ChromeHandoffTarget.bind({ request: async (op: string) => {
      if (op === "prepare") { asked(); await new Promise<void>(resolve => { release = resolve; }); }
      return bridge.request(op);
    } }, cua, 7, new AbortController().signal, encode, chromeApp);
    void handoff.offer("chat", "call-1", guide, slow, new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const pending = handoff.frame(controlId, "phone");
    await asking;
    handoff.end(controlId, "phone", "stop");
    release();
    await expect(pending).rejects.toThrow("does not have control");
  });

  it("lifts the post-hand-off snapshot requirement only when a fresh tab list confirms the handed tab is gone", async () => {
    const { handoff, bridge, cua, execution } = rig();
    const chrome = (action: string) => execution.run(session, Symbol(), new AbortController().signal, undefined, async () => action,
      { action, tab: 8, disconnected: new AbortController().signal });
    void handoff.run("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal, () => {}).catch(() => {});
    handoff.end(handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone").controlId, "phone", "stop");
    await expect(chrome("open")).rejects.toThrow("new Chrome snapshot");
    execution.observedTabs("chat", [7, 8]);
    await expect(chrome("open")).rejects.toThrow("new Chrome snapshot");
    execution.observedTabs("other-chat", [8]);
    await expect(chrome("open")).rejects.toThrow("new Chrome snapshot");
    execution.observedTabs("chat", [8]);
    expect(await chrome("open")).toBe("open");
  });

  it("finds the page area in Cua's actionable elements or its display-only observations, and refuses ambiguous, partial or malformed evidence", async () => {
    const { handoff, offer, state, sent } = rig();
    const { controlId } = await offer();
    const next = async () => (await handoff.frame(controlId, "phone")).capture;
    state.webIn = "observations";
    const viewable = await handoff.frame(controlId, "phone");
    expect(viewable.interactive).toBe(true);
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: viewable.capture, x: 10, y: 150 })).toBe("completed");
    expect(await handoff.input(controlId, "phone", { kind: "scroll", capture: await next(), x: 10, y: 150, dx: 0, dy: 2 })).toBe("completed");
    const clicks = sent.filter(op => op === "cua:click").length, scrolls = sent.filter(op => op === "cua:scroll").length;
    for (const [name, change] of [
      ["second web area", () => { state.webIn = "both"; }],
      ["observations truncated", () => { state.webIn = "observations"; state.observationsTruncated = true; }],
      ["malformed web area", () => { state.observationsTruncated = false; state.malformedWeb = true; }],
      ["no web area", () => { state.malformedWeb = false; state.webArea = false; }],
      ["tree truncated", () => { state.webArea = true; state.truncated = true; }],
    ] as const) {
      change();
      const frame = await handoff.frame(controlId, "phone");
      expect(frame.interactive, name).toBe(false);
      await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 }), name).rejects.toThrow("not in the page");
    }
    expect(sent.filter(op => op === "cua:click")).toHaveLength(clicks);
    expect(sent.filter(op => op === "cua:scroll")).toHaveLength(scrolls);
  });

  it("wakes Locked Use for binding and once for the takeover, never from later polling, and ends control when the Mac relocks", async () => {
    const { handoff, bridge, cua, state } = rig();
    const wake = handoff.wake("call-1");
    expect(wake(true)).toBe(true);
    let relocked = false, held!: () => void, reached!: () => void;
    const reaching = new Promise<void>(resolve => { reached = resolve; });
    const gated: typeof cua = async (tool, args, signal) => {
      if (relocked) throw new ConsoleUnavailableError("mac_locked", "relocked");
      if (tool === "get_window_state" && state.hold) { reached(); await new Promise<void>(resolve => { held = resolve; }); }
      return cua(tool, args, signal);
    };
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, gated, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    expect(wake(true)).toBe(false);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    expect([wake(false), wake(true), wake(true)]).toEqual([false, true, false]);
    await handoff.frame(controlId, "phone");
    state.hold = true;
    const inFlight = handoff.frame(controlId, "phone");
    await reaching;
    relocked = true; held();
    await expect(inFlight).rejects.toThrow(ConsoleUnavailableError);
    expect(await ended).toBe("locked");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("does not have control");
  });

  it("ends control as locked when the Mac relocks before an input is dispatched, reporting nothing sent", async () => {
    const { handoff, bridge, cua, state } = rig();
    const gated: typeof cua = async (tool, args, signal) => {
      if (tool === "click" && state.hold) throw new ConsoleUnavailableError("mac_locked", "relocked");
      return cua(tool, args, signal);
    };
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, gated, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const frame = await handoff.frame(controlId, "phone");
    state.hold = true;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).rejects.toThrow(ConsoleUnavailableError);
    expect(await ended).toBe("locked");
    expect(state.clicks).toHaveLength(0);
  });

  it("ends control when the Mac relocks after a tap was dispatched, reports it as may-have-sent and never revives on unlock", async () => {
    const { handoff, bridge, cua, state } = rig();
    let relocked = false;
    const gated: typeof cua = async (tool, args, signal) => {
      if (relocked) throw new ConsoleUnavailableError("mac_locked", "relocked");
      const result = await cua(tool, args, signal);
      if (tool === "click") relocked = true;
      return result;
    };
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, gated, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const frame = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).toBe("outcomeUnknown");
    expect(state.clicks).toHaveLength(1);
    expect(await ended).toBe("locked");
    relocked = false;
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("does not have control");
    expect(() => handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone")).toThrow("not offering");
  });

  it("ends an idle iPhone's control at the absolute limit even while polling keeps the connection alive, including a frame in flight", async () => {
    const { handoff, offer, expireCap, leases, cua, bridge } = rig();
    const first = await offer();
    for (let poll = 0; poll < 3; poll += 1) await handoff.frame(first.controlId, "phone");
    expect(leases).toHaveLength(1);
    expireCap();
    expect(await first.ended).toBe("timeLimit");
    await expect(handoff.frame(first.controlId, "phone")).rejects.toThrow("does not have control");
    let release!: () => void, reached!: () => void;
    const reaching = new Promise<void>(resolve => { reached = resolve; });
    const slow: typeof cua = async (tool, args, signal) => {
      if (tool === "get_window_state") { reached(); await new Promise<void>(resolve => { release = resolve; }); }
      return cua(tool, args, signal);
    };
    const ended = handoff.offer("chat", "call-2", guide, await ChromeHandoffTarget.bind(bridge, slow, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-2", offerOf(handoff, "chat", "call-2"), "phone");
    const inFlight = handoff.frame(controlId, "phone");
    await reaching;
    expireCap(); release();
    await expect(inFlight).rejects.toThrow("does not have control");
    expect(await ended).toBe("timeLimit");
  });

  it("accepts Hand Back during a frame refresh, drops that frame and continues once, but not during an input", async () => {
    const { handoff, bridge, cua, caps } = rig();
    let release!: () => void, reached!: () => void, holding = false;
    const reaching = new Promise<void>(resolve => { reached = resolve; });
    const slow: typeof cua = async (tool, args, signal) => {
      if (holding && (tool === "get_window_state" || tool === "click")) { reached(); await new Promise<void>(resolve => { release = resolve; }); }
      return cua(tool, args, signal);
    };
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, slow, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    const frame = await handoff.frame(controlId, "phone");
    holding = true;
    const tap = handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 });
    await reaching;
    expect(() => handoff.end(controlId, "phone", "handBack")).toThrow("still in flight");
    release(); holding = false;
    expect(await tap).toBe("completed");
    holding = true;
    const refreshing = new Promise<void>(resolve => { reached = resolve; });
    const refresh = handoff.frame(controlId, "phone");
    await refreshing;
    handoff.end(controlId, "phone", "handBack");
    release();
    await expect(refresh).rejects.toThrow("does not have control");
    expect(await ended).toBe("handBack");
    expect(caps).toHaveLength(0);
  });

  it("serves read-only view frames only for the exact offer generation, and never once anyone has taken over", async () => {
    const { handoff, bridge, cua, sent } = rig();
    const rpc = handoffRpc(handoff, { log: () => {} });
    const phone = { client: "c", identity: "phone", isLocal: false };
    const view = (params: Record<string, unknown>, context = phone) => rpc["computer.handoff.view"]!.handle(params, context);
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const offer = offerOf(handoff, "chat", "call-1");
    const frame = await view({ sessionId: "chat", toolCallId: "call-1", offer }) as { capture: string; interactive: boolean; data: string };
    expect(frame).toMatchObject({ interactive: false, data: Buffer.from("peek").toString("base64") });
    expect(sent.filter(op => op !== "peek" && op !== "offer")).toEqual([]);
    await expect(view({ sessionId: "chat", toolCallId: "call-1", offer }, { ...phone, isLocal: true })).rejects.toThrow("paired iPhone");
    for (const wrong of [{ sessionId: "other", toolCallId: "call-1", offer }, { sessionId: "chat", toolCallId: "call-0", offer }, { sessionId: "chat", toolCallId: "call-1", offer: "stale" }]) {
      await expect(view(wrong)).rejects.toThrow("read-only");
    }
    await expect(rpc["computer.handoff.start"]!.handle({ commandId: "s0", sessionId: "chat", toolCallId: "call-1", offer: "stale" }, phone)).rejects.toThrow("not offering");
    const { controlId } = handoff.start("chat", "call-1", offer, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 1, y: 1 })).rejects.toThrow("no longer current");
    await expect(view({ sessionId: "chat", toolCallId: "call-1", offer })).rejects.toThrow("private control");
    await expect(view({ sessionId: "chat", toolCallId: "call-1", offer }, { ...phone, identity: "second-phone" })).rejects.toThrow("private control");
    handoff.end(controlId, "phone", "handBack");
    expect(await ended).toBe("handBack");
    await expect(view({ sessionId: "chat", toolCallId: "call-1", offer })).rejects.toThrow("read-only");
  });

  it.each(["chat", "other"])("discards and aborts a concurrent view across takeover by %s, including pause and return", async owner => {
    const { handoff, bridge, cua } = rig();
    let release!: () => void, reached!: () => void, aborted = false;
    const reaching = new Promise<void>(resolve => { reached = resolve; });
    const gated = { request: async (op: string, args?: Record<string, unknown>, signal?: AbortSignal) => {
      if (op === "peek") {
        reached();
        signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
        await new Promise<void>(resolve => { release = resolve; });
      }
      return bridge.request(op);
    } };
    const stop = new AbortController();
    void handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(gated, cua, 7, stop.signal, encode, chromeApp), stop.signal);
    const offer = offerOf(handoff, "chat", "call-1");
    const first = handoff.view("chat", "call-1", offer);
    await reaching;
    await expect(handoff.view("chat", "call-1", offer)).rejects.toThrow("already being taken");
    void handoff.offer("other", "call-2", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, stop.signal, encode, chromeApp), stop.signal);
    const other = offerOf(handoff, "other", "call-2");
    const connection = new AbortController();
    const call = owner === "chat" ? "call-1" : "call-2";
    const generation = owner === "chat" ? offer : other;
    handoff.start(owner, call, generation, "phone", connection.signal);
    connection.abort();
    await expect(handoff.view("other", "call-2", other)).rejects.toThrow("private control");
    const { controlId } = handoff.start(owner, call, generation, "phone");
    if (owner === "other") handoff.end(controlId, "phone", "handBack");
    release();
    await expect(first).rejects.toThrow("private control");
    expect(aborted).toBe(true);
    if (owner === "chat") {
      await expect(handoff.view("chat", "call-1", offer)).rejects.toThrow("private control");
      handoff.end(controlId, "phone", "stop");
    }
    stop.abort();
  });

  it("serves control only to a paired iPhone and keeps frames out of command receipts", async () => {
    const { handoff, bridge, cua, execution } = rig();
    const logs: Array<Record<string, unknown> | undefined> = [];
    const rpc = handoffRpc(handoff, { log: (_level, _message, metadata) => logs.push(metadata) });
    const phone = { client: "c", identity: "phone", isLocal: false };
    await expect(rpc["computer.handoff.start"]!.handle({ commandId: "command-1", sessionId: "chat", toolCallId: "call-1", offer: offerOf(handoff, "chat", "call-1") }, { ...phone, isLocal: true })).rejects.toThrow("paired iPhone");
    await expect(rpc["computer.handoff.start"]!.handle({ commandId: "command-1", sessionId: "chat", toolCallId: "call-1", offer: offerOf(handoff, "chat", "call-1") }, phone)).rejects.toThrow("not offering");
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = await rpc["computer.handoff.start"]!.handle({ commandId: "command-2", sessionId: "chat", toolCallId: "call-1", offer: offerOf(handoff, "chat", "call-1") }, phone) as { controlId: string };
    expect(rpc["computer.handoff.frame"]!.kind).toBe("read");
    const frame = await rpc["computer.handoff.frame"]!.handle({ controlId }, phone) as { capture: string };
    await expect(rpc["computer.handoff.input"]!.handle({ commandId: "command-3", controlId, input: { kind: "tap", capture: frame.capture, x: 1, y: 1, z: 1 } }, phone)).rejects.toThrow("z");
    const next = await rpc["computer.handoff.frame"]!.handle({ controlId }, phone) as { capture: string };
    expect(await rpc["computer.handoff.input"]!.handle({ commandId: "command-4", controlId, input: { kind: "tap", capture: next.capture, x: 150, y: 210 } }, phone)).toEqual({ outcome: "completed" });
    await expect(rpc["computer.handoff.end"]!.handle({ commandId: "command-5", controlId, reason: "handBack" }, { ...phone, identity: "other" })).rejects.toThrow("does not have control");
    expect(await rpc["computer.handoff.end"]!.handle({ commandId: "command-6", controlId, reason: "handBack" }, phone)).toEqual({ ended: true });
    expect(await ended).toBe("handBack");
    expect(await agent(execution)).toBe(false);
    expect(logs.map(entry => entry?.code)).toEqual(["start:refused", "start:completed", "frame:completed", "input:refused", "frame:completed", "input:completed", "end:refused", "end:completed"]);
    expect(JSON.stringify(logs)).not.toContain(frame.capture);
  });

  it("pauses agent capture through the shared console gate while an iPhone holds control, for any capture that overlapped it and briefly after", async () => {
    const { bridge, cua } = rig();
    const gate = new ConsoleGate(async () => {}, new LockedUse("/nonexistent"));
    const handoff = new ComputerHandoff(new ComputerExecution(() => ({ settle() {} })), undefined, () => gate.holdPrivate());
    const before = gate.observable();
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), "phone");
    expect(() => gate.observable()).toThrow("capture is paused");
    handoff.end(controlId, "phone", "handBack");
    expect(await ended).toBe("handBack");
    expect(() => before()).toThrow("capture is paused");
    expect(() => gate.observable()).toThrow("shortly after");
  });

  it("pauses a dropped connection for a bounded time: input authority ends at once and only the same iPhone's explicit Take Over resumes, with a new frame", async () => {
    const { handoff, bridge, cua, execution, state, expirePauses, pauses, expireCap } = rig();
    const rpc = handoffRpc(handoff, { log: () => {} });
    const phone = (lifetime?: AbortSignal, identity = "phone") => ({ client: "c", identity, isLocal: false, ...(lifetime ? { lifetime } : {}) });
    const start = (lifetime: AbortSignal, identity = "phone", commandId = "s") => rpc["computer.handoff.start"]!.handle({ commandId, sessionId: "chat", toolCallId: "call-1", offer: offerOf(handoff, "chat", "call-1") }, phone(lifetime, identity)) as Promise<{ controlId: string }>;
    const wake = handoff.wake("call-1");
    const ended = handoff.offer("chat", "call-1", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const first = new AbortController();
    const { controlId } = await start(first.signal);
    expect(wake(true)).toBe(true);
    const old = await handoff.frame(controlId, "phone");
    first.abort();
    expect(pauses).toHaveLength(1);
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: old.capture, x: 10, y: 150 })).rejects.toThrow("does not have control");
    await expect(agent(execution)).rejects.toThrow("user has control");
    await expect(start(new AbortController().signal, "other-phone")).rejects.toThrow("Only the iPhone that took over");
    const resumed = await start(new AbortController().signal, "phone", "s2");
    expect(pauses).toHaveLength(0);
    expect(wake(true)).toBe(false);
    await expect(handoff.input(resumed.controlId, "phone", { kind: "tap", capture: old.capture, x: 10, y: 150 })).rejects.toThrow("no longer current");
    state.activeTab = 8;
    await expect(handoff.frame(resumed.controlId, "phone")).rejects.toThrow();
    state.activeTab = 7;
    const fresh = await handoff.frame(resumed.controlId, "phone");
    expect(await handoff.input(resumed.controlId, "phone", { kind: "tap", capture: fresh.capture, x: 10, y: 150 })).toBe("completed");
    handoff.end(resumed.controlId, "phone", "handBack");
    expect(await ended).toBe("handBack");
    await expect(agent(execution)).resolves.toBeTypeOf("boolean");

    const timed = handoff.offer("chat", "call-2", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const second = new AbortController();
    await rpc["computer.handoff.start"]!.handle({ commandId: "t", sessionId: "chat", toolCallId: "call-2", offer: offerOf(handoff, "chat", "call-2") }, phone(second.signal));
    second.abort();
    expireCap();
    expect(await timed).toBe("timeLimit");
    const lapsed = handoff.offer("chat", "call-3", guide, await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode, chromeApp), new AbortController().signal);
    const third = new AbortController();
    await rpc["computer.handoff.start"]!.handle({ commandId: "u", sessionId: "chat", toolCallId: "call-3", offer: offerOf(handoff, "chat", "call-3") }, phone(third.signal));
    third.abort();
    expirePauses();
    expect(await lapsed).toBe("disconnected");
    expect(await agent(execution)).toBe(false);
  });

  it("never pauses after a device revocation, an agent stop or an input in flight at disconnect", async () => {
    const { handoff, bridge, cua, execution, pauses } = rig();
    const rpc = handoffRpc(handoff, { log: () => {} });
    const begin = async (id: string, target = cua) => {
      const lifetime = new AbortController(), cancel = new AbortController();
      const ended = handoff.offer("chat", id, guide, await ChromeHandoffTarget.bind(bridge, target, 7, new AbortController().signal, encode, chromeApp), cancel.signal);
      const { controlId } = await rpc["computer.handoff.start"]!.handle({ commandId: id, sessionId: "chat", toolCallId: id, offer: offerOf(handoff, "chat", id) }, { client: "c", identity: "phone", isLocal: false, lifetime: lifetime.signal }) as { controlId: string };
      return { ended, controlId, lifetime, cancel };
    };
    const revoked = await begin("call-1");
    revoked.lifetime.abort("device_revoked");
    expect(await revoked.ended).toBe("revoked");
    const pausedThenRevoked = await begin("call-1b");
    pausedThenRevoked.lifetime.abort();
    expect(pauses).toHaveLength(1);
    await expect(handoff.view("chat", "call-1b", offerOf(handoff, "chat", "call-1b"))).rejects.toThrow("private control");
    handoff.revoke("other-phone");
    expect(pauses).toHaveLength(1);
    handoff.revoke("phone");
    expect(await pausedThenRevoked.ended).toBe("revoked");
    expect(pauses).toHaveLength(0);
    const stopped = await begin("call-2");
    stopped.lifetime.abort();
    stopped.cancel.abort();
    expect(await stopped.ended).toBe("cancelled");
    let release!: () => void, reached!: () => void;
    const reaching = new Promise<void>(resolve => { reached = resolve; });
    const slow: typeof cua = async (tool, args, signal) => {
      if (tool === "click") { reached(); await new Promise<void>(resolve => { release = resolve; }); }
      return cua(tool, args, signal);
    };
    const tapping = await begin("call-3", slow);
    const frame = await handoff.frame(tapping.controlId, "phone");
    const tap = handoff.input(tapping.controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 });
    await reaching;
    tapping.lifetime.abort();
    tapping.cancel.abort();
    await expect(agent(execution)).rejects.toThrow("user has control");
    let settled = false;
    void tapping.ended.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await tap.catch(() => {});
    expect(await tapping.ended).toBe("cancelled");
    expect(pauses).toHaveLength(0);
    expect(await agent(execution)).toBe(false);
    const paused = await begin("call-4");
    paused.lifetime.abort();
    expect(pauses).toHaveLength(1);
    paused.cancel.abort();
    expect(await paused.ended).toBe("cancelled");
    expect(pauses).toHaveLength(0);
  });

  it("bounds a Retina window capture into a JPEG frame the Gateway can return", async () => {
    const directory = mkdtempSync(join(tmpdir(), "handoff-frame-"));
    try {
      const png = join(directory, "window.png");
      execFileSync("/usr/bin/sips", ["-s", "format", "png", "-z", "1800", "2880", "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns", "--out", png], { stdio: "ignore" });
      const frame = await encodeJpeg(readFileSync(png), new AbortController().signal);
      expect(frame).toMatchObject({ mimeType: "image/jpeg", width: 1440, height: 900 });
      expect(frame.data.byteLength).toBeLessThan(600 * 1024);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("replays iPhone handoff input from its receipt, keeps frames out of receipts, and never persists typed text", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-handoff-receipts-"));
    const receipts = new CommandReceiptStore(home);
    try {
      const identity = "device:handoff-phone";
      const canary = "CANARY-7f3a";
      let frameNumber = 0;
      const inputs: ComputerHandoffInput[] = [];
      const target: HandoffTarget = {
        async verifyReturn() { throw new Error("unexpected hand back"); },
        tab: 7,
        async frame(): Promise<ComputerHandoffFrame> {
          frameNumber += 1;
          return { capture: `capture-${frameNumber}`, data: "aW1hZ2U=", mimeType: "image/jpeg", width: 10, height: 10, interactive: true };
        },
        async input(input) {
          inputs.push(input);
          return "completed";
        },
      };
      const execution = new ComputerExecution(() => ({ settle() {} }));
      const handoff = new ComputerHandoff(execution, () => () => {});
      const offer = handoff.offer("chat", "call-1", guide, target, new AbortController().signal);
      const { controlId } = handoff.start("chat", "call-1", offerOf(handoff, "chat", "call-1"), identity);
      const handlers = handoffRpc(handoff, { log() {} } as never);
      const context = { identity, isLocal: false } as never;
      const inputHandler = handlers["computer.handoff.input"];
      const frameHandler = handlers["computer.handoff.frame"];
      const frame = await frameHandler.handle({ controlId, commandId: "frame-command-1" }, context) as ComputerHandoffFrame;
      const commandId = "input-command-1";
      const params = { controlId, commandId, input: { kind: "tap", capture: frame.capture, x: 2, y: 3 } };
      const dispatch = () => inputHandler.handle(params, context) as Promise<{ outcome: string }>;
      const first = await receipts.execute(identity, "computer.handoff.input", commandId, dispatch);
      const replay = await receipts.execute(identity, "computer.handoff.input", commandId, dispatch);
      expect(first).toEqual({ outcome: "completed" });
      expect(replay).toEqual(first);
      expect(inputs).toEqual([params.input]);
    const refusedText = () => inputHandler.handle({ controlId, commandId: "input-command-2", input: { kind: "text", capture: frame.capture, x: 2, y: 3, text: canary } }, context);
    await expect(receipts.execute(identity, "computer.handoff.input", "input-command-2", refusedText)).rejects.toThrow("kind");
    expect(inputs).toHaveLength(1);
      expect(await receipts.status(identity, "computer.handoff.input", commandId)).toEqual({ status: "completed", result: first });
      expect(await receipts.status(identity, "computer.handoff.frame", "frame-command-1")).toEqual({ status: "missing" });
      expect(frame.data).toBe("aW1hZ2U=");

      const files = async (directory: string): Promise<string[]> => {
        const names = await readdir(directory, { withFileTypes: true });
        return (await Promise.all(names.map(async entry => {
          const path = join(directory, entry.name);
          return entry.isDirectory() ? files(path) : [await readFile(path, "utf8")];
        }))).flat();
      };
      expect((await files(home)).join("\n")).not.toContain(canary);
      handoff.end(controlId, identity, "stop");
      expect(await offer).toBe("stop");
    } finally {
      await receipts.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("iPhone hand-off of a native Mac window", () => {
  type Window = { app_name: string; title: string; pid: number; window_id: number; is_on_screen: boolean; bounds: { x: number; y: number; width: number; height: number }; z_index: number | null; layer: number };
  const notes: Window = { app_name: "Fixture Notes", title: "Untitled", pid: 41, window_id: 7, is_on_screen: true, bounds: { x: 100, y: 100, width: 800, height: 600 }, z_index: 5, layer: 0 };
  const encode = async (png: Buffer) => ({ data: png, mimeType: "image/jpeg", width: 800, height: 600 });
  function rig() {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const state = { windows: [notes] as Window[] };
    let snapshots = 0;
    const cua = async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      if (tool === "list_windows") return { status: "completed", output: { windows: state.windows } };
      if (tool === "get_window_state") {
        const snapshot = ++snapshots;
        return { status: "completed", image: { data: "AAAA", mimeType: "image/png" }, output: { capture_id: `n${snapshot}`, screenshot_width: 1600, screenshot_height: 1200 } };
      }
      return { status: "completed", output: {} };
    };
    const execution = new ComputerExecution(() => ({ settle() {} }));
    const handoff = new ComputerHandoff(execution, () => () => {});
    return { calls, state, cua, execution, handoff };
  }
  const notesApp = async () => ({ identifier: "com.example.notes", schemes: ["notes"] });
  function bindNative(cua: Parameters<typeof NativeWindowHandoffTarget.bind>[0], identify: Parameters<typeof NativeWindowHandoffTarget.bind>[5] = notesApp) {
    return NativeWindowHandoffTarget.bind(cua, { pid: 41, window: 7 }, { pid: 41, window: 7 }, new AbortController().signal, encode, identify);
  }

  it("never lets a view capture stand in for a control frame, even when it finishes after one", async () => {
    const { cua, handoff, calls } = rig();
    let release: (() => void) | undefined, reached!: () => void, hold = true;
    const reaching = new Promise<void>(resolve => { reached = resolve; });
    const slow: typeof cua = async (tool, args) => {
      if (tool === "get_window_state" && hold) { hold = false; reached(); await new Promise<void>(resolve => { release = resolve; }); }
      return cua(tool, args);
    };
    void handoff.offer("chat", "call-n", guide, await bindNative(slow), new AbortController().signal);
    const offer = offerOf(handoff, "chat", "call-n");
    const viewing = handoff.view("chat", "call-n", offer);
    await reaching;
    const { controlId } = handoff.start("chat", "call-n", offer, "phone");
    const frame = await handoff.frame(controlId, "phone");
    release!();
    await expect(viewing).rejects.toThrow("private control");
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 10 })).toBe("completed");
    expect(calls.filter(call => call.tool === "click")).toHaveLength(1);
    await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: "n1", x: 10, y: 10 })).rejects.toThrow("no longer current");
    handoff.end(controlId, "phone", "stop");
  });

  it("ends native control when the Mac relocks after a dispatched input, without retrying and without revival", async () => {
    const { cua, handoff, calls } = rig();
    let relocked = false;
    const gated: typeof cua = async (tool, args) => {
      if (relocked) throw new ConsoleUnavailableError("mac_locked", "relocked");
      const result = await cua(tool, args);
      if (tool === "scroll") relocked = true;
      return result;
    };
    const ended = handoff.offer("chat", "call-n", guide, await bindNative(gated), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
    const frame = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "scroll", capture: frame.capture, x: 400, y: 400, dx: 0, dy: 3 })).toBe("outcomeUnknown");
    expect(await ended).toBe("locked");
    relocked = false;
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("does not have control");
    expect(calls.filter(call => call.tool === "scroll")).toHaveLength(1);
  });

  it("lets the iPhone tap and scroll in the exact observed window, refuses keys before dispatch, then hands the task back once", async () => {
    const { calls, cua, handoff } = rig();
    const target = await bindNative(cua);
    const back = handoff.run("chat", "call-n", guide, target, new AbortController().signal, () => {});
    const started = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
    const { controlId } = started;
    let frame = await handoff.frame(controlId, "phone");
    expect(frame).toMatchObject({ width: 800, height: 600, mimeType: "image/jpeg" });
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 150, y: 215 })).toBe("completed");
    frame = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "key", capture: frame.capture, x: 150, y: 215, key: "tab" } as never)).rejects.toThrow("Only taps and scrolls");
    expect(await handoff.input(controlId, "phone", { kind: "scroll", capture: frame.capture, x: 400, y: 400, dx: 0, dy: 3 })).toBe("completed");
    handoff.end(controlId, "phone", "handBack");
    expect(await back).toContain("handed the task back");
    expect(calls.find(call => call.tool === "click")?.args).toEqual({ pid: 41, window_id: 7, capture_id: "n1", x: 300, y: 430 });
    expect(calls.some(call => call.tool === "press_key" || call.tool === "type_text")).toBe(false);
    expect(calls.find(call => call.tool === "scroll")?.args).toMatchObject({ pid: 41, window_id: 7, x: 800, y: 800, direction: "down", amount: 3 });
    expect(calls.filter(call => call.tool === "get_window_state")).toHaveLength(3);
  });

  it("never delivers a post-input frame of a window covered or moved after the input's own check, and keeps checking before later frames", async () => {
    const { cua, handoff, state } = rig();
    const cover = { ...notes, app_name: "Other", title: "Cover", pid: 99, window_id: 9, z_index: 9 };
    let onCapture: (() => void) | undefined, hold = false, held!: () => void;
    const holding = new Promise<void>(resolve => { held = resolve; });
    const racing: typeof cua = async (tool, args, signal?: AbortSignal) => {
      if (tool === "get_window_state" && onCapture) { onCapture(); onCapture = undefined; }
      if (tool === "get_window_state" && hold) {
        hold = false; held();
        await new Promise<void>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
      }
      return cua(tool, args);
    };
    const back = handoff.run("chat", "call-n", guide, await bindNative(racing), new AbortController().signal, () => {});
    back.catch(() => {});
    const { controlId } = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
    const tap = (capture: string) => handoff.input(controlId, "phone", { kind: "tap", capture, x: 150, y: 215 });
    let frame = await handoff.frame(controlId, "phone");
    onCapture = () => { state.windows = [notes, cover]; };
    expect(await tap(frame.capture)).toBe("completed");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("covers the authorized window");
    await expect(tap(frame.capture)).rejects.toThrow("no longer current");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("covers the authorized window");
    state.windows = [notes];
    frame = await handoff.frame(controlId, "phone");
    onCapture = () => { state.windows = [{ ...notes, bounds: { ...notes.bounds, x: 300 } }]; };
    expect(await tap(frame.capture)).toBe("completed");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("authorized window changed");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("authorized window changed");
    state.windows = [notes];
    frame = await handoff.frame(controlId, "phone");
    hold = true;
    expect(await tap(frame.capture)).toBe("completed");
    await holding;
    handoff.end(controlId, "phone", "stop");
    await expect(back).rejects.toThrow("without Hand Back (stop)");
    await expect(handoff.frame(controlId, "phone")).rejects.toThrow("does not have control");
  });

  it("drops a finished post-input frame when a stale input is refused, so the next frame is fresh and bound", async () => {
    const { calls, cua, handoff } = rig();
    void handoff.offer("chat", "call-n", guide, await bindNative(cua), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
    const first = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: first.capture, x: 150, y: 215 })).toBe("completed");
    let settled = 0;
    await waitFor(() => calls.filter(call => call.tool === "list_windows").length === 6 && ++settled > 1, "the post-input capture");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: first.capture, x: 150, y: 215 })).rejects.toThrow("no longer current");
    const fresh = await handoff.frame(controlId, "phone");
    expect(calls.filter(call => call.tool === "get_window_state")).toHaveLength(3);
    expect(await handoff.input(controlId, "phone", { kind: "tap", capture: fresh.capture, x: 150, y: 215 })).toBe("completed");
    expect(calls.filter(call => call.tool === "click")).toHaveLength(2);
    handoff.end(controlId, "phone", "stop");
  });

  it("answers an input before its frame, serves that frame to the next request without another capture, and lets Hand Back or Stop cut it short", async () => {
    for (const reason of ["handBack", "stop"] as const) {
      const { calls, cua, handoff } = rig();
      let hold = false, reached!: () => void;
      const reaching = new Promise<void>(resolve => { reached = resolve; });
      const slow: typeof cua = async (tool, args, signal) => {
        if (tool === "get_window_state" && hold) {
          reached();
          await new Promise<void>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
        }
        return cua(tool, args, signal);
      };
      const back = handoff.run("chat", "call-n", guide, await bindNative(slow), new AbortController().signal, () => {});
      back.catch(() => {});
      const { controlId } = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
      let frame = await handoff.frame(controlId, "phone");
      expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 150, y: 215 })).toBe("completed");
      frame = await handoff.frame(controlId, "phone");
      expect(calls.filter(call => call.tool === "get_window_state")).toHaveLength(2);
      hold = true;
      expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 150, y: 215 })).toBe("completed");
      await reaching;
      handoff.end(controlId, "phone", reason);
      if (reason === "handBack") expect(await back).toContain("handed the task back");
      else await expect(back).rejects.toThrow("without Hand Back (stop)");
      await expect(handoff.frame(controlId, "phone")).rejects.toThrow("does not have control");
      expect(calls.filter(call => call.tool === "click")).toHaveLength(2);
    }
  });

  it("refuses browsers, substituted, moved, hidden or covered windows", async () => {
    const { cua, state, handoff } = rig();
    await expect(NativeWindowHandoffTarget.bind(cua, undefined, { pid: 41, window: 7 }, new AbortController().signal, encode, notesApp)).rejects.toThrow("latest get_window_state");
    await expect(NativeWindowHandoffTarget.bind(cua, { pid: 41, window: 8 }, { pid: 41, window: 7 }, new AbortController().signal, encode, notesApp)).rejects.toThrow("latest get_window_state");
    await expect(bindNative(cua, async () => ({ identifier: "com.apple.Safari", schemes: [] }))).rejects.toThrow("chrome tool");
    await expect(bindNative(cua, async () => ({ identifier: "com.example.notes", schemes: ["https"] }))).rejects.toThrow("chrome tool");
    await expect(bindNative(cua, async () => { throw new Error("codesign failed"); })).rejects.toThrow("no verifiable bundle identity");
    state.windows = [{ ...notes, app_name: "Safari" }];
    expect(await bindNative(cua)).toBeInstanceOf(NativeWindowHandoffTarget);
    state.windows = [notes];
    const target = await bindNative(cua);
    void handoff.offer("chat", "call-n", guide, target, new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
    const tap = async () => handoff.input(controlId, "phone", { kind: "tap", capture: (await handoff.frame(controlId, "phone")).capture, x: 10, y: 10 });
    const attempt = async (windows: Window[], message: string) => {
      const frame = await handoff.frame(controlId, "phone");
      state.windows = windows;
      await expect(handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 10 })).rejects.toThrow(message);
      state.windows = [notes];
    };
    await attempt([{ ...notes, app_name: "Other App" }], "window changed");
    await attempt([{ ...notes, bounds: { ...notes.bounds, x: 101 } }], "window changed");
    await attempt([], "not uniquely visible");
    await attempt([{ ...notes, is_on_screen: false }], "not uniquely visible");
    await attempt([{ ...notes, z_index: null }], "not uniquely visible");
    await attempt([notes, { ...notes, app_name: "Overlay", pid: 99, window_id: 9, z_index: 6 }], "covers");
    await attempt([notes, { ...notes, app_name: "Panel", pid: 99, window_id: 9, z_index: null, layer: 3 }], "covers");
    await attempt([notes, { ...notes, app_name: "Tie", pid: 99, window_id: 9, z_index: 5 }], "covers");
    await attempt([notes, { ...notes, app_name: "Badge", pid: 99, window_id: 9, z_index: 1, layer: 25 }], "covers");
    await attempt([notes, { ...notes, app_name: "Broken", pid: 99, window_id: 9, bounds: undefined as never }], "covers");
    await attempt([notes, { ...notes, app_name: "Unknown state", pid: 99, window_id: 9, z_index: 9, is_on_screen: undefined as never }], "covers");
    state.windows = [notes, { ...notes, app_name: "Elsewhere", pid: 99, window_id: 9, z_index: 9, bounds: { x: 2000, y: 0, width: 100, height: 100 } }, { ...notes, window_id: 11, pid: 98, app_name: "Behind", z_index: 1 },
      { ...notes, window_id: 12, pid: 97, app_name: "Desktop", z_index: 0, layer: -2147483624, bounds: { x: 0, y: 0, width: 4000, height: 3000 } }];
    expect(await tap()).toBe("completed");
    state.windows = [notes];
    expect(await tap()).toBe("completed");
  });

  it("refuses any keyboard input before dispatch, even into a secure field", async () => {
    const { calls, cua, handoff } = rig();
    void handoff.offer("chat", "call-n", guide, await bindNative(cua), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-n", offerOf(handoff, "chat", "call-n"), "phone");
    const rpc = handoffRpc(handoff, { log: () => {} });
    const frame = await handoff.frame(controlId, "phone");
    await expect(rpc["computer.handoff.input"]!.handle({ commandId: "forged-native", controlId, input: { kind: "text", capture: frame.capture, x: 150, y: 215, text: "CANARY-native" } },
      { client: "c", identity: "phone", isLocal: false })).rejects.toThrow();
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: frame.capture, x: 150, y: 215, text: "CANARY-native" } as never)).rejects.toThrow("Only taps and scrolls");
    expect(calls.some(call => call.tool === "type_text" || call.tool === "press_key")).toBe(false);
    expect(JSON.stringify(calls)).not.toContain("CANARY");
  });
});
