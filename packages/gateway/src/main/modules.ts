import { ProjectLifecycle } from "../modules/projects/project-lifecycle.js";
import { projectsModule } from "../modules/projects/module.js";
import { projectRuntimePort } from "../modules/projects/runtime-admission.js";
import { createWebResearchModule } from "../workspace/web-research-module.js";
import { ORDINARY_MODULE_NAMES } from "../extensions/tron-modules.js";
import { ModuleHost, type GatewayHost } from "../kernel/host/module-host.js";
import { settlementModule } from "../kernel/host/settlement-module.js";
import { interruptedCallsModule } from "../kernel/host/interrupted-calls-module.js";
import { createContextWindowModule } from "../providers/context-window-policy.js";
import type { RecentModelSignals } from "../providers/recent-models.js";
import type { OpenAIModelEligibility } from "../providers/openai-model-eligibility.js";
import { compactionPolicyModule } from "../kernel/run/compaction-policy.js";
import { initTheme } from "../kernel/pi/adapters.js";
import { settingsModule } from "../admin/settings-module.js";
import { askUserModule } from "../extensions/ask-user-module.js";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { createComputerModule } from "../display/computer-module.js";
import { handoffCall, type ComputerHandoff } from "../display/computer-handoff.js";
import { ConsoleGate } from "../machine/console-probe.js";
import { LockedUse } from "../machine/locked-use.js";
import { createArtifactsModule } from "../modules/artifacts/module.js";
import { workspaceModule } from "../workspace/workspace-module.js";
import { createCoreModule } from "../workspace/core-module.js";
import { createDisplayModule, createNativeCaptureModule, type DisplayOwner } from "../display/display-modules.js";
import { createScheduleModule } from "../automations/schedule-module.js";
import { createNotifyModule } from "../notifications/notify-module.js";
import { createHomeModules, type HomeComposition } from "../modules/home/home-module.js";
import type { RuntimeRegistry } from "../kernel/session/runtime-registry.js";
import type { ConnectionOwner } from "../integrations/connection-owner.js";
import type { ScheduleToolOperations } from "../automations/tron-schedule-extension.js";
import type { HistoryStore } from "../history/history-store.js";
import { createIphoneModule, type IphoneOwners } from "../modules/iphone/module.js";
import { sessionImportModule } from "../modules/session-import/session-import-module.js";
import { createDecisionsModule } from "../modules/decisions/module.js";
import type { DecisionDelivery } from "../modules/decisions/decision-delivery.js";
import { GatewayError } from "../errors.js";
import { inboundSummary } from "../protocol/inbound-envelope.js";
import { ChildTasks } from "../kernel/tasks/child-tasks.js";
import { childTaskModule } from "../kernel/tasks/child-tool.js";
import { splitModelRef } from "../kernel/settings/tool-contract.js";
import { admitQueueModel } from "../providers/model-queue.js";
import { sampleHostMemory } from "../foundation/host-memory.js";

export interface ModuleOwners extends RecentModelSignals {
  registry: RuntimeRegistry;
  home: HomeComposition;
  display: DisplayOwner;
  openAIModelEligibility: OpenAIModelEligibility;
  connections?: ConnectionOwner | undefined;
  scheduleToolOperations?: ScheduleToolOperations | undefined;
  automationName?: ((automationId: string) => string | undefined) | undefined;
  history?: HistoryStore | undefined;
  maxUploadBytes: number;
  sourceRoot?: (() => Promise<string | undefined>) | undefined;
  iphone?: IphoneOwners | undefined;
  hasReadyClient?: (client: string) => boolean;
  decisionsChanged?: ((change: { revision: number; openCount: number; ids: string[] }) => void) | undefined;
}

export function gatewayModules(owners: () => ModuleOwners, projectOptions?: ConstructorParameters<typeof ProjectLifecycle>[2],
  validateChildMarker?: (sessionId: string, marker: unknown) => Promise<void>, childTasks?: () => ChildTasks) {
  const registry = () => owners().registry;
  let decisions: DecisionDelivery | undefined;
  let liveHandoff: ComputerHandoff | undefined;
  const currentReply = (sessionId: string) => registry().liveRuntime(sessionId)?.sessionManager.getBranch()
    .findLast(item => item.type === "message" && item.message.role === "assistant");
  const home = createHomeModules(() => {
    const composition = owners().home;
    return { composition: { ...composition, ...(validateChildMarker ? { validateChildMarker } : {}),
      ...(childTasks ? { unreadChildren: (sessionId: string) => childTasks().unread(sessionId) } : {}), triggerSources: () => [...composition.triggerSources?.() ?? [], ...decisions ? [decisions] : []],
      decisionWait: (decisionId, sessionId) => decisions?.waitState(decisionId, sessionId) ?? "foreign",
      decisionWaitChanged: decisionId => decisions?.announce(decisionId), openDecisions: () => decisions?.openCounts() }, sessions: registry(), history: () => owners().history };
  });
  const projects = projectsModule(new ProjectLifecycle(() => owners().home.trust, projectRuntimePort(registry, () => home.owner().activeTaskTargets()), projectOptions));
  const gate = new ConsoleGate(async (sessionId, cause) => {
    const { notifications, machineId } = owners().home;
    await notifications?.enqueue({ sessionId, sourceId: `${cause}-${randomUUID()}`, kind: "explicit", title: cause === "mac_locked" ? "Mac locked" : "Mac display asleep",
      message: `Tron paused desktop work because the Mac ${cause === "mac_locked" ? "is locked. Unlock it" : "display is asleep. Wake it"} to continue; browser work is unaffected.`,
      ...(machineId ? { route: { sessionId, machineId } } : {}) });
  }, new LockedUse());
  const providers = createContextWindowModule(() => owners().openAIModelEligibility, owners, () => owners().home.modelQueue);
  return { home: home.owner, projects, providers, runtimeOrder: ORDINARY_MODULE_NAMES, modules: [
    workspaceModule,
    settlementModule,
    interruptedCallsModule,
    providers,
    compactionPolicyModule,
    createCoreModule(() => ({ connections: owners().connections })),
    createWebResearchModule(() => owners().home.homeWebTransport),
    settingsModule,
    sessionImportModule(() => ({ registry: registry(), maxBytes: owners().maxUploadBytes })),
    projects,
    askUserModule,
    createDisplayModule(() => owners().display),
    createArtifactsModule(async () => owners().sourceRoot?.()),
    createNativeCaptureModule(() => owners().display, gate),
    createComputerModule(gate, (sessionId, cancellation) => {
      const work = registry().administrativeWorkRegistry;
      if (work.isCancellationRequested) throw new Error("Gateway is stopping; nothing was sent.");
      return work.begin({ kind: "foreground-agent-operation", method: "computer", hostEpoch: work.runtimeEpoch, sessionId, cancellation });
    }, () => owners().display.liveViews, handoff => { liveHandoff = handoff; }, (sessionId, toolCallId, target, revoke) => {
      const entry = currentReply(sessionId);
      if (!decisions || entry?.type !== "message" || handoffCall(entry.message, undefined, toolCallId) !== toolCallId) {
        throw new Error("The hand-off has no live request. Nothing was offered.");
      }
      return decisions.invite(sessionId, toolCallId, entry.id, handoffCall(entry.message) === toolCallId, target, revoke);
    }),
    createScheduleModule(() => owners().scheduleToolOperations),
    createNotifyModule(() => ({ notifications: owners().home.notifications, machineId: owners().home.machineId,
      automationName: automationId => owners().automationName?.(automationId) })),
    createIphoneModule(() => owners().iphone, () => gate.observable(), () => gate.privateSeen()),
    createDecisionsModule(() => ({
      changed: owners().decisionsChanged,
      window: (sessionId, target) => owners().display.window(sessionId, target),
      handoffEntry: (sessionId, toolCallId) => {
        const entry = currentReply(sessionId);
        if (entry?.type !== "message") return undefined;
        const call = handoffCall(entry.message, toolCallId);
        return call && call === handoffCall(entry.message) ? { entryId: entry.id, toolCallId: call } : undefined;
      },
      handoff: (sessionId, entryId, message, preferred) => {
        const toolCallId = handoffCall(message, undefined, preferred);
        return toolCallId ? { toolCallId, offer: currentReply(sessionId)?.id === entryId ? liveHandoff?.offered(sessionId, toolCallId) : undefined } : undefined;
      },
      openWindow: (sessionId, source, client, viewer, current) => {
        const { display, hasReadyClient } = owners();
        const valid = () => {
          if (!hasReadyClient?.(client) || !current()) return false;
          const entry = display.window(sessionId, source.entryId);
          return entry?.viewId === source.viewId && entry.generation === source.generation;
        };
        if (!display.liveViews || !valid()) throw new GatewayError("not_found", "This decision window is unavailable");
        return display.liveViews.open(sessionId, source.viewId, source.generation, viewer, valid);
      },
      delivery: {
        entries: async sessionId => {
          const path = await registry().sessionFile(sessionId);
          if (!path) return undefined;
          return await lstat(path).then(() => registry().readTaskEvidence(sessionId), () => []);
        },
        homeSession: () => { const route = home.owner().triggerRoute(); return route?.enabled ? route.sessionId : undefined; },
        isHome: sessionId => home.owner().isHomeChapter(sessionId),
        workerTask: sessionId => home.owner().workerTask(sessionId),
        taskTitle: taskId => home.owner().taskTitle(taskId),
        deliverToTask: (...args) => home.owner().deliverToTask(...args),
        prompt: async (sessionId, decisionId, text, inbound) => {
          const gone = (error: unknown) => { if (error instanceof GatewayError && !error.retryable && (error.code === "not_found" || error.code === "conflict")) return undefined; throw error; };
          const slot = await registry().acquire(sessionId).catch(gone);
          if (!slot) return "gone";
          if (slot.isBusy) return "busy";
          const lease = await registry().acquireOwnedSessionLease(sessionId).catch(gone);
          if (!lease) return "gone";
          let released = false;
          const release = () => { if (!released) { released = true; lease.release(); } };
          try {
            await lease.slot.prompt(text, [], undefined, undefined, undefined, { operationId: `decision:${decisionId}:${randomUUID()}`,
              origin: { kind: "gateway", ownerId: decisionId, title: inboundSummary(inbound), confidence: "boundary" }, inbound, onTerminal: release });
            return "sent";
          } catch { release(); return "busy"; }
        },
        wakeHome: () => home.owner().notifyTrigger(),
      },
      push: {
        quietHours: async () => String((await registry().resolveGlobalSettings(["decisions.push.quietHours"]))["decisions.push.quietHours"] ?? ""),
        push: async (sourceId, title, message, decisions) => {
          const { notifications, machineId } = owners().home;
          const route = home.owner().triggerRoute();
          const sessionId = route?.enabled ? route.sessionId : undefined;
          if (!notifications || !sessionId) throw new Error("Home has no enabled push route");
          await notifications.enqueue({ sessionId, sourceId, kind: "ask", title, message, decisions, interruptionLevel: "time-sensitive",
            ...(machineId ? { route: { sessionId, machineId } } : {}) });
        },
      },
      entries: sessionId => registry().readTaskEvidence(sessionId),
      waiters: () => home.owner().decisionWaiters(),
      task: async taskId => {
        const task = await home.owner().taskResult(taskId);
        return { sessionId: task.sessionId, checkins: task.checkins ?? [] };
      },
    }), delivery => { decisions = delivery; }),
    ...(childTasks ? [childTaskModule(childTasks)] : []),
    home.home,
    home.research,
  ] };
}

export async function startGatewayModules(platform: Omit<GatewayHost, "contract">, owners: () => ModuleOwners, projectOptions?: ConstructorParameters<typeof ProjectLifecycle>[2]) {
  initTheme();
  let children: ChildTasks | undefined;
  const childTasks = () => children ??= new ChildTasks({ tronHome: owners().home.tronHome, workspace: modules.contract(workspaceModule),
    sessions: owners().registry, trust: owners().home.trust, hostMemory: owners().home.hostMemory ?? sampleHostMemory,
    review: async (sessionId, queue, request, signal) => {
      const models = owners().home.modelQueue;
      if (!models) throw new GatewayError("unsupported", "Review requires the subagent queue");
      return models.complete("subagent", request, { kind: "background", caller: { sessionId } }, signal, queue);
    },
    subagentModel: async queue => {
      const first = (await owners().home.modelQueue?.availability("subagent", undefined, queue))?.models.find(entry => entry.available);
      return first ? splitModelRef(first.model) : undefined;
    },
    admitModel: (model, signal) => admitQueueModel(owners().home.modelQueue, "subagent", model, signal) });
  const composition = gatewayModules(owners, projectOptions, (sessionId, marker) => childTasks().validateMarker(sessionId, marker), childTasks);
  const modules = await ModuleHost.start(composition.modules, platform, composition.runtimeOrder);
  return { modules, home: composition.home, projects: modules.contract(composition.projects), recentModels: modules.contract(composition.providers), childTasks };
}
