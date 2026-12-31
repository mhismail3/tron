import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { GatewayError } from "../../errors.js";
import { durableAtomicWriteJson, durableRemove, isDurablePublicationUncertain } from "../../foundation/durable-json.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { core, type Answerer, type Event } from "../../core/home/decisions/facade.js";
import { decodeDecisionMiss, type ChangeReview, type Decision, type DecisionAnswerReceipt, type DecisionCategory, type DecisionEvidence, type DecisionListPage, type DecisionMiss, type DecisionPoster, type DecisionSource } from "../../protocol/types.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { redactCredentials } from "../../util/credential-redaction.js";
import { admitPath, admitPost, admitRecord, admitSources, DECISION_BUDGET, deletionTarget, HANDOFF_ENDED, INVITATION, ONE_OFF, patternProblem, refuseProblems, type PatternSnapshot, VIDEO, videoProblem, type DecisionPostInput } from "./decision-admission.js";

const RETAINED = 10_000;
const RAW_IMAGE_BYTES = 32 * 1024 * 1024;
export const VIDEO_CHUNK_BYTES = 512 * 1024;
const run = promisify(execFile);

interface Envelope { version: 1; storeRevision: number; digest?: string; decision: Decision }
export interface DecisionCaller extends DecisionPoster { home: boolean }
export type DecisionAnswerActor =
  | { by: "maintainer"; deviceId: string; commandId: string }
  | { by: "agent"; caller: DecisionCaller; commandId: string };
type Log = (message: string, metadata: Record<string, unknown>) => void;

const refuse = (code: "invalid_request" | "not_found" | "conflict", message: string): never => { throw new GatewayError(code, `decision: ${message}`); };
const needReason = (reason: string) => { if (!reason.trim() || [...reason].length > 280) refuse("invalid_request", "reason is required (at most 280 characters)"); };
const queueItem = (decision: Decision) => decision.kind === "choice" || decision.kind === "action";
const order = (a: Decision, b: Decision) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
const closedOrder = (a: Decision, b: Decision) => (b.closedAt ?? b.createdAt).localeCompare(a.closedAt ?? a.createdAt) || b.id.localeCompare(a.id);
export const visibleTo = (caller: DecisionCaller, decision: Decision) => caller.home || decision.poster.sessionId === caller.sessionId;
const byPoster = (caller: DecisionCaller, decision: Decision) => caller.sessionId === decision.poster.sessionId;
const poster = (caller: DecisionCaller): DecisionPoster => ({ sessionId: caller.sessionId, ...(caller.taskId ? { taskId: caller.taskId } : {}),
  ...(caller.operationId ? { operationId: caller.operationId } : {}), toolCallId: caller.toolCallId });

function redactInput(raw: DecisionPostInput): DecisionPostInput {
  const r = redactCredentials;
  return { ...raw, title: r(raw.title), question: r(raw.question), context: r(raw.context), why: r(raw.why),
    blocks: { ...raw.blocks, text: r(raw.blocks.text) }, ...(raw.summary === undefined ? {} : { summary: r(raw.summary) }),
    ...(raw.steps === undefined ? {} : { steps: raw.steps.map(step => ({ text: r(step.text), ...(step.command === undefined ? {} : { command: r(step.command) }) })) }),
    options: raw.options.map(option => ({ ...option, label: r(option.label), consequence: r(option.consequence),
      ...(option.detail ? { detail: { effect: r(option.detail.effect), reversible: r(option.detail.reversible), ...(option.detail.cost === undefined ? {} : { cost: r(option.detail.cost) }) } } : {}) })),
    sources: raw.sources.map(source => ({ ...source, label: r(source.label) })),
    evidence: raw.evidence.map(item => item.kind === "text" ? { kind: "text" as const, text: r(item.text) } : item) };
}

const IMAGE_SIDES = [1600, 1200, 900, 640, 480, 320] as const;

async function reencode(source: string, target: string): Promise<number> {
  const info = await stat(source);
  if (!info.isFile() || info.size > RAW_IMAGE_BYTES) refuse("invalid_request", "an evidence image must be a file of at most 32 MB");
  for (const side of IMAGE_SIDES) {
    await run("/usr/bin/sips", ["-s", "format", "png", "-Z", String(side), source, "--out", target], { timeout: 20_000 })
      .catch(() => refuse("invalid_request", "an evidence image could not be read as an image"));
    const bytes = (await stat(target)).size;
    if (bytes <= DECISION_BUDGET.imageBytes) return bytes;
  }
  return refuse("invalid_request", `an evidence image does not fit ${DECISION_BUDGET.imageBytes} bytes as PNG at ${IMAGE_SIDES.at(-1)} px`);
}

async function copyVideo(source: string, target: string): Promise<number> {
  const info = await stat(source);
  if (!info.isFile() || info.size > DECISION_BUDGET.videoBytes) refuse("invalid_request", `an evidence video must be a file of at most ${DECISION_BUDGET.videoBytes / 1024 / 1024} MB`);
  const data = await readFile(source);
  if (data.length > DECISION_BUDGET.videoBytes) refuse("invalid_request", `an evidence video must be a file of at most ${DECISION_BUDGET.videoBytes / 1024 / 1024} MB`);
  const problem = videoProblem(data);
  if (problem) refuse("invalid_request", `an evidence video ${problem}`);
  await writeFile(target, data, { mode: 0o600 });
  return data.length;
}

interface Prepared { id: string; input: DecisionPostInput; evidence: DecisionEvidence[]; digest: string }

export class DecisionStore {
  private readonly directory: string;
  private readonly workspace: string;
  private readonly mutex = new AsyncMutex();
  private readonly records = new Map<string, Envelope>();
  private readonly missed = new Map<string, DecisionMiss>();
  private readonly listeners = new Set<(change: { revision: number; openCount: number; ids: string[] }) => void>();
  private storeRevision = 0;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  private uncertain = false;

  constructor(tronHome: string, private readonly log: Log = () => {}) {
    this.directory = tronHomePath(tronHome, "state/decisions");
    this.workspace = tronHomePath(tronHome, "workspace");
  }

  private locked<T>(operation: () => Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      if (this.uncertain) refuse("conflict", "an earlier write's outcome is uncertain; the store accepts changes again after the Gateway restarts");
      return operation();
    });
  }
  announce(id: string): void { if (this.records.has(id)) this.emit([id]); }

  private emit(ids: string[]): void {
    const change = { revision: this.storeRevision, openCount: this.values().filter(item => item.state === "open").length, ids };
    for (const listener of this.listeners) listener(change);
  }

  onChange(listener: (change: { revision: number; openCount: number; ids: string[] }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async initialize(): Promise<void> {
    await this.mutex.run(async () => {
      await mkdir(join(this.directory, "evidence"), { recursive: true, mode: 0o700 });
      for (const name of await readdir(this.directory)) {
        const path = join(this.directory, name);
        if (name.endsWith(".tmp")) { await rm(path, { force: true }); continue; }
        if (!name.endsWith(".json")) continue;
        const envelope = JSON.parse(await readFile(path, "utf8")) as Envelope;
        if (envelope.version !== 1 || !Number.isSafeInteger(envelope.storeRevision) || `${envelope.decision?.id}.json` !== name) throw new Error(`Decision record ${name} is invalid`);
        admitRecord(envelope.decision);
        this.records.set(envelope.decision.id, envelope);
        this.storeRevision = Math.max(this.storeRevision, envelope.storeRevision);
      }
      await mkdir(join(this.directory, "misses"), { recursive: true, mode: 0o700 });
      for (const name of await readdir(join(this.directory, "misses"))) {
        const path = join(this.directory, "misses", name);
        if (name.endsWith(".tmp")) { await rm(path, { force: true }); continue; }
        if (!name.endsWith(".json")) continue;
        const miss = decodeDecisionMiss(JSON.parse(await readFile(path, "utf8")));
        if (`${miss.id}.json` !== name) throw new Error(`Decision miss ${name} is invalid`);
        this.missed.set(miss.id, miss);
      }
      for (const name of await readdir(join(this.directory, "evidence"))) {
        if (!this.records.has(name)) await rm(join(this.directory, "evidence", name), { recursive: true, force: true });
      }
      for (const decision of this.values()) if (decision.state === "open" && decision.tap) await this.write([this.settled(decision, "expired")]);
      for (const decision of this.values()) {
        const old = decision.supersedes ? this.records.get(decision.supersedes)?.decision : undefined;
        if (old?.state === "open") await this.write([{ ...old, state: "superseded", reason: `superseded by ${decision.id}`, closedAt: decision.createdAt }]);
      }
      for (const item of this.values()) await this.closeInvitation(item);
    });
    this.schedule();
  }

  dispose(): void { this.disposed = true; clearTimeout(this.timer); this.listeners.clear(); }

  isOpen(id: string, revision: number): boolean {
    const item = this.records.get(id)?.decision;
    return !this.disposed && !this.uncertain && item?.revision === revision && item.state === "open"
      && item.audience === "maintainer" && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now());
  }

  openCounts(): { maintainer: number; expiring: number; proceeding: number; home: number } | undefined {
    if (this.disposed || this.uncertain) return undefined;
    const now = Date.now();
    const open = this.values().filter(item => item.state === "open" && (!item.expiresAt || Date.parse(item.expiresAt) > now));
    const needs = open.filter(item => item.audience === "maintainer" && !item.proceeding);
    return { maintainer: needs.length, expiring: needs.filter(item => item.expiresAt).length,
      proceeding: open.filter(item => item.audience === "maintainer" && item.proceeding).length, home: open.filter(item => item.audience === "home").length };
  }

  get(id: string): Decision { return structuredClone(this.record(id)); }
  all(): Decision[] { return structuredClone(this.values()); }
  misses(): DecisionMiss[] { return structuredClone([...this.missed.values()]); }

  list(input: { state: "open" | "history"; category?: DecisionCategory; cursor?: string; limit: number }): DecisionListPage {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50) refuse("invalid_request", "limit must be 1–50");
    const counts: Partial<Record<DecisionCategory, number>> = {};
    const open = this.values().filter(decision => decision.state === "open");
    for (const decision of open) counts[decision.category] = (counts[decision.category] ?? 0) + 1;
    const rows = (input.state === "open" ? open.sort(order) : this.values().filter(decision => decision.state !== "open").sort(closedOrder))
      .filter(decision => !input.category || decision.category === input.category);
    const start = input.cursor === undefined ? 0 : rows.findIndex(decision => decision.id === input.cursor) + 1;
    if (input.cursor !== undefined && start === 0) refuse("conflict", "the page cursor is no longer in this list; reload from the first page");
    const items = rows.slice(start, start + input.limit);
    return { items: structuredClone(items), ...(start + input.limit < rows.length ? { nextCursor: items.at(-1)!.id } : {}),
      openCount: open.length, countsByCategory: counts, revision: this.storeRevision };
  }

  async evidence(id: string, name: string, offset = 0): Promise<{ name: string; mimeType: string; data: string }> {
    const item = this.record(id).evidence.find(entry => entry.kind !== "text" && entry.name === name);
    if (!item || item.kind === "text") return refuse("not_found", `decision ${id} has no evidence ${name}`);
    if (item.kind === "image" ? offset !== 0 : offset >= item.bytes) refuse("invalid_request", `offset ${offset} is outside evidence ${name}`);
    const path = join(this.directory, "evidence", id, name);
    if (!(await lstat(path).catch(() => undefined))?.isFile()) refuse("not_found", `evidence ${name} is unavailable`);
    if (item.kind === "image") return { name, mimeType: item.mimeType, data: (await readFile(path)).toString("base64") };
    const file = await open(path, "r");
    try {
      const chunk = Buffer.alloc(Math.min(VIDEO_CHUNK_BYTES, item.bytes - offset));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      return { name, mimeType: item.mimeType, data: chunk.subarray(0, bytesRead).toString("base64") };
    } finally {
      await file.close();
    }
  }

  async post(caller: DecisionCaller, input: DecisionPostInput, roots: readonly string[], patterns: PatternSnapshot): Promise<{ decision: Decision; existing: boolean; replaced?: string }> {
    const prepared = await this.prepare(caller, input, roots, patterns);
    return this.settle(prepared, () => this.locked(async () => {
      const same = this.openKey(input.key);
      if (same) {
        if (this.records.get(same.id)!.digest === prepared.digest) return { decision: structuredClone(same), existing: true };
        if (!byPoster(caller, same)) refuse("conflict", `key ${input.key} is another poster's open decision ${same.id}; use your own key`);
        return { decision: await this.replace(caller, same, prepared), existing: false, replaced: same.id };
      }
      const open = this.values().filter(decision => decision.state === "open" && queueItem(decision)).length;
      if (core.Admit(open) === "Full") refuse("conflict", `${open} decisions are open; that is the cap`);
      return { decision: (await this.write([this.compose(caller, prepared)], prepared.digest))[0]!, existing: false };
    }));
  }

  async supersede(caller: DecisionCaller, id: string, input: DecisionPostInput, roots: readonly string[], patterns: PatternSnapshot): Promise<Decision> {
    this.decide(this.record(id), { $: "Supersede", byPoster: byPoster(caller, this.record(id)) });
    const prepared = await this.prepare(caller, input, roots, patterns, id);
    return this.settle(prepared, () => this.locked(async () => {
      const old = this.record(id);
      const other = this.openKey(input.key);
      if (other && other.id !== old.id) refuse("conflict", `key ${input.key} names another open decision`);
      return this.replace(caller, old, prepared);
    }));
  }

  private async replace(caller: DecisionCaller, old: Decision, prepared: Prepared): Promise<Decision> {
    this.decide(old, { $: "Supersede", byPoster: byPoster(caller, old) });
    const decision = this.compose(caller, prepared, old.id);
    const [written] = await this.write([decision, { ...old, state: "superseded", reason: `superseded by ${decision.id}`, closedAt: decision.createdAt }], prepared.digest);
    return written!;
  }

  private async closeInvitation(item: Decision): Promise<void> {
    if (item.pattern !== INVITATION || item.state !== "open" || item.tap) return;
    const state = this.decide(item, { $: "Withdraw", actor: "poster" });
    await this.write([{ ...item, state, reason: HANDOFF_ENDED, closedAt: new Date().toISOString() }]);
  }

  retireInvitation(id: string): Promise<void> {
    return this.locked(async () => {
      const item = this.records.get(id)?.decision;
      if (item) await this.closeInvitation(item);
    });
  }

  async withdraw(caller: DecisionCaller, id: string, reason: string, posterWorking: (sessionId: string) => boolean): Promise<Decision> {
    needReason(reason);
    return this.locked(async () => {
      const item = this.record(id);
      const actor: Answerer = byPoster(caller, item) ? "poster" : caller.home ? "homeAgent" : "other";
      const state = this.decide(item, { $: "Withdraw", actor });
      if (actor === "homeAgent" && posterWorking(item.poster.sessionId)) refuse("conflict", `decision ${id} belongs to a running task; steer it to withdraw its own item`);
      return (await this.write([{ ...item, state, reason, closedAt: new Date().toISOString() }]))[0]!;
    });
  }

  async answer(actor: DecisionAnswerActor, id: string, revision: number, optionId: string | undefined, text: string | undefined): Promise<DecisionAnswerReceipt> {
    return this.locked(async () => {
      const item = this.record(id);
      if (item.answer?.commandId === actor.commandId) return { state: item.state, revision: item.revision };
      if (optionId === undefined && !text?.trim()) refuse("invalid_request", "an answer names an option, free text or both");
      if (optionId !== undefined && !item.options.some(option => option.id === optionId)) refuse("invalid_request", `decision ${id} has no option ${optionId}`);
      if (text !== undefined && Buffer.byteLength(text) > DECISION_BUDGET.answerTextBytes) refuse("invalid_request", "answer text is at most 4 KiB");
      const answerer: Answerer = actor.by === "maintainer" ? "device" : actor.caller.sessionId === item.poster.sessionId ? "poster"
        : actor.caller.home ? "homeAgent" : "other";
      const state = this.decide(item, { $: "Answer", actor: answerer, seen: revision });
      const at = new Date().toISOString();
      const [written] = await this.write([{ ...item, state, closedAt: at, delivery: { state: "pending" }, answer: {
        ...(optionId === undefined ? {} : { optionId }), ...(text?.trim() ? { text } : {}), by: actor.by === "maintainer" ? "maintainer" : "home",
        at, commandId: actor.commandId, ...(actor.by === "maintainer" ? { deviceId: actor.deviceId } : {}) } }]);
      return { state: written!.state, revision: written!.revision };
    });
  }

  async delete(caller: DecisionCaller, id: string): Promise<{ id: string; deleted: string[]; failed: string[] }> {
    const targets = await this.locked(async () => {
      const item = this.record(id);
      if (!byPoster(caller, item) && !caller.home) refuse("invalid_request", `only decision ${id}'s poster or Home runs its deletion`);
      if (!item.deletes || item.state !== "answered" || item.answer?.by !== "maintainer" || item.answer.optionId !== "delete" || item.answer.text || item.reversed) {
        refuse("conflict", `decision ${id} is not a delete card the maintainer answered delete, without text and not reversed`);
      }
      if (item.deleted) refuse("conflict", `decision ${id}'s deletion already ran at ${item.deleted.at}`);
      const checked = await Promise.all(item.deletes!.map(path => deletionTarget(this.workspace, path)));
      refuseProblems(checked.flatMap(entry => "problem" in entry ? [entry.problem] : []));
      await this.write([{ ...item, deleted: { at: new Date().toISOString(), sessionId: caller.sessionId, toolCallId: caller.toolCallId } }]);
      return item.deletes!.map((path, index) => ({ path, target: (checked[index] as { target: string }).target }));
    });
    const deleted: string[] = [], failed: string[] = [];
    for (const { path, target } of targets) {
      await rm(target, { recursive: true }).then(() => deleted.push(path), (error: unknown) => failed.push(`${path}: ${error instanceof Error ? error.message : String(error)}`));
    }
    this.log("Decision deletion ran", { event: "decision.deleted", id, sessionId: caller.sessionId, deleted, failed });
    return { id, deleted, failed };
  }

  homeOnly(caller: DecisionCaller, action: string): void { if (!caller.home) refuse("invalid_request", `${action} is for Home`); }

  private async homeNote(caller: DecisionCaller, action: string, reason: string, sources: readonly DecisionSource[], roots: readonly string[]): Promise<DecisionSource[]> {
    this.homeOnly(caller, action);
    needReason(reason);
    const found: string[] = [];
    const admitted = await admitSources(sources.map(source => ({ ...source, label: redactCredentials(source.label) })), roots, found);
    refuseProblems(found);
    return admitted;
  }

  async reverse(caller: DecisionCaller, id: string, reason: string, sources: readonly DecisionSource[], roots: readonly string[]): Promise<Decision> {
    const admitted = await this.homeNote(caller, "reverse", reason, sources, roots);
    return this.locked(async () => {
      const item = this.record(id);
      if (item.state !== "answered") refuse("conflict", `decision ${id} is ${item.state}; only an answered decision is reversed`);
      if (item.reversed) return structuredClone(item);
      return (await this.write([{ ...item, reversed: { at: new Date().toISOString(), reason: redactCredentials(reason), sources: admitted } }]))[0]!;
    });
  }

  async miss(caller: DecisionCaller, input: { reason: string; category?: DecisionCategory | undefined; pattern?: string | undefined; decisionId?: string | undefined; sources: readonly DecisionSource[] },
    roots: readonly string[], patterns: PatternSnapshot): Promise<DecisionMiss> {
    const sources = await this.homeNote(caller, "miss", input.reason, input.sources, roots);
    return this.locked(async () => {
      const id = `ms-${randomUUID()}`;
      const base = input.decisionId === undefined ? undefined : this.record(input.decisionId);
      const pattern = input.pattern ?? base?.pattern ?? ONE_OFF;
      const category = input.category ?? (Object.hasOwn(patterns.patterns, pattern) ? patterns.patterns[pattern]!.category : null) ?? base?.category
        ?? refuse("invalid_request", `a miss in pattern ${pattern} needs its category`);
      const problem = patternProblem(pattern, category, patterns);
      if (problem) refuse("invalid_request", problem);
      const miss = decodeDecisionMiss({ id, at: new Date().toISOString(), reason: redactCredentials(input.reason), category, pattern, ...(base ? { decisionId: base.id } : {}), sources });
      await durableAtomicWriteJson(join(this.directory, "misses", `${id}.json`), miss).catch((error: unknown) => {
        if (isDurablePublicationUncertain(error)) this.uncertain = true;
        throw error;
      });
      this.missed.set(id, miss);
      for (const old of [...this.missed.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(0, Math.max(0, this.missed.size - RETAINED))) {
        await rm(join(this.directory, "misses", `${old.id}.json`), { force: true })
          .then(() => this.missed.delete(old.id), error => this.log("Decision miss prune failed", { event: "decision.prune-failed", error: error instanceof Error ? error.message : String(error) }));
      }
      return structuredClone(miss);
    });
  }

  private async expireDue(): Promise<void> {
    await this.locked(async () => {
      const now = Date.now();
      const due = this.values().filter(item => item.state === "open" && item.expiresAt && Date.parse(item.expiresAt) <= now);
      const writes = due.map(item => ({ ...item, state: this.decide(item, { $: "Expire", now, due: Date.parse(item.expiresAt!) }), reason: "expired",
        closedAt: new Date(now).toISOString(), ...(item.proceeding ? {} : { delivery: { state: "pending" as const } }) }));
      for (const write of writes) await this.write([write]);
    });
    this.schedule();
  }

  async openCard(card: { sessionId: string; interactionId: string; hostEpoch: string; presentationRevision: number; operationId?: string; review: ChangeReview;
    decision?: { pattern: string; why: string; summary?: string } }): Promise<void> {
    await this.locked(async () => {
      const at = new Date().toISOString();
      const clip = (text: string, limit: number) => [...text].slice(0, limit).join("");
      await this.write([admitRecord({
        id: `dc-${randomUUID()}`, revision: 1, key: `tap:${card.sessionId}:${card.interactionId}`, kind: card.decision ? "rule" : "tap", audience: "maintainer",
        category: card.decision ? "rule" : "other", pattern: card.decision?.pattern ?? card.review.intent ?? "change-card", title: clip(card.review.title, DECISION_BUDGET.title),
        question: clip(card.review.reason ?? card.review.title, DECISION_BUDGET.question), context: "", evidence: [],
        options: [{ id: "approve", label: "Approve", consequence: "Applies exactly the change on the card" }, { id: "decline", label: "Decline", consequence: "Nothing changes" }],
        recommended: "approve", why: clip(card.decision?.why ?? "The requesting agent asked for this change", DECISION_BUDGET.why), blocks: { text: "The requesting turn waits for this card" },
        ...(card.decision?.summary ? { summary: clip(card.decision.summary, DECISION_BUDGET.summary) } : {}),
        sources: [], poster: { sessionId: card.sessionId, ...(card.operationId ? { operationId: card.operationId } : {}), toolCallId: card.interactionId },
        tap: { sessionId: card.sessionId, interactionId: card.interactionId, hostEpoch: card.hostEpoch, presentationRevision: card.presentationRevision, review: card.review },
        state: "open", createdAt: at,
      })]);
    });
  }

  async settleCard(match: { sessionId: string; interactionId: string; hostEpoch: string }, outcome: "approved" | "declined" | "expired"): Promise<void> {
    await this.locked(async () => {
      const item = this.values().find(decision => decision.state === "open" && decision.tap?.sessionId === match.sessionId
        && decision.tap.interactionId === match.interactionId && decision.tap.hostEpoch === match.hostEpoch);
      if (item) await this.write([this.settled(item, outcome)]);
    });
  }

  private settled(item: Decision, outcome: "approved" | "declined" | "expired"): Decision {
    const at = new Date().toISOString();
    const state = this.decide(item, { $: "CardSettle", settledAnswered: outcome !== "expired" });
    return { ...item, state, closedAt: at, ...(outcome === "expired" ? { reason: "the card expired unanswered" }
      : { answer: { optionId: outcome === "approved" ? "approve" : "decline", by: "maintainer" as const, at, commandId: `card:${item.tap!.interactionId}` } }) };
  }

  async markDelivered(id: string, entryId: string | undefined): Promise<void> {
    await this.locked(async () => {
      const item = this.record(id);
      if (item.delivery?.state !== "pending") return;
      await this.write([{ ...item, delivery: { state: "delivered", ...(entryId ? { entryId } : {}), at: new Date().toISOString() } }]);
    });
  }

  private async prepare(caller: DecisionCaller, raw: DecisionPostInput, roots: readonly string[], patterns: PatternSnapshot, replaces?: string): Promise<Prepared> {
    const input = redactInput(raw);
    const found = admitPost(input, Date.now(), patterns);
    input.sources = await admitSources(input.sources, roots, found);
    for (const path of input.deletes ?? []) {
      const checked = await deletionTarget(this.workspace, path);
      if ("problem" in checked) found.push(checked.problem);
    }
    const files: string[] = [];
    for (const item of input.evidence) {
      if (item.kind === "image" || item.kind === "video") files.push(await admitPath(item.path, roots, `an evidence ${item.kind}`, found) ?? "");
      if (item.kind === "stored") {
        if (item.from !== replaces || !/^\d+\.(?:png|mp4|mov)$/u.test(item.name)) refuse("invalid_request", "stored evidence comes only from the replaced decision");
        files.push(join(this.directory, "evidence", item.from, item.name));
      }
    }
    refuseProblems(found);
    const id = `dc-${randomUUID()}`;
    const folder = join(this.directory, "evidence", id);
    const evidence: DecisionEvidence[] = [];
    try {
      for (const item of input.evidence) {
        if (item.kind === "text") { evidence.push(item); continue; }
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const source = files.shift()!;
        const movie = item.kind === "video" || item.kind === "stored" && VIDEO.test(item.name);
        const name = `${evidence.length + 1}.${movie ? (item.kind === "stored" ? item.name : item.path).split(".").pop()!.toLowerCase() : "png"}`;
        const target = join(folder, name);
        if (item.kind === "stored") await copyFile(source, target);
        const bytes = item.kind === "stored" ? (await stat(target)).size : item.kind === "video" ? await copyVideo(source, target) : await reencode(source, target);
        evidence.push(movie ? { kind: "video", name, mimeType: name.endsWith(".mov") ? "video/quicktime" : "video/mp4", bytes } : { kind: "image", name, mimeType: "image/png", bytes });
      }
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
    return { id, input, evidence, digest: createHash("sha256").update(JSON.stringify({ poster: caller.sessionId, input: raw })).digest("hex") };
  }

  private async settle<T>(prepared: Prepared, commit: () => Promise<T>): Promise<T> {
    try {
      const result = await commit();
      if (!this.records.has(prepared.id)) await rm(join(this.directory, "evidence", prepared.id), { recursive: true, force: true });
      return result;
    } catch (error) {
      if (!this.records.has(prepared.id) && !isDurablePublicationUncertain(error)) await rm(join(this.directory, "evidence", prepared.id), { recursive: true, force: true });
      throw error;
    }
  }

  private compose(caller: DecisionCaller, { id, input, evidence }: Prepared, supersedes?: string): Decision {
    return admitRecord({
      id, revision: 1, key: input.key, kind: input.kind, audience: input.audience, category: input.category, pattern: input.pattern,
      title: input.title, question: input.question, context: input.context, evidence, options: input.options,
      recommended: input.recommended, why: input.why, blocks: input.blocks, ...(input.proceeding ? { proceeding: true } : {}),
      ...(input.summary ? { summary: input.summary } : {}), ...(input.steps ? { steps: input.steps } : {}), sources: input.sources, poster: poster(caller), state: "open",
      ...(input.expiresAt ? { expiresAt: new Date(Date.parse(input.expiresAt)).toISOString() } : {}),
      ...(supersedes ? { supersedes } : {}), createdAt: new Date().toISOString(), ...(input.deletes ? { deletes: input.deletes } : {}),
    });
  }

  resolveId(caller: DecisionCaller, prefix: string): string {
    const matches = this.values().filter(item => visibleTo(caller, item))
      .map(item => item.id).filter(id => id.startsWith(prefix) || id.startsWith(`dc-${prefix}`));
    if (matches.length > 1) refuse("invalid_request", `id ${prefix} matches ${matches.length} of your decisions; give more of the id`);
    return matches[0] ?? refuse("not_found", `no decision ${prefix}`);
  }

  private record(id: string): Decision { return this.records.get(id)?.decision ?? refuse("not_found", `no decision ${id}`); }
  private values(): Decision[] { return [...this.records.values()].map(entry => entry.decision); }
  private openKey(key: string): Decision | undefined { return this.values().find(decision => decision.state === "open" && decision.key === key); }

  private decide(item: Decision, event: Event): Decision["state"] {
    const outcome = core.Step({ kind: item.kind, audience: item.audience, state: item.state, revision: item.revision }, event);
    if (outcome.$ === "Next") return outcome.state;
    return outcome.$ === "NotOpen" ? refuse("conflict", `decision ${item.id} is ${item.state}`)
      : outcome.$ === "Stale" ? refuse("conflict", `decision ${item.id} changed (revision ${item.revision}); reload it`)
        : refuse("invalid_request", `this caller may not ${event.$ === "Answer" ? "answer" : event.$.toLowerCase()} decision ${item.id}`);
  }

  private async write(decisions: Decision[], digest?: string): Promise<Decision[]> {
    const revision = this.storeRevision + 1;
    const envelopes = decisions.map((decision, index): Envelope => {
      const prior = this.records.get(decision.id);
      const next = prior ? admitRecord({ ...decision, revision: decision.revision + 1 }) : decision;
      const kept = index === 0 && digest ? digest : prior?.digest;
      return { version: 1, storeRevision: revision, ...(kept ? { digest: kept } : {}), decision: next };
    });
    const done: Envelope[] = [];
    try {
      for (const envelope of envelopes) {
        await durableAtomicWriteJson(join(this.directory, `${envelope.decision.id}.json`), envelope);
        done.push(envelope);
      }
    } catch (error) {
      if (isDurablePublicationUncertain(error)) {
        this.uncertain = true;
        this.log("Decision write outcome is uncertain; the store refuses changes until restart", { event: "decision.publication-uncertain" });
        throw error;
      }
      for (const envelope of done.reverse()) {
        const prior = this.records.get(envelope.decision.id);
        const path = join(this.directory, `${envelope.decision.id}.json`);
        await (prior ? durableAtomicWriteJson(path, prior) : durableRemove(path)).catch(() => {
          this.uncertain = true;
          this.log("Decision rollback failed; the store refuses changes until restart", { event: "decision.publication-uncertain" });
        });
      }
      throw error;
    }
    for (const envelope of envelopes) this.records.set(envelope.decision.id, envelope);
    this.storeRevision = revision;
    await this.prune(new Set(envelopes.map(envelope => envelope.decision.id))).catch(error =>
      this.log("Decision prune failed", { event: "decision.prune-failed", error: error instanceof Error ? error.message : String(error) }));
    this.emit(envelopes.map(envelope => envelope.decision.id));
    this.schedule();
    return structuredClone(envelopes.map(envelope => envelope.decision));
  }

  private async prune(written: ReadonlySet<string>): Promise<void> {
    if (this.records.size <= RETAINED) return;
    const closed = this.values().filter(decision => decision.state !== "open" && decision.delivery?.state !== "pending" && !written.has(decision.id))
      .sort(closedOrder).reverse();
    for (const decision of closed.slice(0, this.records.size - RETAINED)) {
      await rm(join(this.directory, `${decision.id}.json`), { force: true });
      await rm(join(this.directory, "evidence", decision.id), { recursive: true, force: true });
      this.records.delete(decision.id);
    }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.disposed) return;
    const next = Math.min(...this.values().filter(item => item.state === "open" && item.expiresAt).map(item => Date.parse(item.expiresAt!)));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => {
      void this.expireDue().catch(error => {
        this.log("Decision expiry failed; retrying in a minute", { event: "decision.expiry-failed", error: error instanceof Error ? error.message : String(error) });
        if (!this.disposed) { this.timer = setTimeout(() => this.schedule(), 60_000); this.timer.unref(); }
      });
    }, Math.max(0, Math.min(next - Date.now(), 2 ** 31 - 1)));
    this.timer.unref();
  }
}
