import type { ChromeBridge } from "./chrome-bridge.js";
import { chromeWindowAt } from "./chrome-operator.js";
import type { ComputerHandoffFrame as HandoffFrame, ComputerHandoffInput as HandoffInput } from "../protocol/types.js";

export type HandoffOutcome = "completed" | "outcomeUnknown";
export interface HandoffTarget {
  frame(signal: AbortSignal): Promise<HandoffFrame>;
  input(input: HandoffInput, frame: HandoffFrame, signal: AbortSignal): Promise<HandoffOutcome>;
}

type Cua = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: string; output: unknown; image?: { data: string; mimeType: string } }>;
type Bounds = { left: number; top: number; width: number; height: number };
type Active = { window: Bounds; keyWindow: boolean; target: unknown };
type Bound = { tab: number; bounds: Bounds; pid: number; window: number };

export class ChromeHandoffTarget implements HandoffTarget {
  private constructor(private readonly bridge: Pick<ChromeBridge, "request">, private readonly cua: Cua, private readonly bound: Bound) {}

  static async bind(bridge: Pick<ChromeBridge, "request">, cua: Cua, tab: number, signal: AbortSignal): Promise<ChromeHandoffTarget> {
    const placement = await bridge.request("active", { tab }) as Active;
    if (!placement.keyWindow) throw new Error("The Tron Chrome window is not the focused Chrome window; control was not started");
    const { pid, window } = await chromeWindowAt(cua, placement.window, signal);
    const target = new ChromeHandoffTarget(bridge, cua, { tab, bounds: placement.window, pid, window });
    await target.showing();
    return target;
  }

  async frame(signal: AbortSignal): Promise<HandoffFrame> {
    await this.continuous(signal);
    const state = await this.cua("get_window_state", { pid: this.bound.pid, window_id: this.bound.window, max_elements: 1, include_screenshot: true }, signal);
    const output = state.output as { capture_id?: unknown; screenshot_width?: unknown; screenshot_height?: unknown };
    if (state.status !== "completed" || !state.image || typeof output.capture_id !== "string" || !output.capture_id
      || typeof output.screenshot_width !== "number" || typeof output.screenshot_height !== "number") {
      throw new Error("The authorized Chrome window could not be captured");
    }
    await this.showing();
    return { capture: output.capture_id, data: state.image.data, mimeType: state.image.mimeType, width: output.screenshot_width, height: output.screenshot_height };
  }

  async input(input: HandoffInput, frame: HandoffFrame, signal: AbortSignal): Promise<HandoffOutcome> {
    await this.continuous(signal);
    const { pid, window } = this.bound;
    if (input.kind === "text" || input.kind === "key") {
      const active = await this.bridge.request("active", { tab: this.bound.tab }) as Active;
      if (!active.keyWindow || active.target === null || !same(active.window, this.bound.bounds)) {
        throw new Error("Focus is not in the authorized tab's page; nothing was typed. Tap the field first");
      }
      await this.continuous(signal);
    }
    let result: { status: string };
    try {
      result = input.kind === "tap" ? await this.cua("click", { pid, window_id: window, capture_id: frame.capture, x: input.x, y: input.y }, signal)
        : input.kind === "scroll" ? await this.cua("scroll", { pid, window_id: window, x: input.x, y: input.y,
          direction: input.dy ? (input.dy > 0 ? "down" : "up") : (input.dx > 0 ? "right" : "left"), amount: Math.abs(input.dy || input.dx) }, signal)
        : input.kind === "text" ? await this.cua("type_text", { pid, text: input.text, delay_ms: 40 }, signal)
        : await this.cua("press_key", { pid, key: input.key === "enter" ? "return" : input.key }, signal);
    } catch { return "outcomeUnknown"; }
    if (result.status === "refused") throw new Error("Mac input refused; nothing is known to have been sent");
    try { await this.showing(); }
    catch { return "outcomeUnknown"; }
    return result.status === "completed" ? "completed" : "outcomeUnknown";
  }

  private async continuous(signal: AbortSignal): Promise<void> {
    await this.showing();
    const { pid, window } = await chromeWindowAt(this.cua, this.bound.bounds, signal);
    if (pid !== this.bound.pid || window !== this.bound.window) throw new Error("The authorized Chrome window changed; nothing was sent");
  }

  private async showing(): Promise<void> {
    const tabs = await this.bridge.request("tabs", {}) as Array<{ tab: number; active: boolean }>;
    if (!Array.isArray(tabs) || !tabs.some(tab => tab.tab === this.bound.tab && tab.active === true)) {
      throw new Error("The authorized Tron tab is no longer the active tab; nothing was sent");
    }
  }
}

function same(a: Bounds, b: Bounds): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}
