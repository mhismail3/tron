import type { Decision, DecisionCategory, DecisionMetrics, DecisionMetricsRow, DecisionMiss } from "../../protocol/types.js";
import { recurring } from "./decision-admission.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NEVER_LEARNED: ReadonlySet<DecisionCategory> = new Set(["taste", "spend", "publish", "delete", "delivery", "access", "personal", "rule"]);

const queue = (item: Decision) => item.kind === "choice" || item.kind === "action";
export const took = (item: Decision) => item.state === "answered" && item.answer?.optionId === item.recommended && !item.answer.text && !item.reversed;
const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : null;

function row(key: string, items: readonly Decision[], missed: number): DecisionMetricsRow {
  const answered = items.filter(item => item.state === "answered" && item.answer);
  const times = answered.map(item => Date.parse(item.answer!.at) - Date.parse(item.createdAt)).sort((a, b) => a - b);
  return {
    key, posted: items.length, answered: answered.length,
    expired: items.filter(item => item.state === "expired").length, withdrawn: items.filter(item => item.state === "withdrawn").length,
    tookRecommended: answered.filter(took).length,
    overridden: answered.filter(item => item.answer!.optionId !== undefined && item.answer!.optionId !== item.recommended).length,
    freeText: answered.filter(item => !!item.answer!.text).length,
    medianAnswerMs: percentile(times, 0.5), p90AnswerMs: percentile(times, 0.9),
    blockedMs: items.reduce((sum, item) => sum + (item.poster.taskId && item.delivery?.at ? Math.max(0, Date.parse(item.delivery.at) - Date.parse(item.createdAt)) : 0), 0),
    reversed: answered.filter(item => item.reversed).length, escalated: answered.filter(item => item.audience === "home" && item.answer!.by === "maintainer").length, missed,
  };
}

function grouped(items: readonly Decision[], misses: readonly DecisionMiss[], key: (item: { category: string; pattern: string; day: string }) => string): DecisionMetricsRow[] {
  const groups = new Map<string, { items: Decision[]; missed: number }>();
  const group = (name: string) => groups.get(name) ?? groups.set(name, { items: [], missed: 0 }).get(name)!;
  for (const item of items) group(key({ ...item, day: item.createdAt.slice(0, 10) })).items.push(item);
  for (const miss of misses) group(key({ ...miss, day: miss.at.slice(0, 10) })).missed += 1;
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, members]) => row(name, members.items, members.missed));
}

const within = (at: string, from: number, to: number) => Date.parse(at) >= from && Date.parse(at) < to;

export function decisionMetrics(all: readonly Decision[], allMisses: readonly DecisionMiss[], from: number, to: number): DecisionMetrics {
  const items = all.filter(item => queue(item) && within(item.createdAt, from, to));
  const misses = allMisses.filter(miss => within(miss.at, from, to));
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), categories: grouped(items, misses, item => item.category),
    patterns: grouped(items, misses, item => item.pattern), days: grouped(items, misses, item => item.day) };
}

export interface RuleCandidate { pattern: string; key: string; category: DecisionCategory; answers: number; recommendedAcceptRate: number; recommended: string }

export function ruleCandidates(all: readonly Decision[], misses: readonly DecisionMiss[], now: number): RuleCandidate[] {
  const declined = new Set(all.filter(item => item.category === "rule" && item.answer?.optionId !== undefined && item.answer.optionId !== item.recommended
    && Date.parse(item.answer.at) > now - 90 * DAY_MS).flatMap(item => [item.pattern, item.key]));
  const patterns = new Map<string, Decision[]>();
  for (const item of all) {
    if (!queue(item) || !recurring(item.pattern) || item.state !== "answered" || !item.answer || Date.parse(item.answer.at) <= now - 30 * DAY_MS) continue;
    patterns.set(item.pattern, [...patterns.get(item.pattern) ?? [], item]);
  }
  return [...patterns].flatMap(([pattern, items]) => {
    const ordered = items.sort((a, b) => b.answer!.at.localeCompare(a.answer!.at));
    const rate = ordered.filter(took).length / ordered.length;
    const category = ordered[0]!.category;
    const last = ordered[0]!;
    const missed = misses.some(miss => miss.pattern === pattern && miss.at >= (ordered[4]?.answer!.at ?? ""));
    return ordered.length >= 5 && rate >= 0.9 && ordered.slice(0, 5).every(took) && !missed && !NEVER_LEARNED.has(category) && !declined.has(pattern) && !declined.has(`rule:${pattern}`)
      ? [{ pattern, key: `rule:${pattern}`, category, answers: ordered.length, recommendedAcceptRate: Math.round(rate * 100) / 100,
        recommended: last.options.find(option => option.id === last.recommended)?.label ?? last.recommended }] : [];
  });
}
