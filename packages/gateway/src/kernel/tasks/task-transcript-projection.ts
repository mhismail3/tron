import { createHash } from "node:crypto";
import { EpisodicMemoryError, GatewayError } from "../../errors.js";
import { EpisodicSourceChangedError, visitCanonicalSessionEntries, type EpisodicCanonicalEntry } from "../session/canonical-reader.js";
import { utf8Bounds, utf8Window } from "../host/utf8-page.js";
import { asRecord } from "../../foundation/json.js";
import { redactCredentials } from "../../util/credential-redaction.js";
import { HOME_TASK_REPORT } from "../delegation/task-report.js";

type TranscriptKind = "user" | "talk" | "echo" | "event";
const CAP_CHARS = 30_000;
const CAP_TAIL_CHARS = 4_000;
const RECORD_CAP_CHARS = 128 * 1_024;
const OMITTED_TEXT = "[omitted]";

interface TranscriptMessage {
  entryId: string;
  kind: TranscriptKind;
  text: string;
}

function capText(text: string, capChars: number, tailChars: number): string {
  if (text.length <= capChars) return text;
  let tail = Math.min(tailChars, Math.max(0, capChars - 1));
  let head = capChars - tail;
  if (/[\uD800-\uDBFF]/u.test(text[head - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(text[head] ?? "")) head -= 1;
  if (/[\uDC00-\uDFFF]/u.test(text[text.length - tail] ?? "") && /[\uD800-\uDBFF]/u.test(text[text.length - tail - 1] ?? "")) tail -= 1;
  const removed = text.length - head - tail;
  return Buffer.from(`${text.slice(0, head)}\n…[truncated ${removed} characters]…\n${text.slice(text.length - tail)}`, "utf8").toString("utf8");
}

function parts(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap(part => {
    const record = asRecord(part);
    return record ? [record] : [];
  });
}

const image = (part: Record<string, unknown>) => `[image: ${typeof part.mimeType === "string" ? part.mimeType : "unknown"}]`;

function projectContent(content: unknown): string {
  return parts(content).flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text] : part.type === "image" ? [image(part)] : []).join("\n");
}

function projectAssistantContent(content: unknown): string {
  return parts(content).flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text]
    : part.type === "toolCall" && typeof part.name === "string" ? [`[call ${part.name} ${capText(redactCredentials(JSON.stringify(part.arguments ?? {})), CAP_CHARS, CAP_TAIL_CHARS)}]`]
    : part.type === "image" ? [image(part)] : []).join("\n");
}

function projectEntry(entry: EpisodicCanonicalEntry, edit: Record<string, unknown> | undefined): { kind: TranscriptKind; text: string } | undefined {
  if (entry.type === "message") {
    const message = asRecord(entry.raw.message);
    if (!message) return undefined;
    const content = edit === undefined ? message.content : asRecord(edit.replacement)?.content;
    if (message.role === "user") return { kind: "user", text: projectContent(content) };
    if (message.role === "assistant") return { kind: "talk", text: projectAssistantContent(content) };
    if (message.role === "toolResult") {
      const name = typeof message.toolName === "string" ? message.toolName : "unknown";
      return { kind: "echo", text: `tool ${name}: ${capText(redactCredentials(projectContent(content)), CAP_CHARS, CAP_TAIL_CHARS)}` };
    }
    return undefined;
  }
  if (entry.type === "custom" && entry.raw.customType === HOME_TASK_REPORT) return { kind: "talk", text: projectContent(asRecord(entry.raw.data)?.text) };
  if (entry.type === "custom_message" && entry.raw.display === true) {
    return { kind: "event", text: projectContent(edit === undefined ? entry.raw.content : asRecord(edit.replacement)?.content) };
  }
  return undefined;
}

function projectMessage(entry: EpisodicCanonicalEntry, edit: Record<string, unknown> | undefined): TranscriptMessage | undefined {
  const removed = edit !== undefined && (edit.replacement === null || asRecord(edit.replacement) === undefined);
  const content = projectEntry(entry, removed ? undefined : edit);
  if (!content) return undefined;
  const text = removed || content.text === "" ? OMITTED_TEXT : capText(redactCredentials(content.text), RECORD_CAP_CHARS, CAP_TAIL_CHARS);
  return { entryId: entry.id, kind: content.kind, text };
}

export function projectTranscript(branch: readonly EpisodicCanonicalEntry[]): TranscriptMessage[] {
  const edits = new Map<string, Record<string, unknown>>();
  for (const entry of branch) {
    if (entry.type !== "context_edit" || typeof entry.raw.targetId !== "string") continue;
    edits.set(entry.raw.targetId, entry.raw);
  }
  return branch.flatMap(entry => {
    const message = entry.type === "context_edit" ? undefined : projectMessage(entry, edits.get(entry.id));
    return message ? [message] : [];
  });
}

export const transcriptText = (messages: readonly TranscriptMessage[]) =>
  messages.map(message => `entry=${message.entryId} kind=${message.kind}\n${message.text}`).join("\n\n");

export const STREAM_MAX_ENTRIES = 200_000;
export const STREAM_MAX_ID_BYTES = 16 * 1_024 * 1_024;
const STREAM_MAX_EDIT_BYTES = 4 * 1_024 * 1_024;

export async function streamTranscriptPage(path: string, sessionId: string, offset = 0, limit = 4096) {
  utf8Bounds("task transcript", offset, limit);
  const parents = new Map<string, string | null>();
  const edits = new Map<string, { target: string; raw: Record<string, unknown> }>();
  let editBytes = 0;
  let idBytes = 0;
  let leaf: string | undefined;
  const first = createHash("sha256");
  await visitCanonicalSessionEntries({ path, sessionId, visit: entry => {
    first.update(entry.line).update("\n");
    if (parents.has(entry.id)) throw new EpisodicMemoryError("source", `Canonical session repeats entry id ${entry.id}`);
    if (entry.parentId !== null && !parents.has(entry.parentId)) throw new EpisodicMemoryError("source", "Canonical session has a missing or out-of-order parent");
    idBytes += Buffer.byteLength(entry.id) + Buffer.byteLength(entry.parentId ?? "");
    if (parents.size >= STREAM_MAX_ENTRIES || idBytes > STREAM_MAX_ID_BYTES) throw new GatewayError("invalid_request", "Task transcript has too many entries to stream; read task report or verify at the destination");
    parents.set(entry.id, entry.parentId);
    leaf = entry.id;
    if (entry.type !== "context_edit" || typeof entry.raw.targetId !== "string") return;
    editBytes += Buffer.byteLength(entry.line);
    if (editBytes > STREAM_MAX_EDIT_BYTES) throw new GatewayError("invalid_request", "Task transcript context edits exceed the streaming read budget; read task report or verify at the destination");
    edits.set(entry.id, { target: entry.raw.targetId, raw: entry.raw });
  } });
  const branch = new Set<string>();
  for (let id = leaf; id !== undefined; id = parents.get(id) ?? undefined) branch.add(id);
  parents.clear();
  const edited = new Map([...edits].filter(([id]) => branch.has(id)).map(([, edit]) => [edit.target, edit.raw]));
  edits.clear();
  const window: Buffer[] = [];
  let total = 0;
  const take = offset + limit + 1;
  const second = createHash("sha256");
  await visitCanonicalSessionEntries({ path, sessionId, visit: entry => {
    second.update(entry.line).update("\n");
    if (!branch.has(entry.id) || entry.type === "context_edit") return;
    const message = projectMessage(entry, edited.get(entry.id));
    if (!message) return;
    const bytes = Buffer.from(`${total ? "\n\n" : ""}${transcriptText([message])}`);
    if (total < take && total + bytes.length > offset) window.push(bytes.subarray(Math.max(0, offset - total), Math.min(bytes.length, take - total)));
    total += bytes.length;
  } });
  if (first.digest("hex") !== second.digest("hex")) throw new EpisodicSourceChangedError();
  return utf8Window(Buffer.concat(window), total, "task transcript", offset, limit);
}
