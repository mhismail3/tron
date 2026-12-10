import { createHash } from "node:crypto";
import { GatewayError } from "../errors.js";
import { utf8Page } from "../kernel/host/utf8-page.js";
import type { JsonValue } from "../protocol/types.js";
import type { AutomationService } from "./automation-service.js";
import type { ScheduleToolOperations, ScheduleToolRequest, ScheduleToolResult } from "./tron-schedule-extension.js";
import type { AutomationAction, AutomationRecord, AutomationTrigger } from "./types.js";

interface ScheduleMutationReceipts {
  execute(identity: string, method: string, commandId: string, operation: () => Promise<JsonValue>): Promise<JsonValue>;
}

function commandId(sessionId: string, toolCallId: string, action: string): string {
  return createHash("sha256").update("schedule\0").update(sessionId).update("\0").update(toolCallId).update("\0").update(action).digest("base64url");
}

function requireField<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new GatewayError("invalid_request", `${name} is required for this schedule action`);
  return value;
}

function expectedRevision(request: ScheduleToolRequest, current: AutomationRecord, required = true): number {
  const revision = current.revision;
  if (request.expectedRevision === undefined) {
    if (!required) return revision;
    throw new GatewayError("invalid_request", `expectedRevision is required; current revision is ${revision}`, false, { currentRevision: revision });
  }
  if (request.expectedRevision !== revision) {
    throw new GatewayError("conflict", `Automation changed; current revision is ${revision}`, true, { expectedRevision: request.expectedRevision, currentRevision: revision });
  }
  return revision;
}

const HOME_INTERVAL_GRID_MS = 10 * 60_000;

function automationTrigger(request: ScheduleToolRequest, now: number, home: boolean): AutomationTrigger {
  const kinds = [request.at !== undefined, request.everyMinutes !== undefined,
    request.timezone !== undefined || request.localTime !== undefined || request.weekdays !== undefined].filter(Boolean).length;
  if (kinds !== 1) throw new GatewayError("invalid_request", `${request.action} requires exactly one trigger form`);
  if (request.at !== undefined) return { kind: "once", at: request.at };
  if (request.everyMinutes !== undefined) {
    const anchor = home ? Math.ceil(now / HOME_INTERVAL_GRID_MS) * HOME_INTERVAL_GRID_MS : now;
    return { kind: "interval", everySeconds: request.everyMinutes * 60, anchorAt: new Date(anchor).toISOString() };
  }
  return {
    kind: "calendar",
    timezone: requireField(request.timezone, "timezone"),
    localTime: requireField(request.localTime, "localTime"),
    weekdays: requireField(request.weekdays, "weekdays"),
  };
}

function automationAction(request: ScheduleToolRequest): AutomationAction {
  if ((request.prompt === undefined) === (request.notificationMessage === undefined)) {
    throw new GatewayError("invalid_request", `${request.action} requires exactly one of prompt or notificationMessage`);
  }
  return request.prompt !== undefined
    ? { kind: "sessionPrompt", text: request.prompt }
    : { kind: "notification", message: request.notificationMessage! };
}

function result(message: string, details: unknown): ScheduleToolResult {
  return { message, details: details as JsonValue };
}

export class GatewayScheduleToolOperations implements ScheduleToolOperations {
  constructor(
    private readonly service: AutomationService,
    private readonly receipts: ScheduleMutationReceipts,
    private readonly now: () => number = Date.now,
  ) {}

  private homeSession(sessionId: string): boolean {
    try { return this.service.homeRoute().sessionId === sessionId; } catch { return false; }
  }

  private belongsToSession(automation: AutomationRecord, sessionId: string): boolean {
    return this.homeSession(sessionId)
      || (automation.target.kind === "existingSession" && automation.target.sessionId === sessionId)
      || (automation.provenance.kind === "assistant" && automation.provenance.sessionId === sessionId);
  }

  private ownerSessionId(automation: AutomationRecord): string | undefined {
    if (automation.provenance.kind === "assistant") return automation.provenance.sessionId;
    if (automation.target.kind === "existingSession") return automation.target.sessionId;
    if (automation.target.kind !== "home") return undefined;
    try {
      const route = this.service.homeRoute();
      return route.homeId === automation.target.homeId && route.routeGeneration === automation.target.routeGeneration ? route.sessionId : undefined;
    } catch { return undefined; }
  }

  async execute(sessionId: string, toolCallId: string, request: ScheduleToolRequest): Promise<ScheduleToolResult> {
    if (request.action === "list") {
      const all = this.service.list().items.flatMap((automation) => {
        const record = this.service.get(automation.id);
        if (!this.belongsToSession(record, sessionId)) return [];
        const ownerSessionId = this.ownerSessionId(record);
        return [ownerSessionId === undefined ? automation : { ...automation, ownerSessionId }];
      });
      const offset = request.offset ?? 0;
      const shown = all.slice(offset, offset + 50);
      const omittedCount = Math.max(0, all.length - offset - shown.length);
      const lines = shown.map((automation) => `${automation.name} (${automation.id}) — ${automation.activation}, revision ${automation.revision}, `
        + ("ownerSessionId" in automation ? `owned by session ${automation.ownerSessionId}` : "no owning session"));
      if (omittedCount > 0) lines.push(`${omittedCount} more; list again with offset ${offset + shown.length}.`);
      return result(lines.length > 0 ? lines.join("\n") : "No automations this session can manage.", { automations: shown, omittedCount });
    }
    if (request.action === "show") {
      const automation = this.service.get(requireField(request.automationId, "automationId"));
      if (!this.belongsToSession(automation, sessionId)) throw new GatewayError("not_found", "Automation does not belong to this session");
      if (request.runId !== undefined) {
        const run = this.service.runGet(automation.id, request.runId);
        const text = run.actionSnapshot.kind === "sessionPrompt" ? run.actionSnapshot.text : run.actionSnapshot.message;
        const page = { automationId: automation.id, runId: run.runId, ...utf8Page(text, "schedule show", request.offset, request.limit) };
        return result(JSON.stringify(page), page);
      }
      if (request.offset !== undefined || request.limit !== undefined) throw new GatewayError("invalid_request", "schedule show: runId is required for text pages");
      return result(`Automation “${automation.name}” is ${automation.activation}.`, automation);
    }

    const receiptResult = await this.receipts.execute(
      `assistant:${sessionId}`,
      `tool.schedule.${request.action}`,
      commandId(sessionId, toolCallId, request.action),
      async () => this.mutate(sessionId, toolCallId, request),
    );
    const object = receiptResult && typeof receiptResult === "object" && !Array.isArray(receiptResult)
      ? receiptResult as Record<string, JsonValue> : {};
    const message = typeof object.message === "string" ? object.message : "Automation updated.";
    return { message, details: object.details ?? null };
  }

  private home(target: AutomationRecord["target"]): boolean {
    if (target.kind === "home") return true;
    return target.kind === "existingSession" && this.homeSession(target.sessionId);
  }

  private async target(sessionId: string, target: ScheduleToolRequest["target"]): Promise<AutomationRecord["target"]> {
    if (target === "home") {
      const route = this.service.homeRoute();
      return { kind: "home", homeId: route.homeId, routeGeneration: route.routeGeneration };
    }
    return target === "newSessionInWorkspace"
      ? { kind: "workspace", cwd: await this.service.workspaceForSession(sessionId), sessionPolicy: "newPerRun" }
      : { kind: "existingSession", sessionId };
  }

  private async mutate(sessionId: string, toolCallId: string, request: ScheduleToolRequest): Promise<JsonValue> {
    if (request.action === "create") {
      const target = await this.target(sessionId, request.target);
      const created = await this.service.create({
        name: requireField(request.name, "name"),
        activation: request.activate === true ? "enabled" : "draft",
        target,
        trigger: automationTrigger(request, this.now(), this.home(target)),
        misfirePolicy: "latest",
        overlapPolicy: "skip",
        action: automationAction(request),
      }, { kind: "assistant", sessionId, sourceId: toolCallId, ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }) });
      return { message: `Created ${created.activation} automation “${created.name}”.`, details: created as unknown as JsonValue };
    }

    const id = requireField(request.automationId, "automationId");
    const current = this.service.get(id);
    if (!this.belongsToSession(current, sessionId)) throw new GatewayError("not_found", "Automation does not belong to this session");
    if (request.action === "update") {
      if (request.activate !== undefined || request.expiresAt !== undefined) throw new GatewayError("invalid_request", "Update preserves activation and expiry; use enable or pause to change activation");
      const hasTrigger = [request.at, request.everyMinutes, request.timezone, request.localTime, request.weekdays].some(value => value !== undefined);
      const hasAction = request.prompt !== undefined || request.notificationMessage !== undefined;
      const target = request.target === undefined ? current.target : await this.target(sessionId, request.target);
      const updated = await this.service.update(id, expectedRevision(request, current), {
        name: request.name ?? current.name, ...(current.description === undefined ? {} : { description: current.description }),
        target,
        trigger: hasTrigger ? automationTrigger(request, this.now(), this.home(target)) : current.trigger,
        action: hasAction ? automationAction(request) : current.action,
        misfirePolicy: current.misfirePolicy, overlapPolicy: current.overlapPolicy, executionDeadlineSeconds: current.executionDeadlineSeconds,
      });
      return { message: `Updated automation “${updated.name}”.`, details: updated as unknown as JsonValue };
    }
    if (request.action === "enable" || request.action === "pause" || request.action === "delete") {
      const revision = expectedRevision(request, current, request.action === "delete");
      if (request.action === "delete") {
        await this.service.delete(id, revision);
        return { message: `Deleted automation “${current.name}”.`, details: { automationId: id, deleted: true } };
      }
      const updated = request.action === "enable"
        ? await this.service.enable(id, revision)
        : await this.service.pause(id, revision);
      return { message: `${request.action === "enable" ? "Enabled" : "Paused"} automation “${updated.name}”.`, details: updated as unknown as JsonValue };
    }
    if (request.action === "runNow") {
      const run = await this.service.runNow(id, expectedRevision(request, current));
      return { message: `Queued automation “${current.name}” to run now.`, details: run as unknown as JsonValue };
    }
    if (request.action === "cancel") {
      const run = await this.service.cancel(id, requireField(request.runId, "runId"));
      return { message: `Cancellation settled for automation “${current.name}”.`, details: run as unknown as JsonValue };
    }
    const resolved = await this.service.resolve(
      id,
      requireField(request.runId, "runId"),
      expectedRevision(request, current),
      requireField(request.outcome, "outcome"),
      { kind: "assistant", sessionId, sourceId: toolCallId },
    );
    return { message: `Resolved the uncertain run as ${request.outcome}.`, details: resolved as unknown as JsonValue };
  }
}
