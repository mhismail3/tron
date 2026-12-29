import { lstat, readFile, realpath } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { GatewayError } from "../../errors.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { containedWithin } from "../../machine/path-containment.js";
import { decodeDecision, type Decision, type DecisionAudience, type DecisionBlocks, type DecisionCategory, type DecisionOption, type DecisionSource, type DecisionStep } from "../../protocol/types.js";

export const DECISION_BUDGET = {
  title: 70, question: 160, context: 120, why: 280, blocks: 60, label: 48, consequence: 110,
  summary: 600, detail: 240, steps: 12, stepText: 160, command: 2000, excerptLines: 4, excerptLineChars: 60, images: 8, videos: 2, sources: 12, deletes: 12, logLines: 40,
  imageBytes: 640 * 1024, videoBytes: 16 * 1024 * 1024, recordBytes: 64 * 1024, answerTextBytes: 4096, expiryMs: 14 * 24 * 60 * 60 * 1000,
} as const;

export type DecisionEvidenceInput = { kind: "image" | "video"; path: string } | { kind: "text"; text: string } | { kind: "stored"; from: string; name: string };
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
  steps?: DecisionStep[];
  sources: DecisionSource[];
  expiresAt?: string;
  deletes?: string[];
}

const chars = (value: string) => [...value].length;
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/u;
export const CATEGORIES = ["land", "device-test", "taste", "scope", "hands-on", "spend", "publish", "delete", "delivery", "access", "personal", "profile", "rule", "other"] as const;
export const ONE_OFF = "one-off";
export const INVITATION = "handoff:invite";
export const invitationCopy = (target: string) => ({
  title: "Take over on your iPhone", question: `Take over the ${target}?`,
  context: "Tap or scroll, then hand back to Tron. No keyboard or private sign-in.",
});
export const INVITATION_REQUIREMENTS = "handoff:invite needs one fresh maintainer handoff source without expiresAt or proceeding";
export const HANDOFF_ENDED = "This hand-off has ended.";
export const recurring = (pattern: string) => pattern !== ONE_OFF && pattern !== INVITATION;
export type DecisionPatterns = Readonly<Record<string, { category: DecisionCategory | null; meaning: string }>>;
export interface PatternSnapshot { patterns: DecisionPatterns; problem?: string }
export const PATTERNS: DecisionPatterns = {
  land: { category: "land", meaning: "land a reviewed, green change that needs the maintainer's go-ahead" },
  [ONE_OFF]: { category: null, meaning: "a question that will not recur, in any category; it never earns a rule" },
  [INVITATION]: { category: "hands-on", meaning: "computer and chrome handoff already post this. Only for a contextual invitation in the same reply with one fresh handoff source. No expiresAt or proceeding; never a rule" },
};
export const PATTERNS_FILE = "decisions/patterns.json";

export async function decisionPatterns(tronHome: string): Promise<PatternSnapshot> {
  const path = tronHomePath(tronHome, "context", PATTERNS_FILE);
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { patterns: PATTERNS };
    return { patterns: PATTERNS, problem: `${path} is unreadable (${error instanceof Error ? error.message : String(error)})` };
  }
  const entries = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.entries(raw) : undefined;
  const bad = entries ? entries.filter(([name, value]) => !ID.test(name) || Object.hasOwn(PATTERNS, name) || typeof value !== "object" || value === null
    || !(value.category === null || (CATEGORIES as readonly unknown[]).includes(value.category)) || typeof value.meaning !== "string" || !value.meaning.trim() || chars(value.meaning) > 200).map(([name]) => name) : [];
  if (!entries || bad.length) return { patterns: PATTERNS, problem: `${path} must map new lowercase pattern names to { category: one of the categories or null, meaning: 1–200 characters }${bad.length ? `; fix ${bad.join(", ")}` : ""}` };
  return { patterns: { ...PATTERNS, ...Object.fromEntries(entries) as DecisionPatterns } };
}

export function patternProblem(pattern: string, category: string, { patterns, problem }: PatternSnapshot): string | undefined {
  const bound = Object.hasOwn(patterns, pattern) ? patterns[pattern] : undefined;
  if (!bound) return `pattern ${pattern || "(none)"} is not one of ${Object.keys(patterns).join(", ")}${problem ? `; ${problem}` : ""}`;
  return bound.category && bound.category !== category ? `pattern ${pattern} belongs to category ${bound.category}, not ${category}` : undefined;
}

export function admitPost(input: DecisionPostInput, now: number, patterns: PatternSnapshot): string[] {
  const problems: string[] = [];
  const budget = (value: string, field: string, limit: number) => {
    if (!value.trim()) problems.push(`${field} is required`);
    else if (chars(value) > limit) problems.push(`${field} is ${chars(value)} characters; its limit is ${limit}`);
  };
  if (input.kind !== "choice" && input.kind !== "action") problems.push("kind is choice or action");
  if (!(CATEGORIES as readonly string[]).includes(input.category)) problems.push(input.category ? `category ${input.category} is not one of ${CATEGORIES.join(", ")}` : "category is required");
  if (!input.key || chars(input.key) > 200 || input.key.includes("\0")) problems.push("key is required (1–200 characters)");
  const pattern = input.pattern ? patternProblem(input.pattern, input.category, patterns) : "pattern is required";
  if (pattern) problems.push(pattern);
  if (input.pattern === INVITATION && (input.audience !== "maintainer" || input.expiresAt !== undefined || input.proceeding
    || input.sources.length !== 1 || input.sources[0]?.kind !== "entry")) problems.push(INVITATION_REQUIREMENTS);
  budget(input.title, "title", DECISION_BUDGET.title);
  budget(input.question, "question", DECISION_BUDGET.question);
  budget(input.context, "context", DECISION_BUDGET.context);
  budget(input.why, "why", DECISION_BUDGET.why);
  budget(input.blocks.text, "blocks.text", DECISION_BUDGET.blocks);
  if (input.summary !== undefined) budget(input.summary, "summary", DECISION_BUDGET.summary);
  if (input.category === "rule" && !/^Moves: \S.* from \S.*; check after \d{4}-\d{2}-\d{2}$/mu.test(input.summary ?? "")) problems.push("a rule card's summary needs the line \"Moves: <metric> from <baseline>; check after <yyyy-mm-dd>\"");
  if (input.steps === undefined) { if (input.kind === "action") problems.push("steps is required"); }
  else if (input.steps.length < 1 || input.steps.length > DECISION_BUDGET.steps) problems.push(`steps needs 1–${DECISION_BUDGET.steps} items; it has ${input.steps.length}`);
  for (const [index, step] of (input.steps ?? []).entries()) {
    budget(step.text, `steps[${index}].text`, DECISION_BUDGET.stepText);
    if (step.command !== undefined) budget(step.command, `steps[${index}].command`, DECISION_BUDGET.command);
  }
  if (!input.options.length) problems.push("options is required");
  else if (input.options.length < 2 || input.options.length > 4) problems.push(`options needs 2–4 items; it has ${input.options.length}`);
  const ids = new Set<string>();
  for (const [index, option] of input.options.entries()) {
    if (!ID.test(option.id) || ids.has(option.id)) problems.push(`options[${index}].id must be a unique lowercase slug`);
    ids.add(option.id);
    budget(option.label, `options[${index}].label`, DECISION_BUDGET.label);
    budget(option.consequence, `options[${index}].consequence`, DECISION_BUDGET.consequence);
    if (option.detail) for (const field of ["effect", "reversible", "cost"] as const) {
      const value = option.detail[field];
      if (value !== undefined) budget(value, `options[${index}].detail.${field}`, DECISION_BUDGET.detail);
    }
  }
  if (!input.recommended) problems.push("recommended is required");
  else if (!ids.has(input.recommended)) problems.push(`recommended must name one of the option ids${ids.size ? ` (${[...ids].join(", ")})` : ""}`);
  const videos = input.evidence.filter(item => item.kind === "video" || item.kind === "stored" && VIDEO.test(item.name)).length;
  const images = input.evidence.filter(item => item.kind !== "text").length - videos;
  const texts = input.evidence.flatMap(item => item.kind === "text" ? [item.text] : []);
  if (images > DECISION_BUDGET.images || videos > DECISION_BUDGET.videos || texts.length > 1) {
    problems.push(`evidence is at most ${DECISION_BUDGET.images} images, ${DECISION_BUDGET.videos} videos and 1 text excerpt`);
  }
  for (const item of input.evidence) if (item.kind === "video" && !VIDEO.test(item.path)) problems.push(`an evidence video ${item.path} must be .mp4 or .mov`);
  for (const excerpt of texts) {
    const lines = excerpt.split("\n");
    if (!excerpt.trim() || lines.length > DECISION_BUDGET.excerptLines || lines.some(line => chars(line) > DECISION_BUDGET.excerptLineChars)) {
      problems.push(`an evidence text excerpt is at most ${DECISION_BUDGET.excerptLines} lines of ${DECISION_BUDGET.excerptLineChars} characters`);
    }
  }
  if (input.sources.length > DECISION_BUDGET.sources) problems.push(`at most ${DECISION_BUDGET.sources} sources`);
  if (input.deletes !== undefined) {
    if (input.category !== "delete" || input.audience !== "maintainer" || input.options.find(option => option.id === "delete")?.label !== "Delete") problems.push("deletes needs category delete, audience maintainer and an option with id delete labelled Delete");
    if (!input.deletes.length || input.deletes.length > DECISION_BUDGET.deletes || new Set(input.deletes).size !== input.deletes.length) problems.push(`deletes needs 1–${DECISION_BUDGET.deletes} distinct paths`);
    const lines = new Set((input.summary ?? "").split("\n").map(line => line.trim()));
    for (const path of input.deletes) if (!lines.has(path)) problems.push(`deletes path ${path} must be a line of its own in summary`);
  }
  if (input.expiresAt !== undefined) {
    const at = Date.parse(input.expiresAt);
    if (!Number.isFinite(at) || at <= now || at > now + DECISION_BUDGET.expiryMs) problems.push(`expiresAt must be an ISO time in the next ${DECISION_BUDGET.expiryMs / 86_400_000} days`);
  }
  return problems;
}

const DELETION_ROOTS: readonly string[] = ["artifacts", "reports", "files", "state"];

export async function deletionTarget(workspace: string, path: string): Promise<{ target: string } | { problem: string }> {
  const parts = path.split("/");
  if (posix.normalize(path) !== path || parts.length < 2 || !DELETION_ROOTS.includes(parts[0]!) || parts.some(part => !part || part === "." || part === "..")) {
    return { problem: `deletes path ${path} is not a normalized path inside artifacts/, reports/, files/ or state/ of the internal workspace` };
  }
  const root = await realpath(workspace).catch(() => undefined);
  const parent = root === undefined ? undefined : await realpath(join(root, posix.dirname(path))).catch(() => undefined);
  if (root === undefined || parent !== join(root, posix.dirname(path))) return { problem: `deletes path ${path} has a missing or symlinked parent` };
  const target = join(parent, posix.basename(path));
  return await lstat(target).then(() => true, () => false) ? { target } : { problem: `deletes path ${path} does not exist` };
}

export const VIDEO = /\.(?:mp4|mov)$/iu;
const CODECS = new Set(["avc1", "avc3", "hvc1", "hev1"]);
interface Box { type: string; start: number; end: number }

function boxes(data: Buffer, from: number, to: number): Box[] {
  const found: Box[] = [];
  for (let at = from; at < to;) {
    let size = data.readUInt32BE(at);
    let header = 8;
    if (size === 1) { size = Number(data.readBigUInt64BE(at + 8)); header = 16; } else if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new RangeError("box");
    found.push({ type: data.toString("latin1", at + 4, at + 8), start: at + header, end: at + size });
    at += size;
  }
  return found;
}

const child = (data: Buffer, box: Box | undefined, type: string) => box && boxes(data, box.start, box.end).find(item => item.type === type);

export function videoProblem(data: Buffer): string | undefined {
  try {
    const top = boxes(data, 0, data.length);
    const moov = top.find(box => box.type === "moov");
    if (top[0]?.type !== "ftyp" || !moov) return "is not an MP4 or QuickTime movie";
    const codecs = boxes(data, moov.start, moov.end).filter(box => box.type === "trak").flatMap(trak => {
      const mdia = child(data, trak, "mdia");
      const hdlr = child(data, mdia, "hdlr");
      if (!hdlr || data.toString("latin1", hdlr.start + 8, hdlr.start + 12) !== "vide") return [];
      const stsd = child(data, child(data, child(data, mdia, "minf"), "stbl"), "stsd");
      return [stsd ? data.toString("latin1", stsd.start + 12, stsd.start + 16) : "none"];
    });
    return codecs.length && codecs.every(codec => CODECS.has(codec)) ? undefined : `has no H.264 or HEVC video track (${codecs.join(", ") || "no video track"})`;
  } catch {
    return "could not be read as a movie";
  }
}

export async function admitPath(path: string, roots: readonly string[], label: string, problems: string[]): Promise<string | undefined> {
  const absolute = resolve(roots[0]!, path);
  const resolved = await realpath(absolute).catch(() => undefined);
  if (!resolved) { problems.push(`${label} ${absolute} does not exist (relative paths resolve against ${roots[0]})`); return undefined; }
  for (const root of roots) {
    const real = await realpath(root).catch(() => undefined);
    if (real && containedWithin(real, resolved)) return resolved;
  }
  problems.push(`${label} ${resolved} is outside the allowed roots ${roots.join(", ")}`);
  return undefined;
}

export async function admitSources(sources: readonly DecisionSource[], roots: readonly string[], problems: string[]): Promise<DecisionSource[]> {
  const admitted: DecisionSource[] = [];
  for (const [index, source] of sources.entries()) {
    if (!source.label.trim() || chars(source.label) > 120) problems.push(`sources[${index}].label must be 1–120 characters`);
    if (source.kind === "log") {
      if (!Number.isSafeInteger(source.fromLine) || source.fromLine < 1 || !Number.isSafeInteger(source.toLine) || source.toLine < source.fromLine
        || source.toLine - source.fromLine >= DECISION_BUDGET.logLines) problems.push(`sources[${index}] has an invalid line range (at most ${DECISION_BUDGET.logLines} lines)`);
      const path = await admitPath(source.path, roots, `sources[${index}].path`, problems);
      if (path) admitted.push({ ...source, path });
    } else if (source.kind === "commit") {
      if (!/^[0-9a-f]{7,40}$/u.test(source.sha)) problems.push(`sources[${index}].sha must be a hex commit id`);
      const repo = await admitPath(source.repo, roots, `sources[${index}].repo`, problems);
      if (repo) admitted.push({ ...source, repo });
    } else {
      const ids = source.kind === "entry" ? [source.sessionId, source.entryId] : source.kind === "checkin" ? [source.taskId, source.checkinId]
        : source.kind === "report" ? [source.taskId, source.operationId] : source.kind === "decision" ? [source.id] : [];
      if (ids.some(id => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(id))) problems.push(`sources[${index}] names an invalid id`);
      if (source.kind === "issue" && (!/^[\w.-]+\/[\w.-]+$/u.test(source.repo) || !Number.isSafeInteger(source.number) || source.number < 1)) problems.push(`sources[${index}] must name owner/repo and an issue number`);
      admitted.push(source);
    }
  }
  return admitted;
}

export function refuseProblems(found: readonly string[]): void {
  if (found.length) throw new GatewayError("invalid_request", `decision refused, fix all ${found.length}: ${found.join("; ")}`);
}

export function admitRecord(record: Decision): Decision {
  const decoded = decodeDecision(JSON.parse(JSON.stringify(record)));
  const bytes = Buffer.byteLength(JSON.stringify(decoded));
  if (bytes > DECISION_BUDGET.recordBytes) throw new GatewayError("invalid_request", `decision: the item is ${bytes} bytes; at most ${DECISION_BUDGET.recordBytes}`);
  return decoded;
}
