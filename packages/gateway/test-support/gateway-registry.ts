import { DEFAULT_MAX_UPLOAD_BYTES } from "../src/config.js";
import { TEST_SETTINGS_SCHEMA } from "./settings-schema.js";
import { DisplayArtifactStore } from "../src/display/display-artifact-store.js";
import { DisplayOwner } from "../src/display/display-modules.js";
import type { BrowserLiveViewRegistry } from "../src/display/browser-live-view.js";
import { ModelQueueOwner, type ModelQueueOptions } from "../src/providers/model-queue.js";
import { ProviderUsageOwner } from "../src/providers/provider-usage.js";
import type { RecentModelStore } from "../src/providers/recent-models.js";
import { RuntimeRegistry } from "../src/kernel/session/runtime-registry.js";
import type { ModelRuntime } from "../src/kernel/pi/coding-agent.js";
import { createProviderModelRuntime } from "../src/providers/provider-runtime.js";
import { OpenAIModelEligibility, sessionRuntimeView } from "../src/providers/openai-model-eligibility.js";
import { applyHomeCacheRetention } from "../src/modules/home/home-request-policy.js";
import type { ChildTasks } from "../src/kernel/tasks/child-tasks.js";
import { startGatewayModules, type ModuleOwners } from "../src/main/modules.js";
import { workspaceModule } from "../src/workspace/workspace-module.js";
import type { TronWorkspace } from "../src/workspace/tron-workspace.js";
import type { HistoryStore } from "../src/history/history-store.js";
import { migrateContextSeed } from "../src/admin/context-seed-migration.js";
import { approvalsOnDisk, pinApprovals, pinnedApprovals } from "../src/kernel/resources/approvals-pin.js";
import { readWorkerProviders } from "../src/modules/home/home-providers.js";
import type { HomeComposition } from "../src/modules/home/home-module.js";
import type { HomeOwner } from "../src/modules/home/home-owner.js";

type RegistryOptions = Omit<ConstructorParameters<typeof RuntimeRegistry>[0], "modules" | "createModelRuntime" | "settingsSchema" | "homeTaskDiagnostic">;
type HomeTestOptions = Omit<HomeComposition, "providers" | "tronHome" | "agentDir" | "trust" | "machineId" | "homeTaskDiagnostic" | "modelQueue" | "runtime" | "settings" | "knowledge" | "modelRuntime"> & {
  homeTaskDiagnostic?: NonNullable<HomeComposition["homeTaskDiagnostic"]>;
  machineId?: string;
  gatewayModelRuntime?: ModelRuntime;
};

const projects = new WeakMap<object, import("../src/modules/projects/project-lifecycle.js").ProjectLifecycle>();
export function projectsOwnerOf(registry: object) { return projects.get(registry); }

const homes = new WeakMap<RuntimeRegistry, () => HomeOwner>();
const recents = new WeakMap<RuntimeRegistry, RecentModelStore>();
const queues = new WeakMap<RuntimeRegistry, ModelQueueOwner>();
const displays = new WeakMap<RuntimeRegistry, DisplayOwner>();
const workspaces = new WeakMap<RuntimeRegistry, TronWorkspace>();
const children = new WeakMap<RuntimeRegistry, () => ChildTasks>();

export function childTasksOf(registry: RuntimeRegistry): ChildTasks {
  const owner = children.get(registry);
  if (!owner) throw new Error("This registry was not built by createTestRegistry");
  return owner();
}

export function workspaceOf(registry: RuntimeRegistry): TronWorkspace {
  const workspace = workspaces.get(registry);
  if (!workspace) throw new Error("This registry was not built by createTestRegistry");
  return workspace;
}

export function displayOwnerOf(registry: RuntimeRegistry): DisplayOwner {
  const owner = displays.get(registry);
  if (!owner) throw new Error("This registry was not built by createTestRegistry");
  return owner;
}

export function displayStoreOf(registry: RuntimeRegistry): DisplayArtifactStore {
  const owner = displays.get(registry);
  if (!owner) throw new Error("This registry was not built by createTestRegistry");
  return owner.artifacts;
}

export function queueOwnerOf(registry: RuntimeRegistry): ModelQueueOwner | undefined {
  return queues.get(registry);
}

export function recentModelsOf(registry: RuntimeRegistry): RecentModelStore {
  const owner = recents.get(registry);
  if (!owner) throw new Error("This registry was not built by createTestRegistry");
  return owner;
}

export function homeOwnerOf(registry: RuntimeRegistry): HomeOwner {
  const home = homes.get(registry);
  if (!home) throw new Error("This registry was not built by createTestRegistry");
  return home();
}

export async function createTestRegistry(options: RegistryOptions & HomeTestOptions & { projectOptions?: ConstructorParameters<typeof import("../src/modules/projects/project-lifecycle.js").ProjectLifecycle>[2] } & Omit<ModuleOwners, "registry" | "history" | "home" | "openAIModelEligibility" | "display" | "maxUploadBytes"> & { maxUploadBytes?: number; browserLiveViews?: BrowserLiveViewRegistry; providerUsage?: ModelQueueOptions["usage"]; modelQueueDiagnostic?: ModelQueueOptions["log"]; dailySpendCents?: ModelQueueOptions["dailySpendCents"]; modelRuntimeFactory?: () => Promise<ModelRuntime>; openAIModelEligibility?: OpenAIModelEligibility; knowledge?: HomeComposition["knowledge"]; history?: () => HistoryStore | undefined; settings?: HomeComposition["settings"] }): Promise<RuntimeRegistry> {
  const { projectOptions, maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES, notifications, knowledge = () => undefined, settings = () => undefined, browserLiveViews, providerUsage, modelQueueDiagnostic, dailySpendCents, connections, scheduleToolOperations, history, recentModelsChanged, modelRuntimeFactory, openAIModelEligibility = new OpenAIModelEligibility(), homeDiagnostic, homeRequestDiagnostic, homeWebTransport, triggerSources, delivery, decisionsChanged, hasReadyClient, machineId, gatewayModelRuntime, ...registryOptions } = options;
  const usage = providerUsage ?? new ProviderUsageOwner();
  const modelQueue = gatewayModelRuntime ? new ModelQueueOwner({
    tronHome: options.tronHome,
    runtime: gatewayModelRuntime,
    usage,
    queue: (role, scope) => registry.modelQueueOf(role, scope),
    ...(modelQueueDiagnostic ? { log: modelQueueDiagnostic } : {}),
    ...(dailySpendCents ? { dailySpendCents } : {}),
  }) : undefined;
  await modelQueue?.initialize();
  await migrateContextSeed(options.tronHome);
  const approvals = await approvalsOnDisk(options.tronHome);
  if (approvals !== undefined && !(await pinnedApprovals(options.tronHome))) await pinApprovals(options.tronHome, approvals, { by: "maintainer", deviceId: "test", commandId: "test-seed", at: new Date(0).toISOString() });
  const display = new DisplayOwner(new DisplayArtifactStore(options.tronHome), browserLiveViews, () => registry);
  const home: HomeComposition = {
    modelQueue, modelRuntime: gatewayModelRuntime,
    providers: (refs, queue, home, signal) => readWorkerProviders(gatewayModelRuntime!, usage, refs, queue, home, signal),
    settings,
    knowledge,
    runtime: async () => ({
      runtime: applyHomeCacheRetention(sessionRuntimeView(gatewayModelRuntime ?? await createProviderModelRuntime(options.agentDir, modelRuntimeFactory))),
      ownership: gatewayModelRuntime ? "borrowed" : "owned",
    }),
    tronHome: options.tronHome, agentDir: options.agentDir, trust: options.trust, notifications, machineId,
    ...(triggerSources ? { triggerSources } : {}),
    ...(delivery ? { delivery } : {}),
    homeTaskDiagnostic: options.homeTaskDiagnostic, homeDiagnostic, homeRequestDiagnostic, homeWebTransport,
    hostMemory: async () => ({ freeBytes: 1, totalBytes: 2, pressure: "normal" }),
  };
  const { modules, home: owner, projects: projectOwner, recentModels, childTasks } = await startGatewayModules({ tronHome: options.tronHome, log: { log: () => {} } },
    () => ({ registry, home, display, decisionsChanged, ...(hasReadyClient ? { hasReadyClient } : {}), openAIModelEligibility, connections, scheduleToolOperations, recentModelsChanged, persistenceDiagnostic: options.persistenceDiagnostic, history: history?.(), maxUploadBytes }), projectOptions);
  const registry: RuntimeRegistry = new RuntimeRegistry({ ...registryOptions, modules, settingsSchema: TEST_SETTINGS_SCHEMA,
    stopChildren: sessionId => childTasks().stopChildren(sessionId),
    liveChildren: sessionId => childTasks().liveCount(sessionId),
    beforeSessionRekey: async (previousId, nextId, runtime) => {
      await display.grantReferences(previousId, nextId, runtime);
      await registryOptions.beforeSessionRekey?.(previousId, nextId, runtime);
    },
    createModelRuntime: () => createProviderModelRuntime(options.agentDir, modelRuntimeFactory) });
  projects.set(registry, projectOwner);
  displays.set(registry, display);
  workspaces.set(registry, modules.contract(workspaceModule));
  if (modelQueue) queues.set(registry, modelQueue);
  homes.set(registry, owner);
  children.set(registry, childTasks);
  recents.set(registry, recentModels);
  return registry;
}
