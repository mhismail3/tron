import type { ExtensionRunActivity, ExtensionRunVisibility, ToolExecutionState } from "../../protocol/types.js";
import { resolveToolView } from "./tool-view.js";
import { toolViewResolvers } from "./tool-view-catalog.js";

export interface ExtensionActivityVisibilityReader {
  visibility(activity: ExtensionRunActivity): { visibility: ExtensionRunVisibility; remainingMs?: number };
}

export interface ActivitySource {
  extensionActivities: ReadonlyMap<string, ExtensionRunActivity>;
  dependencies: { extensionActivityRecency: ExtensionActivityVisibilityReader };
  liveActivityRevision: number;
  extensionActivityAsOf: string;
  measureToolDuration(toolCallId: string, startedAt: string, completedAt: string, now: number): number;
}

export function toolProgressWire(source: ActivitySource, state: ToolExecutionState): ToolExecutionState {
  const sampled = state.status === "running"
    ? {
        ...state,
        durationMs: Math.max(
          state.durationMs ?? 0,
          source.measureToolDuration(
            state.toolCallId,
            state.startedAt,
            new Date().toISOString(),
            performance.now()
          )
        ),
      }
    : state;
  const viewed = sampled.status === "running" && sampled.toolName === "child"
    ? { ...sampled, view: resolveToolView({ toolName: "child", args: sampled.arguments, output: "", isError: false, images: [], displays: [] }, toolViewResolvers()) }
    : sampled;
  return viewed.extensionActivity
    ? { ...viewed, liveActivityRevision: source.liveActivityRevision, extensionActivityAsOf: source.extensionActivityAsOf }
    : viewed;
}

export function extensionActivityWire(source: ActivitySource, activity: ExtensionRunActivity): ExtensionRunActivity {
  if (!activity.lifecycle) return activity;
  const recency = source.dependencies.extensionActivityRecency.visibility(activity);
  return {
    ...activity,
    lifecycle: {
      ...activity.lifecycle,
      visibility: recency.visibility,
      ...(recency.remainingMs === undefined ? {} : { remainingMs: recency.remainingMs }),
    },
  };
}

export function extensionActivityVisibility(source: ActivitySource, activity: ExtensionRunActivity): "current" | "recent" | "historical" | "unknown" {
  return source.dependencies.extensionActivityRecency.visibility(activity).visibility;
}
