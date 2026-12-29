import { StringEnum, Type } from "../../kernel/pi/ai.js";
import type { ToolDefinition } from "../../kernel/pi/coding-agent.js";
import { GatewayError } from "../../errors.js";
import type { Decision, DecisionOption, DecisionSource } from "../../protocol/types.js";
import { CATEGORIES, DECISION_BUDGET as B, INVITATION, invitationCopy, INVITATION_REQUIREMENTS, type DecisionEvidenceInput, type DecisionPatterns, type DecisionPostInput, type PatternSnapshot } from "./decision-admission.js";
import { patternAnswers } from "./decision-context.js";
import { decisionMetrics, ruleCandidates } from "./decision-metrics.js";
import { visibleTo, type DecisionCaller, type DecisionStore } from "./decision-store.js";

const text = (maxLength: number, description?: string) => Type.String({ minLength: 1, maxLength, ...(description ? { description } : {}) });
const label = Type.Optional(text(120, "Defaults to the kind and its ids."));
const id = (description: string) => text(160, description);
const SOURCES = [
  Type.Object({ kind: Type.Literal("native_live"), viewId: id("Mac window you showed via native_capture view; read-only"),
    generation: id("Exact generation from the same view") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("handoff") }, { additionalProperties: false, description: "Your handoff later in this reply; maintainer only" }),
  Type.Object({ kind: Type.Literal("entry"), sessionId: id("Session id"), entryId: id("Canonical entry id"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("checkin"), taskId: id("Home task id"), checkinId: id("Check-in id"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("report"), taskId: id("Home task id"), operationId: id("The task operation whose report it is"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("commit"), repo: text(4096, "Repository path, absolute or relative to your working directory"), sha: text(40, "Hex commit id, 7–40 characters"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("issue"), repo: text(200, "GitHub owner/repo"), number: Type.Integer({ minimum: 1 }), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("log"), path: text(4096, "Log file, absolute or relative to your working directory; under it or the internal workspace files/"),
    fromLine: Type.Integer({ minimum: 1 }), toLine: Type.Integer({ minimum: 1, description: "Inclusive" }), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("decision"), id: id("Another decision's id"), label }, { additionalProperties: false }),
];
const parameters = (patterns: DecisionPatterns) => Type.Object({
  action: StringEnum(["post", "list", "withdraw", "supersede", "answer", "metrics", "reverse", "miss", "delete"] as const),
  id: Type.Optional(text(64, "The decision id, or a prefix unique among your decisions.")),
  revision: Type.Optional(Type.Integer({ minimum: 1, description: "answer: the revision you read." })),
  reason: Type.Optional(text(280, "withdraw, reverse, miss: why.")),
  optionId: Type.Optional(text(32, "answer: the chosen option id.")), text: Type.Optional(text(4096, "answer: free text.")),
  key: Type.Optional(text(200, "One key per job (land:<branch>, never per commit). Repost your open key: same content returns its id, changes replace the card.")),
  kind: Type.Optional(StringEnum(["choice", "action"] as const, { description: "choice (default): they pick an option; action: they must do something." })),
  audience: Type.Optional(StringEnum(["maintainer", "home"] as const, { description: "maintainer (default), or home for an objective question from a worker." })),
  category: Type.Optional(StringEnum(CATEGORIES)),
  pattern: Type.Optional(StringEnum(Object.keys(patterns) as [string, ...string[]], { description: `Groups recurring answers for rule learning. Named patterns require their category. ${Object.entries(patterns).map(([name, { category, meaning }]) => `${name}${category ? ` (${category})` : ""}: ${meaning}`).join("; ")}.` })),
  title: Type.Optional(text(B.title)), question: Type.Optional(text(B.question)),
  context: Type.Optional(text(B.context, "One plain line below the question: the fact needed to answer.")),
  evidence: Type.Optional(Type.Array(Type.Union([
    Type.Object({ kind: StringEnum(["image", "video"] as const), path: text(4096, "Absolute, or relative to your working directory; must sit under it or the internal workspace files/.") }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("text"), text: text(B.excerptLines * (B.excerptLineChars + 1), `At most ${B.excerptLines} lines of ${B.excerptLineChars} characters.`) }, { additionalProperties: false }),
  ]), { maxItems: B.images + B.videos + 1, description: `Details-sheet proof: up to ${B.images} screenshots, ${B.videos} H.264/HEVC .mp4/.mov videos of ${B.videoBytes / 1048576} MB each, and 1 text excerpt.` })),
  options: Type.Optional(Type.Array(Type.Object({ id: text(32, "Lowercase slug, unique"), label: text(B.label), consequence: text(B.consequence, "One line: what this option causes."),
    detail: Type.Optional(Type.Object({ effect: text(B.detail), reversible: text(B.detail), cost: Type.Optional(text(B.detail)) }, { additionalProperties: false })) },
  { additionalProperties: false }), { minItems: 2, maxItems: 4 })),
  recommended: Type.Optional(text(32, "One of the option ids.")), why: Type.Optional(text(B.why, "Why the recommended option.")),
  blocks: Type.Optional(Type.Object({ text: text(B.blocks, "What waits on the answer."), taskId: Type.Optional(text(160, "Defaults to your task unless proceeding.")) },
    { additionalProperties: false })),
  proceeding: Type.Optional(Type.Literal(true, { description: "You already acted on the recommendation; they may revert." })),
  summary: Type.Optional(text(B.summary, "Details sheet only.")),
  steps: Type.Optional(Type.Array(Type.Object({
    text: text(B.stepText, "What this step does, in a few words."),
    command: Type.Optional(text(B.command, "The exact text they copy and run, verbatim: one command (multi-line only when it must run as one), full paths, no secrets; a placeholder only when text says what to put there.")),
  }, { additionalProperties: false }), { minItems: 1, maxItems: B.steps,
    description: "Every step they run, in order, one command per step, ending with the step that checks it worked. Required on kind action; on a choice, list what an option needs them to run." })),
  sources: Type.Optional(Type.Array(Type.Union(SOURCES), { maxItems: B.sources, description: "Typed references resolved on the details sheet." })),
  expiresAt: Type.Optional(text(64, "ISO expiry time.")),
  deletes: Type.Optional(Type.Array(text(1024), { maxItems: B.deletes })),
}, { additionalProperties: false });
type Request = Partial<Record<string, unknown>> & { action: "post" | "list" | "withdraw" | "supersede" | "answer" | "metrics" | "reverse" | "miss" | "delete" };

const DESCRIPTION = "Decision Center: ask the maintainer or, for objective worker questions, Home. post is nonblocking. post requires title, question, context, options, recommended, why, blocks, category, pattern and key; supersede inherits omitted fields. If all recent pattern answers in the reply took the recommendation, act and post with proceeding: true to allow reversal. list shows your items (Home sees all); withdraw and supersede are the poster's, and Home may withdraw an idle poster's maintainer item; answer is Home's, for an audience-home choice another session posted; metrics (Home): 30-day counts by category, pattern and day, and ruleCandidates to propose through profile learn kind standing-decision; Home may reverse an undone answer or record an off-card miss. A task worker waits with checkin waitFor {decision: id}; any other session ends its turn and the answer arrives as its next turn.";

function required<T>(request: Request, field: string): T {
  if (request[field] === undefined) throw new GatewayError("invalid_request", `decision ${request.action} needs ${field}`);
  return request[field] as T;
}

function sourceLabel(source: DecisionSource): string {
  switch (source.kind) {
    case "entry": return `Entry ${source.entryId}`;
    case "checkin": return `Check-in ${source.checkinId}`;
    case "report": return `Report of ${source.taskId}`;
    case "commit": return `Commit ${source.sha.slice(0, 10)}`;
    case "issue": return `Issue ${source.repo}#${source.number}`;
    case "log": return `Log lines ${source.fromLine}–${source.toLine}`;
    case "decision": return `Decision ${source.id}`;
  }
}

const labelled = (request: Request) => (request.sources as Array<Omit<DecisionSource, "label"> & { label?: string }> | undefined)
  ?.map(source => ({ ...source, label: source.label ?? sourceLabel(source as DecisionSource) }) as DecisionSource);

function postInput(request: Request, caller: DecisionCaller, base?: Decision): DecisionPostInput {
  const field = <T>(name: keyof DecisionPostInput & string, fallback: T): T => (request[name] ?? base?.[name as keyof Decision] ?? fallback) as T;
  const proceeding = request.proceeding === true || (request.proceeding === undefined && base?.proceeding === true);
  const blocks = field<{ text: string; taskId?: string }>("blocks", { text: "" });
  const sources = labelled(request) ?? base?.sources ?? [];
  const evidence: DecisionEvidenceInput[] = (request.evidence as DecisionEvidenceInput[] | undefined)
    ?? base?.evidence.map(item => item.kind === "text" ? item : { kind: "stored" as const, from: base.id, name: item.name }) ?? [];
  const summary = (request.summary ?? base?.summary) as string | undefined;
  const steps = (request.steps ?? base?.steps) as DecisionPostInput["steps"];
  const expiresAt = (request.expiresAt ?? base?.expiresAt) as string | undefined;
  const deletes = (request.deletes ?? base?.deletes) as string[] | undefined;
  return {
    key: field("key", ""), kind: field("kind", "choice"), audience: field("audience", "maintainer"), category: field("category", "" as DecisionPostInput["category"]),
    pattern: field("pattern", ""), title: field("title", ""), question: field("question", ""), context: field("context", ""), evidence,
    options: field<DecisionOption[]>("options", []), recommended: field("recommended", ""), why: field("why", ""),
    blocks: { ...blocks, ...(!blocks.taskId && !proceeding && caller.taskId ? { taskId: caller.taskId } : {}) },
    ...(proceeding ? { proceeding: true as const } : {}), ...(summary ? { summary } : {}), ...(steps ? { steps } : {}), sources, ...(expiresAt ? { expiresAt } : {}), ...(deletes ? { deletes } : {}),
  };
}

function row(decision: Decision) {
  const chosen = decision.options.find(option => option.id === decision.answer?.optionId)?.label;
  return { id: decision.id, revision: decision.revision, state: decision.state, kind: decision.kind, audience: decision.audience, category: decision.category,
    title: decision.title, poster: decision.poster.sessionId, ...(decision.answer ? { answer: { ...(chosen ? { option: chosen } : {}), ...(decision.answer.text ? { text: decision.answer.text } : {}), by: decision.answer.by } } : {}),
    ...(decision.reason ? { reason: decision.reason } : {}), ...(decision.delivery ? { delivery: decision.delivery.state } : {}), ...(decision.reversed ? { reversed: decision.reversed } : {}) };
}

function postReply(store: DecisionStore, decision: Decision, existing: boolean, home: boolean, replaced?: string) {
  const recent = patternAnswers(store.all(), decision.pattern, decision.id).map(answer => home ? answer
    : { ...(answer.optionLabel ? { optionLabel: answer.optionLabel } : {}), tookRecommended: answer.tookRecommended, at: answer.at });
  const took = recent.filter(answer => answer.tookRecommended).length;
  return { id: decision.id, revision: decision.revision, state: decision.state, pattern: decision.pattern, existing, ...(replaced ? { replaced } : {}), recentAnswers: recent,
    ...(recent.length ? { recommendedAcceptRate: `${took}/${recent.length}` } : {}),
    ...(recent.length === 5 && took === 5 && !decision.proceeding && decision.category !== "rule" ? { suggestion: "Their last 5 answers in this pattern took the recommendation; for a reversible path, act and supersede this as proceeding: true." } : {}) };
}

export function decisionTool(store: () => DecisionStore, working: (sessionId: string) => boolean, caller: (toolCallId: string) => DecisionCaller, roots: () => readonly string[], patterns: PatternSnapshot,
  windowEntry: (sessionId: string, source: { viewId: string; generation: string }) => string | undefined,
  handoffEntry: (sessionId: string, toolCallId: string) => { entryId: string; toolCallId: string } | undefined,
  invitations: Map<string, string>): ToolDefinition {
  return {
    name: "decision", label: "Decision", executionMode: "sequential", annotations: { openWorldHint: false },
    description: DESCRIPTION,
    promptSnippet: "Post what waits on the maintainer as a decision and keep working; never ask in prose.",
    parameters: parameters(patterns.patterns),
    execute: async (toolCallId, raw) => {
      const request = { ...raw as Request };
      const who = caller(toolCallId);
      const owner = store();
      const target = () => owner.resolveId(who, required(request, "id"));
      let handoff: string | undefined;
      if (Array.isArray(request.sources)) request.sources = request.sources.map((source: DecisionSource | { kind: "native_live"; viewId: string; generation: string } | { kind: "handoff" }) => {
        if (source.kind !== "native_live" && source.kind !== "handoff") return source;
        if ((request.action !== "post" && request.action !== "supersede") || (request.audience ?? (request.action === "supersede" ? owner.get(target()).audience : "maintainer")) !== "maintainer") {
          throw new GatewayError("invalid_request", "A Mac window is only for a maintainer decision");
        }
        if (source.kind === "handoff") {
          const bound = handoffEntry(who.sessionId, toolCallId);
          if (!bound) throw new GatewayError("not_found", "Call computer or chrome handoff later in this same reply, with no handoff before this decision");
          handoff = bound.toolCallId;
          return { kind: "entry", sessionId: who.sessionId, entryId: bound.entryId, label: "Take over the Mac" };
        }
        const entryId = windowEntry(who.sessionId, source);
        if (!entryId) throw new GatewayError("not_found", "Display this exact Mac window once in this session first");
        return { kind: "entry", sessionId: who.sessionId, entryId, label: "View Mac window" };
      });
      let result: unknown;
      let shown: object = {};
      switch (request.action) {
        case "post":
        case "supersede": {
          const base = request.action === "supersede" ? owner.get(target()) : undefined;
          const input = postInput(request, who, base);
          if (input.pattern === INVITATION) {
            if (!handoff) throw new GatewayError("invalid_request", INVITATION_REQUIREMENTS);
            if ([...invitations].some(([id, call]) => call === handoff && id !== base?.id && owner.get(id).state === "open")) {
              throw new GatewayError("conflict", "This hand-off already has an invitation");
            }
            Object.assign(input, invitationCopy("Mac"));
          }
          const { decision, existing, replaced } = base
            ? { decision: await owner.supersede(who, base.id, input, roots(), patterns), existing: false, replaced: undefined }
            : await owner.post(who, input, roots(), patterns);
          if (decision.pattern === INVITATION && handoff) invitations.set(decision.id, handoff);
          result = postReply(owner, decision, existing, who.home, replaced);
          if (base) shown = { title: decision.title, question: decision.question };
          break;
        }
        case "withdraw":
          result = row(await owner.withdraw(who, target(), required(request, "reason"), working));
          break;
        case "answer": {
          const id = target();
          result = await owner.answer({ by: "agent", caller: who, commandId: `tool:${who.sessionId}:${toolCallId}` }, id, required(request, "revision"),
            request.optionId as string | undefined, request.text as string | undefined);
          const decision = owner.get(id);
          shown = { title: decision.title, question: decision.question, choice: decision.options.find(option => option.id === request.optionId)?.label };
          break;
        }
        case "reverse":
          result = row(await owner.reverse(who, target(), required(request, "reason"), labelled(request) ?? [], roots()));
          break;
        case "miss":
          result = await owner.miss(who, { reason: required(request, "reason"), category: request.category as Decision["category"] | undefined, pattern: request.pattern as string | undefined,
            decisionId: request.id === undefined ? undefined : target(), sources: labelled(request) ?? [] }, roots(), patterns);
          break;
        case "delete":
          result = await owner.delete(who, target());
          break;
        case "metrics": {
          owner.homeOnly(who, "metrics");
          const now = Date.now();
          result = { ...decisionMetrics(owner.all(), owner.misses(), now - 30 * 24 * 60 * 60 * 1000, now), ruleCandidates: ruleCandidates(owner.all(), owner.misses(), now) };
          break;
        }
        case "list": {
          const visible = owner.all().filter(decision => visibleTo(who, decision));
          const closed = visible.filter(decision => decision.state !== "open").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "")).slice(0, 20);
          result = { open: visible.filter(decision => decision.state === "open").map(row), recent: closed.map(row) };
          break;
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: { ...result as object, ...shown } };
    },
  };
}
