import { StringEnum, Type } from "../../kernel/pi/ai.js";
import type { ToolDefinition } from "../../kernel/pi/coding-agent.js";
import { GatewayError } from "../../errors.js";
import { decodeDecisionBlocks, decodeDecisionOption, decodeDecisionSource, WireError, type Decision } from "../../protocol/types.js";
import type { DecisionPostInput } from "./decision-admission.js";
import { patternAnswers } from "./decision-context.js";
import { decisionMetrics, ruleCandidates } from "./decision-metrics.js";
import type { DecisionCaller, DecisionStore } from "./decision-store.js";

export const CATEGORIES = ["land", "device-test", "taste", "scope", "hands-on", "spend", "publish", "delete", "delivery", "access", "personal", "profile", "rule", "other"] as const;
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const PARAMETERS = Type.Object({
  action: StringEnum(["post", "list", "withdraw", "supersede", "answer", "metrics"] as const),
  id: Type.Optional(text(64)), revision: Type.Optional(Type.Integer({ minimum: 1 })), reason: Type.Optional(text(280)),
  optionId: Type.Optional(text(32)), text: Type.Optional(text(4096)),
  key: Type.Optional(text(200)), kind: Type.Optional(StringEnum(["choice", "action"] as const)),
  audience: Type.Optional(StringEnum(["maintainer", "home"] as const)), category: Type.Optional(StringEnum(CATEGORIES)),
  pattern: Type.Optional(text(64)), title: Type.Optional(text(400)), question: Type.Optional(text(800)), context: Type.Optional(text(1400)),
  evidence: Type.Optional(Type.Array(Type.Object({ kind: StringEnum(["image", "text"] as const), path: Type.Optional(text(4096)), text: Type.Optional(text(400)) },
    { additionalProperties: false }), { maxItems: 2 })),
  options: Type.Optional(Type.Array(Type.Object({ id: text(32), label: text(200), consequence: text(400),
    detail: Type.Optional(Type.Object({ effect: text(1200), reversible: text(1200), cost: Type.Optional(text(1200)) }, { additionalProperties: false })) },
  { additionalProperties: false }), { minItems: 2, maxItems: 4 })),
  recommended: Type.Optional(text(32)), why: Type.Optional(text(1400)),
  blocks: Type.Optional(Type.Object({ text: text(300), taskId: Type.Optional(text(160)) }, { additionalProperties: false })),
  proceeding: Type.Optional(Type.Literal(true)), summary: Type.Optional(text(3000)),
  sources: Type.Optional(Type.Array(Type.Object({ kind: StringEnum(["entry", "checkin", "report", "commit", "issue", "log", "decision"] as const) },
    { additionalProperties: true }), { maxItems: 12 })),
  expiresAt: Type.Optional(text(64)),
}, { additionalProperties: false });
type Request = Partial<Record<string, unknown>> & { action: "post" | "list" | "withdraw" | "supersede" | "answer" | "metrics" };

const DESCRIPTION = "Decision Center: one queue of self-sufficient decisions for what waits on the maintainer (or, for objective questions from a worker, on Home). post creates one and does not block: give context (what, why now, what was tried), 2–4 options each with a one-line consequence, the recommended option and why, and what it blocks; the card face has a character budget and over-budget posts are refused with the field and its limit (title 70, question 160, context 280, blocks.text 60, option label 48, consequence 110), so put detail in summary, option detail or typed sources. Face evidence is at most 2 images (paths under your working directory or the internal workspace files/) or one excerpt of 4 lines × 60 characters. Posting an open key again with identical content returns the same id; different content needs supersede. The reply lists the pattern's last answers; when they all took the recommendation, act and post with proceeding: true so he can revert. list shows your items (Home sees all). withdraw (reason required) and supersede belong to the poster only. answer is for Home only, on a choice with audience home that another session posted. metrics (Home only) returns the last 30 days by category, pattern and day, and the patterns that earn a rule proposal (at least 5 answers in 30 days, at least 90% took the recommendation with no free text, the last 5 all did, not an Approvals-list category, not declined as a rule in 90 days); propose each through profile learn kind standing-decision with proposal {pattern, why}, which raises one rule card. To wait, a task worker checks in with waitFor {decision: id}; any other session ends its turn and the answer arrives as its next turn. Agents never answer the maintainer's decisions; only his device can.";

function required<T>(request: Request, field: string): T {
  if (request[field] === undefined) throw new GatewayError("invalid_request", `decision ${request.action} needs ${field}`);
  return request[field] as T;
}

function wire<T>(decode: (value: unknown, path: string) => T, value: unknown, path: string): T {
  try { return decode(value, path); } catch (error) { throw new GatewayError("invalid_request", error instanceof WireError ? error.message : String(error)); }
}

function postInput(request: Request): DecisionPostInput {
  const evidence = (request.evidence as Array<{ kind: "image" | "text"; path?: string; text?: string }> | undefined ?? []).map((item, index) => {
    if (item.kind === "image" ? !item.path || item.text !== undefined : !item.text || item.path !== undefined) throw new GatewayError("invalid_request", `evidence[${index}] is {kind: image, path} or {kind: text, text}`);
    return item.kind === "image" ? { kind: "image" as const, path: item.path! } : { kind: "text" as const, text: item.text! };
  });
  return {
    key: required(request, "key"), kind: required(request, "kind"), audience: required(request, "audience"), category: required(request, "category"),
    pattern: required(request, "pattern"), title: required(request, "title"), question: required(request, "question"), context: required(request, "context"),
    evidence, options: (required<unknown[]>(request, "options")).map((option, index) => wire(decodeDecisionOption, option, `options[${index}]`)),
    recommended: required(request, "recommended"), why: required(request, "why"), blocks: wire(decodeDecisionBlocks, required(request, "blocks"), "blocks"),
    ...(request.proceeding ? { proceeding: true as const } : {}), ...(request.summary ? { summary: request.summary as string } : {}),
    sources: (request.sources as unknown[] | undefined ?? []).map((source, index) => wire(decodeDecisionSource, source, `sources[${index}]`)),
    ...(request.expiresAt ? { expiresAt: request.expiresAt as string } : {}),
  };
}

function row(decision: Decision) {
  const chosen = decision.options.find(option => option.id === decision.answer?.optionId)?.label;
  return { id: decision.id, revision: decision.revision, state: decision.state, kind: decision.kind, audience: decision.audience, category: decision.category,
    title: decision.title, poster: decision.poster.sessionId, ...(decision.answer ? { answer: { ...(chosen ? { option: chosen } : {}), ...(decision.answer.text ? { text: decision.answer.text } : {}), by: decision.answer.by } } : {}),
    ...(decision.reason ? { reason: decision.reason } : {}), ...(decision.delivery ? { delivery: decision.delivery.state } : {}) };
}

function postReply(store: DecisionStore, decision: Decision, existing: boolean, home: boolean) {
  const recent = patternAnswers(store.all(), decision.pattern, decision.id).map(answer => home ? answer
    : { ...(answer.optionLabel ? { optionLabel: answer.optionLabel } : {}), tookRecommended: answer.tookRecommended, at: answer.at });
  const took = recent.filter(answer => answer.tookRecommended).length;
  return { id: decision.id, revision: decision.revision, state: decision.state, existing, recentAnswers: recent,
    ...(recent.length ? { recommendedAcceptRate: `${took}/${recent.length}` } : {}),
    ...(recent.length === 5 && took === 5 && !decision.proceeding ? { suggestion: "His last 5 answers in this pattern took the recommendation; for a reversible path, act and supersede this as proceeding: true." } : {}) };
}

export function decisionTool(store: () => DecisionStore, caller: (toolCallId: string) => DecisionCaller, roots: () => readonly string[]): ToolDefinition {
  return {
    name: "decision", label: "Decision", executionMode: "sequential", annotations: { openWorldHint: false },
    description: DESCRIPTION,
    promptSnippet: "Post what waits on the maintainer as a decision and keep working; never ask in prose.",
    parameters: PARAMETERS,
    execute: async (toolCallId, raw) => {
      const request = raw as Request;
      const who = caller(toolCallId);
      const owner = store();
      let result: unknown;
      switch (request.action) {
        case "post": {
          const { decision, existing } = await owner.post(who, postInput(request), roots());
          result = postReply(owner, decision, existing, who.home);
          break;
        }
        case "supersede": {
          const decision = await owner.supersede(who, required(request, "id"), postInput(request), roots());
          result = postReply(owner, decision, false, who.home);
          break;
        }
        case "withdraw":
          result = row(await owner.withdraw(who, required(request, "id"), required(request, "reason")));
          break;
        case "answer":
          result = await owner.answer({ by: "agent", caller: who, commandId: `tool:${who.sessionId}:${toolCallId}` }, required(request, "id"), required(request, "revision"),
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
