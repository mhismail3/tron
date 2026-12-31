import { injectedText, projectInjectedMessages } from "../../kernel/host/injected-text.js";
import { inputMessageOrigin, type InputDelivery, type InputEnvelope, type InputMessage, type InputTrigger, type InputTriggerInbox, type InputTriggerRoute } from "../../kernel/host/input-admission.js";
import { estimateTokens, type FileEntry } from "../../kernel/pi/coding-agent.js";
import { INPUT_TRIGGER_MESSAGE } from "../../kernel/receipts/delivery-tags.js";
import type { Decision, InboundEvent } from "../../protocol/types.js";
import type { DecisionStore } from "./decision-store.js";
import { INVITATION, invitationCopy, PATTERNS } from "./decision-admission.js";
import { randomUUID } from "node:crypto";
import { GatewayError } from "../../errors.js";
import { inboundSummary } from "../../protocol/inbound-envelope.js";

const RETRY_MS = 30_000;
const MESSAGES_HELD = 50;
const INFLIGHT_MS = 10 * 60_000;
const PROOF_MS = 2_000;
type From = "maintainer" | "tron-home" | "gateway";

export interface DecisionDeliveryPorts {
  entries(sessionId: string): Promise<readonly FileEntry[] | undefined>;
  homeSession(): string | undefined;
  isHome(sessionId: string): boolean;
  workerTask(sessionId: string): string | undefined;
  taskTitle(taskId: string): Promise<string | undefined>;
  deliverToTask(taskId: string, text: string, from: From | "worker", inbound: InboundEvent, waitingDecision?: string): Promise<boolean>;
  prompt(sessionId: string, decisionId: string, text: string, inbound: InboundEvent): Promise<"sent" | "busy" | "gone">;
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

function decisionEvent(decision: Decision): InboundEvent {
  if (decision.state === "expired") return { kind: "decision-expired", decisionId: decision.id, title: decision.title, question: decision.question };
  const answer = decision.answer!;
  const option = decision.options.find(candidate => candidate.id === answer.optionId);
  return { kind: "decision-answered", decisionId: decision.id, title: decision.title, question: decision.question, by: answer.by,
    ...(option ? { choice: { id: option.id, label: option.label } } : {}), recommended: option?.id === decision.recommended,
    ...(answer.text ? { text: answer.text } : {}) };
}

function askEvent(decision: Decision, posterTitle: string | undefined): InboundEvent {
  return { kind: "decision-ask", decisionId: decision.id, title: decision.title, question: decision.question,
    postedBy: decision.poster.taskId ?? decision.poster.sessionId, options: decision.options.map(option => ({ id: option.id, label: option.label })),
    recommended: decision.recommended, ...(posterTitle ? { posterTitle } : {}) };
}

function text(entry: FileEntry): string | undefined {
  const content = entry.type === "custom_message" ? entry.content
    : entry.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : undefined;
}

function askMessage(decision: Decision): string {
  const options = decision.options.map(option => `- ${option.id}: ${option.label} — ${option.consequence}${option.id === decision.recommended ? " (recommended)" : ""}`).join("\n");
  return `Decision ${decision.id} asks Home (posted by task ${decision.poster.taskId ?? decision.poster.sessionId}, revision ${decision.revision}): ${decision.title}\n`
    + `${decision.question}\n${decision.context}\nOptions:\n${options}\nWhy recommended: ${decision.why}\nBlocks: ${decision.blocks.text}\n`
    + "Answer it with decision answer when the question is objective; otherwise post it to the maintainer with your recommendation and this item as a source.";
}

function holds(entries: readonly FileEntry[], body: string): string | undefined {
  return entries.find(entry => text(entry)?.includes(body))?.id;
}

function deliveredEntry(entries: readonly FileEntry[], decision: Decision): string | undefined {
  return holds(entries, decisionMessage(decision));
}

export class DecisionDelivery implements InputTriggerInbox {
  private readonly inflight = new Map<string, { sessionId: string; taskId?: string; at: number }>();
  private readonly forHome = new Map<string, InputMessage>();
  private readonly handedOut = new Set<string>();
  private readonly messaging = new Set<string>();
  private running: Promise<void> | undefined;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private unproven = false;

  constructor(private readonly store: DecisionStore, private readonly ports: DecisionDeliveryPorts) {
    store.onChange(() => this.sweep());
  }

  start(): void { this.sweep(); }

  async invite(sessionId: string, toolCallId: string, entryId: string, first: boolean, target: string, revoke: () => void): Promise<() => Promise<void>> {
    const taskId = this.ports.workerTask(sessionId);
    const posted = first ? this.store.all().filter(item => item.pattern === INVITATION && item.poster.sessionId === sessionId &&
      item.sources[0]?.kind === "entry" && item.sources[0].entryId === entryId) : [];
    const existing = posted.find(item => item.state === "open");
    if (posted.length && !existing) throw new GatewayError("conflict", "This invitation has already ended.");
    if (existing) this.store.announce(existing.id);
    const item = existing ?? (await this.store.post({ sessionId, toolCallId, home: this.ports.isHome(sessionId), ...(taskId ? { taskId } : {}) }, {
      key: `handoff:${randomUUID()}`, kind: "choice", category: "hands-on", pattern: INVITATION, audience: "maintainer",
      ...invitationCopy(target),
      options: [{ id: "take", label: "Take Over", consequence: "You control this target until you hand back or stop." },
        { id: "later", label: "Later", consequence: "The offer expires if you don’t take over." }],
      recommended: "take", why: "Tron is waiting for your input.", blocks: { text: "The current step" },
      sources: [{ kind: "entry", sessionId, entryId, label: "Take over the Mac" }], evidence: [],
    }, [], { patterns: PATTERNS })).decision;
    const check = () => { if (!this.store.isOpen(item.id, item.revision)) revoke(); };
    const unsubscribe = this.store.onChange(check);
    check();
    return async () => { unsubscribe(); await this.store.retireInvitation(item.id); };
  }

  async messageHome(taskId: string, text: string): Promise<string> {
    const held = [...this.forHome.keys()].filter(key => key.startsWith("message:"));
    if (!this.ports.homeSession()) throw new GatewayError("conflict", "Home is not enabled; nothing received this message");
    if (this.messaging.has(taskId) || held.some(key => key.startsWith(`message:${taskId}:`))) throw new GatewayError("conflict", "Your previous message to Home is not delivered yet; keep working and send the next one after it arrives");
    if (held.length + this.messaging.size >= MESSAGES_HELD) throw new GatewayError("busy", `Home has ${MESSAGES_HELD} undelivered messages; keep working and retry later`, true);
    this.messaging.add(taskId);
    try { return this.holdMessage(taskId, text, await this.ports.taskTitle(taskId)); }
    finally { this.messaging.delete(taskId); }
  }

  private holdMessage(taskId: string, text: string, title: string | undefined): string {
    const id = randomUUID();
    const key = `message:${taskId}:${id}`;
    const inbound: InboundEvent = { kind: "message", taskId, ...(title ? { title } : {}), messageId: id, text };
    this.forHome.set(key, { customType: INPUT_TRIGGER_MESSAGE, display: true,
      content: injectedText(`Message ${id} from task ${taskId}: ${text}\nAnswer with task steer when it needs one; settle objective questions yourself.`, "worker", "message", "none"),
      details: { eventId: key, trigger: { kind: "gateway", sourceId: `task:${taskId}`, eventId: id, title: inboundSummary(inbound) }, inbound } });
    this.ports.wakeHome();
    return id;
  }

  async messageTask(from: string, to: string, text: string): Promise<void> {
    if (from === to) throw new GatewayError("invalid_request", "A task does not message itself");
    const title = await this.ports.taskTitle(from);
    if (!await this.ports.deliverToTask(to, `Message from task ${from}: ${text}`, "worker", { kind: "message", taskId: from, ...(title ? { title } : {}), text })) {
      throw new GatewayError("conflict", `Task ${to} has no live worker to take a message; message home instead, or park with checkin waitFor {task: "${to}", until: "settled"}`);
    }
  }

  waitState(decisionId: string, sessionId: string): "open" | "closed" | "foreign" {
    const decision = this.store.all().find(item => item.id === decisionId);
    if (!decision || (decision.poster.sessionId !== sessionId
      && !(this.ports.isHome(sessionId) && this.ports.isHome(decision.poster.sessionId)))) return "foreign";
    return decision.state === "open" ? "open" : "closed";
  }
  announce(decisionId: string): void { this.store.announce(decisionId); }
  openCounts() { return this.store.openCounts(); }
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
    await this.ask(entries);
    await this.messagesDelivered(entries);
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

  private async ask(entries: (sessionId: string) => Promise<readonly FileEntry[] | undefined>): Promise<void> {
    const home = this.ports.homeSession();
    const open = new Set<string>();
    for (const decision of this.store.all()) {
      if (decision.state !== "open" || decision.audience !== "home" || decision.kind !== "choice" || this.ports.isHome(decision.poster.sessionId)) continue;
      const key = `ask:${decision.id}`;
      open.add(key);
      if (!home || this.forHome.has(key)) continue;
      const body = askMessage(decision);
      const posterTitle = decision.poster.taskId ? await this.ports.taskTitle(decision.poster.taskId) : undefined;
      try {
        const read = await entries(home);
        if (read && holds(read, body)) continue;
      } catch { this.unproven = true; continue; }
      this.forHome.set(key, { customType: INPUT_TRIGGER_MESSAGE, display: true, content: injectedText(body, "worker", "decision", "none"),
        details: { eventId: `decision-ask:${decision.id}:${decision.revision}`, trigger: { kind: "gateway", sourceId: "decisions", eventId: decision.id, title: "Decision for Home" }, inbound: askEvent(decision, posterTitle) } });
      this.ports.wakeHome();
    }
    for (const [key, message] of this.forHome) if (key.startsWith("ask:") && !open.has(key)) {
      this.forHome.delete(key);
      this.handedOut.delete(message.details.eventId);
    }
  }

  private async messagesDelivered(entries: (sessionId: string) => Promise<readonly FileEntry[] | undefined>): Promise<void> {
    const home = this.ports.homeSession();
    const sent = [...this.forHome].filter(([key, message]) => key.startsWith("message:") && this.handedOut.has(message.details.eventId));
    if (!home || !sent.length) return;
    try {
      const read = await entries(home);
      for (const [key, message] of sent) if (read && holds(read, message.content)) {
        this.forHome.delete(key);
        this.handedOut.delete(message.details.eventId);
      }
    } catch { this.unproven = true; }
  }

  private async deliver(decision: Decision, proof: string | undefined): Promise<void> {
    if (proof) {
      await this.store.markDelivered(decision.id, proof);
      this.inflight.delete(decision.id);
      const message = this.forHome.get(decision.id);
      this.forHome.delete(decision.id);
      if (message) this.handedOut.delete(message.details.eventId);
      return;
    }
    const sent = this.inflight.get(decision.id);
    if (sent && Date.now() - sent.at < INFLIGHT_MS && (!sent.taskId || this.ports.workerTask(sent.sessionId) === sent.taskId)) return;
    this.inflight.delete(decision.id);
    if (this.forHome.has(decision.id)) return;
    await this.route(decision);
  }

  private async route(decision: Decision): Promise<void> {
    const body = decisionMessage(decision);
    const { from, authority } = speaker(decision);
    const poster = decision.poster;
    const worker = this.ports.workerTask(poster.sessionId);
    if (worker && await this.ports.deliverToTask(worker, body, from, decisionEvent(decision), worker === poster.taskId ? undefined : decision.id)) {
      this.inflight.set(decision.id, { sessionId: poster.sessionId, taskId: worker, at: Date.now() });
      return;
    }
    if (!poster.taskId && !this.ports.isHome(poster.sessionId)) {
      const sent = await this.ports.prompt(poster.sessionId, decision.id, injectedText(body, from, "decision", authority), decisionEvent(decision));
      if (sent === "busy") { this.unproven = true; return; }
      if (sent === "sent") { this.inflight.set(decision.id, { sessionId: poster.sessionId, at: Date.now() }); return; }
    }
    const note = poster.taskId && !this.ports.isHome(poster.sessionId) ? ` It was posted by task ${poster.taskId}, whose worker could not take it now; resume or steer the task if the answer needs it.`
      : this.ports.isHome(poster.sessionId) || poster.sessionId === "decisions-v1" ? "" : ` It was posted by session ${poster.sessionId}, which no longer exists.`;
    this.forHome.set(decision.id, { customType: INPUT_TRIGGER_MESSAGE, display: true, content: injectedText(`${body}${note}`, from, "decision", authority),
      details: { eventId: `decision:${decision.id}`, trigger: { kind: "gateway", sourceId: "decisions", eventId: decision.id, title: decision.state === "expired" ? "Decision expired" : "Decision answered" }, inbound: decisionEvent(decision) } });
    this.ports.wakeHome();
  }

  pending(route: InputTriggerRoute): boolean {
    return route.enabled && [...this.forHome.values()].some(message => !this.handedOut.has(message.details.eventId));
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
