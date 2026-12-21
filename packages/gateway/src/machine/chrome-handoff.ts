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
type Binding = { tab: number; windowId: number; groupId: number; documentId: string; url: string; window: Bounds; innerWidth: number; innerHeight: number; zoom: number; editable: boolean; secure: boolean; fieldId: string | null; fieldRect: Rect | null };
type Rect = { x: number; y: number; width: number; height: number };
type Field = { token: string; rect: Rect; secure: boolean };
type Bound = { tab: number; windowId: number; groupId: number; bounds: Bounds; pid: number; window: number };
type Shown = { capture: string; binding: Binding; scaleX: number; scaleY: number; web: Rect | undefined; fields: Field[] };

const ROLES = ["AXTextField", "AXSecureTextField", "AXTextArea", "AXSearchField", "AXComboBox"];
const FIELDS = ["AXWebArea", ...ROLES].join("|");
const LIMIT = 200;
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
  private selected: { documentId: string; fieldId: string } | undefined;
  get tab(): number { return this.bound.tab; }

  private constructor(private readonly bridge: Bridge, private readonly cua: Cua, private readonly encode: HandoffEncode, private readonly bound: Bound) {}

  static async bind(bridge: Bridge, cua: Cua, tab: number, signal: AbortSignal, encode: HandoffEncode = encodeJpeg): Promise<ChromeHandoffTarget> {
    const binding = await bridge.request("binding", { tab }, signal) as Binding;
    const { pid, window } = await chromeWindowAt(cua, binding.window, signal);
    return new ChromeHandoffTarget(bridge, cua, encode, { tab, windowId: binding.windowId, groupId: binding.groupId, bounds: binding.window, pid, window });
  }

  async frame(signal: AbortSignal): Promise<ComputerHandoffFrame> {
    this.shown = undefined;
    const before = await this.continuous(signal);
    const state = await this.cua("get_window_state", { pid: this.bound.pid, window_id: this.bound.window, include_screenshot: true,
      tree_format: "elements", query: FIELDS, max_elements: LIMIT }, signal);
    const output = state.output as { capture_id?: unknown; screenshot_width?: unknown; screenshot_height?: unknown; elements?: unknown; truncated?: unknown };
    if (state.status !== "completed" || !state.image || typeof output.capture_id !== "string" || !output.capture_id
      || typeof output.screenshot_width !== "number" || typeof output.screenshot_height !== "number") {
      throw new Error("The authorized Chrome window could not be captured");
    }
    const encoded = await this.encode(Buffer.from(state.image.data, "base64"), signal);
    const after = await this.continuous(signal);
    if (!sameDocument(before, after)) throw new Error("The page changed during the capture; take another frame");
    const { web, fields } = output.truncated === false || output.truncated === undefined
      ? this.locate(output.elements, encoded.width, encoded.height, after) : { web: undefined, fields: [] };
    this.shown = { capture: output.capture_id, binding: after, scaleX: output.screenshot_width / encoded.width, scaleY: output.screenshot_height / encoded.height, web, fields };
    return { capture: output.capture_id, data: encoded.data.toString("base64"), mimeType: encoded.mimeType, width: encoded.width, height: encoded.height };
  }

  async input(input: ComputerHandoffInput, frame: HandoffFrameRef, signal: AbortSignal): Promise<HandoffOutcome> {
    const shown = this.shown, chosen = this.selected;
    this.shown = undefined;
    this.selected = undefined;
    if (!shown || shown.capture !== frame.capture) throw new Error("That frame is no longer current; nothing was sent");
    if (!shown.web || !contains(shown.web, input.x, input.y)) throw new Error("That point is not in the page; nothing was sent");
    const current = await this.continuous(signal);
    if (!sameDocument(shown.binding, current)) throw new Error("The page changed since that frame; nothing was sent");
    const { pid, window } = this.bound;
    let field: Field | undefined;
    if (input.kind === "text" || input.kind === "key") {
      const hits = shown.fields.filter(candidate => contains(candidate.rect, input.x, input.y));
      field = hits.length === 1 ? hits[0] : undefined;
      if (!field || !current.editable || !chosen || chosen.documentId !== current.documentId || current.fieldId !== chosen.fieldId) {
        throw new Error("No single field you tapped on this page is under that point; nothing was typed. Tap the field, then try again");
      }
      if (input.kind === "text" && (!field.secure || !current.secure)) throw new Error("Private text goes only into password fields; nothing was typed");
      const box = current.fieldRect, web = shown.web, perPixel = web.width / current.innerWidth;
      const focused = box && { x: web.x + box.x * perPixel, y: web.y + box.y * perPixel, width: box.width * perPixel, height: box.height * perPixel };
      const tolerance = 2 * Math.max(1, perPixel);
      if (!focused || Math.abs(focused.x - field.rect.x) > tolerance || Math.abs(focused.y - field.rect.y) > tolerance
        || Math.abs(focused.width - field.rect.width) > tolerance || Math.abs(focused.height - field.rect.height) > tolerance) {
        throw new Error("The focused field is not the one under that point; nothing was typed. Tap the field, then try again");
      }
    }
    const tapped = input.kind === "tap" ? shown.fields.filter(candidate => contains(candidate.rect, input.x, input.y)) : [];
    const selecting = input.kind === "text" || tapped.length === 1;
    const at = { x: Math.round(input.x * shown.scaleX), y: Math.round(input.y * shown.scaleY) };
    let result: { status: string };
    try {
      result = input.kind === "tap" ? await this.cua("click", { pid, window_id: window, capture_id: frame.capture, ...at }, signal)
        : input.kind === "scroll" ? await this.cua("scroll", { pid, window_id: window, ...at,
          direction: input.dy ? (input.dy > 0 ? "down" : "up") : (input.dx > 0 ? "right" : "left"), amount: Math.abs(input.dy || input.dx) }, signal)
        : input.kind === "text" ? await this.cua("type_text", { pid, window_id: window, element_token: field!.token, text: input.text, delay_ms: 40 }, signal)
        : await this.cua("press_key", { pid, window_id: window, element_token: field!.token, key: input.key === "enter" ? "return" : input.key }, signal);
    } catch { return "outcomeUnknown"; }
    if (result.status === "refused") throw new Error("Mac input refused; nothing is known to have been sent");
    let after: Binding;
    try { after = await this.continuous(signal); }
    catch { return "outcomeUnknown"; }
    if (result.status !== "completed") return "outcomeUnknown";
    if (selecting && after.editable && after.fieldId && after.documentId === current.documentId
      && (input.kind !== "text" || after.fieldId === current.fieldId)) this.selected = { documentId: after.documentId, fieldId: after.fieldId };
    return "completed";
  }

  private locate(elements: unknown, width: number, height: number, binding: Binding): { web: Rect | undefined; fields: Field[] } {
    const scaleX = width / this.bound.bounds.width, scaleY = height / this.bound.bounds.height;
    const list = Array.isArray(elements) ? elements as Array<{ role?: unknown; element_token?: unknown; frame?: unknown }> : [];
    if (list.length >= LIMIT) return { web: undefined, fields: [] };
    const located = list.flatMap(element => {
      const frame = element.frame as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | undefined;
      const [x, y, w, h] = [frame?.x, frame?.y, frame?.w, frame?.h];
      if (typeof element.role !== "string" || typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number"
        || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return [];
      const rect = { x: (x - this.bound.bounds.left) * scaleX, y: (y - this.bound.bounds.top) * scaleY, width: w * scaleX, height: h * scaleY };
      return [{ role: element.role, token: typeof element.element_token === "string" ? element.element_token : "", rect }];
    });
    const webs = located.filter(element => element.role === "AXWebArea");
    const candidate = webs.length === 1 ? webs[0]!.rect : undefined;
    const near = (a: number, b: number) => Math.abs(a - b) <= 2 * Math.max(scaleX, scaleY);
    const web = candidate && near(candidate.width, binding.innerWidth * binding.zoom * scaleX) && near(candidate.height, binding.innerHeight * binding.zoom * scaleY)
      && near(candidate.x + candidate.width, width) && near(candidate.y + candidate.height, height) && candidate.x >= -1 && candidate.y >= -1 ? candidate : undefined;
    const fields = located.filter(element => ROLES.includes(element.role) && element.token && web && inside(element.rect, web)).map(element => ({
      token: element.token, rect: element.rect, secure: element.role === "AXSecureTextField",
    }));
    return { web, fields };
  }

  private async continuous(signal: AbortSignal): Promise<Binding> {
    const binding = await this.bridge.request("binding", { tab: this.bound.tab }, signal) as Binding;
    if (binding.tab !== this.bound.tab || binding.windowId !== this.bound.windowId || binding.groupId !== this.bound.groupId || !same(binding.window, this.bound.bounds)) {
      throw new Error("The authorized Tron tab or window changed; nothing was sent");
    }
    const { pid, window } = await chromeWindowAt(this.cua, this.bound.bounds, signal);
    if (pid !== this.bound.pid || window !== this.bound.window) throw new Error("The authorized Chrome window changed; nothing was sent");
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

function inside(inner: Rect, outer: Rect): boolean {
  return contains(outer, inner.x, inner.y) && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}
