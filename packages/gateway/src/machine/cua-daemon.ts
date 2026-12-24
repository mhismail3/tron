import { createConnection, type Socket } from "node:net";

export const CUA_DAEMON = { driver_version: "0.76.7", contract_version: "0.9.0", tools_list_schema_version: "1", capability_version: "1", mcp_protocol_version: "2025-06-18" } as const;
const METADATA_LIMIT = 64 * 1024;
const REPLY_LIMIT = 8 * 1024 * 1024;
const ENVELOPE = new Set(["ok", "result", "error", "exit_code"]);

type CuaDaemonReply = { stdout: string; failed: boolean };
type Envelope = { ok: boolean; result?: Record<string, unknown> | null };
export type CuaCallFailure = "aborted" | "deadline" | "unavailable" | "oversized" | "failed";
export class CuaCallError extends Error {
  readonly failure: CuaCallFailure;
  readonly dispatched: boolean;
  constructor(failure: CuaCallFailure, dispatched: boolean) { super(failure); this.failure = failure; this.dispatched = dispatched; }
}

function exchange(socket: Socket, request: unknown, limit: number): Promise<Envelope> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (error?: CuaCallFailure, envelope?: Envelope) => {
      socket.off("data", data); socket.off("error", failed); socket.off("close", failed);
      if (error) reject(new CuaCallError(error, false)); else resolve(envelope!);
    };
    const data = (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      if (end >= 0 && end !== chunk.length - 1) return done("failed");
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
      size += end < 0 ? chunk.length : end;
      if (size > limit) return done("oversized");
      if (end < 0) return;
      const envelope = parse(Buffer.concat(chunks));
      if (envelope) done(undefined, envelope); else done("failed");
    };
    const failed = () => done("failed");
    socket.on("data", data); socket.once("error", failed); socket.once("close", failed);
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

function parse(bytes: Buffer): Envelope | undefined {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const envelope = value as Record<string, unknown>;
  if (Object.keys(envelope).some(key => !ENVELOPE.has(key)) || typeof envelope.ok !== "boolean"
    || (envelope.error != null && typeof envelope.error !== "string")
    || (envelope.exit_code != null && !(Number.isInteger(envelope.exit_code) && (envelope.exit_code as number) >= -2147483648 && (envelope.exit_code as number) <= 2147483647))
    || (envelope.result != null && (typeof envelope.result !== "object" || Array.isArray(envelope.result)))) return undefined;
  const result = envelope.result as Record<string, unknown> | null | undefined;
  if (result && ((result.content !== undefined && (!Array.isArray(result.content) || result.content.some(item => !item || typeof item !== "object" || Array.isArray(item))))
    || (result.isError !== undefined && typeof result.isError !== "boolean"))) return undefined;
  return envelope as Envelope;
}

function compatible(envelope: Envelope, pid: number): boolean {
  const metadata = envelope.result;
  return envelope.ok && !!metadata && metadata.pid === pid && metadata.embedded === true
    && Object.entries(CUA_DAEMON).every(([key, value]) => metadata[key] === value);
}

function render(envelope: Envelope): CuaDaemonReply {
  if (!envelope.ok) return { stdout: "", failed: true };
  const result = envelope.result ?? {};
  const content = (result.content ?? []) as Array<Record<string, unknown>>;
  const texts = content.filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text as string);
  const image = content.findLast(item => item.type === "image" && typeof item.data === "string");
  let stdout = "";
  if (result.structuredContent !== undefined) {
    const structured = result.structuredContent;
    if (image && structured && typeof structured === "object" && !Array.isArray(structured)) {
      Object.assign(structured, { screenshot_png_b64: image.data, screenshot_mime_type: typeof image.mimeType === "string" ? image.mimeType : "image/png" });
    }
    stdout = `${JSON.stringify(structured, null, 2)}\n`;
  } else if (texts.length) stdout = `${texts.join("\n")}\n`;
  return { stdout, failed: result.isError === true };
}

export async function cuaDaemonCall(endpoint: { socket: string; pid: number }, tool: string, args: Record<string, unknown>,
  deadline: number, signal: AbortSignal | undefined): Promise<CuaDaemonReply> {
  let dispatched = false, expired = false;
  if (signal?.aborted) throw new CuaCallError("aborted", false);
  const socket = createConnection(endpoint.socket);
  socket.on("error", () => {});
  const timer = setTimeout(() => { expired = true; socket.destroy(); }, deadline);
  const abort = () => socket.destroy();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("close", () => reject(new CuaCallError("unavailable", false)));
    });
    if (!compatible(await exchange(socket, { method: "metadata" }, METADATA_LIMIT), endpoint.pid)) throw new CuaCallError("unavailable", false);
    if (signal?.aborted || expired) throw new CuaCallError("unavailable", false);
    dispatched = true;
    return render(await exchange(socket, { method: "call", name: tool, args, session_id: "cli-explicit", observation_origin: "direct", client_kind: "cli" }, REPLY_LIMIT));
  } catch (error) {
    const failure = signal?.aborted ? "aborted" : expired ? "deadline"
      : !dispatched ? "unavailable" : error instanceof CuaCallError ? error.failure : "failed";
    throw new CuaCallError(failure, dispatched);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket.destroy();
  }
}
