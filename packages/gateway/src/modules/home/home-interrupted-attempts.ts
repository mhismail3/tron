import { injectedText } from "../../kernel/host/injected-text.js";
import type { InputDelivery, InputEnvelope, InputMessage, InputTrigger, InputTriggerInbox, InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { INPUT_TRIGGER_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import { visitCanonicalSessionEntries } from "../../kernel/session/canonical-reader.js";

const CHAPTERS = 2;
const SOURCE = "interrupted-attempts";
const EXECUTED = new Set(["stop", "toolUse"]);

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
  present: "a task exists under this key, so this call may have created it; the key cannot be admitted again",
  absent: "no task exists under this key, so this call created nothing",
  unknown: "the task store could not answer, so the outcome is unknown",
};

export class HomeInterruptedAttempts implements InputTriggerInbox {
  private attempts: Attempt[] = [];
  private unseen = false;
  private readonly noticed = new Map<number, number>();
  private held: { eventId: string; ordinal: number } | undefined;

  constructor(private readonly deps: Deps) {}

  async scan(): Promise<void> {
    this.noticed.clear();
    const attempts: Attempt[] = [];
    let seen = 0;
    let awaitingAnswer = false;
    for (const chapter of this.window()) {
      const path = await this.deps.sessionFile(chapter.sessionId);
      if (!path) continue;
      let open: Array<Omit<Attempt, "status">> = [];
      const answered = new Set<string>();
      const close = () => {
        for (const call of open) if (!answered.has(`${call.entryId}.${call.index}`)) attempts.push({ ...call, status: call.taskId ? "unknown" : "opaque" });
        open = []; answered.clear();
      };
      const ids = new Map<string, number>();
      await visitCanonicalSessionEntries({ path, sessionId: chapter.sessionId, visit: entry => {
        const raw = entry.raw as { customType?: string; details?: { eventId?: unknown }; message?: { role?: string; stopReason?: string; toolCallId?: string;
          content?: Array<{ type?: string; id?: string; name?: string; arguments?: { taskId?: unknown } }> } };
        const message = entry.type === "message" ? raw.message : undefined;
        if (message?.role === "toolResult") {
          const index = message.toolCallId === undefined ? undefined : ids.get(message.toolCallId);
          if (index !== undefined) answered.add(`${open[0]?.entryId}.${index}`);
          return;
        }
        if (entry.type !== "message" && entry.type !== "custom_message") return;
        close();
        if (entry.type === "custom_message" && typeof raw.details?.eventId === "string" && raw.details.eventId.startsWith(`${SOURCE}:`)) {
          this.noticed.set(chapter.ordinal, (this.noticed.get(chapter.ordinal) ?? 0) + 1);
          awaitingAnswer = true;
          return;
        }
        if (message?.role !== "assistant" || !EXECUTED.has(message.stopReason ?? "")) return;
        if (awaitingAnswer) { seen = attempts.length; awaitingAnswer = false; }
        ids.clear();
        message.content?.forEach((part, index) => {
          if (part.type !== "toolCall" || !part.id || !part.name) return;
          ids.set(part.id, index);
          const taskId = part.name === "delegate" && typeof part.arguments?.taskId === "string" ? part.arguments.taskId : undefined;
          open.push({ ordinal: chapter.ordinal, entryId: entry.id, index, tool: part.name, ...(taskId ? { taskId } : {}) });
        });
      } });
      close();
    }
    this.attempts = attempts.slice(seen);
    this.unseen = this.attempts.length > 0;
    await this.refresh();
  }

  pending(route: InputTriggerRoute): boolean {
    return route.enabled && !this.held && this.unseen;
  }

  async admit(route: InputTriggerRoute, _operationId: string, delivery: InputDelivery, append: (message: InputMessage) => Promise<void>,
    _envelope: () => Promise<InputEnvelope>): Promise<InputTrigger | undefined> {
    const current = this.current();
    if (!current || !this.pending(route)) return undefined;
    await this.refresh();
    const count = (this.noticed.get(current.ordinal) ?? 0) + 1;
    const eventId = `${SOURCE}:${current.ordinal}:${count}`;
    const lines = this.attempts.map(attempt => `- chapter ${attempt.ordinal}, entry ${attempt.entryId}, call ${attempt.index}: ${attempt.tool}${attempt.taskId ? ` ${attempt.taskId}` : ""}: ${STATUS[attempt.status]}.`);
    const message: InputMessage = { customType: INPUT_TRIGGER_MESSAGE, display: true,
      content: injectedText(`Home tool calls interrupted before their results were saved:\n${lines.join("\n")}\nThey may or may not have taken effect. Inspect before acting; never repeat one only because its result is missing.`, "gateway", "trigger", "none"),
      details: { eventId, trigger: { kind: "gateway", sourceId: SOURCE, eventId, title: "Interrupted tool calls" } } };
    this.unseen = false;
    this.noticed.set(current.ordinal, count);
    this.held = { eventId, ordinal: current.ordinal };
    if (delivery === "wake") return { message };
    await append(message);
    this.held = undefined;
    return undefined;
  }

  async release(eventId: string): Promise<void> {
    if (this.held?.eventId !== eventId) return;
    const { ordinal } = this.held;
    this.held = undefined;
    this.unseen = true;
    const count = (this.noticed.get(ordinal) ?? 1) - 1;
    if (count > 0) this.noticed.set(ordinal, count); else this.noticed.delete(ordinal);
  }

  async committed(_sessionId: string, _operationId: string, failedWake?: boolean): Promise<void> {
    if (failedWake && this.held) await this.release(this.held.eventId);
    this.held = undefined;
  }

  private window(): Chapter[] {
    return this.deps.chapters().filter(chapter => chapter.state === "active" || chapter.state === "sealed").slice(-CHAPTERS);
  }

  private current(): Chapter | undefined {
    return this.window().at(-1);
  }

  private async refresh(): Promise<void> {
    for (const attempt of this.attempts) if (attempt.taskId && attempt.status === "unknown") attempt.status = await this.deps.lookup(attempt.taskId).catch(() => "unknown" as const);
  }
}
