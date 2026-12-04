import { injectedText, projectInjectedMessages } from "../../kernel/host/injected-text.js";
import { inputMessageOrigin, type InputDelivery, type InputEnvelope, type InputMessage, type InputTrigger, type InputTriggerInbox, type InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { estimateTokens, type FileEntry } from "../../kernel/pi/coding-agent.js";
import { INPUT_TRIGGER_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import type { Decision } from "../../protocol/types.js";
import type { DecisionStore } from "./decision-store.js";

const RETRY_MS = 30_000;
const INFLIGHT_MS = 10 * 60_000;
const PROOF_MS = 2_000;
type From = "maintainer" | "tron-home" | "gateway";

export interface DecisionDeliveryPorts {
  entries(sessionId: string): Promise<readonly FileEntry[] | undefined>;
  homeSession(): string | undefined;
  isHome(sessionId: string): boolean;
  taskRunning(taskId: string): boolean;
  deliverToTask(taskId: string, text: string, from: From): Promise<boolean>;
  prompt(sessionId: string, decisionId: string, text: string): Promise<"sent" | "busy" | "gone">;
  wakeHome(): void;
  log(message: string, metadata: Record<string, unknown>): void;
}

function speaker(decision: Decision): { from: From; authority: "task" | "none" } {
  if (decision.state === "expired") return { from: "gateway", authority: "none" };
  return { from: decision.answer?.by === "home" ? "tron-home" : "maintainer", authority: "task" };
}

function decisionMessage(decision: Decision): string {
  if (decision.state === "expired") return `Decision ${decision.id} expired without an answer ("${decision.title}"). Decide again: act, post it anew or drop it.`;
  const answer = decision.answer!;
  const label = decision.options.find(option => option.id === answer.optionId)?.label;
  return `Decision ${decision.id} answered by ${answer.by === "home" ? "Home" : "the maintainer"} ("${decision.title}"): ${label ?? "no option chosen"}`
    + `${answer.text ? ` — "${answer.text}"` : ""}. This answer covers this decision's scope only.`;
}

function text(entry: FileEntry): string | undefined {
  const content = entry.type === "custom_message" ? entry.content
    : entry.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : undefined;
}

function deliveredEntry(entries: readonly FileEntry[], decision: Decision): string | undefined {
  const body = decisionMessage(decision);
  return entries.find(entry => text(entry)?.includes(body))?.id;
}

export class DecisionDelivery implements InputTriggerInbox {
  private readonly inflight = new Map<string, { sessionId: string; taskId?: string; at: number }>();
  private readonly forHome = new Map<string, InputMessage>();
  private readonly handedOut = new Set<string>();
  private running: Promise<void> | undefined;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private unproven = false;

  constructor(private readonly store: DecisionStore, private readonly ports: DecisionDeliveryPorts) {
    store.onChange(() => this.sweep());
  }

  start(): void { this.sweep(); }
  dispose(): void { this.stopped = true; clearTimeout(this.timer); }

  sweep(): void {
    if (this.stopped) return;
    if (this.running) { this.again = true; return; }
    this.running = this.deliverAll().catch(error => this.ports.log("Decision delivery sweep failed; retrying", {
      event: "decision.delivery-failed", error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        this.running = undefined;
        if (this.again) { this.again = false; this.sweep(); return; }
        clearTimeout(this.timer);
        if (!this.stopped && this.undelivered().length) { this.timer = setTimeout(() => this.sweep(), this.inflight.size || this.unproven ? PROOF_MS : RETRY_MS); this.timer.unref(); }
      });
  }

  private undelivered(): Decision[] { return this.store.all().filter(decision => decision.delivery?.state === "pending"); }

  private async deliverAll(): Promise<void> {
    this.unproven = false;
    const cache = new Map<string, Promise<readonly FileEntry[] | undefined>>();
    const entries = (sessionId: string) => {
      if (!cache.has(sessionId)) cache.set(sessionId, this.ports.entries(sessionId));
      return cache.get(sessionId)!;
    };
    for (const decision of this.undelivered()) {
      if (this.stopped) return;
      const home = this.ports.homeSession();
      const targets = [...new Set([decision.poster.sessionId, this.inflight.get(decision.id)?.sessionId, home].filter((id): id is string => !!id))];
      let proof: string | undefined;
      try {
        for (const sessionId of targets) {
          const read = await entries(sessionId);
          if (read) proof ??= deliveredEntry(read, decision);
        }
      } catch (error) {
        this.unproven = true;
        this.ports.log("Decision delivery could not read its proof; it will retry", { event: "decision.delivery-unproven", decisionId: decision.id,
          error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      try {
        await this.deliver(decision, proof);
      } catch (error) {
        this.unproven = true;
        this.ports.log("Decision delivery failed for one item; it will retry", { event: "decision.delivery-failed", decisionId: decision.id,
          error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private async deliver(decision: Decision, proof: string | undefined): Promise<void> {
    if (proof) {
      await this.store.markDelivered(decision.id, proof);
      this.inflight.delete(decision.id);
      this.forHome.delete(decision.id);
      this.handedOut.delete(`decision:${decision.id}`);
      return;
    }
    const sent = this.inflight.get(decision.id);
    if (sent && Date.now() - sent.at < INFLIGHT_MS && (!sent.taskId || this.ports.taskRunning(sent.taskId))) return;
    this.inflight.delete(decision.id);
    if (this.forHome.has(decision.id)) return;
    await this.route(decision);
  }

  private async route(decision: Decision): Promise<void> {
    const body = decisionMessage(decision);
    const { from, authority } = speaker(decision);
    const poster = decision.poster;
    if (poster.taskId && !this.ports.isHome(poster.sessionId) && await this.ports.deliverToTask(poster.taskId, body, from)) {
      this.inflight.set(decision.id, { sessionId: poster.sessionId, taskId: poster.taskId, at: Date.now() });
      return;
    }
    if (!poster.taskId && !this.ports.isHome(poster.sessionId)) {
      const sent = await this.ports.prompt(poster.sessionId, decision.id, injectedText(body, from, "decision", authority));
      if (sent === "busy") { this.unproven = true; return; }
      if (sent === "sent") { this.inflight.set(decision.id, { sessionId: poster.sessionId, at: Date.now() }); return; }
    }
    const note = poster.taskId && !this.ports.isHome(poster.sessionId) ? ` It was posted by task ${poster.taskId}, whose worker could not take it now; resume or steer the task if the answer needs it.`
      : this.ports.isHome(poster.sessionId) ? "" : ` It was posted by session ${poster.sessionId}, which no longer exists.`;
    this.forHome.set(decision.id, { customType: INPUT_TRIGGER_MESSAGE, display: true, content: injectedText(`${body}${note}`, from, "decision", authority),
      details: { eventId: `decision:${decision.id}`, trigger: { kind: "gateway", sourceId: "decisions", eventId: decision.id, title: decision.state === "expired" ? "Decision expired" : "Decision answered" } } });
    this.ports.wakeHome();
  }

  pending(route: InputTriggerRoute): boolean {
    return route.enabled && [...this.forHome.keys()].some(id => !this.handedOut.has(`decision:${id}`));
  }

  async admit(route: InputTriggerRoute, _operationId: string, delivery: InputDelivery,
    append: (message: InputMessage) => Promise<void>, prepare: () => Promise<InputEnvelope>): Promise<InputTrigger | undefined> {
    if (!route.enabled) return undefined;
    const envelope = await prepare();
    let { tokens, bytes, entries } = envelope;
    const selected: InputMessage[] = [];
    for (const message of this.forHome.values()) {
      if (this.handedOut.has(message.details.eventId)) continue;
      const cost = estimateTokens(projectInjectedMessages([{ role: "custom", ...message, timestamp: Date.now() }], undefined)[0]!);
      const size = Buffer.byteLength(JSON.stringify(message)) + Buffer.byteLength(JSON.stringify(inputMessageOrigin(message))) + 4096;
      if (tokens < cost || bytes < size || entries < 2) continue;
      tokens -= cost; bytes -= size; entries -= 2;
      selected.push(message);
    }
    const trigger = delivery === "wake" ? selected.pop() : undefined;
    if (trigger) this.handedOut.add(trigger.details.eventId);
    for (const message of selected) {
      envelope.signal.throwIfAborted();
      this.handedOut.add(message.details.eventId);
      await append(message);
    }
    return trigger ? { message: trigger } : undefined;
  }

  async release(eventId: string): Promise<void> { this.handedOut.delete(eventId); }

  async committed(): Promise<void> { this.sweep(); }
}
