import { createHash } from "node:crypto";
import { Type } from "../kernel/pi/ai.js";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { nativeChangeConfirmer, type NativeChangeRequest } from "../kernel/host/native-change.js";
import type { ChangeReview } from "../protocol/types.js";
import { plainNotificationText, type NotificationAdmissionStatus } from "./notification-service.js";
import type { AgentTerminalOutcome } from "../kernel/host/module-host.js";
import { core as wakePush } from "../core/home/wake-push/facade.js";
import { CONTROL_CHARACTER_RUNS } from "../foundation/control-characters.js";
import { boundedSummaryText } from "../util/bounded-text.js";

interface TronNotificationEnqueue {
  (input: {
    sessionId: string;
    sourceId: string;
    kind: "explicit" | "agent_finished" | "waiting";
    message: string;
    title?: string;
    route?: { sessionId: string; machineId: string };
    readOnAdmission?: boolean;
  }): Promise<NotificationAdmissionStatus>;
}

const terminalPrefixes: Record<AgentTerminalOutcome, string> = {
  completed: "",
  limited: "Hit the response limit",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "Ended without a final response",
  interrupted: "Interrupted",
};
const OUTCOME_LINE_CHARACTERS = 160;
const OUTCOME_LINE_BYTES = 480;

function plain(value: string): string { return value.replace(CONTROL_CHARACTER_RUNS, " ").trim(); }

export function outcomeLine(outcome: AgentTerminalOutcome, finalText: string | undefined): string {
  const line = plainNotificationText((finalText ?? "").slice(0, 4096)).split("\n").map(plain).find(Boolean);
  const prefix = terminalPrefixes[outcome];
  const text = line && outcome !== "stopped" && outcome !== "interrupted" ? (prefix ? `${prefix}: ${line}` : line) : prefix || "Done";
  const short = [...text].length > OUTCOME_LINE_CHARACTERS ? `${[...text].slice(0, OUTCOME_LINE_CHARACTERS - 1).join("")}…` : text;
  return boundedSummaryText(short, OUTCOME_LINE_BYTES);
}

export async function notifyTronAgentTerminal(input: {
  sessionId: string;
  sourceId: string;
  outcome: AgentTerminalOutcome;
  sessionTitle: string;
  finalText?: string;
  automationId?: string;
  automationName?: (automationId: string) => string | undefined;
  machineId?: string;
  observed: boolean;
  suppressAutomatic: (input: { sessionId: string; sourceId: string; kind: "agent_finished" }) => Promise<"suppressed">;
  enqueue: TronNotificationEnqueue;
  pendingBackgroundWork?: number;
  waitingEpisode?: boolean;
}): Promise<void> {
  if (!input.machineId) return;
  const waiting = (input.pendingBackgroundWork ?? 0) > 0;
  const kind = waiting ? "waiting" as const : "agent_finished" as const;
  const identity = { sessionId: input.sessionId, sourceId: input.sourceId, kind };
  const push = wakePush.CompletionPush(input.observed, waiting, input.waitingEpisode === true);
  if (push === "suppressFinish") {
    await input.suppressAutomatic({ ...identity, kind: "agent_finished" });
    return;
  }
  if (push === "noFinishPush") return;
  await input.enqueue({
    ...identity,
    title: plain(input.automationId && input.automationName?.(input.automationId) || "") || input.sessionTitle,
    message: waiting
      ? `Waiting on ${input.pendingBackgroundWork} background ${input.pendingBackgroundWork === 1 ? "task" : "tasks"}.`
      : outcomeLine(input.outcome, input.finalText),
    route: { sessionId: input.sessionId, machineId: input.machineId },
  });
}

export function pushRetryReview(input: { sessionId: string; toolCallId: string; reason: string }): ChangeReview {
  return {
    digest: createHash("sha256").update(JSON.stringify(["push-registration-retry", input.sessionId, input.toolCallId])).digest("hex"),
    title: "Retry push registration",
    requiresTap: true,
    reason: input.reason,
    intent: "push-registration-retry",
    items: [{
      label: "Push registration",
      before: "Stopped on the iPhone that approves this card",
      after: "Requested on that iPhone: one fresh App Attest key and one registration attempt",
      detail: "The App Attest key belongs to this iPhone, so every paired Mac uses the new key at its next registration. The result is requested, not confirmed. No other iPhone is affected, and no setting changes.",
    }],
  };
}

export function createTronNotifyExtension(input: {
  sessionId: () => string;
  sessionTitle: () => string;
  machineId?: string;
  observed: () => boolean;
  enqueue: TronNotificationEnqueue;
  requestChange: NativeChangeRequest;
}): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "push_retry",
      exposure: "deferred",
      annotations: { openWorldHint: false },
      label: "Retry push",
      description: "Ask the user to retry this Mac's push registration on the iPhone that approves the exact native card. Nothing runs without that tap; only the iPhone that approves it retries.",
      promptSnippet: "Use push_retry only when push alerts are stopped and the user should retry registration on their iPhone.",
      parameters: Type.Object({ reason: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false }),
      executionMode: "sequential",
      execute: async (toolCallId, params, signal, _onUpdate, context) => {
        const confirm = nativeChangeConfirmer(context, input.requestChange, signal);
        if (!confirm) {
          return { content: [{ type: "text", text: "A paired native change card is required; nothing changed." }], details: { status: "review" } };
        }
        const review = pushRetryReview({ sessionId: input.sessionId(), toolCallId, reason: params.reason });
        const result = await confirm(review, async acceptance => ({ status: "requested" as const, deviceId: acceptance.deviceId }));
        const status = result ? result.status : "declined";
        return { content: [{ type: "text", text: status === "requested" ? "Retry requested on the approving iPhone." : `Push retry ${status}; nothing changed.` }], details: { status } };
      },
    });
    pi.registerTool({
      name: "notify",
      annotations: { openWorldHint: false },
      label: "Notify",
      description: "Push a short notification to the user's Tron iPhones; queued, not proof of receipt.",
      promptGuidelines: ["Each notify message states what changed and whether the user must act; send none when nothing is new."],
      parameters: Type.Object({ message: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
      executionMode: "sequential",
      execute: async (toolCallId, params) => {
        const sessionId = input.sessionId();
        const observed = input.observed();
        const status = await input.enqueue({
          sessionId,
          sourceId: toolCallId,
          kind: "explicit",
          title: input.sessionTitle(),
          message: params.message,
          ...(input.machineId ? { route: { sessionId, machineId: input.machineId } } : {}),
          ...(observed ? { readOnAdmission: true } : {}),
        });
        return {
          content: [{ type: "text", text: status === "queued" ? "Notification queued." : `Notification ${status.replaceAll("_", " ")}.` }],
          details: { status },
        };
      },
    });
  };
}
