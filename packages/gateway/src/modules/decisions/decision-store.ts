import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { GatewayError } from "../../errors.js";
import { durableAtomicWriteJson } from "../../foundation/durable-json.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { core, type Answerer, type Event } from "../../core/home/decisions/facade.js";
import type { ChangeReview, Decision, DecisionAnswerReceipt, DecisionCategory, DecisionEvidence, DecisionListPage, DecisionPoster } from "../../protocol/types.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { redactCredentials } from "../../util/credential-redaction.js";
import { admitPath, admitPost, admitRecord, admitSources, DECISION_BUDGET, type DecisionPostInput } from "./decision-admission.js";

export const DECISION_RETAINED = 10_000;
const RAW_IMAGE_BYTES = 32 * 1024 * 1024;
const run = promisify(execFile);

interface Envelope { version: 1; storeRevision: number; digest?: string; decision: Decision }
export interface DecisionCaller { sessionId: string; taskId?: string }
export type DecisionAnswerActor =
  | { by: "maintainer"; deviceId: string; commandId: string }
  | { by: "home"; sessionId: string; commandId: string };
export interface DecisionChange { revision: number; openCount: number; ids: string[] }
export interface DecisionCard { sessionId: string; interactionId: string; hostEpoch: string; presentationRevision: number; review: ChangeReview; toolCallId: string }

const refuse = (code: "invalid_request" | "not_found" | "conflict", message: string): never => { throw new GatewayError(code, `decision: ${message}`); };
const card = (decision: Decision) => decision.kind === "tap" || decision.kind === "rule";
const order = (a: Decision, b: Decision) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
const closedOrder = (a: Decision, b: Decision) => (b.closedAt ?? b.createdAt).localeCompare(a.closedAt ?? a.createdAt) || b.id.localeCompare(a.id);

async function reencode(source: string, target: string): Promise<number> {
  const info = await stat(source);
  if (!info.isFile() || info.size > RAW_IMAGE_BYTES) refuse("invalid_request", "an evidence image must be a file of at most 32 MB");
  await run("/usr/bin/sips", ["-s", "format", "png", source, "--out", target], { timeout: 20_000 })
    .catch(() => refuse("invalid_request", "an evidence image could not be read as an image"));
  const bytes = (await stat(target)).size;
  if (bytes > DECISION_BUDGET.imageBytes) { await rm(target, { force: true }); refuse("invalid_request", `an evidence image is ${bytes} bytes as PNG; at most ${DECISION_BUDGET.imageBytes}`); }
  return bytes;
}

export class DecisionStore {
  private readonly directory: string;
  private readonly mutex = new AsyncMutex();
  private readonly records = new Map<string, Envelope>();
  private readonly listeners = new Set<(change: DecisionChange) => void>();
  private storeRevision = 0;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(tronHome: string, private readonly clock: () => number = Date.now) {
    this.directory = tronHomePath(tronHome, "state/decisions");
  }

  get revision(): number { return this.storeRevision; }
  get openCount(): number { return [...this.records.values()].filter(entry => entry.decision.state === "open" && !card(entry.decision)).length; }
  onChange(listener: (change: DecisionChange) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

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
      for (const { decision } of [...this.records.values()]) {
        const old = decision.supersedes ? this.records.get(decision.supersedes)?.decision : undefined;
        if (old?.state === "open") await this.write([{ ...old, state: "superseded", reason: `superseded by ${decision.id}`, closedAt: decision.createdAt }]);
      }
    });
    this.schedule();
  }

  dispose(): void { this.disposed = true; clearTimeout(this.timer); this.listeners.clear(); }

  get(id: string): Decision {
    return this.records.get(id)?.decision ?? refuse("not_found", `no decision ${id}`);
  }

  all(): Decision[] { return [...this.records.values()].map(entry => entry.decision); }

  list(input: { state: "open" | "history"; category?: DecisionCategory; cursor?: string; limit?: number; revision?: number }): DecisionListPage {
    const counts: Partial<Record<DecisionCategory, number>> = {};
    const open = this.all().filter(decision => decision.state === "open");
    for (const decision of open) counts[decision.category] = (counts[decision.category] ?? 0) + 1;
    const base = { openCount: open.length, countsByCategory: counts, revision: this.storeRevision };
    if (input.revision === this.storeRevision && input.cursor === undefined) return { items: [], ...base, notModified: true };
    const rows = (input.state === "open" ? open.sort(order) : this.all().filter(decision => decision.state !== "open").sort(closedOrder))
      .filter(decision => !input.category || decision.category === input.category);
    const start = input.cursor === undefined ? 0 : rows.findIndex(decision => decision.id === input.cursor) + 1;
    if (input.cursor !== undefined && start === 0) refuse("conflict", "the page cursor is no longer in this list; reload from the first page");
    const limit = input.limit ?? 50;
    const items = rows.slice(start, start + limit);
    return { items, ...(start + limit < rows.length ? { nextCursor: items.at(-1)!.id } : {}), ...base, notModified: false };
  }

  async evidence(id: string, name: string): Promise<{ name: string; mimeType: string; data: string }> {
    const item = this.get(id).evidence.find(entry => entry.kind === "image" && entry.name === name);
    if (!item || item.kind !== "image") return refuse("not_found", `decision ${id} has no evidence ${name}`);
    const path = join(this.directory, "evidence", id, name);
    if (!(await lstat(path)).isFile()) refuse("not_found", `evidence ${name} is unavailable`);
    return { name, mimeType: item.mimeType, data: (await readFile(path)).toString("base64") };
  }

  async post(poster: DecisionPoster, input: DecisionPostInput, roots: readonly string[]): Promise<{ decision: Decision; existing: boolean }> {
    return this.mutex.run(async () => this.postLocked(poster, input, roots));
  }

  async supersede(caller: DecisionCaller, id: string, poster: DecisionPoster, input: DecisionPostInput, roots: readonly string[]): Promise<Decision> {
    return this.mutex.run(async () => {
      const old = this.get(id);
      this.decide(old, { $: "Supersede", byPoster: this.byPoster(caller, old) });
      if (input.key !== old.key && this.openKey(input.key)) refuse("conflict", `key ${input.key} names another open decision`);
      return (await this.postLocked(poster, { ...input }, roots, old)).decision;
    });
  }

  async withdraw(caller: DecisionCaller, id: string, reason: string): Promise<Decision> {
    if (!reason.trim() || [...reason].length > 280) refuse("invalid_request", "reason is required (at most 280 characters)");
    return this.mutex.run(async () => {
      const item = this.get(id);
      const state = this.decide(item, { $: "Withdraw", byPoster: this.byPoster(caller, item) });
      return this.write([{ ...item, state, reason, closedAt: this.iso() }]).then(([written]) => written!);
    });
  }

  async answer(actor: DecisionAnswerActor, id: string, revision: number, optionId: string | undefined, text: string | undefined): Promise<DecisionAnswerReceipt> {
    return this.mutex.run(async () => {
      const item = this.get(id);
      if (item.answer?.commandId === actor.commandId) return { state: item.state, revision: item.revision };
      if (optionId === undefined && !text?.trim()) refuse("invalid_request", "an answer names an option, free text or both");
      if (optionId !== undefined && !item.options.some(option => option.id === optionId)) refuse("invalid_request", `decision ${id} has no option ${optionId}`);
      if (text !== undefined && Buffer.byteLength(text) > DECISION_BUDGET.answerTextBytes) refuse("invalid_request", "answer text is at most 4 KiB");
      const answerer: Answerer = actor.by === "maintainer" ? "device" : actor.sessionId === item.poster.sessionId ? "poster" : "homeAgent";
      const state = this.decide(item, { $: "Answer", actor: answerer, seen: revision });
      const [written] = await this.write([{ ...item, state, closedAt: this.iso(), delivery: { state: "pending" }, answer: {
        ...(optionId === undefined ? {} : { optionId }), ...(text?.trim() ? { text } : {}), by: actor.by, at: this.iso(), commandId: actor.commandId,
        ...(actor.by === "maintainer" ? { deviceId: actor.deviceId } : {}) } }]);
      return { state: written!.state, revision: written!.revision };
    });
  }

  async expireDue(): Promise<void> {
    await this.mutex.run(async () => {
      const now = this.clock();
      const due = this.all().filter(item => item.state === "open" && item.expiresAt && Date.parse(item.expiresAt) <= now);
      const writes = due.map(item => {
        const state = this.decide(item, { $: "Expire", now, due: Date.parse(item.expiresAt!) });
        return { ...item, state, reason: "expired", closedAt: this.iso(), ...(item.proceeding ? {} : { delivery: { state: "pending" as const } }) };
      });
      if (writes.length) await this.write(writes);
    });
    this.schedule();
  }

  async markDelivered(id: string, delivery: NonNullable<Decision["delivery"]>): Promise<Decision> {
    return this.mutex.run(async () => {
      const item = this.get(id);
      if (item.delivery?.state !== "pending") return item;
      return (await this.write([{ ...item, delivery }]))[0]!;
    });
  }

  private async postLocked(poster: DecisionPoster, input: DecisionPostInput, roots: readonly string[], replaces?: Decision): Promise<{ decision: Decision; existing: boolean }> {
    const now = this.clock();
    admitPost(input, now);
    await admitSources(input.sources, roots);
    const digest = createHash("sha256").update(JSON.stringify({ poster: poster.sessionId, input })).digest("hex");
    const same = this.openKey(input.key);
    if (same && !replaces) {
      if (this.records.get(same.id)!.digest === digest) return { decision: same, existing: true };
      refuse("conflict", `key ${input.key} is open with different content; use supersede on ${same.id}`);
    }
    if (!replaces && core.Admit(this.openCount) === "Full") refuse("conflict", `${this.openCount} decisions are open; the cap is 200`);
    const id = `dc-${randomUUID()}`;
    const evidence: DecisionEvidence[] = [];
    const folder = join(this.directory, "evidence", id);
    try {
      for (const item of input.evidence) {
        if (item.kind === "text") { evidence.push({ kind: "text", text: redactCredentials(item.text) }); continue; }
        const source = await admitPath(item.path, roots, "an evidence image");
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const name = `${evidence.length + 1}.png`;
        evidence.push({ kind: "image", name, mimeType: "image/png", bytes: await reencode(source, join(folder, name)) });
      }
      const at = new Date(now).toISOString();
      const decision: Decision = {
        id, revision: 1, key: input.key, kind: input.kind, audience: input.audience, category: input.category, pattern: input.pattern,
        title: input.title, question: input.question, context: input.context, evidence, options: input.options,
        recommended: input.recommended, why: input.why, blocks: input.blocks, ...(input.proceeding ? { proceeding: true } : {}),
        ...(input.summary ? { summary: input.summary } : {}), sources: input.sources, poster, state: "open",
        ...(input.expiresAt ? { expiresAt: new Date(Date.parse(input.expiresAt)).toISOString() } : {}),
        ...(replaces ? { supersedes: replaces.id } : {}), createdAt: at,
      };
      admitRecord(decision);
      const writes = [decision, ...(replaces ? [{ ...replaces, state: "superseded" as const, reason: `superseded by ${id}`, closedAt: at }] : [])];
      const [written] = await this.write(writes, digest);
      return { decision: written!, existing: false };
    } catch (error) {
      if (!this.records.has(id)) await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }

  async openCard(poster: DecisionPoster, card: DecisionCard, input: { kind: "tap" | "rule"; category: DecisionCategory; pattern: string; why: string; summary?: string }): Promise<Decision> {
    return this.mutex.run(async () => {
      const at = this.iso();
      const decision: Decision = {
        id: `dc-${randomUUID()}`, revision: 1, key: `${input.kind}:${card.sessionId}:${card.interactionId}`, kind: input.kind, audience: "maintainer",
        category: input.category, pattern: input.pattern, title: [...card.review.title].slice(0, DECISION_BUDGET.title).join(""),
        question: [...(card.review.reason ?? card.review.title)].slice(0, DECISION_BUDGET.question).join(""), context: "", evidence: [],
        options: [{ id: "approve", label: "Approve", consequence: "Applies the change on the card" }, { id: "decline", label: "Decline", consequence: "Nothing changes" }],
        recommended: "approve", why: input.why, blocks: { text: "The requesting turn waits for the card" }, ...(input.summary ? { summary: input.summary } : {}),
        sources: [], poster, tap: { sessionId: card.sessionId, interactionId: card.interactionId, hostEpoch: card.hostEpoch,
          presentationRevision: card.presentationRevision, review: card.review }, state: "open", createdAt: at,
      };
      return (await this.write([admitRecord(decision)]))[0]!;
    });
  }

  async settleCard(match: { sessionId: string; interactionId: string; hostEpoch: string }, outcome: "approved" | "declined" | "expired"): Promise<Decision | undefined> {
    return this.mutex.run(async () => {
      const item = this.all().find(decision => decision.state === "open" && decision.tap?.sessionId === match.sessionId
        && decision.tap.interactionId === match.interactionId && decision.tap.hostEpoch === match.hostEpoch);
      if (!item) return undefined;
      const state = this.decide(item, { $: "CardSettle", settledAnswered: outcome !== "expired" });
      return (await this.write([{ ...item, state, closedAt: this.iso(), ...(outcome === "expired" ? { reason: "the card expired" }
        : { answer: { optionId: outcome === "approved" ? "approve" : "decline", by: "maintainer", at: this.iso(), commandId: `card:${match.interactionId}` } }) }]))[0];
    });
  }

  async expireOrphanCards(hostEpoch: string): Promise<void> {
    const orphans = this.all().filter(decision => decision.state === "open" && decision.tap && decision.tap.hostEpoch !== hostEpoch);
    for (const item of orphans) await this.settleCard(item.tap!, "expired");
  }

  private openKey(key: string): Decision | undefined {
    return this.all().find(decision => decision.state === "open" && decision.key === key);
  }

  private byPoster(caller: DecisionCaller, item: Decision): boolean {
    return caller.sessionId === item.poster.sessionId || (!!caller.taskId && caller.taskId === item.poster.taskId);
  }

  private decide(item: Decision, event: Event): Decision["state"] {
    const outcome = core.Step({ kind: item.kind, audience: item.audience, state: item.state, revision: item.revision }, event);
    if (outcome.$ === "Next") return outcome.state;
    return outcome.$ === "NotOpen" ? refuse("conflict", `decision ${item.id} is ${item.state}`)
      : outcome.$ === "Stale" ? refuse("conflict", `decision ${item.id} changed (revision ${item.revision}); reload it`)
        : refuse("invalid_request", `this caller may not ${event.$ === "Answer" ? "answer" : event.$.toLowerCase()} decision ${item.id}`);
  }

  private iso(): string { return new Date(this.clock()).toISOString(); }

  private async write(decisions: Decision[], digest?: string): Promise<Decision[]> {
    const revision = this.storeRevision + 1;
    const written = decisions.map(decision => admitRecord(this.records.has(decision.id) ? { ...decision, revision: decision.revision + 1 } : decision));
    for (const [index, decision] of written.entries()) {
      const envelope: Envelope = { version: 1, storeRevision: revision, ...(index === 0 && digest ? { digest } : this.records.get(decision.id)?.digest ? { digest: this.records.get(decision.id)!.digest! } : {}), decision };
      await durableAtomicWriteJson(join(this.directory, `${decision.id}.json`), envelope);
      this.records.set(decision.id, envelope);
      this.storeRevision = revision;
    }
    await this.prune();
    const change = { revision, openCount: this.all().filter(item => item.state === "open").length, ids: written.map(decision => decision.id) };
    for (const listener of this.listeners) listener(change);
    this.schedule();
    return written;
  }

  private async prune(): Promise<void> {
    if (this.records.size <= DECISION_RETAINED) return;
    const closed = this.all().filter(decision => decision.state !== "open" && decision.delivery?.state !== "pending").sort(closedOrder).reverse();
    for (const decision of closed.slice(0, this.records.size - DECISION_RETAINED)) {
      await rm(join(this.directory, `${decision.id}.json`), { force: true });
      await rm(join(this.directory, "evidence", decision.id), { recursive: true, force: true });
      this.records.delete(decision.id);
    }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.disposed) return;
    const next = Math.min(...this.all().filter(item => item.state === "open" && item.expiresAt).map(item => Date.parse(item.expiresAt!)));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => { void this.expireDue().catch(() => {}); }, Math.max(0, Math.min(next - this.clock(), 2 ** 31 - 1)));
    this.timer.unref();
  }
}
