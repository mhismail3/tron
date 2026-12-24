import { createConnection, type Socket } from "node:net";

export const CUA_DAEMON = { driver_version: "0.76.7", contract_version: "0.9.0", tools_list_schema_version: "1", capability_version: "1", mcp_protocol_version: "2025-06-18" } as const;
const METADATA_LIMIT = 64 * 1024;
const REPLY_LIMIT = 8 * 1024 * 1024;

type CuaDaemonReply = { stdout: string; failed: boolean };
export class CuaNotDispatchedError extends Error {}
export class CuaDeadlineError extends Error {}

function exchange(socket: Socket, request: unknown, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (error?: Error, line?: string) => {
      socket.off("data", data); socket.off("error", failed); socket.off("close", closed);
      if (error) reject(error); else resolve(line!);
    };
    const data = (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
      size += end < 0 ? chunk.length : end;
      if (size > limit) return done(new Error("Cua output exceeds bounds"));
      if (end >= 0) done(undefined, Buffer.concat(chunks).toString("utf8"));
    };
    const failed = (error: Error) => done(error);
    const closed = () => done(new Error("Cua driver closed the connection without an answer"));
    socket.on("data", data); socket.once("error", failed); socket.once("close", closed);
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

function compatible(line: string, pid: number): boolean {
  let reply: { ok?: unknown; result?: Record<string, unknown> };
  try { reply = JSON.parse(line); } catch { return false; }
  const metadata = reply.result;
  return reply.ok === true && !!metadata && metadata.pid === pid && metadata.embedded === true
    && Object.entries(CUA_DAEMON).every(([key, value]) => metadata[key] === value);
}

function render(line: string): CuaDaemonReply {
  const reply = JSON.parse(line) as { ok?: unknown; result?: { content?: unknown; structuredContent?: unknown; isError?: unknown } };
  if (!reply || typeof reply !== "object" || typeof reply.ok !== "boolean") throw new Error("Invalid Cua daemon reply");
  if (!reply.ok) return { stdout: "", failed: true };
  const result = reply.result ?? {};
  const content = Array.isArray(result.content) ? result.content as Array<Record<string, unknown>> : [];
  const texts = content.filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text as string);
  const image = content.find(item => item.type === "image" && typeof item.data === "string");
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
  signal?.throwIfAborted();
  const socket = createConnection(endpoint.socket);
  let dispatched = false, expired = false;
  const timer = setTimeout(() => { expired = true; socket.destroy(); }, deadline);
  const abort = () => socket.destroy();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve); socket.once("error", reject);
      socket.once("close", () => reject(new Error("Cua driver connection closed")));
    });
    if (!compatible(await exchange(socket, { method: "metadata" }, METADATA_LIMIT), endpoint.pid)) throw new Error("Cua daemon identity or version does not match the pinned driver");
    signal?.throwIfAborted();
    dispatched = true;
    const line = await exchange(socket, { method: "call", name: tool, args, session_id: "cli-explicit", observation_origin: "direct", client_kind: "cli" }, REPLY_LIMIT);
    return render(line);
  } catch (error) {
    if (signal?.aborted) throw new Error("Computer operation interrupted; it may have completed. Do not replay it");
    if (expired) throw new CuaDeadlineError("Cua driver gave no answer before its deadline; the effect is unknown");
    if (!dispatched) throw new CuaNotDispatchedError(`Computer driver unavailable; nothing was sent. ${error instanceof Error ? error.message : String(error)}`);
    throw new Error(`Computer driver failed; cause and effect unknown. Do not replay input. ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket.destroy();
  }
}
