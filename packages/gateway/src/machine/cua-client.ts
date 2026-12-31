import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { constants } from "node:fs";
import { mkdtemp, open as openFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerSettlement } from "./computer-settlement.js";
import { openNativeCaptureClient, type NativeAutomationEndpoint, type NativeCaptureBinding, NativeCaptureHostFailure, type NativeCaptureClient } from "./native-capture-client.js";
import { ConsoleUnavailableError, DisplayActivity } from "./console-probe.js";
import { CuaCallError, cuaDaemonCall } from "./cua-daemon.js";

const execFileAsync = promisify(execFile);
const DRIVER = "/Applications/Tron.app/Contents/Library/Native/cua-driver";

const OUTPUT_LIMIT = 2 * 1024 * 1024;
const OBSERVATIONS = new Set(["help", "list_apps", "list_windows", "get_window_state", "get_desktop_state", "get_accessibility_tree", "get_cursor_position", "verify_state"]);
const IMAGES = new Set(["get_window_state", "get_desktop_state"]);
const ACTIONS = new Set(["launch_app", "set_window_frame", "bring_to_front", "click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "drag", "move_cursor", "set_value"]);
const UNWAITED = new Set(["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "drag", "set_value"]);
const RESERVED = new Set(["session", "_session_id", "socket", "endpoint", "env", "screenshot_out_file", "locked_input"]);
const DEADLINE_MS = 10_000;
const TYPING_DEADLINE_MS = 125_000;
type CuaComputerResult = Readonly<{
  status: "completed" | "refused" | "outcomeUnknown";
  output: unknown;
  endpointGeneration: string;
  image?: { type: "image"; data: string; mimeType: "image/png" };
}>;

function failureDetail(operation: string, result: Record<string, unknown>) {
  const code = (result.path === "apple_events" ? result.cause : undefined)
    ?? (result.refusal as { code?: unknown } | undefined)?.code ?? result.code;
  switch (code) {
    case "automation_denied":
    case "automation_consent_required":
      return { operation, code, message: (code === "automation_denied" ? "Apple Events access was denied." : "Apple Events access could not be confirmed.")
        + " Check Privacy & Security > Automation for the requester shown by macOS. The operation does not identify that requester." };
    case "permission_denied":
      return { operation, code, message: "Check driver authorization for this session. This does not establish a macOS permission denial." };
    case "capture_target_mismatch":
    case "stale_element_token":
    case "window_id_not_found":
    case "window_owner_pid_mismatch":
    case "background_unavailable":
    case "display_asleep":
      return { operation, code };
    default:
      return { operation, message: "Cause unknown. Observe the current state before acting; do not replay uncertain input." };
  }
}

type DriverReply = { stdout: string; failed: boolean };

function driverObject(call: DriverReply, operation: string): Record<string, unknown> {
  if (Buffer.byteLength(call.stdout) > OUTPUT_LIMIT) throw new Error("Cua output exceeds bounds");
  let output: unknown;
  try { output = JSON.parse(call.stdout); }
  catch {
    const code = call.failed && operation === "set_value" && /^set_value failed: (automation_consent_required|automation_denied):/.exec(call.stdout)?.[1];
    if (!code) throw new Error(`${operation}: no valid driver result; cause and effect unknown. Do not replay input`);
    output = { code };
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error("Invalid Cua result");
  return output as Record<string, unknown>;
}

const NOT_LAUNCHED = new Set(["APP_NOT_INSTALLED", "APP_NAME_AMBIGUOUS", "FILE_NOT_FOUND", "PROTECTED_HOST_ENTRYPOINT"]);

function launchOutcome(call: DriverReply, object: Record<string, unknown>): CuaComputerResult["status"] {
  if (object.execution_state === "unknown") return "outcomeUnknown";
  const state = object.launch_state;
  if (!call.failed && object.error === undefined && typeof object.pid === "number" && Number.isSafeInteger(object.pid) && object.pid > 0 && typeof state === "object" && state !== null
    && (state as { requested?: unknown }).requested === true && (state as { process_running?: unknown }).process_running === true) return "completed";
  if (call.failed && state === undefined && typeof object.error === "string" && NOT_LAUNCHED.has(object.error)) return "refused";
  return "outcomeUnknown";
}

function parseCuaOutput(call: DriverReply, endpointGeneration: string, operation: string) {
  const object = driverObject(call, operation);
  if (operation === "launch_app") {
    const status = launchOutcome(call, object);
    const output = status === "completed" ? object : status === "refused" ? { operation, code: object.error } : { operation };
    return { status, terminal: status !== "outcomeUnknown", output, endpointGeneration };
  }
  const refused = object.status === "refused" || object.status === "background_unavailable" || object.effect === "refused" || object.refusal !== undefined
    || (typeof object.code === "string" && object.activated !== true && object.effect !== "confirmed" && object.status !== "completed");
  const affirmative = object.effect === "confirmed" || object.activated === true || object.success === true
    || ["completed", "success", "confirmed"].includes(String(object.status));
  const uncertain = call.failed || (ACTIONS.has(operation) && !affirmative) || object.isError === true || object.error !== undefined || object.success === false
    || (typeof object.status === "string" && !["ok", "completed", "success", "activated", "passed", "matched", "verified", "confirmed", "refused"].includes(object.status));
  const indeterminate = object.status === "indeterminate" || object.execution_state === "unknown"
    || ["indeterminate", "unverifiable", "partial", "suspected_noop", "suspectedNoop"].includes(String(object.effect));
  const status: CuaComputerResult["status"] = indeterminate ? "outcomeUnknown" : refused ? "refused" : uncertain ? "outcomeUnknown" : "completed";
  const terminal = object.execution_state !== "unknown" && (status !== "outcomeUnknown" || indeterminate);
  return { status, terminal, output: status === "completed" ? object : failureDetail(operation, object), endpointGeneration };
}

function hasWindowContent(output: Record<string, unknown>): boolean {
  return [output.tree_markdown, output.tree_diff].some(text => typeof text === "string" && text.trim() !== "")
    || [output.elements, output.observations].some(rows => Array.isArray(rows) && rows.some(row => typeof row?.role === "string" && row.role.trim() !== ""));
}

function publicHelp(text: string, tool: string): string {
  const marker = text.lastIndexOf("\ninput_schema:\n");
  if (marker < 0) throw new Error("Unrecognized computer help");
  const schema = JSON.parse(text.slice(marker + 15)) as { properties?: Record<string, unknown>; required?: string[] };
  for (const name of RESERVED) delete schema.properties?.[name];
  if (tool === "click" && schema.properties) {
    schema.properties.capture_id = { type: "string", description: "Required for pixel clicks: use the latest screenshot's capture_id and x,y in its pixels. Omit for element clicks." };
    Object.assign(schema, { if: { required: ["x"] }, then: { required: ["y", "capture_id"] } });
  }
  if (schema.required) schema.required = schema.required.filter((name) => !RESERVED.has(name));
  return `${text.slice(0, marker)}\ninput_schema:\n${JSON.stringify(schema, null, 2)}\n`;
}

const NATIVE_ENDPOINTS = 60;
const NATIVE_SPARE_AT = 40;
const NATIVE_IDLE_MS = 5_000;

type NativeLink = { client: Promise<NativeCaptureClient>; uses: number };

export class CuaComputerClient {
  private endpoint: NativeAutomationEndpoint | undefined;
  private link: NativeLink | undefined;
  private spare: NativeLink | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<CuaComputerResult> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private observed = false;
  private desktopObserved = false;
  private pixelObserved = false;
  private clickCapture: { id: string; desktop: boolean } | undefined;
  private windowReferences: { pid: number; window: number; snapshot: string } | undefined;
  private readonly activity = new DisplayActivity();

  constructor(private readonly binding: NativeCaptureBinding, private readonly settlement: ComputerSettlement, private readonly admit: (unlock: boolean) => Promise<void>,
    private readonly handoff = false) {}

  async endTurn(): Promise<void> {
    await this.pending?.catch(() => {});
    await this.releaseNative();
    await this.activity.release();
  }

  private async nativeEndpoint(screenshot: boolean): Promise<NativeAutomationEndpoint> {
    clearTimeout(this.idle);
    try {
      for (let attempt = 0; ; attempt += 1) {
        if (!this.link || this.link.uses >= NATIVE_ENDPOINTS) {
          const old = this.link;
          this.link = this.spare ?? openLink(this.binding);
          this.spare = undefined;
          if (old) retire(old);
        }
        const link = this.link, reused = link.uses > 0;
        link.uses += 1;
        if (link.uses >= NATIVE_SPARE_AT && !this.spare) this.spare = openLink(this.binding);
        try { return await (await link.client).automationEndpoint(screenshot); }
        catch (error) {
          if (this.link === link) this.link = undefined;
          retire(link);
          if (error instanceof NativeCaptureHostFailure && (error.status === "consoleLocked" || error.status === "displayAsleep")) {
            throw new ConsoleUnavailableError(error.status === "consoleLocked" ? "mac_locked" : "display_asleep");
          }
          if (!reused || attempt > 0 || this.closed || error instanceof NativeCaptureHostFailure) throw error;
        }
      }
    } finally {
      if (!this.closed) { this.idle = setTimeout(() => void this.releaseNative(), NATIVE_IDLE_MS); this.idle.unref(); }
    }
  }

  private async releaseNative(): Promise<void> {
    clearTimeout(this.idle);
    const links = [this.link, this.spare];
    this.link = undefined; this.spare = undefined;
    await Promise.all(links.map(link => link && link.client.then(client => client.close()).catch(() => {})));
  }

  observedWindow(): { pid: number; window: number } | undefined {
    return this.windowReferences && { pid: this.windowReferences.pid, window: this.windowReferences.window };
  }

  invalidateObservation(): void {
    this.observed = false; this.desktopObserved = false; this.pixelObserved = false; this.windowReferences = undefined; this.clickCapture = undefined;
  }

  invoke(tool: string, arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<CuaComputerResult> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Computer session ended");
    if (this.pending) throw new Error("One computer operation may be pending");
    const observation = OBSERVATIONS.has(tool);
    if (!observation && !ACTIONS.has(tool)) throw new Error("This computer tool is not available through Tron");
    if (!arguments_ || typeof arguments_ !== "object" || Array.isArray(arguments_)
      || Object.keys(arguments_).some((name) => name.startsWith("_") || RESERVED.has(name))
      || Buffer.byteLength(JSON.stringify(arguments_)) > 64 * 1024) throw new Error("Invalid or reserved computer arguments");
    const recovery = tool === "help" ? undefined : this.settlement.check(IMAGES.has(tool));
    if (!observation && !this.observed) throw new Error("Observe the current desktop/window before another action");
    if (tool === "get_desktop_state" && arguments_.include_screenshot === false) {
      throw new Error("get_desktop_state always captures the display. For a tree only, use get_window_state with include_screenshot: false");
    }
    const target = arguments_.target as { kind?: unknown; pid?: unknown; window_id?: unknown } | undefined;
    const pid = arguments_.pid ?? target?.pid, window = arguments_.window_id ?? target?.window_id;
    if (!observation && arguments_.from_zoom === true) throw new Error("Use the current full-window screenshot, not an unowned zoom context");
    const element = "element_token" in arguments_ || "element_index" in arguments_;
    const desktop = arguments_.scope === "desktop" || target?.kind === "desktop";
    const mixedTarget = (target && ("scope" in arguments_ || "pid" in arguments_ || "window_id" in arguments_))
      || (desktop && (pid !== undefined || window !== undefined));
    if (!element && ["press_key", "hotkey", "type_text", "scroll"].includes(tool)) {
      if (mixedTarget) throw new Error("Use one window or desktop target");
      if (!desktop) {
        const refs = this.windowReferences, pidOnly = !target && !("window_id" in arguments_);
        if (!refs || pid !== refs.pid || (!pidOnly && window !== refs.window)) {
          throw new Error("Window input requires the exact observed window; call get_window_state first");
        }
        if (pidOnly) arguments_ = { ...arguments_, window_id: refs.window };
      }
    }
    if (tool === "click" && (!element || "x" in arguments_ || "y" in arguments_ || "capture_id" in arguments_)) {
      if (element || !this.clickCapture || this.clickCapture.desktop !== desktop || arguments_.capture_id !== this.clickCapture.id
        || typeof arguments_.x !== "number" || typeof arguments_.y !== "number"
        || mixedTarget) {
        throw new Error("Pixel clicks require x,y and capture_id from the latest screenshot of that target; observe again");
      }
    }
    if (!observation && element) {
      const token = typeof arguments_.element_token === "string" ? arguments_.element_token : `${arguments_.snapshot_id}:${arguments_.element_index}`;
      const refs = this.windowReferences, [snapshot, row, extra] = token.split(":");
      if (!refs || snapshot !== refs.snapshot || extra !== undefined || !/^\d+$/u.test(row ?? "") || (pid !== undefined && pid !== refs.pid)
        || (window !== undefined && window !== refs.window) || target?.kind === "desktop") throw new Error("stale_element_token: the element reference does not belong to this session's latest window observation; call get_window_state again");
    }
    const foreground = arguments_.delivery_mode === "foreground" || desktop || tool === "bring_to_front";
    if (!observation && foreground && !this.desktopObserved) throw new Error("Inspect the full desktop for system dialogs before foreground input");
    if (tool === "set_window_frame" && (!this.windowReferences || pid !== this.windowReferences.pid || window !== this.windowReferences.window)) {
      throw new Error("Window geometry requires the exact observed window");
    }
    if (!observation && tool !== "set_window_frame" && ("x" in arguments_ || "from_x" in arguments_)) {
      if (desktop ? !this.desktopObserved : !this.pixelObserved) throw new Error("Capture and inspect pixels before coordinate input");
      if (!desktop && (!this.windowReferences || pid !== this.windowReferences.pid || window !== this.windowReferences.window)) throw new Error("Pixel coordinates require the exact observed window");
    }
    if (IMAGES.has(tool)) this.clickCapture = undefined;
    if (!observation) this.invalidateObservation();
    else if (tool === "get_window_state") { this.observed = false; this.pixelObserved = false; this.windowReferences = undefined; }
    else if (tool === "get_desktop_state") { this.observed = false; this.desktopObserved = false; }
    const accepted = JSON.parse(JSON.stringify(arguments_)) as Record<string, unknown>;
    const work = this.execute(tool, accepted, observation, recovery, signal);
    this.pending = work;
    void work.then(() => { if (this.pending === work) this.pending = undefined; }, () => { if (this.pending === work) this.pending = undefined; });
    return work;
  }

  private async execute(tool: string, arguments_: Record<string, unknown>, observation: boolean, recovery: string | undefined, signal?: AbortSignal): Promise<CuaComputerResult> {
    let directory: string | undefined, token: string | undefined;
    try {
      if (tool === "help") {
        if (Object.keys(arguments_).some((key) => key !== "tool")) throw new Error("Help accepts only an optional tool name");
        const name = arguments_.tool;
        if (name === undefined) return { status: "completed", output: { tools: [...OBSERVATIONS, ...ACTIONS] }, endpointGeneration: "metadata" };
        if (typeof name !== "string" || (!OBSERVATIONS.has(name) && !ACTIONS.has(name)) || name === "help") throw new Error("Unsupported computer help topic");
        const help = await this.driver(["describe", name], DEADLINE_MS, signal);
        signal?.throwIfAborted();
        if (help.failed) throw new Error("Computer help is unavailable");
        if (this.closed) throw new Error("Computer session ended before help publication");
        return { status: "completed", output: { documentation: publicHelp(help.stdout, name) }, endpointGeneration: "metadata" };
      }
      await this.admit(true);
      this.activity.hold();
      const screenshot = IMAGES.has(tool) && arguments_.include_screenshot !== false;
      const endpoint = await this.nativeEndpoint(screenshot);
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Computer session ended during bootstrap");
      if (endpoint.generation !== this.endpoint?.generation || endpoint.socket !== this.endpoint.socket || endpoint.pid !== this.endpoint.pid) {
        this.invalidateObservation();
        if (!observation) throw new Error("Computer endpoint changed; input refused. Observe the new session first");
        this.endpoint = endpoint;
      }
      if (observation && !(this.handoff && tool === "list_windows")) {
        const started = await this.daemon(endpoint, "start_session", { session: this.binding.runtimeLoadID }, DEADLINE_MS, signal);
        const activation = parseCuaOutput(started, endpoint.generation, "start_session");
        const state = activation.output as Record<string, unknown>;
        if (activation.status !== "completed") throw new Error(`Cua session activation failed: ${JSON.stringify(state)}`);
        if (state.active !== true || typeof state.revived !== "boolean") throw new Error("Cua session activation was not confirmed");
        if (state.revived) this.invalidateObservation();
        signal?.throwIfAborted();
        if (this.closed) throw new Error("Computer session ended during activation");
      }
      const args: Record<string, unknown> = { ...(UNWAITED.has(tool) ? { post_action_wait: "none" } : {}), ...arguments_, session: this.binding.runtimeLoadID };
      if (tool === "get_window_state") {
        for (const [field, fallback, maximum] of [["max_elements", 160, 200], ["max_depth", 12, 16]] as const) {
          const value = args[field] ?? fallback;
          if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Invalid computer observation bound");
          args[field] = Math.min(value, maximum);
        }
      }
      let imagePath: string | undefined;
      if (screenshot) {
        directory = await mkdtemp(join(tmpdir(), "tron-computer-"));
        directory = await realpath(directory);
        imagePath = join(directory, "observation.png");
        args.screenshot_out_file = imagePath;
      }
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Computer session ended before dispatch");
      if (!observation) token = this.settlement.beginInput(endpoint.pid);
      const call = await this.daemon(endpoint, tool, args, tool === "type_text" ? TYPING_DEADLINE_MS : DEADLINE_MS, signal);
      const result = parseCuaOutput(call, endpoint.generation, tool);
      if (token && result.terminal) { this.settlement.finish(token); token = undefined; }
      if (signal?.aborted || this.closed) throw new Error("Computer operation interrupted; it may have completed. Do not replay it");
      if (result.status !== "completed") {
        this.invalidateObservation();
        return result;
      }
      if (imagePath) await this.admit(false);
      let image: CuaComputerResult["image"];
      const output = result.output as Record<string, unknown>;
      if (imagePath && output.screenshot_file_path === imagePath && (tool === "get_desktop_state" || output.screenshot_frame_valid === true)) {
        const file = await openFile(imagePath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await file.stat(), size = info.size;
          if (!info.isFile() || size < 24 || size > 16 * 1024 * 1024) throw new Error("Computer image exceeds bounds");
          const storage = Buffer.allocUnsafe(size + 1);
          let count = 0;
          while (count < storage.length) {
            const read = await file.read(storage, count, storage.length - count, count);
            if (read.bytesRead === 0) break;
            count += read.bytesRead;
          }
          if (count !== size) throw new Error("Computer image changed while reading");
          const bytes = storage.subarray(0, count);
          const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
          if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || width < 1 || height < 1
            || width > 8192 || height > 8192 || width * height > 32_000_000 || width !== output.screenshot_width || height !== output.screenshot_height) throw new Error("Invalid computer PNG dimensions");
          image = { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
        } finally { await file.close(); }
      }
      if (directory) { await rm(directory, { recursive: true, force: true }); directory = undefined; }
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Computer session ended before publication");
      if (IMAGES.has(tool)) {
        delete output.screenshot_file_path;
        if (!image) {
          if (tool === "get_desktop_state" || args.include_accessibility_tree === false) throw new Error("No usable screenshot was returned");
          delete output.capture_id;
          if (screenshot) output.screenshot_frame_valid = false;
          if (!hasWindowContent(output)) {
            if (typeof args.query === "string" && args.query.trim() && output.filtered_element_count === 0 && typeof output.element_count === "number" && output.element_count > 0) return result;
            throw new Error("No usable window tree or screenshot was returned");
          }
        }
        this.observed = true;
        if (image && typeof output.capture_id === "string" && output.capture_id) {
          this.clickCapture = { id: output.capture_id, desktop: tool === "get_desktop_state" };
          result.output = { capture_id: output.capture_id, ...output };
        }
        if (tool === "get_desktop_state" && image) this.desktopObserved = true;
        if (tool === "get_window_state") {
          this.pixelObserved = image !== undefined;
          this.windowReferences = typeof output.pid === "number" && typeof output.window_id === "number" && typeof output.snapshot_id === "string"
            ? { pid: output.pid, window: output.window_id, snapshot: output.snapshot_id } : undefined;
        }
      }
      if (recovery && (tool === "get_window_state" ? this.windowReferences : this.desktopObserved)) this.settlement.finish(recovery);
      return { ...result, ...(image ? { image } : {}) };
    } catch (error) {
      this.invalidateObservation();
      if (token && error instanceof CuaCallError && !error.dispatched) {
        this.settlement.finish(token);
        token = undefined;
      }
      await this.activity.release();
      if (error instanceof ConsoleUnavailableError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      if (token) throw new Error(`Cua execution is unresolved. Do not replay input. Observe only after execution ends. ${reason}`);
      throw new Error(`Computer operation unavailable or uncertain; observe before acting again. ${reason}`);
    } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  }

  private async daemon(endpoint: NativeAutomationEndpoint, tool: string, args: Record<string, unknown>, deadline: number, signal?: AbortSignal): Promise<DriverReply> {
    try { return await cuaDaemonCall(endpoint, tool, args, deadline, signal); }
    catch (error) {
      if (!(error instanceof CuaCallError)) throw error;
      if (!error.dispatched) {
        error.message = error.failure === "aborted" ? "Computer operation interrupted; nothing was sent"
          : error.failure === "deadline" ? `Cua driver gave no answer within ${deadline / 1000} s; nothing was sent`
          : "Computer driver unavailable or incompatible; nothing was sent";
      } else {
        error.message = error.failure === "aborted" ? "Computer operation interrupted; it may have completed"
          : error.failure === "deadline" ? `Cua driver gave no answer within ${deadline / 1000} s; the effect is unknown`
          : error.failure === "oversized" ? "Cua output exceeds bounds; cause and effect unknown"
          : "Computer driver failed; cause and effect unknown";
      }
      throw error;
    }
  }

  private async driver(args: string[], deadline = DEADLINE_MS, signal?: AbortSignal): Promise<DriverReply> {
    try {
      const { stdout } = await execFileAsync(DRIVER, args, { env: this.environment(), maxBuffer: OUTPUT_LIMIT, encoding: "utf8", windowsHide: true, timeout: deadline, signal });
      return { stdout, failed: false };
    } catch (error) {
      const failure = error as { killed?: unknown; code?: unknown; stdout?: unknown };
      if (signal?.aborted) throw new Error("Computer operation interrupted; it may have completed. Do not replay it");
      if (failure.killed === true) throw new Error(`Cua driver gave no answer within ${deadline / 1000} s; the effect is unknown`);
      if (typeof failure.code === "number" && typeof failure.stdout === "string") return { stdout: failure.stdout, failed: true };
      throw new Error("Computer driver failed; cause and effect unknown. Do not replay input");
    }
  }

  private environment(): NodeJS.ProcessEnv {
    return { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: tmpdir(), LANG: "en_US.UTF-8",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false", CUA_TELEMETRY_ENABLED: "false" };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await this.endTurn();
      const endpoint = this.endpoint; this.endpoint = undefined;
      if (!endpoint) return;
      const signal = AbortSignal.timeout(DEADLINE_MS);
      for (;;) {
        signal.throwIfAborted();
        const ended = await this.daemon(endpoint, "end_session", { session: this.binding.runtimeLoadID }, DEADLINE_MS, signal);
        const result = driverObject(ended, "end_session");
        if (result.code === "session_cleanup_pending") {
          await delay(100, undefined, { signal }); continue;
        }
        if (result.active !== false || result.code !== undefined || result.error !== undefined) throw new Error("Cua session cleanup was not confirmed");
        break;
      }
    })();
    return this.closing;
  }
}

function openLink(binding: NativeCaptureBinding): NativeLink {
  const client = openNativeCaptureClient(binding);
  client.catch(() => {});
  return { client, uses: 0 };
}

function retire(link: NativeLink): void {
  void link.client.then(client => client.close()).catch(() => {});
}
