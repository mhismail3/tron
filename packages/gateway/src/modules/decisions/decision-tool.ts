import { StringEnum, Type } from "../../kernel/pi/ai.js";
import type { ToolDefinition } from "../../kernel/pi/coding-agent.js";
import { GatewayError } from "../../errors.js";
import type { Decision, DecisionOption, DecisionSource } from "../../protocol/types.js";
import { admitPost, CATEGORIES, DECISION_BUDGET as B, PATTERNS, refuseProblems, type DecisionEvidenceInput, type DecisionPostInput } from "./decision-admission.js";
import { patternAnswers } from "./decision-context.js";
import { decisionMetrics, ruleCandidates } from "./decision-metrics.js";
import type { DecisionCaller, DecisionStore } from "./decision-store.js";

const text = (maxLength: number, description?: string) => Type.String({ minLength: 1, maxLength, ...(description ? { description } : {}) });
const POST = "post: required; supersede: defaults to the replaced item's value.";
const label = Type.Optional(text(120, "Defaults to the kind and its ids."));
const id = (description: string) => text(160, description);
const SOURCES = [
  Type.Object({ kind: Type.Literal("entry"), sessionId: id("Session id"), entryId: id("Canonical entry id"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("checkin"), taskId: id("Home task id"), checkinId: id("Check-in id"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("report"), taskId: id("Home task id"), operationId: id("The task operation whose report it is"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("commit"), repo: text(4096, "Repository path, absolute or relative to your working directory"), sha: text(40, "Hex commit id, 7–40 characters"), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("issue"), repo: text(200, "GitHub owner/repo"), number: Type.Integer({ minimum: 1 }), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("log"), path: text(4096, "Log file, absolute or relative to your working directory; under it or the internal workspace files/"),
    fromLine: Type.Integer({ minimum: 1 }), toLine: Type.Integer({ minimum: 1, description: "Inclusive; at most 40 lines in all" }), label }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("decision"), id: id("Another decision's id"), label }, { additionalProperties: false }),
];
const PARAMETERS = Type.Object({
  action: StringEnum(["post", "list", "withdraw", "supersede", "answer", "metrics"] as const),
  id: Type.Optional(text(64, "withdraw, supersede, answer: the decision id, or a prefix unique among your decisions.")),
  revision: Type.Optional(Type.Integer({ minimum: 1, description: "answer: the revision you read." })),
  reason: Type.Optional(text(280, "withdraw: why it became moot.")),
  optionId: Type.Optional(text(32, "answer: the chosen option id.")), text: Type.Optional(text(4096, "answer: free text.")),
  key: Type.Optional(text(200, `One key per piece of work (e.g. phone-test-and-merge:<branch>, never per commit): posting your open key again with identical content returns the same id; with new content it replaces that card in place. ${POST}`)),
  kind: Type.Optional(StringEnum(["choice", "action"] as const, { description: "choice (default): he picks an option; action: he must do something himself." })),
  audience: Type.Optional(StringEnum(["maintainer", "home"] as const, { description: "maintainer (default), or home for an objective question from a worker." })),
  category: Type.Optional(StringEnum(CATEGORIES, { description: POST })),
  pattern: Type.Optional(StringEnum(Object.keys(PATTERNS) as [string, ...string[]], { description: `The repeat question this is, which clusters his answers for rule learning; a named pattern needs its category. ${Object.entries(PATTERNS).map(([name, { category, meaning }]) => `${name}${category ? ` (${category})` : ""}: ${meaning}`).join("; ")}. ${POST}` })),
  title: Type.Optional(text(B.title, POST)), question: Type.Optional(text(B.question, POST)),
  context: Type.Optional(text(B.context, `One plain line under the question on the card face: the one fact he needs to answer. ${POST}`)),
  evidence: Type.Optional(Type.Array(Type.Union([
    Type.Object({ kind: Type.Literal("image"), path: text(4096, "Absolute, or relative to your working directory; must sit under it or the internal workspace files/.") }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("text"), text: text(B.excerptLines * (B.excerptLineChars + 1), `At most ${B.excerptLines} lines of ${B.excerptLineChars} characters.`) }, { additionalProperties: false }),
  ]), { maxItems: B.images + 1, description: `Details-sheet proof: up to ${B.images} screenshots (before/after, each fix) and 1 text excerpt.` })),
  options: Type.Optional(Type.Array(Type.Object({ id: text(32, "Lowercase slug, unique"), label: text(B.label), consequence: text(B.consequence, "One line: what this option causes."),
    detail: Type.Optional(Type.Object({ effect: text(B.detail), reversible: text(B.detail), cost: Type.Optional(text(B.detail)) }, { additionalProperties: false })) },
  { additionalProperties: false }), { minItems: 2, maxItems: 4, description: POST })),
  recommended: Type.Optional(text(32, `One of the option ids. ${POST}`)), why: Type.Optional(text(B.why, `Why the recommended option. ${POST}`)),
  blocks: Type.Optional(Type.Object({ text: text(B.blocks, "What waits on the answer."), taskId: Type.Optional(text(160, "Defaults to your task unless proceeding.")) },
    { additionalProperties: false, description: POST })),
  proceeding: Type.Optional(Type.Literal(true, { description: "You already acted on the recommendation; he may revert." })),
  summary: Type.Optional(text(B.summary, "Details sheet only.")),
  steps: Type.Optional(Type.Array(Type.Object({
    text: text(B.stepText, "What this step does, in a few words."),
    command: Type.Optional(text(B.command, "The exact text he copies and runs, verbatim: one command (multi-line only when it must run as one), full paths, no secrets; a placeholder only when text says what to put there.")),
  }, { additionalProperties: false }), { minItems: 1, maxItems: B.steps,
    description: `Every step he runs himself, in order, one command per step, ending with the step that checks it worked. Required on kind action; on a choice, list what an option needs him to run. Supersede: defaults to the replaced item's value.` })),
  sources: Type.Optional(Type.Array(Type.Union(SOURCES), { maxItems: B.sources, description: "Typed references resolved on the details sheet." })),
  expiresAt: Type.Optional(text(64, "ISO time within 14 days.")),
}, { additionalProperties: false });
type Request = Partial<Record<string, unknown>> & { action: "post" | "list" | "withdraw" | "supersede" | "answer" | "metrics" };

const DESCRIPTION = "Decision Center: one queue of self-sufficient decisions for what waits on the maintainer (or, for objective questions from a worker, on Home). post creates one and does not block. The card face shows only the question, one context line and 2–4 options (label and consequence, the recommended one marked): write a short, consequential question. Everything else is on the details sheet: title, why you recommend, what it blocks, summary, option detail, steps, evidence (up to 8 screenshots and 1 excerpt) and sources, so put the proof there. Fields have hard character limits (see each field). Anything he must do by hand goes in steps: every step in order, each command exact and copy-paste-ready in its own step, the last one how he checks it worked; never leave a command only in prose. A refused post lists every problem at once. One card per piece of work: to change your open card, post again with the same key (it replaces the card in place) or supersede with its id and only the fields that change; withdraw only when the question became moot. The reply lists the pattern's last answers; when they all took the recommendation, act and post with proceeding: true so he can revert. list shows your items (Home sees all). withdraw and supersede belong to the poster only. answer is for Home only, on a choice with audience home that another session posted. metrics (Home only) returns the last 30 days by category, pattern and day, and the patterns that earn a rule proposal (at least 5 answers in 30 days, at least 90% took the recommendation with no free text, the last 5 all did, not an Approvals-list category, not declined as a rule in 90 days); propose each through profile learn kind standing-decision with proposal {pattern, why}, which raises one rule card. To wait, a task worker checks in with waitFor {decision: id}; any other session ends its turn and the answer arrives as its next turn. Agents never answer the maintainer's decisions; only his device can.";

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

function postInput(request: Request, caller: DecisionCaller, base?: Decision): { input: DecisionPostInput; problems: string[] } {
  const problems: string[] = [];
  const field = <T>(name: keyof DecisionPostInput & string, fallback?: T): T => {
    const value = (request[name] ?? base?.[name as keyof Decision] ?? fallback) as T | undefined;
    if (value === undefined) problems.push(`${name} is required`);
    return value as T;
  };
  const category = field<string>("category") ?? "";
  const key = field<string>("key") ?? "";
  const proceeding = request.proceeding === true || (request.proceeding === undefined && base?.proceeding === true);
  const blocks = field<{ text: string; taskId?: string }>("blocks") ?? { text: "" };
  const sources = (request.sources as Array<Omit<DecisionSource, "label"> & { label?: string }> | undefined)
    ?.map(source => ({ ...source, label: source.label ?? sourceLabel(source as DecisionSource) }) as DecisionSource) ?? base?.sources ?? [];
  const evidence: DecisionEvidenceInput[] = (request.evidence as DecisionEvidenceInput[] | undefined)
    ?? base?.evidence.map(item => item.kind === "text" ? item : { kind: "stored" as const, from: base.id, name: item.name }) ?? [];
  const summary = (request.summary ?? base?.summary) as string | undefined;
  const steps = (request.steps ?? base?.steps) as DecisionPostInput["steps"];
  const expiresAt = (request.expiresAt ?? base?.expiresAt) as string | undefined;
  return { problems, input: {
    key, kind: field("kind", "choice"), audience: field("audience", "maintainer"), category: category as DecisionPostInput["category"],
    pattern: field("pattern") ?? "",
    title: field("title") ?? "", question: field("question") ?? "", context: field("context") ?? "", evidence,
    options: field<DecisionOption[]>("options") ?? [], recommended: field("recommended") ?? "", why: field("why") ?? "",
    blocks: { ...blocks, ...(!blocks.taskId && !proceeding && caller.taskId ? { taskId: caller.taskId } : {}) },
    ...(proceeding ? { proceeding: true as const } : {}), ...(summary ? { summary } : {}), ...(steps ? { steps } : {}), sources, ...(expiresAt ? { expiresAt } : {}),
  } };
}

function row(decision: Decision) {
  const chosen = decision.options.find(option => option.id === decision.answer?.optionId)?.label;
  return { id: decision.id, revision: decision.revision, state: decision.state, kind: decision.kind, audience: decision.audience, category: decision.category,
    title: decision.title, poster: decision.poster.sessionId, ...(decision.answer ? { answer: { ...(chosen ? { option: chosen } : {}), ...(decision.answer.text ? { text: decision.answer.text } : {}), by: decision.answer.by } } : {}),
    ...(decision.reason ? { reason: decision.reason } : {}), ...(decision.delivery ? { delivery: decision.delivery.state } : {}) };
}

function postReply(store: DecisionStore, decision: Decision, existing: boolean, home: boolean, replaced?: string) {
  const recent = patternAnswers(store.all(), decision.pattern, decision.id).map(answer => home ? answer
    : { ...(answer.optionLabel ? { optionLabel: answer.optionLabel } : {}), tookRecommended: answer.tookRecommended, at: answer.at });
  const took = recent.filter(answer => answer.tookRecommended).length;
  return { id: decision.id, revision: decision.revision, state: decision.state, pattern: decision.pattern, existing, ...(replaced ? { replaced } : {}), recentAnswers: recent,
    ...(recent.length ? { recommendedAcceptRate: `${took}/${recent.length}` } : {}),
    ...(recent.length === 5 && took === 5 && !decision.proceeding ? { suggestion: "His last 5 answers in this pattern took the recommendation; for a reversible path, act and supersede this as proceeding: true." } : {}) };
}

export function decisionTool(store: () => DecisionStore, caller: (toolCallId: string) => DecisionCaller, roots: () => readonly string[]): ToolDefinition {
  return {
    name: "decision", label: "Decision", executionMode: "sequential", annotations: { openWorldHint: false },
    description: DESCRIPTION,
    promptSnippet: "Post what waits on the maintainer as a decision and keep working; never ask in prose.",
    parameters: PARAMETERS,
    prepareArguments: raw => {
      const request = raw as Request;
      if (request?.action !== "post") return raw as never;
      let found: string[];
      try {
        const { input, problems } = postInput(request, { sessionId: "", toolCallId: "", home: false });
        found = [...problems, ...admitPost(input, Date.now())];
      } catch { return raw as never; }
      refuseProblems(found);
      return raw as never;
    },
    execute: async (toolCallId, raw) => {
      const request = raw as Request;
      const who = caller(toolCallId);
      const owner = store();
      const target = () => owner.resolveId(who, required(request, "id"));
      let result: unknown;
      switch (request.action) {
        case "post": {
          const { input, problems } = postInput(request, who);
          const { decision, existing, replaced } = await owner.post(who, input, roots(), problems);
          result = postReply(owner, decision, existing, who.home, replaced);
          break;
        }
        case "supersede": {
          const id = target();
          const { input, problems } = postInput(request, who, owner.get(id));
          result = postReply(owner, await owner.supersede(who, id, input, roots(), problems), false, who.home);
          break;
        }
        case "withdraw":
          result = row(await owner.withdraw(who, target(), required(request, "reason")));
          break;
        case "answer":
          result = await owner.answer({ by: "agent", caller: who, commandId: `tool:${who.sessionId}:${toolCallId}` }, target(), required(request, "revision"),
            request.optionId as string | undefined, request.text as string | undefined);
          break;
        case "metrics": {
          if (!who.home) throw new GatewayError("invalid_request", "decision metrics is for Home");
          const now = Date.now();
          result = { ...decisionMetrics(owner.all(), now - 30 * 24 * 60 * 60 * 1000, now), ruleCandidates: ruleCandidates(owner.all(), now) };
          break;
        }
        case "list": {
          const mine = (decision: Decision) => who.home || decision.poster.sessionId === who.sessionId || (!!who.taskId && decision.poster.taskId === who.taskId);
          const visible = owner.all().filter(mine);
          const closed = visible.filter(decision => decision.state !== "open").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "")).slice(0, 20);
          result = { open: visible.filter(decision => decision.state === "open").map(row), recent: closed.map(row) };
          break;
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
}
