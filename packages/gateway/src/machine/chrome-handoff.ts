import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromeWindowAt } from "./chrome-operator.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";

export type HandoffOutcome = "completed" | "outcomeUnknown";
export type HandoffFrameRef = { capture: string; width: number; height: number };
export interface HandoffTarget {
  readonly tab: number;
  frame(signal: AbortSignal): Promise<ComputerHandoffFrame>;
  input(input: ComputerHandoffInput, frame: HandoffFrameRef, signal: AbortSignal): Promise<HandoffOutcome>;
}
type HandoffEncode = (png: Buffer, signal: AbortSignal) => Promise<{ data: Buffer; mimeType: string; width: number; height: number }>;

type Cua = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: string; output: unknown; image?: { data: string; mimeType: string } }>;
type Bridge = { request(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> };
type Bounds = { left: number; top: number; width: number; height: number };
type Active = { window: Bounds; keyWindow: boolean; target: unknown };
type Bound = { tab: number; bounds: Bounds; pid: number; window: number };
type Shown = { capture: string; url: string; scaleX: number; scaleY: number };

const run = promisify(execFile);
export const encodeJpeg: HandoffEncode = async (png, signal) => {
  const directory = await mkdtemp(join(tmpdir(), "tron-handoff-"));
  try {
    await writeFile(join(directory, "f.png"), png, { mode: 0o600 });
    await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "60", "-Z", "1440", join(directory, "f.png"), "--out", join(directory, "f.jpg")],
      { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
    const { stdout } = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", join(directory, "f.jpg")], { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
    const width = Number(/pixelWidth: (\d+)/u.exec(stdout)?.[1]), height = Number(/pixelHeight: (\d+)/u.exec(stdout)?.[1]);
    const data = await readFile(join(directory, "f.jpg"));
    if (!(width > 0 && height > 0) || data.byteLength > 600 * 1024) throw new Error("The Chrome frame could not be bounded");
    return { data, mimeType: "image/jpeg", width, height };
  } finally { await rm(directory, { recursive: true, force: true }); }
};

export class ChromeHandoffTarget implements HandoffTarget {
  private shown: Shown | undefined;
  get tab(): number { return this.bound.tab; }

  private constructor(private readonly bridge: Bridge, private readonly cua: Cua, private readonly encode: HandoffEncode, private readonly bound: Bound) {}

  static async bind(bridge: Bridge, cua: Cua, tab: number, signal: AbortSignal, encode: HandoffEncode = encodeJpeg): Promise<ChromeHandoffTarget> {
    const placement = await bridge.request("active", { tab }, signal) as Active;
    if (!placement.keyWindow) throw new Error("The Tron Chrome window is not the focused Chrome window; control was not started");
    const { pid, window } = await chromeWindowAt(cua, placement.window, signal);
    const target = new ChromeHandoffTarget(bridge, cua, encode, { tab, bounds: placement.window, pid, window });
    await target.showing(signal);
    return target;
  }

  async frame(signal: AbortSignal): Promise<ComputerHandoffFrame> {
    this.shown = undefined;
    const before = await this.continuous(signal);
    const state = await this.cua("get_window_state", { pid: this.bound.pid, window_id: this.bound.window, max_elements: 1, include_screenshot: true }, signal);
    const output = state.output as { capture_id?: unknown; screenshot_width?: unknown; screenshot_height?: unknown };
    if (state.status !== "completed" || !state.image || typeof output.capture_id !== "string" || !output.capture_id
      || typeof output.screenshot_width !== "number" || typeof output.screenshot_height !== "number") {
      throw new Error("The authorized Chrome window could not be captured");
    }
    const encoded = await this.encode(Buffer.from(state.image.data, "base64"), signal);
    const url = await this.showing(signal);
    if (url !== before) throw new Error("The page changed during the capture; take another frame");
    this.shown = { capture: output.capture_id, url, scaleX: output.screenshot_width / encoded.width, scaleY: output.screenshot_height / encoded.height };
    return { capture: output.capture_id, data: encoded.data.toString("base64"), mimeType: encoded.mimeType, width: encoded.width, height: encoded.height };
  }

  async input(input: ComputerHandoffInput, frame: HandoffFrameRef, signal: AbortSignal): Promise<HandoffOutcome> {
    const shown = this.shown;
    this.shown = undefined;
    if (!shown || shown.capture !== frame.capture) throw new Error("That frame is no longer current; nothing was sent");
    await this.continuous(signal, shown.url);
    const { pid, window } = this.bound;
    if (input.kind === "text" || input.kind === "key") {
      const active = await this.bridge.request("active", { tab: this.bound.tab }, signal) as Active;
      if (!active.keyWindow || active.target === null || !same(active.window, this.bound.bounds)) {
        throw new Error("Focus is not in the authorized tab's page; nothing was typed. Tap the field first");
      }
      await this.continuous(signal, shown.url);
    }
    const at = (x: number, y: number) => ({ x: Math.round(x * shown.scaleX), y: Math.round(y * shown.scaleY) });
    let result: { status: string };
    try {
      result = input.kind === "tap" ? await this.cua("click", { pid, window_id: window, capture_id: frame.capture, ...at(input.x, input.y) }, signal)
        : input.kind === "scroll" ? await this.cua("scroll", { pid, window_id: window, ...at(input.x, input.y),
          direction: input.dy ? (input.dy > 0 ? "down" : "up") : (input.dx > 0 ? "right" : "left"), amount: Math.abs(input.dy || input.dx) }, signal)
        : input.kind === "text" ? await this.cua("type_text", { pid, text: input.text, delay_ms: 40 }, signal)
        : await this.cua("press_key", { pid, key: input.key === "enter" ? "return" : input.key }, signal);
    } catch { return "outcomeUnknown"; }
    if (result.status === "refused") throw new Error("Mac input refused; nothing is known to have been sent");
    try { await this.showing(signal); }
    catch { return "outcomeUnknown"; }
    return result.status === "completed" ? "completed" : "outcomeUnknown";
  }

  private async continuous(signal: AbortSignal, url?: string): Promise<string> {
    const current = await this.showing(signal);
    if (url !== undefined && current !== url) throw new Error("The page changed since that frame; nothing was sent");
    const { pid, window } = await chromeWindowAt(this.cua, this.bound.bounds, signal);
    if (pid !== this.bound.pid || window !== this.bound.window) throw new Error("The authorized Chrome window changed; nothing was sent");
    return current;
  }

  private async showing(signal: AbortSignal): Promise<string> {
    const tabs = await this.bridge.request("tabs", {}, signal) as Array<{ tab: number; active: boolean; url?: unknown }>;
    const tab = Array.isArray(tabs) ? tabs.find(entry => entry.tab === this.bound.tab && entry.active === true) : undefined;
    if (!tab || typeof tab.url !== "string") throw new Error("The authorized Tron tab is no longer the active tab; nothing was sent");
    return tab.url;
  }
}

function same(a: Bounds, b: Bounds): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}
