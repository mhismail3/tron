import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { CommandReceiptStore } from "../transport/command-receipts.js";
import { ConsoleGate } from "../machine/console-probe.js";
import { LockedUse } from "../machine/locked-use.js";
import type { HandoffTarget } from "../machine/chrome-handoff.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChromeHandoffTarget, encodeJpeg } from "../machine/chrome-handoff.js";
import { ComputerExecution } from "./computer-execution.js";
import { ComputerHandoff } from "./computer-handoff.js";
import { handoffRpc } from "./computer-handoff-rpc.js";

describe("iPhone hand-off of the Tron Chrome window", () => {
  type Window = { app_name: string; pid: number; window_id: number; is_on_screen: boolean; bounds: { x: number; y: number; width: number; height: number } };
  const shown: Window = { app_name: "Google Chrome", pid: 1, window_id: 2, is_on_screen: true, bounds: { x: 0, y: 0, width: 1000, height: 800 } };
  const session = { sessionId: () => "chat", taskStopSignal: () => undefined, requestChange: undefined } as never;
  function rig() {
    const sent: string[] = [];
    const state = { activeTab: 7, windows: [shown] as Window[], typed: [] as string[], keys: [] as string[], clicks: [] as Array<Record<string, unknown>>, editable: true,
      url: "https://example.com/", documentId: "doc-1", fieldRole: "AXSecureTextField", fieldLabel: "Password", webArea: true, origin: { x: 0, y: 0 }, axRelative: false, truncated: false, secure: true, fieldId: "field-a", fieldRect: { x: 100, y: 100, width: 300, height: 40 } };
    const bridge = { request: async (op: string) => {
      sent.push(op);
      if (op !== "binding") throw new Error(`unexpected ${op}`);
      if (state.activeTab !== 7) throw new Error("The Tron tab is not the active, focused tab");
      return { tab: 7, windowId: 100, groupId: 5, documentId: state.documentId, url: state.url, window: { left: state.origin.x, top: state.origin.y, width: 1000, height: 800 },
        innerWidth: 1000, innerHeight: 700, zoom: 1, editable: state.editable, secure: state.editable && state.secure, fieldId: state.editable ? state.fieldId : null, fieldRect: state.editable ? state.fieldRect : null };
    } };
    let captures = 0;
    const labels = new Map<string, string>();
    const cua = async (tool: string, args: Record<string, unknown>) => {
      sent.push(`cua:${tool}`);
      if (tool === "list_windows") return { status: "completed", output: { windows: state.windows.map(entry => ({ ...entry, bounds: { ...entry.bounds, x: entry.bounds.x + state.origin.x, y: entry.bounds.y + state.origin.y } })) } };
      if (tool === "get_window_state") {
        const snapshot = ++captures;
        labels.set(`s${snapshot}:1`, state.fieldLabel);
        const at = state.axRelative ? { x: 0, y: 0 } : state.origin;
        const elements = [...(state.webArea ? [{ role: "AXWebArea", frame: { x: at.x, y: at.y + 100, w: 1000, h: 700 } }] : []),
          { role: "AXGroup", element_token: `s${snapshot}:0`, frame: { x: at.x + 100, y: at.y + 200, w: 300, h: 40 } },
          { role: state.fieldRole, label: state.fieldLabel, element_token: `s${snapshot}:1`, frame: { x: at.x + 100, y: at.y + 200, w: 300, h: 40 } }];
        return { status: "completed", output: { capture_id: `c${snapshot}`, screenshot_width: 2000, screenshot_height: 1600, elements, truncated: state.truncated },
          ...(args.include_screenshot === false ? {} : { image: { data: "AAAA", mimeType: "image/png" } }) };
      }
      if ((tool === "type_text" || tool === "press_key") && labels.get(String(args.element_token)) !== state.fieldLabel) return { status: "refused", output: { error: "stale_element_token" } };
      if (tool === "type_text") { expect(args.element_token).toBe(`s${captures}:1`); state.typed.push(String(args.text)); }
      if (tool === "press_key") { expect(args.element_token).toBe(`s${captures}:1`); state.keys.push(String(args.key)); }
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
    const handoff = new ComputerHandoff(execution, (expire, kind) => { const list = kind === "lease" ? leases : offers; list.push(expire); return () => { const at = list.indexOf(expire); if (at >= 0) list.splice(at, 1); }; });
    const expire = () => { for (const fire of leases.splice(0)) fire(); };
    const expireOffers = () => { for (const fire of offers.splice(0)) fire(); };
    const offer = async (cancel = new AbortController()) => {
      const ended = handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, cancel.signal, encode), cancel.signal);
      return { ended, cancel, ...handoff.start("chat", "call-1", "phone") };
    };
    const select = async (controlId: string) => {
      const frame = await handoff.frame(controlId, "phone");
      expect(await handoff.input(controlId, "phone", { kind: "tap", capture: frame.capture, x: 150, y: 210 })).toBe("completed");
    };
    return { sent, state, bridge, cua, execution, handoff, offer, work, expire, leases, expireOffers, select };
  }
  const encode = async (png: Buffer) => ({ data: png, mimeType: "image/jpeg", width: 1000, height: 800 });
  const agent = (execution: ComputerExecution, source = Symbol()) =>
    execution.run(session, source, new AbortController().signal, undefined, async (_signal, continuing) => continuing);

  it("pauses the agent's offer, excludes every agent operation while the iPhone holds the Mac and continues once after Hand Back", async () => {
    const { execution, handoff, offer, state } = rig();
    const source = Symbol();
    expect(await agent(execution, source)).toBe(false);
    expect(() => handoff.start("chat", "call-1", "phone")).toThrow("not offering");
    const { controlId, ended } = await offer();
    expect(() => handoff.start("chat", "call-0", "other")).toThrow();
    await expect(agent(execution, source)).rejects.toThrow("user has control");
    await expect(agent(execution)).rejects.toThrow("user has control");
    expect(() => handoff.start("chat", "call-1", "other")).toThrow("Another iPhone");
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
    void handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    let finish!: () => void;
    const running = execution.run(session, Symbol(), new AbortController().signal, undefined, () => new Promise<void>(resolve => { finish = resolve; }));
    expect(() => handoff.start("chat", "call-1", "phone")).toThrow("busy");
    finish();
    await running;
    expect(handoff.start("chat", "call-1", "phone").controlId).toBeTypeOf("string");
  });

  it("binds every input to the latest frame and needs a new frame after each input", async () => {
    const { sent, state, handoff, offer, select } = rig();
    const { controlId } = await offer();
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: "c0", x: 10, y: 150 })).rejects.toThrow("no longer current");
    const first = await handoff.frame(controlId, "phone");
    const second = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: first.capture, x: 10, y: 150 })).rejects.toThrow("no longer current");
    const third = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: third.capture, x: 2000, y: 1 })).rejects.toThrow("outside the frame");
    const fourth = await handoff.frame(controlId, "phone");
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: fourth.capture, x: 150, y: 210, text: "secret\n" })).rejects.toThrow("printable");
    await select(controlId);
    const fifth = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "text", capture: fifth.capture, x: 150, y: 210, text: "hunter2" })).toBe("completed");
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: fifth.capture, x: 150, y: 210, text: "hunter2" })).rejects.toThrow("no longer current");
    expect(state.typed).toEqual(["hunter2"]);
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
    }, 7, new AbortController().signal, encode);
    void handoff.offer("chat", "call-1", target, new AbortController().signal);
    const again = handoff.start("chat", "call-1", "phone");
    frame = await handoff.frame(again.controlId, "phone");
    expect(await handoff.input(again.controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).toBe("outcomeUnknown");
    expect(sent.filter(entry => entry === "cua:click")).toHaveLength(1);
  });

  it("fails closed when the iPhone goes silent or the agent is stopped, never resuming as handed back", async () => {
    const { execution, handoff, offer, expire } = rig();
    const silent = await offer();
    const frame = await handoff.frame(silent.controlId, "phone");
    expire();
    expect(await silent.ended).toBe("disconnected");
    await expect(handoff.input(silent.controlId, "phone", { kind: "tap", capture: frame.capture, x: 10, y: 150 })).rejects.toThrow("does not have control");
    expect(await agent(execution)).toBe(false);
    const idle = await offer();
    expire();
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
    }, 7, new AbortController().signal, encode);
    const ended = handoff.offer("chat", "call-1", slow, new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", "phone");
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
    const unclaimed = handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    expireOffers();
    expect(await unclaimed).toBe("expired");
    expect(() => handoff.start("chat", "call-1", "phone")).toThrow("not offering");
    const held = handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", "phone");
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

  it("types only into the password field the user tapped on this page, bound to its element, refusing swaps and focus changes", async () => {
    const { handoff, offer, state, sent, select } = rig();
    const { controlId } = await offer();
    const next = async () => (await handoff.frame(controlId, "phone")).capture;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 50 })).rejects.toThrow("not in the page");
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-0" })).rejects.toThrow("No single field you tapped");
    await select(controlId);
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 600, y: 210, text: "CANARY-1" })).rejects.toThrow("No single field you tapped");
    await select(controlId);
    state.editable = false;
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-2" })).rejects.toThrow("No single field you tapped");
    state.editable = true;
    await select(controlId);
    state.secure = false;
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-3" })).rejects.toThrow("only into password fields");
    state.secure = true; state.fieldRole = "AXTextField";
    await select(controlId);
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-3b" })).rejects.toThrow("only into password fields");
    await select(controlId);
    expect(await handoff.input(controlId, "phone", { kind: "key", capture: await next(), x: 150, y: 210, key: "tab" })).toBe("completed");
    await expect(handoff.input(controlId, "phone", { kind: "key", capture: await next(), x: 150, y: 210, key: "tab" })).rejects.toThrow("No single field you tapped");
    state.fieldRole = "AXSecureTextField";
    await select(controlId);
    const swapped = await next();
    state.fieldLabel = "Card number";
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: swapped, x: 150, y: 210, text: "CANARY-4" })).rejects.toThrow("Mac input refused");
    state.fieldLabel = "Password";
    await select(controlId);
    const replaced = await next();
    state.fieldId = "field-b";
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: replaced, x: 150, y: 210, text: "CANARY-4a" })).rejects.toThrow("No single field you tapped");
    await select(controlId);
    state.fieldRect = { x: -500, y: 100, width: 300, height: 40 };
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-4d" })).rejects.toThrow("focused field is not the one under that point");
    state.fieldRect = { x: 100, y: 100, width: 300, height: 40 };
    await select(controlId);
    expect(await handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-4c" })).toBe("completed");
    state.documentId = "doc-2";
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-4b" })).rejects.toThrow("No single field you tapped");
    state.webArea = false;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 150 })).rejects.toThrow("not in the page");
    state.webArea = true;
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "a\u202Eb" })).rejects.toThrow("printable");
    await expect(handoff.input(controlId, "phone", { kind: "scroll", capture: await next(), x: 10, y: 150, dx: 1, dy: 1 })).rejects.toThrow("one axis");
    await expect(handoff.input(controlId, "phone", { kind: "key", capture: await next(), x: 150, y: 210, key: "cmd+w" })).rejects.toThrow("Unsupported key");
    await expect(handoff.input(controlId, "phone", { kind: "drag", capture: await next() } as never)).rejects.toThrow("Unsupported input");
    expect(await handoff.input(controlId, "phone", { kind: "scroll", capture: await next(), x: 10, y: 150, dx: 0, dy: -3 })).toBe("completed");
    await select(controlId);
    expect(await handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-5" })).toBe("completed");
    expect(state.keys).toEqual(["tab"]);
    state.truncated = true;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 150 })).rejects.toThrow("not in the page");
    expect(state.typed).toEqual(["CANARY-4c", "CANARY-5"]);
    expect(sent.filter(op => op === "binding").length).toBeGreaterThan(10);
  });

  it("forgets the tapped field when any later input is refused before dispatch", async () => {
    const { handoff, offer, select } = rig();
    const { controlId } = await offer();
    await select(controlId);
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: (await handoff.frame(controlId, "phone")).capture, x: 10, y: 50 })).rejects.toThrow("not in the page");
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: (await handoff.frame(controlId, "phone")).capture, x: 150, y: 210, text: "CANARY-8" })).rejects.toThrow("No single field you tapped");
  });

  it("locates the page only when Cua's web area matches the binding's viewport in screen points, wherever the window is", async () => {
    const { handoff, offer, state, select } = rig();
    state.origin = { x: 200, y: 100 };
    const { controlId } = await offer();
    const next = async () => (await handoff.frame(controlId, "phone")).capture;
    await select(controlId);
    expect(await handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-6" })).toBe("completed");
    state.axRelative = true;
    await expect(handoff.input(controlId, "phone", { kind: "tap", capture: await next(), x: 10, y: 150 })).rejects.toThrow("not in the page");
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: await next(), x: 150, y: 210, text: "CANARY-7" })).rejects.toThrow("not in the page");
    expect(state.typed).toEqual(["CANARY-6"]);
  });

  it("reports a driver failure after dispatch as an unknown effect, never as an error to retry", async () => {
    const { handoff, bridge, cua, select } = rig();
    const failing = await ChromeHandoffTarget.bind(bridge, async (tool, args) => {
      if (tool === "type_text") throw new Error("driver went away");
      return cua(tool, args);
    }, 7, new AbortController().signal, encode);
    void handoff.offer("chat", "call-1", failing, new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", "phone");
    await select(controlId);
    const frame = await handoff.frame(controlId, "phone");
    expect(await handoff.input(controlId, "phone", { kind: "text", capture: frame.capture, x: 150, y: 210, text: "hunter2" })).toBe("outcomeUnknown");
  });

  it("refuses input after a same-tab navigation, and never publishes a frame captured as control ended", async () => {
    const { handoff, offer, state, bridge, cua } = rig();
    const { controlId } = await offer();
    const frame = await handoff.frame(controlId, "phone");
    state.url = "https://elsewhere.example/login";
    await expect(handoff.input(controlId, "phone", { kind: "text", capture: frame.capture, x: 150, y: 210, text: "hunter2" })).rejects.toThrow("page changed");
    expect(state.typed).toEqual([]);
    handoff.end(controlId, "phone", "stop");
    let release!: () => void, asked!: () => void;
    const asking = new Promise<void>(resolve => { asked = resolve; });
    let bindings = 0;
    const late = await ChromeHandoffTarget.bind({ request: async op => {
      if (op === "binding" && ++bindings === 3) { asked(); await new Promise<void>(resolve => { release = resolve; }); }
      return bridge.request(op);
    } }, cua, 7, new AbortController().signal, encode);
    void handoff.offer("chat", "call-1", late, new AbortController().signal);
    const second = handoff.start("chat", "call-1", "phone");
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
    const stopped = handoff.run("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal, () => { execution.halt("chat"); aborted += 1; });
    handoff.end(handoff.start("chat", "call-1", "phone").controlId, "phone", "stop");
    await expect(stopped).rejects.toThrow("without Hand Back (stop)");
    expect(aborted).toBe(1);
    await expect(chrome("snapshot")).rejects.toThrow("without Hand Back");
    await expect(agent(execution)).rejects.toThrow("without Hand Back");
    expect(await chrome("snapshot", "other-chat")).toBe("snapshot");
    execution.resume("chat");
    const back = handoff.run("chat", "call-2", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal, () => { aborted += 1; });
    handoff.end(handoff.start("chat", "call-2", "phone").controlId, "phone", "handBack");
    expect(await back).toContain("handed the task back");
    expect(aborted).toBe(1);
    await expect(chrome("press")).rejects.toThrow("new Chrome snapshot");
    expect(await chrome("snapshot", "other-chat")).toBe("snapshot");
    const other = handoff.run("other-chat", "call-3", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal, () => {});
    handoff.end(handoff.start("other-chat", "call-3", "phone").controlId, "phone", "handBack");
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
    void handoff.offer("chat", "call-new", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    expect(() => handoff.start("chat", "call-old", "phone")).toThrow("not offering");
    const moving = await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, async png => {
      state.documentId = "doc-2";
      return encode(png);
    });
    await expect(moving.frame(new AbortController().signal)).rejects.toThrow("changed during the capture");
  });

  it("serves control only to a paired iPhone and keeps frames out of command receipts", async () => {
    const { handoff, bridge, cua, execution, state, select } = rig();
    const logs: Array<Record<string, unknown> | undefined> = [];
    const rpc = handoffRpc(handoff, { log: (_level, _message, metadata) => logs.push(metadata) });
    const phone = { client: "c", identity: "phone", isLocal: false };
    await expect(rpc["computer.handoff.start"]!.handle({ commandId: "command-1", sessionId: "chat", toolCallId: "call-1" }, { ...phone, isLocal: true })).rejects.toThrow("paired iPhone");
    await expect(rpc["computer.handoff.start"]!.handle({ commandId: "command-1", sessionId: "chat", toolCallId: "call-1" }, phone)).rejects.toThrow("not offering");
    const ended = handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    const { controlId } = await rpc["computer.handoff.start"]!.handle({ commandId: "command-2", sessionId: "chat", toolCallId: "call-1" }, phone) as { controlId: string };
    expect(rpc["computer.handoff.frame"]!.kind).toBe("read");
    const frame = await rpc["computer.handoff.frame"]!.handle({ controlId }, phone) as { capture: string };
    await expect(rpc["computer.handoff.input"]!.handle({ commandId: "command-3", controlId, input: { kind: "tap", capture: frame.capture, x: 1, y: 1, z: 1 } }, phone)).rejects.toThrow("z");
    await select(controlId);
    const next = await rpc["computer.handoff.frame"]!.handle({ controlId }, phone) as { capture: string };
    expect(await rpc["computer.handoff.input"]!.handle({ commandId: "command-4", controlId, input: { kind: "key", capture: next.capture, x: 150, y: 210, key: "tab" } }, phone)).toEqual({ outcome: "completed" });
    await select(controlId);
    const spaced = await rpc["computer.handoff.frame"]!.handle({ controlId }, phone) as { capture: string };
    expect(await rpc["computer.handoff.input"]!.handle({ commandId: "command-7", controlId, input: { kind: "text", capture: spaced.capture, x: 150, y: 210, text: " pa ss " } }, phone)).toEqual({ outcome: "completed" });
    expect(state.typed).toEqual([" pa ss "]);
    await expect(rpc["computer.handoff.end"]!.handle({ commandId: "command-5", controlId, reason: "handBack" }, { ...phone, identity: "other" })).rejects.toThrow("does not have control");
    expect(await rpc["computer.handoff.end"]!.handle({ commandId: "command-6", controlId, reason: "handBack" }, phone)).toEqual({ ended: true });
    expect(await ended).toBe("handBack");
    expect(await agent(execution)).toBe(false);
    expect(logs.map(entry => entry?.code)).toEqual(["start:refused", "start:completed", "frame:completed", "input:refused", "frame:completed", "input:completed", "frame:completed", "input:completed", "end:refused", "end:completed"]);
    expect(JSON.stringify(logs)).not.toContain(frame.capture);
  });

  it("pauses agent capture through the shared console gate while an iPhone holds control, for any capture that overlapped it and briefly after", async () => {
    const { bridge, cua } = rig();
    const gate = new ConsoleGate(async () => {}, new LockedUse("/nonexistent"));
    const handoff = new ComputerHandoff(new ComputerExecution(() => ({ settle() {} })), undefined, () => gate.holdPrivate());
    const before = gate.observable();
    const ended = handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    const { controlId } = handoff.start("chat", "call-1", "phone");
    expect(() => gate.observable()).toThrow("capture is paused");
    handoff.end(controlId, "phone", "handBack");
    expect(await ended).toBe("handBack");
    expect(() => before()).toThrow("capture is paused");
    expect(() => gate.observable()).toThrow("shortly after");
  });

  it("ends control at once when the iPhone's connection closes or its device is revoked", async () => {
    const { handoff, bridge, cua, execution } = rig();
    const rpc = handoffRpc(handoff, { log: () => {} });
    const connection = new AbortController();
    const ended = handoff.offer("chat", "call-1", await ChromeHandoffTarget.bind(bridge, cua, 7, new AbortController().signal, encode), new AbortController().signal);
    const { controlId } = await rpc["computer.handoff.start"]!.handle({ commandId: "command-1", sessionId: "chat", toolCallId: "call-1" },
      { client: "c", identity: "phone", isLocal: false, lifetime: connection.signal }) as { controlId: string };
    await expect(agent(execution)).rejects.toThrow("user has control");
    connection.abort();
    expect(await ended).toBe("disconnected");
    await expect(rpc["computer.handoff.frame"]!.handle({ controlId }, { client: "c", identity: "phone", isLocal: false })).rejects.toThrow("does not have control");
    expect(await agent(execution)).toBe(false);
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
        tab: 7,
        async frame(): Promise<ComputerHandoffFrame> {
          frameNumber += 1;
          return { capture: `capture-${frameNumber}`, data: "aW1hZ2U=", mimeType: "image/jpeg", width: 10, height: 10 };
        },
        async input(input) {
          inputs.push(input);
          return "completed";
        },
      };
      const execution = new ComputerExecution(() => ({ settle() {} }));
      const handoff = new ComputerHandoff(execution, () => () => {});
      const offer = handoff.offer("chat", "call-1", target, new AbortController().signal);
      const { controlId } = handoff.start("chat", "call-1", identity);
      const handlers = handoffRpc(handoff, { log() {} } as never);
      const context = { identity, isLocal: false } as never;
      const inputHandler = handlers["computer.handoff.input"];
      const frameHandler = handlers["computer.handoff.frame"];
      const frame = await frameHandler.handle({ controlId, commandId: "frame-command-1" }, context) as ComputerHandoffFrame;
      const commandId = "input-command-1";
      const params = { controlId, commandId, input: { kind: "text", capture: frame.capture, x: 2, y: 3, text: canary } };
      const dispatch = () => inputHandler.handle(params, context) as Promise<{ outcome: string }>;
      const first = await receipts.execute(identity, "computer.handoff.input", commandId, dispatch);
      const replay = await receipts.execute(identity, "computer.handoff.input", commandId, dispatch);
      expect(first).toEqual({ outcome: "completed" });
      expect(replay).toEqual(first);
      expect(inputs).toEqual([params.input]);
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
