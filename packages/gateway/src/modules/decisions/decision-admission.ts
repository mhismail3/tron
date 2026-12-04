import { realpath } from "node:fs/promises";
import { GatewayError } from "../../errors.js";
import { containedWithin } from "../../machine/path-containment.js";
import { decodeDecision, type Decision, type DecisionAudience, type DecisionBlocks, type DecisionCategory, type DecisionOption, type DecisionSource } from "../../protocol/types.js";

export const DECISION_BUDGET = {
  title: 70, question: 160, context: 280, why: 280, blocks: 60, label: 48, consequence: 110,
  summary: 600, detail: 240, excerptLines: 4, excerptLineChars: 60, images: 2, sources: 12,
  imageBytes: 2 * 1024 * 1024, recordBytes: 64 * 1024, answerTextBytes: 4096, expiryMs: 14 * 24 * 60 * 60 * 1000,
} as const;

export type DecisionEvidenceInput = { kind: "image"; path: string } | { kind: "text"; text: string };
export interface DecisionPostInput {
  key: string;
  kind: "choice" | "action";
  audience: DecisionAudience;
  category: DecisionCategory;
  pattern: string;
  title: string;
  question: string;
  context: string;
  evidence: DecisionEvidenceInput[];
  options: DecisionOption[];
  recommended: string;
  why: string;
  blocks: DecisionBlocks;
  proceeding?: true;
  summary?: string;
  sources: DecisionSource[];
  expiresAt?: string;
}

const refuse = (message: string): never => { throw new GatewayError("invalid_request", `decision: ${message}`); };
const chars = (value: string) => [...value].length;
function budget(value: string, field: string, limit: number): void {
  if (!value.trim()) refuse(`${field} is required`);
  if (chars(value) > limit) refuse(`${field} is ${chars(value)} characters; its budget is ${limit}`);
}
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export function admitPost(input: DecisionPostInput, now: number): void {
  if (input.kind !== "choice" && input.kind !== "action") refuse("posts create only choice and action items");
  if (!input.key || chars(input.key) > 200 || input.key.includes("\0")) refuse("key must be 1–200 characters");
  if (!PATTERN.test(input.pattern)) refuse("pattern must be a lowercase slug of up to 64 characters");
  budget(input.title, "title", DECISION_BUDGET.title);
  budget(input.question, "question", DECISION_BUDGET.question);
  budget(input.context, "context", DECISION_BUDGET.context);
  budget(input.why, "why", DECISION_BUDGET.why);
  budget(input.blocks.text, "blocks.text", DECISION_BUDGET.blocks);
  if (input.summary !== undefined) budget(input.summary, "summary", DECISION_BUDGET.summary);
  if (input.options.length < 2 || input.options.length > 4) refuse("a decision has 2–4 options");
  const ids = new Set<string>();
  for (const [index, option] of input.options.entries()) {
    if (!ID.test(option.id) || ids.has(option.id)) refuse(`options[${index}].id must be a unique lowercase slug`);
    ids.add(option.id);
    budget(option.label, `options[${index}].label`, DECISION_BUDGET.label);
    budget(option.consequence, `options[${index}].consequence`, DECISION_BUDGET.consequence);
    if (option.detail) for (const field of ["effect", "reversible", "cost"] as const) {
      const value = option.detail[field];
      if (value !== undefined) budget(value, `options[${index}].detail.${field}`, DECISION_BUDGET.detail);
    }
  }
  if (!ids.has(input.recommended)) refuse("recommended must name one of the options");
  const images = input.evidence.filter(item => item.kind === "image").length;
  const texts = input.evidence.filter(item => item.kind === "text");
  if (images > DECISION_BUDGET.images || texts.length > 1 || (images && texts.length)) refuse("face evidence is at most 2 images, or 1 text excerpt");
  for (const excerpt of texts) {
    const lines = excerpt.text.split("\n");
    if (!excerpt.text.trim() || lines.length > DECISION_BUDGET.excerptLines || lines.some(line => chars(line) > DECISION_BUDGET.excerptLineChars)) {
      refuse(`a text excerpt is at most ${DECISION_BUDGET.excerptLines} lines of ${DECISION_BUDGET.excerptLineChars} characters`);
    }
  }
  if (input.sources.length > DECISION_BUDGET.sources) refuse(`at most ${DECISION_BUDGET.sources} sources`);
  if (input.expiresAt !== undefined) {
    const at = Date.parse(input.expiresAt);
    if (!Number.isFinite(at) || at <= now || at > now + DECISION_BUDGET.expiryMs) refuse("expiresAt must be an ISO time in the next 14 days");
  }
}

export async function admitPath(path: string, roots: readonly string[], label: string): Promise<string> {
  const resolved = await realpath(path).catch(() => refuse(`${label} ${path} does not exist`));
  for (const root of roots) {
    const real = await realpath(root).catch(() => undefined);
    if (real && containedWithin(real, resolved)) return resolved;
  }
  return refuse(`${label} must sit under the poster's working directory or the internal workspace files/`);
}

export async function admitSources(sources: readonly DecisionSource[], roots: readonly string[]): Promise<DecisionSource[]> {
  const admitted: DecisionSource[] = [];
  for (const [index, source] of sources.entries()) {
    if (!source.label.trim() || chars(source.label) > 120) refuse(`sources[${index}].label must be 1–120 characters`);
    if (source.kind === "log") {
      if (!Number.isSafeInteger(source.fromLine) || source.fromLine < 1 || !Number.isSafeInteger(source.toLine) || source.toLine < source.fromLine
        || source.toLine - source.fromLine >= 40) refuse(`sources[${index}] has an invalid line range (at most 40 lines)`);
      admitted.push({ ...source, path: await admitPath(source.path, roots, `sources[${index}].path`) });
    } else if (source.kind === "commit") {
      if (!/^[0-9a-f]{7,40}$/u.test(source.sha)) refuse(`sources[${index}].sha must be a hex commit id`);
      admitted.push({ ...source, repo: await admitPath(source.repo, roots, `sources[${index}].repo`) });
    } else {
      const ids = source.kind === "entry" ? [source.sessionId, source.entryId] : source.kind === "checkin" ? [source.taskId, source.checkinId]
        : source.kind === "report" ? [source.taskId, source.operationId] : source.kind === "decision" ? [source.id] : [];
      if (ids.some(id => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(id))) refuse(`sources[${index}] names an invalid id`);
      if (source.kind === "issue" && (!/^[\w.-]+\/[\w.-]+$/u.test(source.repo) || !Number.isSafeInteger(source.number) || source.number < 1)) refuse(`sources[${index}] must name owner/repo and an issue number`);
      admitted.push(source);
    }
  }
  return admitted;
}

export function admitRecord(record: Decision): Decision {
  const decoded = decodeDecision(JSON.parse(JSON.stringify(record)));
  const bytes = Buffer.byteLength(JSON.stringify(decoded));
  if (bytes > DECISION_BUDGET.recordBytes) refuse(`the item is ${bytes} bytes; at most ${DECISION_BUDGET.recordBytes}`);
  return decoded;
}
