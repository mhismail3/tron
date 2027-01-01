import { injectedText } from "../../kernel/host/injected-text.js";
import type { InputDelivery, InputEnvelope, InputMessage, InputTrigger, InputTriggerInbox, InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { INPUT_TRIGGER_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import { visitCanonicalSessionEntries } from "../../kernel/session/canonical-reader.js";
import { identifier } from "../../kernel/tasks/task-store.js";

const CHAPTERS = 2;
const LISTED = 16;
const SOURCE = "interrupted-attempts";
const EXECUTED = new Set(["stop", "toolUse"]);
const TOOL = /^[a-z][a-z0-9_]{0,63}$/u;

export type AttemptLookup = "present" | "absent" | "unknown";

interface Attempt { ordinal: number; entryId: string; index: number; tool: string; taskId?: string; status: AttemptLookup | "opaque" }
interface Chapter { sessionId: string; ordinal: number; state: string }
interface Deps {
  chapters(): readonly Chapter[];
  sessionFile(sessionId: string): Promise<string | undefined>;
  lookup(taskId: string): Promise<AttemptLookup>;
}

const STATUS: Record<Attempt["status"], string> = {
  opaque: "outcome unknown; nothing records whether it took effect",
  present: "a task exists under this key, so the key cannot be admitted again; which call created it is not recorded",
  absent: "no task was found under this key when checked, which does not show whether this call had an effect",
  unknown: "the task store could not answer",
};

export class HomeInterruptedAttempts implements InputTriggerInbox {
  private attempts: Attempt[] = [];
  private unseen = false;
  private held: string | undefined;

  constructor(private readonly deps: Deps) {}

  async scan(): Promise<void> {
    const attempts: Attempt[] = [];
    let seen = 0;
    for (const chapter of this.deps.chapters().filter(candidate => candidate.state === "active" || candidate.state === "sealed").slice(-CHAPTERS)) {
      const path = await this.deps.sessionFile(chapter.sessionId);
      if (!path) continue;
      let batch = "";
      let awaitingAnswer = false;
      let open = new Map<string, Omit<Attempt, "status">>();
      const close = () => {
        for (const call of open.values()) attempts.push({ ...call, status: call.taskId ? "unknown" : "opaque" });
        open = new Map();
      };
      await visitCanonicalSessionEntries({ path, sessionId: chapter.sessionId, visit: entry => {
        const raw = entry.raw as { details?: { eventId?: unknown }; message?: { role?: string; stopReason?: string; toolCallId?: string;
          content?: Array<{ type?: string; id?: string; name?: string; arguments?: { taskId?: unknown } }> } };
        const message = entry.type === "message" ? raw.message : undefined;
        if (message?.role === "toolResult") {
          if (message.toolCallId !== undefined) open.delete(message.toolCallId);
          return;
        }
        if (entry.type === "custom_message" && typeof raw.details?.eventId === "string" && raw.details.eventId.startsWith(`${SOURCE}:`)) {
          close();
          awaitingAnswer = true;
          return;
        }
        if (message?.role !== "assistant" && message?.role !== "user") return;
        close();
        if (message?.role !== "assistant" || !EXECUTED.has(message.stopReason ?? "")) return;
        if (awaitingAnswer) { seen = attempts.length; awaitingAnswer = false; }
        batch = entry.id;
        message.content?.forEach((part, index) => {
          if (part.type !== "toolCall" || !part.id) return;
          const tool = typeof part.name === "string" && TOOL.test(part.name) ? part.name : "an unreadable tool";
          const taskId = tool === "delegate" && identifier(part.arguments?.taskId) ? part.arguments.taskId : undefined;
          open.set(part.id, { ordinal: chapter.ordinal, entryId: batch, index, tool, ...(taskId ? { taskId } : {}) });
        });
      } });
      close();
    }
    this.attempts = attempts.slice(seen);
    this.unseen = this.attempts.length > 0;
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
    const listed = this.attempts.slice(0, LISTED);
    for (const attempt of listed) if (attempt.taskId) attempt.status = await Promise.resolve().then(() => this.deps.lookup(attempt.taskId!)).catch(() => "unknown" as const);
    const lines = listed.map(attempt =>
      `- chapter ${attempt.ordinal}, entry ${attempt.entryId}, call ${attempt.index}: ${attempt.tool}${attempt.taskId ? ` ${attempt.taskId}` : ""}: ${STATUS[attempt.status]}.`);
    if (this.attempts.length > LISTED) lines.push(`- and ${this.attempts.length - LISTED} more in the same chapters.`);
    const message: InputMessage = { customType: INPUT_TRIGGER_MESSAGE, display: true,
      content: injectedText(`Home tool calls interrupted before their results were saved:\n${lines.join("\n")}\n`
        + "Each of these calls may or may not have taken effect: find what it did with history, inspect its target before acting, and never repeat one only because its result is missing.",
      "gateway", "trigger", "none"),
      details: { eventId, trigger: { kind: "gateway", sourceId: SOURCE, eventId, title: "Interrupted tool calls" } } };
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
