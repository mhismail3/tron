import { createHash } from "node:crypto";
import type {
  ExtensionRunActivity,
  ExtensionRunChild,
  ExtensionRunStatus,
  ExtensionRunAttention,
  ExtensionRunHostStep,
  ExtensionRunLifecycle,
  ExtensionRunLifecycleState,
  ExtensionToolOrigin,
} from "../../protocol/types.js";

const MAX_EXTENSION_RUN_CHILDREN = 32;
const MAX_CHILDREN_TOTAL = 64;
const MAX_DEPTH = 3;
const MAX_TEXT_BYTES = 2_048;
const MAX_EXTENSION_ACTIVITY_COUNT = 32;
const MAX_EXTENSION_ACTIVITY_BYTES = 256 * 1_024;

export function extensionActivityId(sessionId: string, toolCallId: string): string {
  return `extension-activity:${createHash("sha256").update(`${sessionId}\0${toolCallId}`).digest("hex").slice(0, 32)}`;
}

export function boundExtensionActivities(activities: readonly ExtensionRunActivity[]): {
  activities: ExtensionRunActivity[];
  omittedCount: number;
  omittedBytes: number;
  hitCount: boolean;
  hitBytes: boolean;
} {
  const retained: ExtensionRunActivity[] = [];
  const ordered = [...activities].sort((left, right) => {
    const active = (activity: ExtensionRunActivity) => activity.lifecycle?.state === "queued"
      || activity.lifecycle?.state === "running" || activity.lifecycle?.state === "paused" ? 0 : 1;
    return active(left) - active(right) || right.updatedAt.localeCompare(left.updatedAt);
  });
  let bytes = 2;
  let omittedBytes = 0;
  let hitCount = false;
  let hitBytes = false;
  const seenIDs = new Set<string>();
  for (const activity of ordered) {
    const activityID = activity.activityId;
    if (seenIDs.has(activityID)) {
      omittedBytes += Buffer.byteLength(JSON.stringify(activity)) + 1;
      continue;
    }
    seenIDs.add(activityID);
    const size = Buffer.byteLength(JSON.stringify(activity)) + 1;
    if (retained.length >= MAX_EXTENSION_ACTIVITY_COUNT || bytes + size > MAX_EXTENSION_ACTIVITY_BYTES) {
      if (retained.length >= MAX_EXTENSION_ACTIVITY_COUNT) hitCount = true;
      if (bytes + size > MAX_EXTENSION_ACTIVITY_BYTES) hitBytes = true;
      omittedBytes += size;
      continue;
    }
    retained.push(activity);
    bytes += size;
  }
  return { activities: retained, omittedCount: ordered.length - retained.length, omittedBytes, hitCount, hitBytes };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function text(value: unknown, maximumBytes = MAX_TEXT_BYTES): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const bytes = Buffer.from(trimmed);
  if (bytes.length <= maximumBytes) return trimmed;
  return `${bytes.subarray(0, Math.max(0, maximumBytes - 3)).toString("utf8").replace(/\uFFFD$/u, "")}…`;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) ? value : undefined;
}

function isoTime(value: unknown): string | undefined {
  const milliseconds = number(value);
  if (milliseconds === undefined || milliseconds < 0 || milliseconds > 8.64e15) return undefined;
  return new Date(milliseconds).toISOString();
}

function progressTime(value: unknown, observedAt: string, previous: string | undefined): string | undefined {
  const reported = isoTime(value);
  if (reported === undefined) return previous;
  return Date.parse(reported) <= Date.parse(observedAt) ? reported : previous ?? observedAt;
}

function producerTime(value: unknown): string | undefined {
  if (typeof value === "string" && Buffer.byteLength(value) <= 128) {
    const milliseconds = Date.parse(value);
    if (Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 8.64e15) {
      return new Date(milliseconds).toISOString();
    }
  }
  return isoTime(value);
}

const lifecycleStates = new Set<ExtensionRunLifecycleState>([
  "queued", "running", "paused", "completed", "failed", "stopped", "rejected", "unknown",
]);
const terminalLifecycleStates = new Set<ExtensionRunLifecycleState>(["completed", "failed", "stopped", "rejected"]);
export function admitExtensionRunActivity(previous: ExtensionRunActivity | undefined, candidate: ExtensionRunActivity): ExtensionRunActivity {
  if (!previous) return candidate;
  const previousTerminal = previous.lifecycle && terminalLifecycleStates.has(previous.lifecycle.state);
  const candidateTerminal = candidate.lifecycle && terminalLifecycleStates.has(candidate.lifecycle.state);
  if (previousTerminal) {
    if (!candidateTerminal || candidate.lifecycle?.state !== previous.lifecycle?.state) return previous;
  }
  if (previous.lifecycle?.sequence !== undefined && candidate.lifecycle?.sequence !== undefined
    && candidate.lifecycle.sequence <= previous.lifecycle.sequence) return previous;
  return candidate;
}

export function extensionLifecycleState(value: unknown, fallback: ExtensionRunLifecycleState = "unknown"): ExtensionRunLifecycleState {
  if (value === "partial") return "failed";
  if (typeof value === "string" && lifecycleStates.has(value as ExtensionRunLifecycleState)) return value as ExtensionRunLifecycleState;
  if (value === "complete") return "completed";
  if (value === "pending" || value === "detached") return "running";
  return fallback;
}

function attention(value: unknown): ExtensionRunAttention {
  if (value === "activeLongRunning" || value === "needsAttention") return value;
  return "none";
}

function reportedRunState(details: Record<string, unknown> | undefined): unknown {
  return details?.state ?? details?.status;
}

function lifecycleFrom(
  details: Record<string, unknown> | undefined,
  base: { status: ExtensionRunStatus; updatedAt: string; completedAt?: string; previous?: ExtensionRunActivity; sequence?: number; observedAt?: string; terminalAt?: string; recentUntil?: string },
): ExtensionRunLifecycle {
  const explicit = reportedRunState(details);
  const fallback = base.status === "failed" ? "failed" : base.status === "completed" ? "completed" : "running";
  const candidateState = explicit === undefined ? fallback : extensionLifecycleState(explicit);
  const prior = base.previous?.lifecycle;
  const priorTerminal = prior !== undefined && terminalLifecycleStates.has(prior.state);
  const state = priorTerminal && !terminalLifecycleStates.has(candidateState) ? prior.state : candidateState;
  const terminal = terminalLifecycleStates.has(state);
  const terminalAt = terminal ? base.terminalAt ?? prior?.terminalAt ?? base.completedAt : undefined;
  const producerUpdatedAt = producerTime(details?.updatedAt) ?? producerTime(details?.lastUpdate);
  return {
    version: 1,
    state,
    attention: priorTerminal
      ? (prior?.attention ?? "none")
      : explicit === "partial" ? "needsAttention" : attention(details?.attention ?? details?.attentionState),
    sequence: Math.max(0, Number.isSafeInteger(base.sequence) ? base.sequence! : (prior?.sequence ?? 0)),
    observedAt: base.observedAt ?? prior?.observedAt ?? base.updatedAt,
    ...(producerUpdatedAt ? { producerUpdatedAt } : {}),
    ...(terminalAt ? { terminalAt } : {}),
    ...(terminalAt ? { recentUntil: base.recentUntil ?? prior?.recentUntil ?? new Date(Date.parse(terminalAt) + 900_000).toISOString() } : {}),
  };
}

function output(value: unknown): string | undefined {
  if (typeof value === "string") return text(value, 1_200);
  if (!Array.isArray(value)) return undefined;
  const lines = value.filter((line): line is string => typeof line === "string").slice(-8);
  return text(lines.join("\n"), 1_200);
}

function displayPath(value: unknown): string | undefined {
  const candidate = text(value, 1_024);
  if (!candidate) return undefined;
  const segments = candidate.split(/[\\/]/u).filter(Boolean);
  return segments.at(-1) ?? candidate;
}

function progressRecord(value: unknown): Record<string, unknown> | undefined {
  const candidate = record(value);
  if (!candidate) return undefined;
  return record(candidate.progress) ?? candidate;
}

function childProducerId(source: Record<string, unknown>, progress: Record<string, unknown> | undefined): string | undefined {
  const declared = text(source.childId ?? progress?.childId, 256);
  const runIdentity = text(source.runId ?? source.id ?? source.asyncId ?? progress?.runId ?? progress?.id ?? progress?.asyncId, 256);
  const stableIndex = number(source.index ?? progress?.index);
  return declared ?? runIdentity
    ?? (stableIndex !== undefined && stableIndex >= 0 && stableIndex < MAX_CHILDREN_TOTAL
      ? `foreground-index:${stableIndex}`
      : undefined);
}

function child(
  value: unknown,
  index: number,
  fallbackStatus: ExtensionRunStatus,
  depth: number,
  budget: { remaining: number },
): ExtensionRunChild | undefined {
  if (budget.remaining <= 0) return undefined;
  budget.remaining -= 1;
  const source = record(value);
  if (!source) return undefined;
  const progress = progressRecord(source);
  const sourceActivity = record(source.activity);
  const label = text(progress?.agent ?? source.agent ?? source.label, 256) ?? `Child ${index + 1}`;
  const nestedValues = Array.isArray(source.children)
    ? source.children
    : Array.isArray(source.steps) ? source.steps : [];
  const nested = nestedValues
    .slice(0, MAX_EXTENSION_RUN_CHILDREN)
    .map((item, nestedIndex) => child(item, nestedIndex, fallbackStatus, depth + 1, budget))
    .filter((item): item is ExtensionRunChild => Boolean(item));
  const childLifecycle = extensionLifecycleState(progress?.state ?? progress?.status ?? source.state ?? source.status,
    fallbackStatus === "failed" ? "failed" : fallbackStatus === "completed" ? "completed" : "running");
  const childAttention = attention(progress?.attention ?? progress?.attentionState ?? source.attention ?? source.attentionState);
  const task = text(progress?.task ?? source.task ?? source.description ?? source.summary, 2_048);
  const lastActivityAt = isoTime(progress?.lastActivityAt ?? source.lastActivityAt ?? sourceActivity?.lastActivityAt ?? source.updatedAt);
  const currentTool = text(progress?.currentTool ?? source.currentTool ?? sourceActivity?.currentTool, 256);
  const currentToolStartedAt = isoTime(progress?.currentToolStartedAt ?? source.currentToolStartedAt ?? sourceActivity?.currentToolStartedAt);
  const startedAt = isoTime(progress?.startedAt ?? source.startedAt);
  const endedAt = isoTime(progress?.endedAt ?? source.endedAt);
  const currentPath = displayPath(progress?.currentPath ?? source.currentPath ?? sourceActivity?.currentPath);
  const model = text(progress?.model ?? source.model ?? sourceActivity?.model, 256);
  const thinking = text(progress?.thinking ?? source.thinking ?? sourceActivity?.thinking, 64);
  const toolCount = number(progress?.toolCount ?? source.toolCount ?? sourceActivity?.toolCount);
  const turnCount = number(progress?.turnCount ?? source.turnCount ?? sourceActivity?.turnCount);
  const durationMs = number(progress?.durationMs ?? source.durationMs);
  const recentOutput = output(
    progress?.recentOutput
      ?? source.recentOutput
      ?? source.output
      ?? source.error
  );
  const host = record(source.hostStep);
  const provider = text(host?.provider, 160);
  const role = text(host?.role, 160);
  const reasonCode = text(host?.reasonCode, 160);
  const detail = text(host?.detail, 2_048);
  const target = text(host?.target, 512);
  const report = text(host?.report, 512);
  const hostStep: ExtensionRunHostStep | undefined = host
    && (host.kind === "command" || host.kind === "ci" || host.kind === "gate")
    && (host.state === "pending" || host.state === "running" || host.state === "done" || host.state === "error" || host.state === "cancelled")
    ? {
      kind: host.kind,
      state: host.state,
      ...(provider ? { provider } : {}),
      ...(role ? { role } : {}),
      ...(host.verdict === "pass" || host.verdict === "fail" || host.verdict === "inconclusive" ? { verdict: host.verdict } : {}),
      ...(reasonCode ? { reasonCode } : {}),
      ...(detail ? { detail } : {}),
      ...(target ? { target } : {}),
      ...(typeof host.stale === "boolean" ? { stale: host.stale } : {}),
      ...(report ? { report } : {}),
    } : undefined;
  const producerId = childProducerId(source, progress);
  return {
    id: producerId ?? `${label}:${index}`,
    ...(producerId ? { producerId } : {}),
    label,
    lifecycle: childLifecycle,
    attention: childAttention,
    ...(task ? { task } : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(currentTool ? { currentTool } : {}),
    ...(currentToolStartedAt ? { currentToolStartedAt } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
    ...(currentPath ? { currentPath } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(toolCount === undefined ? {} : { toolCount: Math.max(0, Math.round(toolCount)) }),
    ...(turnCount === undefined ? {} : { turnCount: Math.max(0, Math.round(turnCount)) }),
    ...(durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(durationMs)) }),
    ...(recentOutput ? { output: recentOutput } : {}),
    ...(hostStep ? { hostStep } : {}),
    ...(depth < MAX_DEPTH && nested.length > 0 ? { children: nested } : {}),
  };
}

function detailsFrom(value: unknown): Record<string, unknown> | undefined {
  const root = record(value);
  return record(root?.details) ?? root;
}

export function hasStructuredExtensionRunActivity(value: unknown): boolean {
  const details = detailsFrom(value);
  if (!details) return false;
  if (typeof details.runId === "string"
    || typeof details.asyncId === "string") return true;
  const nested = [details.results, details.progress, details.steps, details.children]
    .filter(Array.isArray)
    .flat() as unknown[];
  return nested.some((value) => {
    const item = record(value);
    if (!item) return false;
    const progress = record(item.progress);
    return typeof item.runId === "string"
      || typeof item.asyncId === "string"
      || typeof progress?.runId === "string"
      || typeof progress?.asyncId === "string";
  });
}

export function extensionActivityStatusFromTool(
  value: unknown,
  fallback: "running" | "completed" | "failed",
): { status: "running" | "completed" | "failed"; terminal: boolean; reportedTerminal: boolean } {
  const details = detailsFrom(value);
  const reported = extensionLifecycleState(reportedRunState(details));
  const reportedTerminal = ["completed", "failed", "stopped", "rejected"].includes(reported);
  const reportedCurrent = ["queued", "running", "paused"].includes(reported);
  const terminal = reportedTerminal || (!reportedCurrent && fallback !== "running");
  const status = reportedCurrent
    ? "running"
    : reported === "failed" ? "failed" : reported === "stopped" ? "completed"
      : fallback === "failed" ? "failed" : terminal ? "completed" : "running";
  return { status, terminal, reportedTerminal };
}

export function projectExtensionRunActivity(
  value: unknown,
  base: {
    toolCallId: string;
    source: ExtensionToolOrigin;
    title: string;
    mode?: string;
    status: ExtensionRunStatus;
    authoritativeStatus?: boolean;
    startedAt: string;
    updatedAt: string;
    completedAt?: string;
    durationMs?: number;
    previous?: ExtensionRunActivity;
    activityId: string;
    sequence?: number;
    observedAt: string;
    terminalAt?: string;
    recentUntil?: string;
  },
): ExtensionRunActivity {
  const details = detailsFrom(value);
  const previous = base.previous;
  const detailsResults = Array.isArray(details?.results) ? details.results : [];
  const progressValues = Array.isArray(details?.progress) ? details.progress : [];
  const stepValues = Array.isArray(details?.steps) ? details.steps : [];
  const childValues = Array.isArray(details?.children) ? details.children : [];
  const candidates = detailsResults.length > 0
    ? detailsResults
    : progressValues.length > 0
      ? progressValues
      : stepValues.length > 0
        ? stepValues
        : childValues;
  const explicitStatus = reportedRunState(details);
  const explicitLifecycleState = extensionLifecycleState(explicitStatus);
  const terminalStatus = explicitLifecycleState === "failed"
    ? "failed"
    : (explicitLifecycleState === "completed" || explicitLifecycleState === "stopped" || explicitLifecycleState === "rejected")
      ? "completed"
      : undefined;
  const priorTerminal = previous?.status === "completed" || previous?.status === "failed";
  const activityStatus: ExtensionRunStatus = base.authoritativeStatus
    ? base.status
    : terminalStatus
      ?? (priorTerminal ? previous!.status : base.status);
  const completedAt = activityStatus === "running" ? undefined : base.completedAt ?? previous?.completedAt;
  const childBudget = { remaining: MAX_CHILDREN_TOTAL };
  const children = candidates
    .slice(0, MAX_EXTENSION_RUN_CHILDREN)
    .map((item, index) => child(item, index, activityStatus, 0, childBudget))
    .filter((item): item is ExtensionRunChild => Boolean(item));
  const firstProgress = candidates.length > 0 ? progressRecord(candidates[0]) : undefined;
  const aggregateProgress = progressRecord(details?.aggregate ?? details?.progressState);
  const runId = text(details?.runId ?? details?.asyncId, 256) ?? previous?.runId;
  const lastActivityAt = progressTime(details?.lastActivityAt ?? aggregateProgress?.lastActivityAt ?? firstProgress?.lastActivityAt ?? details?.updatedAt,
    base.observedAt, previous?.lastActivityAt);
  const currentTool = text(details?.currentTool ?? aggregateProgress?.currentTool ?? firstProgress?.currentTool, 256) ?? previous?.currentTool;
  const currentToolStartedAt = isoTime(details?.currentToolStartedAt ?? aggregateProgress?.currentToolStartedAt ?? firstProgress?.currentToolStartedAt) ?? previous?.currentToolStartedAt;
  const currentPath = displayPath(details?.currentPath ?? aggregateProgress?.currentPath ?? firstProgress?.currentPath) ?? previous?.currentPath;
  const toolCount = number(details?.toolCount ?? aggregateProgress?.toolCount ?? firstProgress?.toolCount) ?? previous?.toolCount;
  const turnCount = number(details?.turnCount ?? aggregateProgress?.turnCount ?? firstProgress?.turnCount) ?? previous?.turnCount;
  const durationMs = activityStatus === "running"
    ? number(details?.durationMs ?? aggregateProgress?.durationMs ?? firstProgress?.durationMs) ?? base.durationMs ?? previous?.durationMs
    : base.durationMs ?? number(details?.durationMs ?? aggregateProgress?.durationMs ?? firstProgress?.durationMs) ?? previous?.durationMs;
  const recentOutput = output(
    details?.recentOutput
      ?? details?.output
      ?? aggregateProgress?.recentOutput
      ?? aggregateProgress?.output
      ?? firstProgress?.recentOutput
      ?? firstProgress?.output
      ?? details?.summary
      ?? details?.error
  ) ?? previous?.output;
  const mode = text(base.mode, 64) ?? text(details?.mode, 64) ?? previous?.mode;

  return {
    activityId: base.activityId,
    ...(runId ? { runId } : {}),
    toolCallId: base.toolCallId,
    source: base.source,
    title: base.title,
    ...(mode ? { mode } : {}),
    status: activityStatus,
    startedAt: base.startedAt,
    updatedAt: base.updatedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(currentTool ? { currentTool } : {}),
    ...(currentToolStartedAt ? { currentToolStartedAt } : {}),
    ...(currentPath ? { currentPath } : {}),
    ...(toolCount === undefined ? {} : { toolCount: Math.max(0, Math.round(toolCount)) }),
    ...(turnCount === undefined ? {} : { turnCount: Math.max(0, Math.round(turnCount)) }),
    ...(durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(durationMs)) }),
    ...(recentOutput ? { output: recentOutput } : {}),
    ...((() => {
      const omission = record(details?.lifecycleOmissions);
      return omission && Number.isSafeInteger(omission.children) && (omission.children as number) >= 0 && typeof omission.byteLimitExceeded === "boolean"
        ? { lifecycleOmissions: { children: omission.children as number, byteLimitExceeded: omission.byteLimitExceeded } }
        : {};
    })()),
    children: children.length > 0 ? children : previous?.children ?? [],
    lifecycle: lifecycleFrom(details, {
      status: activityStatus,
      updatedAt: base.updatedAt,
      ...(completedAt ? { completedAt } : {}),
      ...(previous ? { previous } : {}),
      ...(base.sequence === undefined ? {} : { sequence: base.sequence }),
      observedAt: base.observedAt,
      ...(base.terminalAt ? { terminalAt: base.terminalAt } : {}),
      ...(base.recentUntil ? { recentUntil: base.recentUntil } : {}),
    }),
  } satisfies ExtensionRunActivity;
}
