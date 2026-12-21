import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";
import { ConsoleUnavailableError } from "./console-probe.js";
import { encodeJpeg, type HandoffFrameRef, type HandoffOutcome, type HandoffTarget } from "./chrome-handoff.js";

type Cua = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: string; output: unknown; image?: { data: string; mimeType: string } }>;
type Encode = (png: Buffer, signal: AbortSignal) => Promise<{ data: Buffer; mimeType: string; width: number; height: number }>;
type Bounds = { x: number; y: number; width: number; height: number };
type Window = { app_name?: unknown; title?: unknown; pid?: unknown; window_id?: unknown; is_on_screen?: unknown; bounds?: Bounds; z_index?: unknown; layer?: unknown };
type Bound = { pid: number; window: number; app: string; bounds: Bounds };
type Shown = { capture: string; scaleX: number; scaleY: number };

export type Identify = (pid: number, signal: AbortSignal) => Promise<{ identifier: string; schemes: string[] }>;

const BROWSERS = /^(com\.google\.chrome|org\.chromium|com\.apple\.safari|com\.apple\.safaritechnologypreview|org\.mozilla|com\.microsoft\.edge|com\.brave|company\.thebrowser|com\.operasoftware|com\.vivaldi|com\.kagi|com\.duckduckgo|org\.torproject|app\.zen-browser|com\.openai\.atlas)/iu;
const run = promisify(execFile);

export const identifyProcess: Identify = async (pid, signal) => {
  const options = { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } };
  const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", String(pid)], options);
  await run("/usr/bin/codesign", ["--verify", "-R=anchor apple generic", String(pid)], options);
  const field = (name: string) => new RegExp(`^${name}=(.+)$`, "mu").exec(stderr)?.[1];
  const executable = field("Executable"), identifier = field("Identifier");
  const bundle = executable && /^(.+?\.app)\/Contents\/MacOS\/[^/]+$/u.exec(executable)?.[1];
  if (!bundle || !identifier) throw new Error("That window's app has no verifiable bundle identity; nothing was offered");
  const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", `${bundle}/Contents/Info.plist`], options);
  const info = JSON.parse(stdout) as { CFBundleIdentifier?: unknown; CFBundleURLTypes?: Array<{ CFBundleURLSchemes?: unknown }> };
  const schemes = (Array.isArray(info.CFBundleURLTypes) ? info.CFBundleURLTypes : []).flatMap(type => Array.isArray(type.CFBundleURLSchemes) ? type.CFBundleURLSchemes : [])
    .filter((scheme): scheme is string => typeof scheme === "string").map(scheme => scheme.toLowerCase());
  if (schemes.includes("http") || schemes.includes("https") || BROWSERS.test(identifier)) return { identifier, schemes };
  if (info.CFBundleIdentifier !== identifier) {
    throw new Error("That window's app has no verifiable bundle identity; nothing was offered");
  }
  return { identifier, schemes };
};

export class NativeWindowHandoffTarget implements HandoffTarget {
  private shown: Shown | undefined;

  private constructor(private readonly cua: Cua, private readonly encode: Encode, private readonly bound: Bound) {}

  static async bind(cua: Cua, observed: { pid: number; window: number } | undefined, requested: { pid: unknown; window: unknown }, signal: AbortSignal,
    encode: Encode = encodeJpeg, identify: Identify = identifyProcess): Promise<NativeWindowHandoffTarget> {
    if (!observed || observed.pid !== requested.pid || observed.window !== requested.window) {
      throw new Error("Hand off only the window your latest get_window_state observed; pass its pid and window_id. Nothing was offered");
    }
    const found = await windowOf(cua, observed.pid, observed.window, signal);
    const app = await identify(observed.pid, signal).catch((error: unknown) => {
      throw error instanceof Error && /bundle identity/u.test(error.message) ? error : new Error("That window's app has no verifiable bundle identity; nothing was offered");
    });
    if (BROWSERS.test(app.identifier) || app.schemes.includes("http") || app.schemes.includes("https")) {
      throw new Error("Browser windows are handed off only through the chrome tool; nothing was offered");
    }
    return new NativeWindowHandoffTarget(cua, encode, found);
  }

  async frame(signal: AbortSignal): Promise<ComputerHandoffFrame> {
    this.shown = undefined;
    await this.continuous(signal);
    const state = await this.cua("get_window_state", { pid: this.bound.pid, window_id: this.bound.window, include_screenshot: true, max_elements: 1 }, signal);
    const output = state.output as { capture_id?: unknown; screenshot_width?: unknown; screenshot_height?: unknown };
    if (state.status !== "completed" || !state.image || typeof output.capture_id !== "string" || !output.capture_id
      || typeof output.screenshot_width !== "number" || typeof output.screenshot_height !== "number") {
      throw new Error("The authorized window could not be captured");
    }
    const encoded = await this.encode(Buffer.from(state.image.data, "base64"), signal);
    await this.continuous(signal);
    this.shown = { capture: output.capture_id, scaleX: output.screenshot_width / encoded.width, scaleY: output.screenshot_height / encoded.height };
    return { capture: output.capture_id, data: encoded.data.toString("base64"), mimeType: encoded.mimeType, width: encoded.width, height: encoded.height, interactive: true };
  }

  async input(input: ComputerHandoffInput, frame: HandoffFrameRef, signal: AbortSignal): Promise<HandoffOutcome> {
    const shown = this.shown;
    this.shown = undefined;
    if (!shown || shown.capture !== frame.capture) throw new Error("That frame is no longer current; nothing was sent");
    await this.continuous(signal);
    const { pid, window } = this.bound;
    const at = { x: Math.round(input.x * shown.scaleX), y: Math.round(input.y * shown.scaleY) };
    let result: { status: string };
    try {
      result = input.kind === "tap" ? await this.cua("click", { pid, window_id: window, capture_id: frame.capture, ...at }, signal)
        : await this.cua("scroll", { pid, window_id: window, ...at,
          direction: input.dy ? (input.dy > 0 ? "down" : "up") : (input.dx > 0 ? "right" : "left"), amount: Math.abs(input.dy || input.dx) }, signal);
    } catch (error) {
      if (error instanceof ConsoleUnavailableError) throw error;
      return "outcomeUnknown";
    }
    if (result.status === "refused") throw new Error("Mac input refused; nothing is known to have been sent");
    try { await this.continuous(signal); }
    catch { return "outcomeUnknown"; }
    return result.status === "completed" ? "completed" : "outcomeUnknown";
  }

  private async continuous(signal: AbortSignal): Promise<void> {
    const found = await windowOf(this.cua, this.bound.pid, this.bound.window, signal);
    if (found.app !== this.bound.app || !same(found.bounds, this.bound.bounds)) throw new Error("The authorized window changed; nothing was sent");
  }
}

async function windowOf(cua: Cua, pid: number, window: number, signal: AbortSignal): Promise<Bound> {
  const { status, output } = await cua("list_windows", {}, signal);
  const windows = status === "completed" ? (output as { windows?: Window[] }).windows ?? [] : [];
  const matches = windows.filter(entry => entry.pid === pid && entry.window_id === window);
  const target = matches[0];
  if (matches.length !== 1 || !target || target.is_on_screen !== true || typeof target.app_name !== "string" || !finite(target.bounds)
    || typeof target.z_index !== "number" || target.layer !== 0) throw new Error("The authorized window is not uniquely visible; nothing was sent");
  const covered = windows.some(entry => entry !== target && entry.is_on_screen !== false && (!finite(entry.bounds) || (intersects(entry.bounds, target.bounds!)
    && (typeof entry.z_index !== "number" || entry.z_index >= (target.z_index as number) || typeof entry.layer !== "number" || entry.layer > 0))));
  if (covered) throw new Error("Another window covers the authorized window; nothing was sent");
  return { pid, window, app: target.app_name, bounds: target.bounds };
}

function finite(bounds: Bounds | undefined): bounds is Bounds {
  return !!bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite);
}

function intersects(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function same(a: Bounds, b: Bounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
