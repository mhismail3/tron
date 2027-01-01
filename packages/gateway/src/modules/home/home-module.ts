import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { lstat, stat } from "node:fs/promises";
import { readCanonicalSession } from "../../kernel/session/canonical-reader.js";
import { GatewayError } from "../../errors.js";
import type { ModelQueueOwner } from "../../providers/model-queue.js";
import { HOME_SESSION_PROFILE_NAME, homeSessionProfile, type HomeSessionProfileServices } from "./home-session-profile.js";
import type { GatewayHost, ModuleDescriptor, RunSettledPolicy, SessionContext } from "../../kernel/host/module-host.js";
import { createTronHomeExtension } from "./tron-home-extension.js";
import { homeEffectDurability } from "./home-effect-durability.js";
import { historyTool } from "../../history/history-tool.js";
import type { HistoryStore } from "../../history/history-store.js";
import type { WebResearchTransport } from "../../workspace/web-research.js";
import { HomeProfileItems, type HomeProfileChangeAccess } from "./home-profile.js";
import type { SettingsChangePath } from "../../kernel/settings/settings-change.js";
import type { SettingsModel } from "../../kernel/settings/settings-model.js";
import { HomeOwner } from "./home-owner.js";
import { homeAppendGuardHook, type HomeAppendGuardServices } from "./home-append-guard.js";
import type { HomeDiagnostic } from "./home-diagnostic.js";
import { HomeRequestPolicyError } from "./home-request-policy.js";
import type { RequestPolicyHook } from "../../kernel/host/request-policy.js";
import type { InputAdmissionPolicy } from "../../kernel/host/input-admission.js";
import type { SessionLineagePolicy } from "../../kernel/host/session-lineage.js";
import type { KernelLifecycleObserver, TaskLedgerPolicy } from "../../kernel/host/kernel-lifecycle.js";
import { assertChapterWritable, HomeChapterIdentityReplacementError } from "./home-chapter-state.js";
import { coldHomeChapterMetrics, homeOpenRefusal } from "./home-session-recovery.js";
import { homeInputAdmission } from "./home-input-admission.js";
import { dispatchWithWorkerChoice, homeTaskPolicy, homeTaskModelQueues, type HomeTaskHandle, type HomeTaskPolicyInputs, type HomeWorkerChoicePort } from "./home-task-worker-choice.js";
import type { TrustService } from "../../kernel/resources/trust-service.js";
import type { TaskDispatchRequest } from "../../kernel/tasks/task-operations.js";
import type { HomeOwnerOptions, HomeTaskDiagnostic } from "./home-owner.js";
import type { HomeRequestRecord } from "./home-request-policy.js";
import type { NotificationService } from "../../notifications/notification-service.js";
import type { SessionOperations } from "../../kernel/session/runtime-registry.js";
import type { ModelRuntime } from "../../kernel/pi/coding-agent.js";
import type { TronWorkspace } from "../../workspace/tron-workspace.js";
import { workspaceModule } from "../../workspace/workspace-module.js";
import type { ProfileStore } from "./profile-store.js";
import type { ConfirmChange } from "../../kernel/settings/tool-contract.js";

interface HomeModuleServices {
  runSettled: RunSettledPolicy;
  lineage: SessionLineagePolicy;
  lifecycle: KernelLifecycleObserver;
  taskLedger: TaskLedgerPolicy;
  requestPolicy: RequestPolicyHook;
  inputAdmission: InputAdmissionPolicy;
  profile: HomeSessionProfileServices;
  appendGuard: HomeAppendGuardServices;
  delegate(sessionId: string, request: TaskDispatchRequest & { parent: string }, signal?: AbortSignal, confirm?: ConfirmChange): Promise<HomeTaskHandle>;
  task(sessionId: string, request: unknown, confirm?: ConfirmChange, signal?: AbortSignal): Promise<unknown>;
  profileChanges(session: SessionContext): HomeProfileChangeAccess | undefined;
  knowledge: ProfileStore | undefined;
  history(): HistoryStore | undefined;
}

export interface HomeComposition {
  providers: NonNullable<HomeOwnerOptions["providers"]>;
  triggerSources?: HomeOwnerOptions["triggerSources"];
  decisionWait?: HomeOwnerOptions["decisionWait"];
  decisionWaitChanged?: HomeOwnerOptions["decisionWaitChanged"];
  delivery?: HomeOwnerOptions["delivery"];
  runtime: HomeSessionProfileServices["runtime"];
  settings(): Readonly<{ model: SettingsModel; changes: SettingsChangePath }> | undefined;
  knowledge(): ProfileStore | undefined;
  modelRuntime?: ModelRuntime | undefined;
  tronHome: string;
  agentDir: string;
  trust: TrustService;
  notifications?: NotificationService | undefined;
  machineId?: string | undefined;
  homeDiagnostic?: HomeDiagnostic | undefined;
  homeRequestDiagnostic?: ((record: HomeRequestRecord) => void) | undefined;
  homeTaskDiagnostic?: ((record: HomeTaskDiagnostic) => void) | undefined;
  modelQueue?: ModelQueueOwner | undefined;
  homeWebTransport?: WebResearchTransport | undefined;
  hostMemory?: HomeTaskPolicyInputs["hostMemory"];
  validateChildMarker?: (sessionId: string, marker: unknown) => Promise<void>;
  unreadChildren?: HomeOwnerOptions["unreadChildren"];
  openDecisions?: HomeOwnerOptions["openDecisions"];
}

function homeOwnerFactory(workspace: TronWorkspace, inputs: () => HomeComposition, native: () => SessionOperations, history: () => HistoryStore | undefined): () => HomeOwner {
  let owner: HomeOwner | undefined;
  return () => {
    if (owner) return owner;
    const composition = inputs();
    const sessions = native();
    const taskInputs: HomeTaskPolicyInputs = {
      modelRuntime: () => composition.modelRuntime,
      modelQueue: () => composition.modelQueue,
      modelQueueOf: (role, scope) => sessions.modelQueueOf(role, scope),
      hostMemory: composition.hostMemory,
    };
    owner = new HomeOwner({
      tronHome: composition.tronHome, agentDir: composition.agentDir, trust: composition.trust, history,
      modelQueue: composition.modelQueue,
      ...(composition.triggerSources ? { triggerSources: composition.triggerSources } : {}),
      ...(composition.decisionWait ? { decisionWait: composition.decisionWait } : {}),
      ...(composition.decisionWaitChanged ? { decisionWaitChanged: composition.decisionWaitChanged } : {}),
      ...(composition.delivery ? { delivery: composition.delivery } : {}),
      ...(composition.unreadChildren ? { unreadChildren: composition.unreadChildren } : {}),
      ...(composition.openDecisions ? { openDecisions: composition.openDecisions } : {}),
      sessions: {
        wakeHome: sessionId => {
          const captured = sessions.liveRuntime(sessionId);
          const inputCancellation = owner!.requestPolicyFor(sessionId)?.inputCancellation;
          const cancellationEpoch = inputCancellation ? inputCancellation.epoch : 0;
          return async () => {
            if (!inputCancellation) throw new GatewayError("cancelled", "Home wake request lifetime is unavailable");
            const slot = await sessions.acquire(sessionId);
            if ((captured && captured !== slot) || slot.runAbort.inputCancellation !== inputCancellation) {
              throw new GatewayError("cancelled", "Home wake runtime changed before admission");
            }
            return slot.admitHomeWake(inputCancellation, cancellationEpoch);
          };
        },
        createHomeSession: async (cwd) => (await sessions.create(cwd, HOME_SESSION_PROFILE_NAME)).id,
        retireHomeRuntimes: async () => {
          const homes = sessions.runtimeEntries().filter(([sessionId]) => owner!.chapterStateFor(sessionId).homeId);
          for (const [sessionId, slot] of homes) {
            await slot.retireAfterSettled();
            const retired = await sessions.retireIdleRuntime({
              sessionId,
              slot,
              reason: "publication-uncertain",
              eligible: () => owner!.publicationUncertain
                && sessions.liveRuntime(sessionId) === slot
                && !slot.isBusy,
            });
            if (!retired && sessions.liveRuntime(sessionId) === slot && !slot.isDisposed) {
              throw new GatewayError("conflict", "A stale Home runtime could not be retired after ledger publication uncertainty", true);
            }
          }
        },
        chapterMetrics: async (sessionId) => {
          const slot = sessions.liveRuntime(sessionId);
          if (!slot) return coldHomeChapterMetrics(sessions.sessionFile(sessionId));
          const path = slot.sessionFile;
          const bytes = path ? await stat(path).then(info => info.size).catch(error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
            throw error;
          }) : 0;
          return { bytes, entries: slot.canonicalEntryCount, quiescent: !slot.isBusy };
        },
        hasConversation: async (sessionId, expectedPath) => {
          const slot = sessions.liveRuntime(sessionId);
          if (!slot || slot.sessionFile !== expectedPath || slot.isDisposed) return false;
          let fileInfo;
          try { fileInfo = await lstat(expectedPath); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
          }
          if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) return false;
          const cut = await readCanonicalSession({
            path: expectedPath, sessionId,
          });
          const hasConversation = cut.branch.some(entry => {
            if (entry.type !== "message") return false;
            const message = entry.raw.message as { role?: unknown } | undefined;
            return message?.role === "user" || message?.role === "assistant";
          });
          return cut.tornBytes === 0 && hasConversation;
        },
        homeModel: async () => (await composition.settings()?.model?.resolve({ kind: "home" }, undefined, ["model.ref[role=chat]"], { storeState: false }))
          ?.keys[0]?.value as { provider: string; id: string } | undefined,
        chooseHomeModel: async (sessionId, model) => {
          const changes = composition.settings()?.changes;
          if (!changes) return void await sessions.liveRuntime(sessionId)?.setModel(model.provider, model.id);
          const slot = sessions.liveRuntime(sessionId);
          await changes.change({ kind: "home" }, [{ key: "model.ref[role=chat]", layer: "session", op: "set", value: model }],
            { actor: { kind: "ui", id: "home-designation" }, commandId: randomUUID(), ...(slot?.usesHomeSettings ? { homeChapter: slot.homeSettingsChapter() } : {}) });
        },
      }, runtimes: sessions,
      ...(composition.homeDiagnostic ? { diagnostic: composition.homeDiagnostic } : {}),
      workspace, providers: composition.providers, taskPolicy: homeTaskPolicy(taskInputs, composition.trust),
      ...(composition.homeRequestDiagnostic ? { requestDiagnostic: composition.homeRequestDiagnostic } : {}),
      ...(composition.notifications ? { notifications: composition.notifications } : {}),
      ...(composition.machineId ? { machineId: composition.machineId } : {}),
      ...(composition.homeTaskDiagnostic ? { taskDiagnostic: composition.homeTaskDiagnostic } : {}),
      knowledge: composition.knowledge,
    });
    return owner;
  };
}

function homeModuleServices(owner: HomeOwner, platform: HomeComposition, sessions: SessionOperations): Omit<HomeModuleServices, "history"> {
  const activation = (sessionId: string) => {
    const evidence = owner.requestPolicyFor(sessionId)?.contextEvidence();
    return evidence?.activationOpen ? evidence.kind : undefined;
  };
  const workerChoice: HomeWorkerChoicePort = { settings: () => platform.settings()?.model,
    homeRuntime: async sessionId => (await sessions.acquire(sessionId)).snapshot(),
    runtime: platform.modelRuntime,
    modelQueues: () => homeTaskModelQueues((role, scope) => sessions.modelQueueOf(role, scope)),
    availability: (role, signal, queue, admitUnguarded) => platform.modelQueue?.availability(role, signal, queue, admitUnguarded),
    maintainerTurn: sessionId => activation(sessionId) === "user",
  };
  return {
    knowledge: platform.knowledge(),
    delegate: (sessionId, { parent, ...request }, signal, confirm) => owner.handoff(sessionId, parent, signal,
      () => dispatchWithWorkerChoice(owner, workerChoice, sessionId, request, signal, confirm)),
    inputAdmission: homeInputAdmission(owner, platform.homeTaskDiagnostic),
    lifecycle: {
      initialize: () => owner.initialize(),
      started: () => { void owner.chapterList().catch(() => undefined); },
      closing: () => {},
      dispose: () => owner.dispose(),
    },
    taskLedger: {
      validateMarker: (sessionId, marker) => (marker as { parentSessionId?: unknown } | null)?.parentSessionId !== undefined && platform.validateChildMarker
        ? platform.validateChildMarker(sessionId, marker) : owner.validateTaskMarker(sessionId, marker),
      contract: sha => owner.rules.read("home/task.md", sha),
      assertWorkersKnown: () => owner.assertTaskWorkersKnown(),
      settingsTarget: (sessionId, taskId, purpose) => owner.taskSettingsTarget(sessionId, taskId, purpose),
    },
    lineage: {
      state: sessionId => {
        const { homeId, ...state } = owner.chapterStateFor(sessionId);
        return homeId === undefined ? state : { ...state, lineageId: homeId };
      },
      openRefusal: (sessionId, path) => homeOpenRefusal(sessionId, path, owner.chapterStateFor(sessionId)),
      assertWritable: sessionId => assertChapterWritable(owner.chapterStateFor(sessionId)),
      identityRefusal: sessionId => new HomeChapterIdentityReplacementError(sessionId),
      publicationUncertain: () => owner.publicationUncertain,
    },
    profile: {
      globalRulesPath: join(platform.agentDir, "AGENTS.md"),
      decision: (sessionId, cwd) => owner.profileFor(sessionId, cwd), runtime: platform.runtime,
    },
    appendGuard: {
      state: sessionId => owner.chapterStateFor(sessionId),
      admission: (sessionId, metrics) => owner.assertChapterAdmission(sessionId, metrics),
      committed: sessionId => owner.noteEntriesCommitted(sessionId),
      diagnostic: record => platform.homeDiagnostic?.(record),
    },
    requestPolicy: {
      forSession: sessionId => owner.requestPolicyFor(sessionId),
      isRefusal: (error): error is Error => error instanceof HomeRequestPolicyError,
    },
    runSettled: {
      quiescent: sessionId => owner.chapterQuiescent(sessionId),
      idle: (sessionId, by) => owner.noteHomeIdle(sessionId, by),
    },
    task: (sessionId, request, confirm, signal) => owner.taskTool(sessionId, request, confirm, signal),
    profileChanges: session => homeProfileChanges(session, platform.settings()?.changes, platform.knowledge,
      () => activation(session.sessionId()) === "user"),
  };
}

function homeProfileChanges(session: SessionContext, changes: SettingsChangePath | undefined, knowledge: () => ProfileStore | undefined, maintainerTurn: () => boolean): HomeProfileChangeAccess | undefined {
  if (!changes || !session.profile().profileChanges) return undefined;
  const requireMaintainerTurn = () => {
    if (!maintainerTurn()) throw new GatewayError("invalid_request", "This profile decision requires the current maintainer turn, not a background wake or old message");
  };
  return {
    deferSorting: (commandId, version) => {
      requireMaintainerTurn();
      const owner = knowledge();
      if (!owner) throw new GatewayError("unsupported", "Profile is unavailable");
      return owner.deferProfileSorting(commandId, version);
    },
    change: (ops, input) => {
      if (ops.some(op => op.action === "learn" && op.sensitive)) requireMaintainerTurn();
      return new HomeProfileItems(knowledge).change(changes, ops, {
        actor: { kind: "home", id: session.sessionId(), sessionId: session.sessionId(), toolCallId: input.toolCallId },
        author: input.author, commandId: input.commandId, ...(input.reason ? { reason: input.reason } : {}),
        ...(input.confirm ? { confirm: input.confirm } : {}),
      });
    },
  };
}

interface HomeModuleOwners {
  sessions: SessionOperations;
  composition: HomeComposition;
  history: HomeModuleServices["history"];
}

export function createHomeModules(owners: () => HomeModuleOwners): { home: ModuleDescriptor; research: ModuleDescriptor; owner: () => HomeOwner } {
  let owner: (() => HomeOwner) | undefined;
  const homeOwner = () => {
    if (!owner) throw new Error("Tron Home has not started");
    return owner();
  };
  const services = (): HomeModuleServices => {
    const current = owners();
    return { ...homeModuleServices(homeOwner(), current.composition, current.sessions), history: current.history };
  };
  return { owner: homeOwner, research: createHomeResearchModule(services), home: createHomeModule(services, host => {
    owner = homeOwnerFactory(host.contract(workspaceModule), () => owners().composition, () => owners().sessions, () => owners().history());
  }) };
}

function createHomeModule(services: () => HomeModuleServices, started: (host: GatewayHost) => void): ModuleDescriptor {
  return {
    name: "tron-home",
    purpose: "Adds Home's operating context, registers Home's tools and keeps Home out of prompt-cache warming.",
    tools: ["delegate", "task", "profile"], commands: [], dependsOn: [workspaceModule],
    start: host => { started(host); return { profiles: [homeSessionProfile(() => services().profile)], hooks: {
      profileDecision: (sessionId, cwd) => { const name = services().profile.decision(sessionId, cwd); return name === "unnamed" ? "unrecorded" : name; },
      runSettled: () => services().runSettled, sessionLineage: () => services().lineage, kernelLifecycle: () => services().lifecycle, taskLedger: () => services().taskLedger, requestPolicy: () => services().requestPolicy,
      inputAdmission: () => services().inputAdmission, appendGuard: homeAppendGuardHook(() => services().appendGuard) }, extension: session => {
      const owners = services();
      const durability = homeEffectDurability(reason => owners.appendGuard.diagnostic({ outcome: "tool-call-refused", reason }));
      const home = createTronHomeExtension(
        (request, signal, confirm) => owners.delegate(session.sessionId(), request, signal, confirm),
        (request, confirm, signal) => owners.task(session.sessionId(), request, confirm, signal),
        () => owners.knowledge, () => owners.profileChanges(session), session.requestChange);
      return async pi => { durability(pi); await home(pi); };
    } }; },
  };
}

function createHomeResearchModule(services: () => HomeModuleServices): ModuleDescriptor {
  return {
    name: "tron-home-research",
    purpose: "Adds Home's read-only history search over recorded sessions.",
    tools: ["history"], commands: [],
    start: () => ({ extension: () => {
      const owners = services();
      return pi => { pi.registerTool(historyTool(owners.history)); };
    } }),
  };
}
