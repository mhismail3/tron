import * as activityProjection from "../projection/activity.js";
import { GatewayError } from "../../errors.js";
import type { ExtensionRunActivity, ExtensionToolOrigin } from "../../protocol/types.js";
import { safeJson } from "../projection/projection.js";
import { admitExtensionRunActivity, extensionActivityId, extensionActivityStatusFromTool, extensionLifecycleState, hasStructuredExtensionRunActivity, projectExtensionRunActivity } from "../projection/extension-run-projection.js";
import { EXTENSION_ACTIVITY_RECEIPT_TYPE, extensionActivityReceipts, extensionReceiptActivity, makeExtensionActivityReceipt } from "../receipts/extension-activity-history.js";
import { type ActivityExpiryFrame, type ActivityVisibility } from "../../sessions/extension-activity-recency.js";
import type { OwnedTurnOwner } from "./owned-turn-owner.js";

const TERMINAL_STATES = ["completed", "failed", "stopped", "rejected"];

export function updateNestedExtensionActivity(turns: OwnedTurnOwner,
  event: { toolCallId: string; toolName: string },
  status: "running" | "completed" | "failed",
  value?: unknown,
): void {
  const now = new Date().toISOString();
  const startedAt = turns.extensionActivities.get(event.toolCallId)?.startedAt ?? now;
  updateExtensionActivity(turns, event.toolCallId, event.toolName, turns.operations.extensionToolOrigin(event.toolName),
    status, startedAt, now, value, status === "running" ? undefined : now, undefined, false);
}

export function hydrateCanonicalExtensionActivities(turns: OwnedTurnOwner): void {
  const branch = turns.operations.sessionManager.getBranch();
  const receipts = extensionActivityReceipts(branch, turns.operations.id);
  const receiptToolCallIDs = new Set(receipts.map(({ receipt }) => receipt.toolCallId));
  for (const { receipt } of receipts) {
    const activity = extensionReceiptActivity(receipt);
    const visibility = upsertExtensionActivity(turns, activity).visibility;
    if (visibility === "current" || visibility === "recent") turns.extensionActivities.set(activity.toolCallId, activity);
  }
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "toolResult" || receiptToolCallIDs.has(entry.message.toolCallId)) continue;
    const toolName = entry.message.toolName;
    const origin = turns.operations.extensionToolOrigin(toolName);
    if (!origin) continue;
    const details = entry.message.details;
    if (!details || typeof details !== "object" || Array.isArray(details)) continue;
    const state = extensionLifecycleState((details as Record<string, unknown>).state ?? (details as Record<string, unknown>).status);
    if (!TERMINAL_STATES.includes(state)) continue;
    const at = new Date(entry.message.timestamp).toISOString();
    updateExtensionActivity(turns, entry.message.toolCallId, toolName, origin, state === "failed" ? "failed" : "completed", at, at, details, at);
  }
}

function upsertExtensionActivity(turns: OwnedTurnOwner, activity: ExtensionRunActivity): ActivityVisibility {
  const visibility = turns.operations.dependencies.extensionActivityRecency.upsert(activity);
  if (visibility.accepted) {
    turns.liveActivityRevision += 1;
    turns.extensionActivityAsOf = new Date().toISOString();
  }
  return visibility;
}

function trimExtensionActivities(turns: OwnedTurnOwner): void {
  while (turns.extensionActivities.size > 64) {
    const ranked = [...turns.extensionActivities.entries()].sort((left, right) => {
      const bucket = (activity: ExtensionRunActivity): number => {
        const visibility = activityProjection.extensionActivityVisibility(turns.operations.activitySource(), activity);
        return visibility === "recent" || visibility === "historical" ? 0 : 1;
      };
      return bucket(left[1]) - bucket(right[1]) || left[1].updatedAt.localeCompare(right[1].updatedAt);
    });
    const oldest = ranked[0]?.[0];
    if (!oldest) break;
    turns.extensionActivities.delete(oldest);
  }
}

function appendExtensionActivityReceipt(turns: OwnedTurnOwner, activity: ExtensionRunActivity): Promise<void> {
  if (!activity.lifecycle || !TERMINAL_STATES.includes(activity.lifecycle.state)) return Promise.resolve();
  const receipt = makeExtensionActivityReceipt(activity, turns.operations.id);
  const activityId = activity.activityId;
  const owner = turns.extensionReceiptOwners.get(activityId);
  if (!receipt) {
    turns.releaseExtensionReceiptOwnership(activityId, owner);
    return Promise.resolve();
  }
  const existingWrite = turns.extensionReceiptWrites.get(receipt.activityId);
  if (existingWrite) return existingWrite;
  if (!owner) return Promise.reject(new GatewayError("busy", "Extension receipt ownership is unavailable", true));
  const write = turns.operations.runPersistence.trackOwnershipWrite(() => turns.operations.lane.run(() => turns.operations.runPersistence.retryDurableWrite(
    `extension-receipt:${receipt.activityId}`,
    async () => {
      const manager = turns.operations.runtime.session.sessionManager;
      turns.operations.persistVerifiedCustomEntry({
        manager,
        describe: "extension activity receipt",
        existing: () => extensionActivityReceipts(manager.getEntries(), turns.operations.id)
          .some((record) => record.receipt.activityId === receipt.activityId) ? "matching" : "absent",
        append: () => {
          manager.appendCustomEntry(EXTENSION_ACTIVITY_RECEIPT_TYPE, receipt);
          turns.operations.revision += 1;
          turns.operations.scheduleSnapshot();
        },
      });
    },
  )), owner);
  turns.extensionReceiptWrites.set(receipt.activityId, write);
  void write.then(() => {
    if (turns.extensionReceiptWrites.get(receipt.activityId) === write) turns.extensionReceiptWrites.delete(receipt.activityId);
    turns.releaseExtensionReceiptOwnership(receipt.activityId, owner);
  }, () => {
    owner.markSuspect();
  });
  return write;
}

export function updateExtensionActivity(turns: OwnedTurnOwner,
  toolCallId: string,
  toolName: string,
  extensionOrigin: ExtensionToolOrigin | undefined,
  status: "running" | "completed" | "failed",
  startedAt: string,
  updatedAt: string,
  value: unknown,
  completedAt?: string,
  durationMs?: number,
  persistReceipt = true,
): ExtensionRunActivity | undefined {
  if (!extensionOrigin) return undefined;
  const current = turns.extensionActivities.get(toolCallId);
  if (!current && !hasStructuredExtensionRunActivity(value)) return undefined;
  const activityKey = current?.activityId ?? extensionActivityId(turns.operations.runtime.session.sessionManager.getSessionId(), toolCallId);
  if (current?.lifecycle && TERMINAL_STATES.includes(current.lifecycle.state)) {
    if (status === "running") return current;
    if ((status === "failed" ? "failed" : "completed") !== current.lifecycle.state) return current;
    if (persistReceipt) void appendExtensionActivityReceipt(turns, current).catch(() => {});
    return current;
  }
  const sequence = (turns.extensionActivitySequences.get(activityKey) ?? current?.lifecycle?.sequence ?? 0) + 1;
  turns.extensionActivitySequences.set(activityKey, sequence);
  const derived = extensionActivityStatusFromTool(value, status);
  const observedAt = new Date().toISOString();
  const terminalAt = derived.terminal ? current?.lifecycle?.terminalAt ?? observedAt : current?.lifecycle?.terminalAt;
  const recentUntil = terminalAt ? new Date(Date.parse(terminalAt) + 900_000).toISOString() : undefined;
  const activity = projectExtensionRunActivity(value, {
    activityId: activityKey,
    toolCallId,
    source: extensionOrigin,
    title: turns.operations.toolLabel(toolName) ?? toolName,
    status: derived.status,
    authoritativeStatus: derived.reportedTerminal,
    startedAt,
    updatedAt,
    ...(derived.terminal && completedAt ? { completedAt } : {}),
    ...(!derived.terminal || durationMs === undefined ? {} : { durationMs }),
    ...(current ? { previous: current } : {}),
    sequence,
    observedAt,
    ...(terminalAt ? { terminalAt } : {}),
    ...(recentUntil ? { recentUntil } : {}),
  });
  if (admitExtensionRunActivity(current, activity) === current) return current;
  const terminalReceiptOwner = derived.terminal && persistReceipt ? turns.claimExtensionReceiptOwnership(activityKey) : undefined;
  if (derived.terminal && persistReceipt && !terminalReceiptOwner) return current;
  turns.extensionActivities.delete(toolCallId);
  turns.extensionActivities.set(toolCallId, activity);
  upsertExtensionActivity(turns, activity);
  trimExtensionActivities(turns);
  if (activity.status !== "running" && persistReceipt) {
    void appendExtensionActivityReceipt(turns, activity).catch((error) => turns.operations.emit("session.extensionError", safeJson(error)));
  }
  return activity;
}

export function onExtensionActivityExpiry(turns: OwnedTurnOwner, frame: ActivityExpiryFrame): void {
  if (turns.operations.disposed) return;
  let removed = false;
  for (const [toolCallId, activity] of turns.extensionActivities) {
    if (!frame.expiredActivityIds.includes(activity.activityId)) continue;
    turns.extensionActivities.delete(toolCallId);
    removed = true;
  }
  if (!removed) return;
  turns.liveActivityRevision += 1;
  turns.extensionActivityAsOf = frame.asOf;
  turns.operations.revision += 1;
  turns.operations.publishSnapshot();
}
