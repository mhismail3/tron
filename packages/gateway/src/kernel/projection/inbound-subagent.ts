import { boundedUtf8Prefix } from "../../util/bounded-text.js";
import type { InboundEvent, InboundSubagentNotice, JsonValue } from "../../protocol/types.js";

const NOTICES: Readonly<Record<string, InboundSubagentNotice>> = {
  "subagent-notify": "result",
  "subagent-wait-subscription": "wait-fired",
  "subagent-incremental-child-notify": "child-update",
  subagent_steering_notice: "steering",
  subagent_watchdog_warning: "watchdog",
  subagent_watchdog_clarification: "watchdog",
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? boundedUtf8Prefix(value, 256) : undefined;
}

function notice(customType: string, details: Record<string, unknown>): InboundSubagentNotice | undefined {
  if (customType === "subagent_supervisor_request") return details.reason === "progress_update" ? "progress" : "needs-attention";
  if (customType === "subagent_control_notice") {
    const event = details.event as { type?: unknown } | undefined;
    return event?.type === "needs_attention" ? "needs-attention" : event?.type === "active_long_running" ? "still-working" : "other";
  }
  return NOTICES[customType] ?? (customType.startsWith("subagent") ? "other" : undefined);
}

export function inboundCustomDetails(customType: string, details: unknown, project: (value: unknown) => JsonValue): JsonValue | undefined {
  const object = details === undefined ? {} : details !== null && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : undefined;
  const kind = object && notice(customType, object);
  if (!object || !kind) return details === undefined ? undefined : project(details);
  const event = object.event as { runId?: unknown; agent?: unknown } | undefined;
  const runId = text(object.runId) ?? text(event?.runId);
  const agent = text(object.agent) ?? text(event?.agent);
  const inbound: InboundEvent = { kind: "subagent", notice: kind, ...(runId ? { runId } : {}), ...(agent ? { agent } : {}) };
  const projected = project(object);
  return projected !== null && typeof projected === "object" && !Array.isArray(projected) ? { ...projected, inbound: project(inbound) } : projected;
}
