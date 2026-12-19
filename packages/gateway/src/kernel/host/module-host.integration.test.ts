import { describe, expect, it, afterEach } from "vitest";
import { ORDINARY_SESSION_PROFILE } from "./session-profile.js";
import { ModuleHost, type KernelHooks, type ModuleDescriptor, type ModuleInstance } from "./module-host.js";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotifyModule } from "../../notifications/notify-module.js";
import { NotificationGrantStore } from "../../notifications/grant-store.js";
import { NotificationService } from "../../notifications/notification-service.js";
import { PushRelayClient } from "../../notifications/relay-client.js";
import { openRelayBody, pushRecipient } from "../../../test-support/push-seal-open.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { DEFAULT_MAX_UPLOAD_BYTES } from "../../config.js";
import { TrustService } from "../resources/trust-service.js";
import { TEST_SETTINGS_SCHEMA } from "../../../test-support/settings-schema.js";
import { DisplayOwner } from "../../display/display-modules.js";
import { DisplayArtifactStore } from "../../display/display-artifact-store.js";
import { RuntimeRegistry } from "../session/runtime-registry.js";
import { workspaceModule } from "../../workspace/workspace-module.js";
import { OpenAIModelEligibility } from "../../providers/openai-model-eligibility.js";
import { createProviderModelRuntime } from "../../providers/provider-runtime.js";
import { gatewayModules } from "../../main/modules.js";
const log = { log: () => {} };

function descriptor<C = void>(name: string, start: ModuleDescriptor<C>["start"], dependsOn?: ModuleDescriptor<unknown>[]): ModuleDescriptor<C> {
  return { name, purpose: name, tools: [], commands: [], ...(dependsOn ? { dependsOn } : {}), start };
}

describe("kernel/host module host", () => {
  it("starts in order, gates contracts by dependsOn and stops in reverse", async () => {
    const events: string[] = [];
    const tracked = <C>(name: string, instance: ModuleInstance<C>): ModuleInstance<C> => {
      events.push(`start ${name}`);
      return { ...instance, stop: async () => { events.push(`stop ${name}`); if (name === "b") throw new Error("b failed to stop"); } };
    };
    const a = descriptor<{ value: number }>("a", () => tracked("a", { contract: { value: 7 } }));
    const b = descriptor<void>("b", (host) => { events.push(`b read ${host.contract(a).value}`); return tracked("b", {}); }, [a as ModuleDescriptor<unknown>]);
    const c = descriptor<void>("c", () => tracked("c", {}));
    const host = await ModuleHost.start([a, b, c] as ModuleDescriptor<unknown>[], { tronHome: "/unused", log }, []);
    expect(host.contract(a)).toEqual({ value: 7 });
    await expect(host.stop()).rejects.toThrow("One or more modules failed to stop");
    expect(events).toEqual(["start a", "b read 7", "start b", "start c", "stop c", "stop b", "stop a"]);

    const undeclared = descriptor<void>("undeclared", (gateway) => { gateway.contract(a); return {}; });
    await expect(ModuleHost.start([a, undeclared] as ModuleDescriptor<unknown>[], { tronHome: "/unused", log }, []))
      .rejects.toThrow("Module undeclared does not declare a in dependsOn");
    const early = descriptor<void>("early", (gateway) => { gateway.contract(a); return {}; }, [a as ModuleDescriptor<unknown>]);
    await expect(ModuleHost.start([early, a] as ModuleDescriptor<unknown>[], { tronHome: "/unused", log }, []))
      .rejects.toThrow("Module a is not started before early");
  });

  it("refuses composition errors at start and stops what already started", async () => {
    const stopped: string[] = [];
    const modelUsed = (name: string) => descriptor<void>(name, () => ({
      hooks: { modelUsed: () => name } as Partial<KernelHooks>, stop: async () => { stopped.push(name); },
    }));
    await expect(ModuleHost.start([modelUsed("first"), modelUsed("second")], { tronHome: "/unused", log }, []))
      .rejects.toThrow("Policy hook modelUsed is implemented by both first and second");
    expect(stopped).toEqual(["second", "first"]);

    const unknown = descriptor<void>("unknown", () => ({ hooks: { notAHook: () => {} } as unknown as Partial<KernelHooks> }));
    await expect(ModuleHost.start([unknown], { tronHome: "/unused", log }, [])).rejects.toThrow("implements unknown hook notAHook");
    const serves = (name: string) => descriptor<void>(name, () => ({ rpc: { "x.read": { kind: "read", handle: async () => name } } }));
    await expect(ModuleHost.start([serves("one"), serves("two")], { tronHome: "/unused", log }, [])).rejects.toThrow("RPC x.read is served by both one and two");
    const failing = descriptor<void>("failing", () => { throw new Error("start failed"); });
    stopped.length = 0;
    await expect(ModuleHost.start([modelUsed("kept"), failing], { tronHome: "/unused", log }, [])).rejects.toThrow("start failed");
    expect(stopped).toEqual(["kept"]);
  });

  it("admits unique profile recipes by identity and rejects reserved/duplicate names with joined startup cleanup", async () => {
    const recipe = { ...ORDINARY_SESSION_PROFILE, name: "named" };
    const host = await ModuleHost.start([descriptor("owner", () => ({ profiles: [recipe] }))], { tronHome: "/unused", log }, []);
    try {
      Reflect.set(recipe, "name", "renamed");
      expect(host.profile("named")).toBe(recipe);
      expect(host.profile("ordinary")).toBe(ORDINARY_SESSION_PROFILE);
      expect(() => host.profile("missing")).toThrow();
    } finally { await host.stop(); }
    for (const name of ["named", "ordinary", "unrecorded"]) {
      const stopped: string[] = [];
      const owns = (module: string, profiles: ModuleInstance["profiles"]) => descriptor(module, () => ({
        profiles, stop: async () => { stopped.push(module); },
      }));
      await expect(ModuleHost.start([owns("first", [recipe]), owns("second", [{ ...recipe, name }])], { tronHome: "/unused", log }, []))
        .rejects.toThrow(`Profile ${name} is already registered`);
      expect(stopped).toEqual(["second", "first"]);
    }
  });

  it("dispatches hooks, RPCs and capabilities as they stand at each call", async () => {
    const instances: ModuleInstance[] = [];
    const observer = (name: string) => descriptor<void>(name, () => {
      const instance: ModuleInstance = {
        hooks: { sessionRetired: () => name } as Partial<KernelHooks>,
        capabilities: [`${name}.v1`],
        rpc: { [`${name}.read`]: { kind: "read", handle: async () => name } },
      };
      instances.push(instance);
      return instance;
    });
    const host = await ModuleHost.start([observer("first"), observer("second")], { tronHome: "/unused", log }, []);
    const retired = () => host.observers("sessionRetired").map(hook => (hook as () => string)());
    expect(retired()).toEqual(["first", "second"]);
    expect(host.capabilities()).toEqual(["first.v1", "second.v1"]);
    expect(await host.rpc("second.read")?.handle({}, { client: "module-host-fixture", identity: "module-host-fixture" })).toBe("second");
    expect(host.rpc("toString")).toBeUndefined();
    expect(host.policy("modelUsed")).toBeUndefined();
    instances[0]!.hooks = { sessionRetired: () => "first, replaced", modelUsed: () => "late" } as Partial<KernelHooks>;
    expect(retired()).toEqual(["first, replaced", "second"]);
    expect((host.policy("modelUsed") as () => string)()).toBe("late");
  });
});

describe("notification-hooks", () => {
  it("K3 notification hooks resolve optional owners per call and admit real terminal/interaction receipts and relay envelopes", async () => {
    const home = await mkdtemp(join(tmpdir(), "tron-notification-hooks-"));
    const envelopes: Array<Record<string, unknown>> = [];
    const relayOrigin = "https://relay.lock.invalid";
    const relay = new PushRelayClient(relayOrigin, async (_url, init) => {
      envelopes.push(openRelayBody(String(init.body)));
      return new Response(JSON.stringify({ status: "accepted_by_apns" }), { status: 200 }) as never;
    });
    const store = new NotificationGrantStore(home);
    const notifications = new NotificationService(store, relay, async () => ({ inputNeeded: true, finished: true, waiting: true }));
    let available: NotificationService | undefined;
    let host: ModuleHost | undefined;
    try {
      await notifications.initialize();
      await notifications.upsertGrant({
        deviceId: "device-hooks", installationId: "installation-hooks", grantId: "grant-hooks-0001",
        secret: Buffer.alloc(32, 7).toString("base64url"), previewsEnabled: false, relayOrigin, sealKey: pushRecipient().sealKey,
      });
      host = await ModuleHost.start([createNotifyModule(() => ({ notifications: available, machineId: "machine-hooks" }))], {
        tronHome: home, log: { log: () => {} },
      }, []);
      expect(host.policy("runTerminal")!()).toBeUndefined();
      expect(host.policy("interactionRequired")!()).toBeUndefined();
      available = notifications;
      await host.policy("runTerminal")!()!({
        sessionId: "session-hooks", sourceId: "terminal-hooks", outcome: "completed", sessionTitle: "Hook session",
        observed: false,
      });
      await host.policy("interactionRequired")!()!({ sessionId: "session-hooks", interactionId: "ask-hooks", observed: false });
      await notifications.enqueue({ sessionId: "session-hooks", sourceId: "explicit-hooks", kind: "explicit", title: "Private title", message: "Private agent text" });
      await notifications.enqueue({ sessionId: "session-hooks", sourceId: "decision:hooks", kind: "ask", title: "Decisions", message: "Decision: Private decision title",
        interruptionLevel: "time-sensitive" });
      await waitFor(async () => (await store.snapshot()).pending.length === 0, "both notification hooks to settle at the relay");
      const page = await notifications.inbox();
      expect(page.notifications).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "agent_finished", message: "Tron has an update. Open Tron to view it." }),
        expect.objectContaining({ kind: "ask", message: "Tron needs your input. Open Tron to respond." }),
      ]));
      expect(envelopes).toEqual(expect.arrayContaining([
        expect.objectContaining({ notificationKind: "agent_finished", sessionId: "session-hooks", machineId: "machine-hooks" }),
        expect.objectContaining({ notificationKind: "ask", sessionId: "session-hooks", machineId: "machine-hooks" }),
      ]));
      expect(envelopes.filter((envelope) => envelope.machineId === "").map(({ notificationKind, title, message }) => ({ notificationKind, title, message })),
        "with previews off the relay sees only generic text for an agent alert and a decision alert").toEqual([
        { notificationKind: "explicit", title: "Tron", message: "Tron has an update. Open Tron to view it." },
        { notificationKind: "ask", title: "Decisions", message: "Tron needs your input. Open Tron to respond." },
      ]);
      available = undefined;
      expect(host.policy("runTerminal")!()).toBeUndefined();
      expect(host.policy("interactionRequired")!()).toBeUndefined();
    } finally {
      try { await host?.stop(); } finally {
        notifications.dispose();
        await rm(home, { recursive: true, force: true });
      }
    }
  });
});

describe("module-composition", () => {
  const roots: string[] = [];
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

  describe("kernel/host production composition", () => {
    it("composes the production modules into a registry with one workspace authority", async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "tron-module-host-")));
      roots.push(root);
      const tronHome = join(root, "tron");
      const trust = new TrustService(join(root, "agent"));
      const openAIModelEligibility = new OpenAIModelEligibility();
      const display = new DisplayOwner(new DisplayArtifactStore(tronHome), undefined, () => registry);
      const composition = gatewayModules(() => ({ registry, display, openAIModelEligibility, maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES, home: { tronHome, agentDir: join(root, "agent"), trust, knowledge: () => undefined, settings: () => undefined } }));
      const modules = await ModuleHost.start(composition.modules, { tronHome, log }, composition.runtimeOrder);
      const registry = new RuntimeRegistry({
        settingsSchema: TEST_SETTINGS_SCHEMA,
        modules, agentDir: join(root, "agent"), tronHome, idleRuntimeMs: 60_000, trust,
        beforeSessionRekey: (previousId, nextId, runtime) => display.grantReferences(previousId, nextId, runtime),
        createModelRuntime: () => createProviderModelRuntime(join(root, "agent")),
        broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {},
      });
      try {
        const workspace = modules.policy("resourceRoot")!();
        expect(workspace).toBe(modules.contract(workspaceModule));
        expect((await workspace.describe()).root).toBe(join(tronHome, "workspace"));
      } finally {
        await registry.dispose();
        await modules.stop();
      }
    });
  });
});
