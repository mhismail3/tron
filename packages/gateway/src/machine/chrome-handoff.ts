import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyChrome, type VerifyChrome } from "./app-identity.js";
import { chromeWindowAt } from "./chrome-operator.js";
import { ConsoleUnavailableError } from "./console-probe.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";

export type HandoffOutcome = "completed" | "outcomeUnknown";
export type HandoffDispatch = HandoffOutcome | "relocked";
export type HandoffFrameRef = { capture: string; width: number; height: number };
export interface HandoffTarget {
  readonly tab?: number;
  verifyReturn(signal: AbortSignal): Promise<void>;
  frame(signal: AbortSignal, afterInput?: boolean): Promise<ComputerHandoffFrame>;
  peek(signal: AbortSignal): Promise<ComputerHandoffFrame>;
  input(input: ComputerHandoffInput, frame: HandoffFrameRef, signal: AbortSignal): Promise<HandoffDispatch>;
}
type HandoffEncode = (png: Buffer, signal: AbortSignal) => Promise<{ data: Buffer; mimeType: string; width: number; height: number }>;

type Cua = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: string; output: unknown; image?: { data: string; mimeType: string } }>;
type Bridge = { request(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> };
type Bounds = { left: number; top: number; width: number; height: number };
type Binding = { tab: number; windowId: number; groupId: number; documentId: string; url: string; window: Bounds; innerWidth: number; innerHeight: number; zoom: number };
type Rect = { x: number; y: number; width: number; height: number };
type Pin = Pick<Binding, "tab" | "windowId" | "groupId" | "documentId"> & { origin: string };
type Bound = { bounds: Bounds; pid: number; window: number };
type Shown = { capture: string; binding: Binding; scaleX: number; scaleY: number; web: Rect | undefined };

const FIELDS = "AXWebArea";
const LIMIT = 200;
const run = promisify(execFile);
function jpegSize(data: Buffer): { width: number; height: number } | undefined {
  if (data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  for (let at = 2; at + 9 < data.length && data[at] === 0xff;) {
    const marker = data[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
    at += 2 + data.readUInt16BE(at + 2);
  }
  return undefined;
}

function imageSize(data: Buffer): { width: number; height: number } | undefined {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  return jpegSize(data);
}

export const encodeJpeg: HandoffEncode = async (png, signal) => {
  const directory = await mkdtemp(join(tmpdir(), "tron-handoff-"));
  try {
    await writeFile(join(directory, "f.png"), png, { mode: 0o600 });
    const size = imageSize(png), fits = !!size && size.width > 0 && size.height > 0 && Math.max(size.width, size.height) <= 1440;
    await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "60", ...(fits ? [] : ["-Z", "1440"]), join(directory, "f.png"), "--out", join(directory, "f.jpg")],
      { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
    const data = await readFile(join(directory, "f.jpg"));
    const { width, height } = jpegSize(data) ?? { width: 0, height: 0 };
    if (!(width > 0 && height > 0) || data.byteLength > 600 * 1024) throw new Error("The Chrome frame could not be bounded");
    return { data, mimeType: "image/jpeg", width, height };
  } finally { await rm(directory, { recursive: true, force: true }); }
};

export class ChromeHandoffTarget implements HandoffTarget {
  private shown: Shown | undefined;
  private bound: Bound | undefined;
  private prepared = false;

  private constructor(private readonly bridge: Bridge, private readonly cua: Cua, private readonly encode: HandoffEncode, private readonly verify: VerifyChrome, private readonly pin: Pin) {}

  get tab(): number { return this.pin.tab; }

  static async bind(bridge: Bridge, cua: Cua, tab: number, signal: AbortSignal, encode: HandoffEncode = encodeJpeg, verify: VerifyChrome = verifyChrome): Promise<ChromeHandoffTarget> {
    const pin = await bridge.request("offer", { tab }, signal) as Pin;
    if (pin.tab !== tab || ![pin.windowId, pin.groupId].every(id => Number.isInteger(id) && id >= 0)
      || typeof pin.documentId !== "string" || !pin.documentId || typeof pin.origin !== "string"
      || !URL.canParse(pin.origin) || !/^https?:\/\//u.test(pin.origin) || new URL(pin.origin).origin !== pin.origin) {
      throw new Error("The Tron page could not be identified; nothing was offered");
    }
    return new ChromeHandoffTarget(bridge, cua, encode, verify, pin);
  }

  private async prepare(signal: AbortSignal): Promise<Bound> {
    if (this.bound) return this.bound;
    if (this.prepared) throw new Error("The authorized Tron tab could not be prepared; nothing was sent. Stop and ask the agent to offer it again");
    this.prepared = true;
    this.checkPin(await this.bridge.request("offer", { tab: this.tab }, signal) as Pin);
    await this.cua("list_windows", {}, signal);
    await this.bridge.request("prepare", this.pin, signal);
    const binding = await this.bridge.request("binding", { tab: this.tab }, signal) as Binding;
    this.checkPin(binding);
    const { pid, window } = await chromeWindowAt(this.cua, binding.window, signal);
    if (!await this.verify(pid, signal).then(() => true, () => false)) throw new Error("The Tron window does not belong to a verified Google Chrome; nothing was sent");
    this.bound = { bounds: binding.window, pid, window };
    return this.bound;
  }

  async peek(signal: AbortSignal): Promise<ComputerHandoffFrame> {
    const { dataUrl } = await this.bridge.request("peek", this.pin, signal) as { dataUrl?: unknown };
    const match = typeof dataUrl === "string" ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl) : null;
    if (!match) throw new Error("Chrome returned no picture of the Tron tab");
    const encoded = await this.encode(Buffer.from(match[1]!, "base64"), signal);
    return { capture: "", data: encoded.data.toString("base64"), mimeType: encoded.mimeType, width: encoded.width, height: encoded.height, interactive: false };
  }

  async frame(signal: AbortSignal): Promise<ComputerHandoffFrame> {
    this.shown = undefined;
    const bound = await this.prepare(signal);
    const before = await this.continuous(signal);
    const state = await this.cua("get_window_state", { pid: bound.pid, window_id: bound.window, include_screenshot: true,
      tree_format: "elements", query: FIELDS, max_elements: LIMIT }, signal);
    const output = state.output as { capture_id?: unknown; screenshot_width?: unknown; screenshot_height?: unknown; elements?: unknown; observations?: unknown;
      truncated?: unknown; observations_truncated?: unknown };
    if (state.status !== "completed" || !state.image || typeof output.capture_id !== "string" || !output.capture_id
      || typeof output.screenshot_width !== "number" || typeof output.screenshot_height !== "number") {
      throw new Error("The authorized Chrome window could not be captured");
    }
    const encoded = await this.encode(Buffer.from(state.image.data, "base64"), signal);
    const after = await this.continuous(signal);
    if (!sameDocument(before, after)) throw new Error("The page changed during the capture; take another frame");
    const complete = output.truncated === false && (output.observations_truncated === false || output.observations_truncated === undefined);
    const rows = [...(Array.isArray(output.elements) ? output.elements : []), ...(Array.isArray(output.observations) ? output.observations : [])];
    const web = complete && Array.isArray(output.elements) && (output.observations === undefined || Array.isArray(output.observations))
      ? this.locate(rows, encoded.width, encoded.height, after) : undefined;
    this.shown = { capture: output.capture_id, binding: after, scaleX: output.screenshot_width / encoded.width, scaleY: output.screenshot_height / encoded.height, web };
    return { capture: output.capture_id, data: encoded.data.toString("base64"), mimeType: encoded.mimeType, width: encoded.width, height: encoded.height, interactive: web !== undefined };
  }

  async input(input: ComputerHandoffInput, frame: HandoffFrameRef, signal: AbortSignal): Promise<HandoffDispatch> {
    const shown = this.shown;
    this.shown = undefined;
    if (!shown || shown.capture !== frame.capture) throw new Error("That frame is no longer current; nothing was sent");
    if (!shown.web || !contains(shown.web, input.x, input.y)) throw new Error("That point is not in the page; nothing was sent");
    const current = await this.continuous(signal);
    if (!sameDocument(shown.binding, current)) throw new Error("The page changed since that frame; nothing was sent");
    const { pid, window } = this.bound!;
    const at = { x: Math.round(input.x * shown.scaleX), y: Math.round(input.y * shown.scaleY) };
    let result: { status: string };
    try {
      result = input.kind === "tap" ? await this.cua("click", { pid, window_id: window, capture_id: frame.capture, ...at }, signal)
        : await this.cua("scroll", { pid, window_id: window, ...at, direction: input.dy ? (input.dy > 0 ? "down" : "up") : (input.dx > 0 ? "right" : "left"),
          amount: Math.abs(input.dy || input.dx) }, signal);
    } catch (error) {
      if (error instanceof ConsoleUnavailableError) throw error;
      return "outcomeUnknown";
    }
    if (result.status === "refused") throw new Error("Mac input refused; nothing is known to have been sent");
    try { await this.continuous(signal); }
    catch (error) { return error instanceof ConsoleUnavailableError ? "relocked" : "outcomeUnknown"; }
    return result.status === "completed" ? "completed" : "outcomeUnknown";
  }

  private locate(rows: unknown[], width: number, height: number, binding: Binding): Rect | undefined {
    const bounds = this.bound!.bounds, scaleX = width / bounds.width, scaleY = height / bounds.height;
    const list = rows as Array<{ role?: unknown; frame?: unknown }>;
    if (list.length >= LIMIT) return undefined;
    const located = list.flatMap((element): Array<{ role: string; rect: Rect | undefined }> => {
      const frame = element.frame as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | undefined;
      const [x, y, w, h] = [frame?.x, frame?.y, frame?.w, frame?.h];
      if (typeof element.role !== "string" || typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number"
        || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return [{ role: element.role === "AXWebArea" ? "AXWebArea" : "", rect: undefined }];
      const rect = { x: (x - bounds.left) * scaleX, y: (y - bounds.top) * scaleY, width: w * scaleX, height: h * scaleY };
      return [{ role: element.role, rect }];
    });
    const webs = located.filter(element => element.role === "AXWebArea");
    const candidate = webs.length === 1 ? webs[0]!.rect : undefined;
    if (!candidate) return undefined;
    const near = (a: number, b: number) => Math.abs(a - b) <= 2 * Math.max(scaleX, scaleY);
    return near(candidate.width, binding.innerWidth * binding.zoom * scaleX) && near(candidate.height, binding.innerHeight * binding.zoom * scaleY)
      && near(candidate.x + candidate.width, width) && near(candidate.y + candidate.height, height) && candidate.x >= -1 && candidate.y >= -1 ? candidate : undefined;
  }

  async verifyReturn(signal: AbortSignal): Promise<void> {
    if (this.bound) await this.continuous(signal);
    else this.checkPin(await this.bridge.request("offer", { tab: this.tab }, signal) as Pin);
  }

  private checkPin(page: Pin | Binding): void {
    if (page.tab !== this.tab || page.windowId !== this.pin.windowId || page.groupId !== this.pin.groupId
      || page.documentId !== this.pin.documentId || ("url" in page ? new URL(page.url).origin : page.origin) !== this.pin.origin) {
      throw new Error("The offered page changed; request a new hand-off");
    }
  }

  private async continuous(signal: AbortSignal): Promise<Binding> {
    const bound = this.bound;
    if (!bound) throw new Error("That frame is no longer current; nothing was sent");
    const { pid, window } = await chromeWindowAt(this.cua, bound.bounds, signal);
    if (pid !== bound.pid || window !== bound.window) throw new Error("The authorized Chrome window changed; nothing was sent");
    const binding = await this.bridge.request("binding", { tab: this.tab }, signal) as Binding;
    this.checkPin(binding);
    if (!same(binding.window, bound.bounds)) {
      throw new Error("The authorized Tron tab or window changed; nothing was sent");
    }
    return binding;
  }
}

function sameDocument(a: Binding, b: Binding): boolean {
  return a.documentId === b.documentId && a.url === b.url && same(a.window, b.window) && a.innerWidth === b.innerWidth
    && a.innerHeight === b.innerHeight && a.zoom === b.zoom;
}

function same(a: Bounds, b: Bounds): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

function contains(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
}
