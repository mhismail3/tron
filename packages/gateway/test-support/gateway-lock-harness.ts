import { settingsInventorySource } from "./settings-dependencies.js";
import { piCliBundle } from "../src/kernel/pi/packages.js";
import { McpAdminService } from "../src/admin/mcp-admin-service.js";
import { TEST_SETTINGS_SCHEMA } from "./settings-schema.js";
import { childTasksOf, createTestRegistry, homeOwnerOf, displayOwnerOf } from "./gateway-registry.js";
import { TaskOwners } from "../src/kernel/tasks/task-owners.js";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import WebSocket from "ws";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createProviderModelRuntime } from "../src/providers/provider-runtime.js";
import {
  fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools,
  type AssistantMessage, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { TrustService } from "../src/kernel/resources/trust-service.js";

import { ProfileStore } from "../src/modules/home/profile-store.js";
import { workspaceModule } from "../src/workspace/workspace-module.js";
import { SettingsStoreAdapter } from "../src/admin/settings-model.js";
import { SettingsChangePath } from "../src/kernel/settings/settings-change.js";
import { SettingsModel } from "../src/kernel/settings/settings-model.js";
import { SettingsChangeRecord } from "../src/kernel/settings/settings-record.js";
import { OutsideChanges } from "../src/admin/settings-outside.js";
import { MacTerminalService } from "../src/security/mac-terminal-service.js";
import { DeviceStore } from "../src/security/device-store.js";
import { UploadStore } from "../src/machine/upload-store.js";
import { RuntimeRegistry, type RuntimeLifecycleRecord } from "../src/kernel/session/runtime-registry.js";
import type { NotificationService } from "../src/notifications/notification-service.js";
import { GatewayAutomationExecutor } from "../src/automations/automation-executor.js";
import { AutomationScheduler } from "../src/automations/automation-scheduler.js";
import { AutomationService } from "../src/automations/automation-service.js";
import type { AutomationHomeTrigger } from "../src/automations/automation-home-trigger.js";
import { AutomationStore } from "../src/automations/automation-store.js";
import { GatewayScheduleToolOperations } from "../src/automations/automation-tool-operations.js";
import { homeWorkspaceDirectory } from "../src/modules/home/home-owner.js";
import { CommandReceiptStore } from "../src/transport/command-receipts.js";
import { GatewayService, type GatewayServiceDependencies } from "../src/transport/gateway-service.js";
import { GatewayServer } from "../src/transport/server.js";
import {
  clientEventTrace, eventShapePaths, hashPromptText, normalizeTraceValue, promptSectionHeadings,
  type TraceNormalization, type TraceValue,
} from "./scenario-lock.js";
import { waitFor } from "./wait-for.js";
import { PROTOCOL_VERSION } from "../src/version.js";

type Step = (context: TranscriptContext, options: SimpleStreamOptions | undefined) => AssistantMessage | Promise<AssistantMessage>;

export interface LockGatewayOptions {
  readonly liveViews?: import("../src/display/browser-live-view.js").BrowserLiveViewRegistry;
  readonly logger?: import("../src/transport/logger.js").GatewayLogger;
  readonly extensions?: ReadonlyArray<{ name: string; source: string }>;
  readonly settings?: Record<string, unknown>;
  readonly notifications?: (tronHome: string) => NotificationService | Promise<NotificationService>;
  readonly automations?: boolean;
  readonly knowledge?: boolean;
  readonly home?: true;
  readonly maximumLiveRuntimes?: number;
  readonly lifecycleRequests?: boolean;
  readonly root?: string;
}

export type LockLifecycleRequest = { readonly kind: "restart"; readonly restartNow: boolean } | { readonly kind: "stop" | "auth.cancelWaitingForRestart" };

export interface LockConnectOptions {
  readonly clientRole?: "mobile";
  readonly local?: true;
}

export interface ProviderRequestRecord {
  readonly tools: readonly string[];
  readonly promptSections: readonly string[];
  readonly promptHash: string;
  readonly messages: readonly TraceValue[];
}

export interface LockClient {
  request(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; result?: any; error?: any }>;
  send(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; result?: any; error?: any }>;
  readonly events: ReadonlyArray<{ topic: string; sessionId?: string; payload: unknown }>;
  holdWrites(): () => void;
  close(): Promise<void>;
}

export interface LockGateway {
  readonly root: string;
  readonly agentDir: string;
  readonly tronHome: string;
  readonly cwd: string;
  readonly registry: RuntimeRegistry;
  readonly settingsChanges: SettingsChangePath;
  readonly normalization: TraceNormalization;
  readonly socketUrl: string;
  readonly token: string;
  script(steps: readonly Step[]): void;
  connect(label: string, options?: LockConnectOptions): Promise<LockClient>;
  commandId(): string;
  settled(sessionId: string): Promise<void>;
  observeLiveOperation(client: LockClient, sessionId: string): Promise<void>;
  canonical(sessionId: string): Promise<TraceValue[]>;
  file(path: string): Promise<TraceValue>;
  tree(path: string): Promise<string[]>;
  readonly notifications: ReadonlyArray<TraceValue>;
  readonly runtimeLifecycle: ReadonlyArray<RuntimeLifecycleRecord>;
  readonly lifecycleRequests: ReadonlyArray<LockLifecycleRequest>;
  record(): { exchanges: TraceValue[]; events: TraceValue[]; providerRequests: ProviderRequestRecord[] };
  dispose(options?: { keepRoot?: boolean }): Promise<void>;
}

function unreachable(name: string, provided: Record<string, unknown> = {}): unknown {
  return new Proxy(provided, { get: (target, property) => {
    if (property === "then") return undefined;
    if (typeof property === "string" && Object.hasOwn(target, property)) return target[property];
    throw new Error(`Lock scenario reached the ${name} owner (${String(property)}), which this harness does not provide`);
  } });
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text"
    ? String((part as { text?: unknown }).text ?? "") : "").join("");
}

function messageRecord(message: unknown, normalization: TraceNormalization): TraceValue {
  const entry = (message ?? {}) as { role?: unknown; content?: unknown; toolName?: unknown };
  const calls = Array.isArray(entry.content)
    ? entry.content.flatMap((part) => part !== null && typeof part === "object" && (part as { type?: unknown }).type === "toolCall"
      ? [String((part as { name?: unknown }).name)] : [])
    : [];
  return normalizeTraceValue({
    role: entry.role ?? null,
    text: textOf(entry.content),
    ...(calls.length ? { toolCalls: calls } : {}),
    ...(typeof entry.toolName === "string" ? { toolName: entry.toolName } : {}),
  }, normalization);
}

export async function startLockGateway(name: string, options: LockGatewayOptions = {}): Promise<LockGateway> {
  const root = options.root ?? await mkdtemp(join(tmpdir(), `tron-lock-${name}-`));
  const tronHome = join(root, "tron");
  const agentDir = join(tronHome, "agent");
  const cwd = join(root, "workspace");
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
  await writeFile(join(cwd, "notes.txt"), "lock notes\n");
  if (options.home) await chmod(tronHome, 0o700);
  const normalization: TraceNormalization = { roots: [root, await realpath(root)] };

  const faux = fauxProvider({ provider: `tron-lock-${name}`, tokensPerSecond: 10_000, tokenSize: { min: 4, max: 4 } });
  const model = faux.getModel();
  if (options.extensions?.length) {
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    for (const extension of options.extensions) await writeFile(join(agentDir, "extensions", extension.name), extension.source);
  }
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: model.provider, defaultModel: model.id,
    compaction: { enabled: false, reserveTokens: 2_048, keepRecentTokens: 120 },
    ...options.settings,
  }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const providerRequests: ProviderRequestRecord[] = [];
  const record = (context: TranscriptContext): void => {
    const prompt = getCurrentSystemPrompt(context.messages);
    providerRequests.push({
      tools: getCurrentTools(context.messages).map((tool) => tool.name),
      promptSections: promptSectionHeadings(prompt),
      promptHash: hashPromptText(prompt, normalization),
      messages: context.messages.filter((message) => (message as { role?: unknown }).role !== "system")
        .map((message) => messageRecord(message, normalization)),
    });
  };
  const runtimeFactory = async (): Promise<ModelRuntime> => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  };
  const modelRuntime = await createProviderModelRuntime(agentDir, runtimeFactory);
  const trust = new TrustService(agentDir, options.home ? { standaloneDirectories: [homeWorkspaceDirectory(tronHome)] } : undefined);
  await trust.set(cwd, true);

  const devices = new DeviceStore(tronHome, "lock-machine");
  await devices.initialize();
  const paired = await devices.pair((await devices.ensureEnrollment()).code, "Lock phone");
  await devices.ensureEnrollment();

  let server: GatewayServer | undefined;
  const notificationService = await options.notifications?.(tronHome);
  const runtimeLifecycle: RuntimeLifecycleRecord[] = [];
  let homeTriggers: AutomationHomeTrigger | undefined;
  let knowledge: ProfileStore | undefined;
  let settingsAccess: { model: SettingsModel; changes: SettingsChangePath } | undefined;
  const registry = await createTestRegistry({
    ...(options.liveViews ? { browserLiveViews: options.liveViews, hasReadyClient: (id: string) => server?.hasReadyClient(id) ?? false } : {}),
    triggerSources: () => homeTriggers ? [homeTriggers] : [],
    knowledge: () => knowledge,
    settings: () => settingsAccess,
    agentDir, tronHome, idleRuntimeMs: 60_000, modelRuntimeFactory: runtimeFactory, trust,
    ...(notificationService ? { notifications: notificationService, machineId: "lock-machine" } : {}),
    ...(options.automations ? {
      beforeSessionRekey: (previousId: string, nextId: string) => automations!.rekeySessionTarget(previousId, nextId),
      beforeSessionDelete: (sessionId: string) => automations!.blockSessionTarget(sessionId),
      scheduleToolOperations: { execute: (sessionId, toolCallId, request) => scheduleTool!.execute(sessionId, toolCallId, request) },
    } satisfies Partial<Parameters<typeof createTestRegistry>[0]> : {}),
    ...(options.maximumLiveRuntimes === undefined ? {} : { maximumLiveRuntimes: options.maximumLiveRuntimes }),
    runtimeLifecycleRecord: (entry) => { runtimeLifecycle.push(entry); },
    broadcast: (sessionId, topic, payload) => server?.broadcastSession(sessionId, topic, payload as never),
    sessionSummaryChanged: () => {},
    sessionListChanged: () => server?.notifySessionListChanged(),
    systemStatusChanged: (status) => server?.broadcast("system.status", status as never),
    sessionRekeyed: (previous, next) => server?.rekeySession(previous, next),
    ...(options.home ? { gatewayModelRuntime: modelRuntime } : {}),
  });
  await registry.initialize();
  await (registry as unknown as { sessionCatalog: { whenPublished(): Promise<void> } }).sessionCatalog.whenPublished();

  if (options.knowledge) knowledge = new ProfileStore(registry.moduleHost.contract(workspaceModule));
  const settingsModel = new SettingsModel(new SettingsStoreAdapter({ schema: TEST_SETTINGS_SCHEMA, agentDir, tronHome, trust, modelRuntime, macTerminalKeys: new MacTerminalService({ root: join(tronHome, "state/mac-terminal"), launchAgentDirectory: join(root, "agents") }) }));
  const settingsRecord = new SettingsChangeRecord(tronHome);
  const outside = new OutsideChanges(TEST_SETTINGS_SCHEMA, tronHome, agentDir, settingsRecord, settingsModel.owner.observedReaders);
  settingsModel.owner.observeOutside(outside);
  const settingsChanges = new SettingsChangePath(settingsModel, settingsRecord, {
    setTrust: (project, decision) => registry.setProjectTrust(project, decision),
  });
  settingsAccess = { model: settingsModel, changes: settingsChanges };
  registry.setSettings(settingsModel, settingsChanges, settingsInventorySource({ agentDir, trust, modules: registry.moduleHost, mcp: new McpAdminService(agentDir, piCliBundle()) }));

  const notifications: TraceValue[] = [];
  const receipts = new CommandReceiptStore(tronHome);
  let automations: AutomationService | undefined;
  let scheduleTool: GatewayScheduleToolOperations | undefined;
  if (options.automations) {
    const store: AutomationStore = new AutomationStore(tronHome, {
      changed: (automationId) => server?.broadcast("automation.changed", {
        catalogRevision: store.status().catalogRevision,
        ...(automationId === undefined ? {} : { automationId }),
      }),
    });
    const work = registry.administrativeWorkRegistry;
    const scheduler = new AutomationScheduler(store,
      new GatewayAutomationExecutor(registry, work, notificationService, "lock-machine"), { hostEpoch: work.runtimeEpoch, hostMemory: async () => ({ freeBytes: 1, totalBytes: 2, pressure: "normal" as const }),
        onHomePending: () => homeOwnerOf(registry).notifyTrigger() });
    automations = new AutomationService(store, scheduler, registry, undefined, () => homeOwnerOf(registry).triggerRoute());
    homeTriggers = automations.homeTrigger;
    scheduleTool = new GatewayScheduleToolOperations(automations, receipts);
  }
  const lifecycleRequests: LockLifecycleRequest[] = [];
  const uploads = new UploadStore(tronHome, 1_048_576);
  const service = new GatewayService({
    config: { machineId: "lock-machine", machineGroupID: "lock-group", machineName: "Lock Mac", tronHome, agentDir, maxUploadBytes: 1_048_576 },
    modelRuntime, devices, sessions: registry, display: displayOwnerOf(registry), trust, settingsModel, settingsChanges, receipts,
    ...(options.home ? { home: homeOwnerOf(registry),
      tasks: new TaskOwners({ home: () => homeOwnerOf(registry).taskPort(), children: () => childTasksOf(registry), sessions: registry }) } : {}),
    ...(automations ? { automations } : {}),
    ...(knowledge ? { knowledge } : {}),
    notifications: notificationService
      ?? { enqueue: async (push: unknown) => { notifications.push(normalizeTraceValue(push, normalization)); } },
    broadcast: (topic: string, payload: unknown) => server?.broadcast(topic, payload as never),
    globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation(), requestReload: () => {} },
    logger: options.logger ?? { log: () => {} },
    ...(options.lifecycleRequests ? {
      requestRestart: (restartNow?: boolean) => { lifecycleRequests.push({ kind: "restart", restartNow: restartNow === true }); },
      requestStop: () => { lifecycleRequests.push({ kind: "stop" }); },
    } : {
      requestRestart: () => { throw new Error("Lock scenario requested a restart"); },
      requestStop: () => { throw new Error("Lock scenario requested a stop"); },
    }),
    uploads,
    filesystem: unreachable("filesystem"),
    auth: options.lifecycleRequests
      ? unreachable("auth", { cancelWaitingForRestart: () => { lifecycleRequests.push({ kind: "auth.cancelWaitingForRestart" }); } })
      : unreachable("auth"),
  } as unknown as GatewayServiceDependencies);
  server = new GatewayServer({
    host: "127.0.0.1", port: 0, maxFrameBytes: 1_048_576, devices, sessions: registry, display: displayOwnerOf(registry), service,
    uploads,
    ...(options.liveViews ? { liveViews: options.liveViews, authorizeBrowserLiveView: (sessionId, viewId, generation) =>
      displayOwnerOf(registry).authorizeLiveView(sessionId, viewId, generation) } : {}),
    auth: { cancelOwner: () => {}, detachClient: () => {} } as never,
    logger: options.logger ?? { log: () => {} } as never,
  });
  await server.listen();
  await automations?.initialize();
  if (options.home) await homeOwnerOf(registry).recoverTasks();
  const port = (server as unknown as { server: { address(): { port: number } } }).server.address().port;

  const exchanges: Array<{ client: string; method: string; params: unknown; response: unknown }> = [];
  const events: Array<{ topic: string; paths: readonly string[] }> = [];
  const sockets: WebSocket[] = [];
  let commandCounter = 0;
  let frameCounter = 0;

  const gateway: LockGateway = {
    root, agentDir, tronHome, cwd, registry, settingsChanges, normalization, notifications, runtimeLifecycle, lifecycleRequests,
    socketUrl: `ws://127.0.0.1:${port}/v1/socket`, token: paired.token,
    script(steps) {
      faux.setResponses([
        ...steps.map((step): Step => async (context, requestOptions) => { record(context); return step(context, requestOptions); }),
        ...Array.from({ length: 8 }, (): Step => (context) => {
          record(context);
          return fauxAssistantMessage("Unscripted lock response.");
        }),
      ]);
    },
    async connect(label, connectOptions = {}) {
      const token = connectOptions.local ? (JSON.parse(await readFile(join(tronHome, "state", "local-auth.json"), "utf8")) as { bearerToken: string }).bearerToken : paired.token;
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
      sockets.push(socket);
      const frames: any[] = [];
      const received: Array<{ topic: string; sessionId?: string; payload: unknown }> = [];
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString());
        frames.push(frame);
        if (frame.type === "event") {
          received.push({ topic: frame.topic, sessionId: frame.sessionId, payload: frame.payload });
          events.push({ topic: frame.topic, paths: eventShapePaths(frame.topic, frame.payload) });
        }
      });
      await waitFor(() => socket.readyState === WebSocket.OPEN, `the ${label} socket to open`);
      socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, ...(connectOptions.clientRole ? { clientRole: connectOptions.clientRole } : {}) }));
      await waitFor(() => frames.some((frame) => frame.type === "hello"), `the ${label} hello`);
      const send = (method: string, params: Record<string, unknown>) => {
        const id = `${label}-${String(++frameCounter).padStart(3, "0")}`;
        const entry = { client: label, method, params: normalizeTraceValue(params, normalization), response: null as unknown };
        exchanges.push(entry);
        socket.send(JSON.stringify({ type: "request", id, method, params }));
        return waitFor(() => frames.find((frame) => frame.type === "response" && frame.id === id), `the ${method} response`)
          .then((frame) => {
            entry.response = normalizeTraceValue({ ok: frame.ok, result: frame.result ?? null, error: frame.error ?? null }, normalization);
            return frame as { ok: boolean; result?: any; error?: any };
          });
      };
      return {
        send,
        request: send,
        events: received,
        holdWrites() {
          const connectionId = frames.find((frame) => frame.type === "hello").connectionId as string;
          const peer = (server as unknown as { clients: Map<string, { socket: WebSocket }> }).clients.get(connectionId)?.socket;
          if (!peer) throw new Error(`The ${label} server socket is closed`);
          const send = peer.send;
          const held: Parameters<WebSocket["send"]>[] = [];
          peer.send = ((...args: Parameters<WebSocket["send"]>) => { held.push(args); }) as WebSocket["send"];
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            peer.send = send;
            socket.off("close", release);
            for (const args of held.splice(0)) send.apply(peer, args);
          };
          socket.once("close", release);
          return release;
        },
        close: async () => {
          if (socket.readyState === WebSocket.CLOSED) return;
          await new Promise<void>((resolve) => { socket.once("close", () => resolve()); socket.close(); });
        },
      };
    },
    commandId: () => `lock-command-${String(++commandCounter).padStart(4, "0")}`,
    async settled(sessionId) {
      const slot = await registry.acquire(sessionId);
      await waitFor(() => !slot.isBusy && !slot.snapshot().operation, `session ${sessionId} to settle`);
    },
    async observeLiveOperation(client, sessionId) {
      const slot = await registry.acquire(sessionId);
      const operationId = slot.snapshot().operation?.id;
      if (!operationId) throw new Error("The provider must still own a live operation");
      const start = client.events.length;
      const releaseWrites = client.holdWrites();
      try {
        slot.publishSnapshot();
        slot.publishSnapshot();
        slot.publishSnapshot();
      } finally { releaseWrites(); }
      await waitFor(() => client.events.slice(start).some(event => {
        const snapshot = (event.payload as { snapshot?: { operation?: { id?: string; lifecycle?: string } } }).snapshot;
        return event.topic === "session.rebaseline" && event.sessionId === sessionId
          && snapshot?.operation?.id === operationId && snapshot.operation.lifecycle !== undefined;
      }), `session ${sessionId}'s live operation rebaseline`);
    },
    async canonical(sessionId) {
      const slot = await registry.acquire(sessionId);
      return (await readFile(slot.sessionFile!, "utf8")).trimEnd().split("\n")
        .map((line) => normalizeTraceValue(JSON.parse(line), normalization));
    },
    async file(path) {
      const text = await readFile(path, "utf8").catch(() => undefined);
      return text === undefined ? null : normalizeTraceValue(JSON.parse(text), normalization);
    },
    async tree(path) {
      const entries = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []);
      return entries.filter((entry) => entry.isFile())
        .map((entry) => normalizeTraceValue(relative(path, join(entry.parentPath, entry.name)), normalization) as string)
        .sort();
    },
    record() {
      const sorted = clientEventTrace(events).sort((left, right) => left.topic.localeCompare(right.topic));
      return {
        exchanges: exchanges.map((entry) => normalizeTraceValue(entry, normalization)),
        events: sorted.map((entry) => ({ topic: entry.topic, paths: [...entry.paths] })),
        providerRequests: [...providerRequests],
      };
    },
    async dispose(disposeOptions = {}) {
      for (const socket of sockets) socket.terminate();
      await server?.close();
      await automations?.dispose();
      await registry.dispose().catch(() => {});

      await receipts.dispose();
      await outside.dispose();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (!disposeOptions.keepRoot) {
        await registry.administrativeWorkRegistry.waitUntilSettled();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
  return gateway;
}
