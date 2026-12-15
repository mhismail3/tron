import type { ChatOrigin, HomeTaskOutcome, InboundEnvelope, InboundEvent, InboundRef, InboundSender, InboundSenderKind } from "./types.js";

const SUMMARY_CHARACTERS = 120;
const SUBJECT: Record<InboundSenderKind, string> = { task: "A task", parent: "The parent session", home: "Home", maintainer: "You", tron: "Tron",
  automation: "An automation", iphone: "Your iPhone", extension: "An extension" };
const OBJECT: Record<InboundSenderKind, string> = { task: "a task", parent: "the parent session", home: "Home", maintainer: "you", tron: "Tron",
  automation: "an automation", iphone: "your iPhone", extension: "an extension" };
const ENDED: Record<HomeTaskOutcome, string> = { final: "finished", progress: "reported progress", "needs-input": "needs input", limited: "hit a limit",
  interrupted: "was interrupted", unknown: "ended" };
const REFS: ReadonlyArray<readonly [string, string]> = [["messageId", "Message"], ["taskId", "Task"], ["postedBy", "Posted by"], ["decisionId", "Decision"],
  ["automationId", "Automation"], ["from", "From"], ["to", "To"]];

function short(text: string): string {
  const characters = [...text.replace(/\s+/gu, " ").trim()];
  return characters.length > SUMMARY_CHARACTERS ? `${characters.slice(0, SUMMARY_CHARACTERS - 1).join("")}…` : characters.join("");
}

function firstSentence(text: string): string {
  const line = text.trim().split("\n", 1)[0]!;
  return /^(.+?[.!?])(\s|$)/u.exec(line)?.[1] ?? line;
}

export function inboundSummary(event: InboundEvent): string {
  switch (event.kind) {
    case "message": return short(`${event.title ?? "A task"}: ${firstSentence(event.text)}`);
    case "steer": return `${SUBJECT[event.by]} steered this task`;
    case "brief": return event.resumed ? `${SUBJECT[event.by]} resumed this task` : `Task brief from ${OBJECT[event.by]}`;
    case "settings": return `${SUBJECT[event.by]} changed this session's settings`;
    case "task-result": return short(event.reported ? `Task ${ENDED[event.outcome]}: ${event.title}` : `Task ended without a report: ${event.title}`);
    case "task-silent": return short(`Task quiet for 10 minutes: ${event.title}`);
    case "child-result": return short(`Child task ${ENDED[event.outcome]}: ${event.title}`);
    case "decision-answered": return short(`${event.by === "home" ? "Home" : "You"} answered: ${event.choice?.label ?? event.text ?? "no option"}`);
    case "decision-expired": return short(`Decision expired: ${event.title}`);
    case "decision-ask": return short(`${event.posterTitle ?? "A task"} asks Home: ${event.title}`);
    case "pending-results": return `${event.count} more task ${event.count === 1 ? "result" : "results"} waiting`;
    case "tron-updated": return event.rolledBack ? `Tron update rolled back to ${event.from.slice(0, 7)}` : `Tron updated to ${event.to.slice(0, 7)}`;
    case "device": return short(`iPhone: ${event.event}`);
    case "automation": return short(`Automation: ${event.name}`);
    case "wait-released": return "Wait over; task resumed";
    case "models-exhausted": return `No ${event.role} model is available`;
  }
}

const AUTHORS: Readonly<Record<string, InboundSenderKind>> = { "tron-home": "home", maintainer: "maintainer", worker: "task", automation: "automation",
  gateway: "tron", "pi-subagents": "extension" };

function sender(event: InboundEvent | undefined, origin: ChatOrigin, author: string | undefined): InboundSender {
  switch (event?.kind) {
    case "message": case "task-result": case "task-silent": case "child-result":
      return { kind: "task", id: event.taskId, ...(event.title ? { title: event.title } : {}) };
    case "decision-ask": return { kind: "task", id: event.postedBy, ...(event.posterTitle ? { title: event.posterTitle } : {}) };
    case "steer": case "brief": case "settings": return { kind: event.by };
    case "decision-answered": return { kind: event.by };
    case "automation": return { kind: "automation", id: event.automationId, title: event.name };
    case "device": return { kind: "iphone" };
    case undefined: break;
    default: return { kind: "tron" };
  }
  const id = origin.ownerId ? { id: origin.ownerId } : {};
  const kind = author ? AUTHORS[author] : undefined;
  if (kind) return { kind, ...(kind === "task" || kind === "automation" ? id : {}) };
  return origin.kind === "user" ? { kind: "maintainer" } : { kind: "extension", ...id, ...(origin.title ? { title: origin.title } : {}) };
}

export function inboundEnvelope(event: InboundEvent | undefined, origin: ChatOrigin, author: string | undefined, text: string): InboundEnvelope {
  const facts = event as Record<string, unknown> | undefined;
  const refs: InboundRef[] = facts ? REFS.flatMap(([key, label]) => typeof facts[key] === "string" ? [{ label, value: facts[key] }] : [])
    : origin.ownerId ? [{ label: "Source", value: origin.ownerId }] : [];
  const line = (text.split("\n").find(candidate => candidate.trim()) ?? "").replace(/^\[[^\]]*\]\s*/u, "");
  const message = /^Message \S+ from task \S+: (.*)$/u.exec(line)?.[1];
  const summary = event ? inboundSummary(event) : short(message === undefined ? origin.title ?? line : `Task message: ${firstSentence(message)}`) || "Message";
  return { sender: sender(event, origin, author), summary, refs, ...(event ? { event } : {}) };
}
