import { createHash } from "node:crypto";
import { injectedText } from "../../kernel/host/injected-text.js";
import type { InputDelivery, InputEnvelope, InputMessage, InputTrigger, InputTriggerInbox, InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { INPUT_TRIGGER_MESSAGE, INPUT_TRIGGER_RESUME_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import { INVOCATION_RECEIPT_TYPE } from "../../kernel/receipts/invocation-receipts.js";
import { visitCanonicalSessionEntries } from "../../kernel/session/canonical-reader.js";
import { identifier } from "../../kernel/tasks/task-store.js";
import { HOME_STOPPED_WHILE_RUNNING } from "./home-recent-window.js";
import { HOME_TASK_PENDING_MESSAGE, HOME_TASK_RESULT_MESSAGE } from "./home-wake-inbox.js";

export const INTERRUPTED_CARRY = "tron-interrupted-carry";
const LISTED = 16;
const SOURCE = "interrupted-attempts";
const EXECUTED = new Set(["stop", "toolUse"]);
const TOOL = /^[a-z][a-z0-9_]{0,63}$/u;
const WAKES = new Set([HOME_TASK_RESULT_MESSAGE, HOME_TASK_PENDING_MESSAGE, INPUT_TRIGGER_MESSAGE, INPUT_TRIGGER_RESUME_MESSAGE]);

export type AttemptLookup = "present" | "absent" | "unknown";

interface Ref { s: string; o: number; e: string; i: number; tool: string; taskId?: string; k?: "wake"; w: 0 | 1 }
interface Attempt { key: string; ordinal: number; entryId: string; index: number; tool: string; taskId?: string; wake?: true; status: AttemptLookup | "opaque" }
interface Gap { s: string; o: number }
type Event = { kind: "record"; out: Ref[]; gaps: Gap[] } | { kind: "result"; id: string } | { kind: "notice"; listed?: string[] } | { kind: "turn" }
  | { kind: "wake"; entryId: string } | { kind: "receipt"; operationId: string; stopped: boolean }
  | { kind: "batch"; entryId: string; calls: Array<{ id: string; tool: string; taskId?: string }> };
interface Chapter { sessionId: string; ordinal: number; state: string }
interface Deps {
  chapters(): readonly Chapter[];
  sessionFile(sessionId: string): Promise<string | undefined>;
  lookup(taskId: string): Promise<AttemptLookup>;
  unreadable?(): void;
}

const refKey = (ref: Pick<Ref, "s" | "e" | "i">) => `${ref.s}\u0000${ref.e}\u0000${ref.i}`;
const canonicalRef = (ref: Ref): Ref => ({ s: ref.s, o: ref.o, e: ref.e, i: ref.i, tool: ref.tool, ...(ref.taskId ? { taskId: ref.taskId } : {}), ...(ref.k ? { k: ref.k } : {}), w: ref.w });
const sorted = (refs: Iterable<Ref>) => [...refs].map(canonicalRef).sort((a, b) => a.o - b.o || (a.e < b.e ? -1 : a.e > b.e ? 1 : 0) || a.i - b.i);
const digestOf = (chapter: string, out: Ref[], gaps: Gap[]) =>
  createHash("sha256").update(JSON.stringify({ v: 2, chapter, out, gaps })).digest("hex").slice(0, 16);

function parseRecord(data: unknown, chapter: string): { out: Ref[]; gaps: Gap[] } | undefined {
  const value = data as { v?: unknown; chapter?: unknown; out?: unknown; gaps?: unknown; digest?: unknown } | null;
  if (!value || value.v !== 2 || value.chapter !== chapter || !Array.isArray(value.out) || !Array.isArray(value.gaps)) return undefined;
  const text = (item: unknown) => typeof item === "string" && item.length > 0 && item.length <= 200;
  const count = (item: unknown) => Number.isSafeInteger(item) && (item as number) >= 0;
  const out = (value.out as Ref[]).filter(ref => ref && text(ref.s) && count(ref.o) && text(ref.e) && count(ref.i) && (ref.k === "wake" ? ref.tool === "wake" && ref.taskId === undefined : ref.k === undefined && (ref.tool === "an unreadable tool" || TOOL.test(ref.tool)))
    && (ref.taskId === undefined || identifier(ref.taskId)) && (ref.w === 0 || ref.w === 1));
  const gaps = (value.gaps as Gap[]).filter(gap => gap && text(gap.s) && count(gap.o)).map(gap => ({ s: gap.s, o: gap.o }));
  if (out.length !== value.out.length || gaps.length !== value.gaps.length) return undefined;
  const canonical = sorted(out);
  return value.digest === digestOf(chapter, canonical, gaps) ? { out: canonical, gaps } : undefined;
}

class Carry {
  readonly refs = new Map<string, Ref>();
  gaps: Gap[] = [];
  private open = new Map<string, Ref>();
  private wakes = new Map<string, { ref: Ref; operationId?: string }>();
  private asked: Set<string> | "all" | undefined;
  private recovered = new Map<string, Ref>();

  recover(refs: Map<string, Ref>): void {
    this.recovered = refs;
    for (const [key, ref] of refs) if (!this.refs.has(key)) this.refs.set(key, ref);
  }

  chapter(sessionId: string, ordinal: number, events: readonly Event[]): void {
    this.open = new Map();
    this.wakes = new Map();
    this.asked = undefined;
    for (const event of events) {
      if (event.kind === "record") {
        this.refs.clear();
        for (const ref of event.out) this.refs.set(refKey(ref), ref);
        for (const [key, ref] of this.recovered) if (!this.refs.has(key)) this.refs.set(key, ref);
        this.gaps = event.gaps;
        this.asked = undefined;
      } else if (event.kind === "result") this.open.delete(event.id);
      else if (event.kind === "notice") { this.close(); this.asked = event.listed ? new Set(event.listed) : "all"; }
      else if (event.kind === "receipt") {
        for (const [entryId, pending] of this.wakes) {
          pending.operationId ??= event.operationId;
          if (event.stopped && pending.operationId === event.operationId) this.wakes.delete(entryId);
        }
      } else if (event.kind === "wake") this.wakes.set(event.entryId, { ref: { s: sessionId, o: ordinal, e: event.entryId, i: 0, tool: "wake", k: "wake", w: 0 } });
      else {
        this.close();
        if (event.kind !== "batch") continue;
        this.wakes = new Map();
        if (this.asked) {
          for (const [key, ref] of this.refs) if (this.asked === "all" || this.asked.has(key)) ref.w = 1;
          this.asked = undefined;
        }
        event.calls.forEach((call, index) => this.open.set(call.id,
          { s: sessionId, o: ordinal, e: event.entryId, i: index, tool: call.tool, ...(call.taskId ? { taskId: call.taskId } : {}), w: 0 }));
      }
    }
    this.close();
    this.closeWakes();
  }

  private closeWakes(): void {
    for (const { ref } of this.wakes.values()) this.refs.set(refKey(ref), ref);
    this.wakes = new Map();
  }

  private close(): void {
    for (const ref of this.open.values()) this.refs.set(refKey(ref), ref);
    this.open = new Map();
  }
}

const STATUS: Record<Attempt["status"], string> = {
  opaque: "outcome unknown; nothing records whether it took effect",
  present: "a task exists under this key, so the key cannot be admitted again; which call created it is not recorded",
  absent: "no task was found under this key when checked, which does not show whether this call had an effect",
  unknown: "the task store could not answer",
};

export class HomeInterruptedAttempts implements InputTriggerInbox {
  private attempts: Attempt[] = [];
  private answered = 0;
  private unseen = false;
  private held: string | undefined;

  constructor(private readonly deps: Deps) {}

  async scan(): Promise<void> {
    const carry = await this.carry();
    const refs = sorted(carry.refs.values()).sort((a, b) => a.w - b.w || b.o - a.o);
    this.attempts = refs.map(ref => ({ key: refKey(ref), ordinal: ref.o, entryId: ref.e, index: ref.i, tool: ref.tool, ...(ref.taskId ? { taskId: ref.taskId } : {}),
      ...(ref.k ? { wake: true as const } : {}), status: ref.taskId ? "unknown" : "opaque" }));
    this.unseen = refs.some(ref => ref.w === 0);
    this.answered = refs.filter(ref => ref.w === 1).length;
  }

  async record(sessionId: string, predecessor: string): Promise<Record<string, unknown>> {
    const carry = await this.carry(predecessor);
    const out = sorted(carry.refs.values());
    return { v: 2, chapter: sessionId, out, gaps: carry.gaps, digest: digestOf(sessionId, out, carry.gaps) };
  }

  private async carry(predecessor?: string): Promise<Carry> {
    const chapters = this.deps.chapters().filter(candidate => candidate.state === "active" || candidate.state === "sealed");
    if (predecessor !== undefined && chapters.at(-1)?.sessionId !== predecessor) throw new Error("Home carry predecessor is not the newest chapter");
    const read: Array<{ chapter: Chapter; events: Event[] }> = [];
    const unreadable: Gap[] = [];
    for (const chapter of [...chapters].reverse()) {
      const events = await this.events(chapter).catch(() => undefined);
      if (!events) { unreadable.push({ s: chapter.sessionId, o: chapter.ordinal }); continue; }
      read.unshift({ chapter, events });
      if (events.some(event => event.kind === "record")) break;
    }
    const recorded = read[0]?.events[0]?.kind === "record" ? read[0].events[0].gaps : [];
    const gaps = new Map([...recorded, ...unreadable].map(gap => [gap.s, gap]));
    const recovered = new Map<string, Ref>();
    for (const gap of recorded) {
      const chapter = chapters.find(candidate => candidate.sessionId === gap.s);
      const events = chapter ? await this.events(chapter).catch(() => undefined) : undefined;
      if (!chapter || !events) continue;
      const alone = new Carry();
      alone.chapter(chapter.sessionId, chapter.ordinal, events.filter(event => event.kind !== "record"));
      for (const [key, ref] of alone.refs) recovered.set(key, { ...ref, w: 0 });
      gaps.delete(gap.s);
    }
    const carry = new Carry();
    carry.recover(recovered);
    for (const { chapter, events } of read) carry.chapter(chapter.sessionId, chapter.ordinal, events);
    carry.gaps = [...gaps.values()].sort((a, b) => a.o - b.o);
    if (carry.gaps.length) this.deps.unreadable?.();
    return carry;
  }

  private async events(chapter: Chapter): Promise<Event[]> {
    const path = await this.deps.sessionFile(chapter.sessionId);
    if (!path) throw new Error("Home chapter file is unavailable");
    const events: Event[] = [];
    let head = true;
    await visitCanonicalSessionEntries({ path, sessionId: chapter.sessionId, visit: entry => {
      const opensBody = entry.type === "message" || entry.type === "custom_message";
      const raw = entry.raw as { customType?: unknown; data?: unknown; details?: { eventId?: unknown; [key: string]: unknown };
        message?: { role?: string; stopReason?: string; toolCallId?: string; isError?: boolean; details?: Record<string, unknown>;
          content?: Array<{ type?: string; id?: string; name?: string; arguments?: { taskId?: unknown } }> } };
      if (entry.type === "custom" && raw.customType === INTERRUPTED_CARRY) {
        const record = head ? parseRecord(raw.data, chapter.sessionId) : undefined;
        if (record) { events.push({ kind: "record", ...record }); head = false; }
        return;
      }
      if (opensBody) head = false;
      if (entry.type === "custom" && raw.customType === INVOCATION_RECEIPT_TYPE) {
        const receipt = raw.data as { receiptKind?: unknown; errorCode?: unknown; operationId?: unknown } | undefined;
        if (typeof receipt?.operationId === "string") {
          events.push({ kind: "receipt", operationId: receipt.operationId, stopped: receipt.receiptKind === "terminal" && receipt.errorCode === "user-abort" });
        }
        return;
      }
      const message = entry.type === "message" ? raw.message : undefined;
      if (message?.role === "toolResult") {
        if (message.toolCallId !== undefined && !(message.isError === true && message.details?.[HOME_STOPPED_WHILE_RUNNING] === true)) {
          events.push({ kind: "result", id: message.toolCallId });
        }
        return;
      }
      if (entry.type === "custom_message" && typeof raw.details?.eventId === "string" && raw.details.eventId.startsWith(`${SOURCE}:`)) {
        const listed = raw.details.references;
        events.push({ kind: "notice", ...(listed === undefined ? {} : { listed: Array.isArray(listed) && listed.every(key => typeof key === "string") ? listed as string[] : [] }) });
        return;
      }
      if (entry.type === "custom_message" && typeof raw.details?.eventId === "string" && WAKES.has(raw.customType as string)) {
        events.push({ kind: "wake", entryId: entry.id });
        return;
      }
      if (message?.role !== "assistant" && message?.role !== "user") return;
      if (message?.role !== "assistant" || !EXECUTED.has(message.stopReason ?? "")) { events.push({ kind: "turn" }); return; }
      events.push({ kind: "batch", entryId: entry.id, calls: (message.content ?? []).flatMap(part => {
        if (part.type !== "toolCall" || !part.id) return [];
        const tool = typeof part.name === "string" && TOOL.test(part.name) ? part.name : "an unreadable tool";
        const taskId = tool === "delegate" && identifier(part.arguments?.taskId) ? part.arguments.taskId : undefined;
        return [{ id: part.id, tool, ...(taskId ? { taskId } : {}) }];
      }) });
    } });
    return events;
  }

  pending(route: InputTriggerRoute): boolean {
    return route.enabled && this.held === undefined && this.unseen;
  }

  async admit(route: InputTriggerRoute, operationId: string, delivery: InputDelivery, append: (message: InputMessage) => Promise<void>,
    _envelope: () => Promise<InputEnvelope>): Promise<InputTrigger | undefined> {
    if (!this.pending(route)) return undefined;
    const eventId = `${SOURCE}:${operationId}`;
    this.held = eventId;
    this.unseen = false;
    const unanswered = this.attempts.filter((_, index) => index < this.attempts.length - this.answered);
    const listed = unanswered.slice(0, LISTED);
    for (const attempt of listed) if (attempt.taskId) attempt.status = await Promise.resolve().then(() => this.deps.lookup(attempt.taskId!)).catch(() => "unknown" as const);
    const lines = listed.map(attempt => attempt.wake
      ? `- chapter ${attempt.ordinal}, entry ${attempt.entryId}: a message that woke you; your turn for it was cut before you replied.`
      : `- chapter ${attempt.ordinal}, entry ${attempt.entryId}, call ${attempt.index}: ${attempt.tool}${attempt.taskId ? ` ${attempt.taskId}` : ""}: ${STATUS[attempt.status]}.`);
    const calls = unanswered.some(attempt => !attempt.wake);
    const wakes = listed.some(attempt => attempt.wake);
    const noun = this.attempts.some(attempt => attempt.wake) ? "item" : "call";
    if (unanswered.length > LISTED) lines.push(`- and ${unanswered.length - LISTED} more unanswered ${noun}s not listed here, of unknown outcome too.`);
    if (this.answered) lines.push(`- ${this.answered} earlier interrupted ${noun}${this.answered === 1 ? "" : "s"} you were already told about still ${this.answered === 1 ? "has" : "have"} an unknown outcome.`);
    const message: InputMessage = { customType: INPUT_TRIGGER_MESSAGE, display: true,
      content: injectedText(`${wakes ? "Home work interrupted before it finished" : "Home tool calls interrupted before their results were saved"}:\n${lines.join("\n")}\n`
        + [calls ? "Each of these calls may or may not have taken effect: find what it did with history, inspect its target before acting, and never repeat one only because its result is missing." : "",
          wakes ? "Each such message is already in your history and is not delivered again: read it there and act on it now if it still needs you; its own effects before the cut are not recorded." : ""].filter(Boolean).join("\n"),
      "gateway", "trigger", "none"),
      details: { eventId, references: listed.map(attempt => attempt.key), trigger: { kind: "gateway", sourceId: SOURCE, eventId, title: wakes ? "Interrupted Home work" : "Interrupted tool calls" } } };
    if (delivery === "wake") return { message };
    try { await append(message); } catch (error) { await this.release(eventId); throw error; }
    this.held = undefined;
    return undefined;
  }

  async release(eventId: string): Promise<void> {
    if (this.held !== eventId) return;
    this.held = undefined;
    this.unseen = true;
  }

  async committed(_sessionId: string, operationId: string, failedWake?: boolean): Promise<void> {
    const eventId = `${SOURCE}:${operationId}`;
    if (this.held !== eventId) return;
    if (failedWake) await this.release(eventId);
    this.held = undefined;
  }
}
