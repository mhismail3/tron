import { TEST_SETTINGS_SCHEMA } from "../../../test-support/settings-schema.js";
import { displayOwnerOf, createTestRegistry } from "../../../test-support/gateway-registry.js";
import { generateKeyPairSync } from "node:crypto";
import { MacTerminalKeys } from "../../security/mac-terminal.js";
import { MacTerminalService } from "../../security/mac-terminal-service.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { TrustService } from "../../kernel/resources/trust-service.js";
import { SettingsStoreAdapter } from "../../admin/settings-model.js";
import { SettingsChangePath, type SubjectWrite } from "../../kernel/settings/settings-change.js";
import { SettingsModel } from "../../kernel/settings/settings-model.js";
import { SettingsChangeRecord, type ChangeEntry } from "../../kernel/settings/settings-record.js";
import { maintainerChange } from "../../../test-support/native-change.js";
import { OutsideChanges } from "../../admin/settings-outside.js";
import { McpAdminService } from "../../admin/mcp-admin-service.js";
import { createTronSettingsExtension } from "../../admin/tron-settings-extension.js";
import { settingsGuidePath, writeSettingsGuide } from "../../kernel/settings/settings-guide.js";
import { settingsInventorySource } from "../../../test-support/settings-dependencies.js";
import { ModelConfigService } from "../../admin/model-config-service.js";
import { AuthBroker } from "../../admin/auth-broker.js";
import { GlobalProviderResources } from "../../admin/global-provider-resources.js";
import type { SettingsStores } from "../../kernel/settings/settings-types.js";
import { composedBelow, readBinding } from "../../kernel/settings/settings-resolver.js";
import type { Resolution, SettingsInventory } from "../../kernel/settings/tool-contract.js";
import { keyForHome, type KeyDeclaration } from "../../kernel/settings/settings-schema.js";
import { instanceId, scopeAdmitted } from "../../kernel/settings/scope-resolution.js";
import { getSupportedThinkingLevels } from "../../kernel/pi/ai.js";
import { RuntimeRegistry } from "../../kernel/session/runtime-registry.js";
import { CommandReceiptStore } from "../../transport/command-receipts.js";
import { GatewayService, type ClientContext, type GatewayServiceDependencies } from "../../transport/gateway-service.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { fsEventsProbe } from "../../../test-support/fs-events.js";
import { fixture as fixtureSettingsChange, disposeFixtures } from "../../../test-support/home-task-fixture.js";
import { workspaceModule } from "../../workspace/workspace-module.js";
import { ProfileStore } from "../../modules/home/profile-store.js";
import { HomeProfileItems } from "../../modules/home/home-profile.js";
const { KEYS } = TEST_SETTINGS_SCHEMA;

const ARTIFACT = join(dirname(new URL(import.meta.url).pathname), "../../../test-results/settings-change.json");
const EVERY_KEY_ARTIFACT = join(dirname(new URL(import.meta.url).pathname), "../../../test-results/settings-every-key.json");
const transcript: Array<{ case: string; detail: unknown }> = [];
type CaseOwner = {
  bodies: Array<Promise<void>>;
  roots: string[];
  registries: RuntimeRegistry[];
  outsides: OutsideChanges[];
};
let testOwners: CaseOwner[] = [];
function newCaseOwner(): CaseOwner {
  const owner: CaseOwner = { bodies: [], roots: [], registries: [], outsides: [] };
  testOwners.push(owner);
  return owner;
}
function ownCase(owner: CaseOwner, body: () => Promise<void>): Promise<void> {
  const running = body();
  owner.bodies.push(running);
  return running;
}
async function watcherDelivers(outside: OutsideChanges, agentDir: string): Promise<void> {
  const settings = join(agentDir, "settings.json");
  const bytes = await readFile(settings);
  let rescans = 0;
  const reconcile = outside.reconcile;
  outside.reconcile = (...args) => {
    const work = reconcile.apply(outside, args);
    void work.then(() => { rescans += 1; }, () => { rescans += 1; });
    return work;
  };
  try {
    await waitFor(async () => {
      if (rescans > 0) return true;
      await writeFile(settings, bytes);
      return false;
    }, "the settings directory watcher delivers an event");
  } finally {
    delete (outside as { reconcile?: unknown }).reconcile;
  }
}
const caseIt = (name: string, body: (owner: CaseOwner) => Promise<void>) => it(name, () => {
  testOwners = [];
  const owner = newCaseOwner();
  return ownCase(owner, () => body(owner));
});
const caseEach = (values: string[]) => (name: string, body: (value: string, owner: CaseOwner) => Promise<void>, timeout: number) =>
  it.each(values)(name, value => {
    testOwners = [];
    const owner = newCaseOwner();
    return ownCase(owner, () => body(value, owner));
  }, timeout);
async function disposeCase(owner: CaseOwner): Promise<void> {
  const failures: unknown[] = [];
  let kept: string[] = [];
  try {
    for (const settled of await Promise.allSettled(owner.bodies.splice(0))) {
      if (settled.status === "rejected") failures.push(settled.reason);
    }
    const roots = owner.roots.splice(0);
    const disposals = await Promise.allSettled([
      ...owner.outsides.splice(0).map(outside => Promise.resolve().then(() => outside.dispose())),
      ...owner.registries.splice(0).map(registry => registry.dispose()),
    ]);
    const disposalFailures = disposals.flatMap(settled => settled.status === "rejected" ? [settled.reason] : []);
    failures.push(...disposalFailures);
    if (disposalFailures.length > 0) {
      kept = roots;
    } else {
      for (const settled of await Promise.allSettled(roots.map(root => rm(root, { recursive: true, force: true })))) {
        if (settled.status === "rejected") failures.push(settled.reason);
      }
    }
  } finally {
    await mkdir(dirname(ARTIFACT), { recursive: true });
    await writeFile(ARTIFACT, `${JSON.stringify(transcript, null, 2)}\n`);
  }
  if (failures.length > 0) throw new AggregateError(failures, `settings-change case teardown failed${kept.length > 0 ? `; fixture roots kept: ${kept.join(", ")}` : ""}`);
}
afterEach(async () => {
  const failures: unknown[] = [];
  for (const owner of testOwners.splice(0)) await disposeCase(owner).catch((failure: unknown) => { failures.push(failure); });
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "settings-change case teardowns failed");
});
function observeJoin(body: Promise<void>, onJoin: () => void): void {
  const then = body.then;
  Object.defineProperty(body, "then", { value: function (this: Promise<void>, ...args: unknown[]) { onJoin(); return Reflect.apply(then, this, args); } });
}
function holdChild() {
  const held = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  return { held, exited: once(held, "exit") };
}
async function releaseChild({ held, exited }: ReturnType<typeof holdChild>): Promise<void> {
  held.stdin.end();
  if (held.exitCode === null && held.signalCode === null) held.kill();
  await exited;
}
const outcomeOf = (teardown: Promise<void>) => teardown.then(() => undefined, (error: unknown) => ({ error }));

describe("settings-change fixture teardown", () => {
  caseIt("joins an in-flight case body before it removes the fixture root", async () => {
    const owned = newCaseOwner();
    const f = await fixture(owned);
    const child = holdChild();
    let joinEntered = (): void => {};
    const joining = new Promise<string>(resolve => { joinEntered = () => resolve("join entered"); });
    let teardown: ReturnType<typeof outcomeOf> | undefined;
    try {
      observeJoin(ownCase(owned, async () => {
        await child.exited;
        await writeFile(join(f.root, "late-write"), "written after teardown began\n");
      }), joinEntered);
      teardown = outcomeOf(disposeCase(owned));
      expect(await Promise.race([joining, teardown.then(() => "teardown finished")])).toBe("join entered");
      expect(existsSync(f.root)).toBe(true);
      child.held.stdin.end();
      expect(await teardown).toBeUndefined();
      expect(existsSync(f.root)).toBe(false);
    } finally {
      await releaseChild(child);
      await teardown;
    }
  });

  caseIt("removes a failed body's root once it settles, and reports that body's own failure", async () => {
    const owned = newCaseOwner();
    const f = await fixture(owned);
    const cause = new Error("body failed after writing");
    ownCase(owned, async () => {
      await writeFile(join(f.root, "partial"), "written before the failure\n");
      throw cause;
    });
    const error = await disposeCase(owned).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(1);
    expect((error as AggregateError).errors[0]).toBe(cause);
    expect(existsSync(f.root)).toBe(false);
  });

  caseIt("keeps and names a root whose registry cannot shut down, then removes it once the registry is disposed", async () => {
    const owned = newCaseOwner();
    const f = await fixture(owned);
    const cwd = join(f.root, "chat");
    await mkdir(cwd);
    await f.trust.set(cwd, true);
    const slot = await f.registry.create(cwd);
    const marker = join(f.tronHome, "state", "runtime-markers", `${slot.id}.json`);
    await mkdir(join(marker, "blocker"), { recursive: true });
    try {
      const error = await disposeCase(owned).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).message).toBe(`settings-change case teardown failed; fixture roots kept: ${f.root}`);
      const [registryFailure] = (error as AggregateError).errors as AggregateError[];
      expect(registryFailure).toBeInstanceOf(AggregateError);
      expect(registryFailure!.message).toBe("One or more session runtimes failed to shut down");
      expect(registryFailure!.errors[0]).toMatchObject({ code: "ERR_FS_EISDIR" });
      expect(existsSync(f.root)).toBe(true);
    } finally {
      await rm(marker, { recursive: true, force: true });
      await f.registry.dispose();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  caseIt("a teardown removes only its own case's roots, including one its body registers after teardown began", async () => {
    const inFlight = newCaseOwner();
    const later = newCaseOwner();
    const child = holdChild();
    let lateRoot: string | undefined;
    let teardown: ReturnType<typeof outcomeOf> | undefined;
    try {
      const f = await fixture(inFlight);
      ownCase(inFlight, async () => {
        await child.exited;
        const late = await fixture(inFlight);
        lateRoot = late.root;
        await writeFile(join(late.root, "late-write"), "written after teardown began\n");
      });
      teardown = outcomeOf(disposeCase(inFlight));
      const sibling = await fixture(later);
      child.held.stdin.end();
      expect(await teardown).toBeUndefined();
      expect(lateRoot).toBeDefined();
      expect(existsSync(f.root)).toBe(false);
      expect(existsSync(lateRoot!)).toBe(false);
      expect(existsSync(sibling.root)).toBe(true);
      await disposeCase(later);
      expect(existsSync(sibling.root)).toBe(false);
    } finally {
      await releaseChild(child);
      await teardown;
    }
  });
});

function outsideLatch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe("outside settings retirement", () => {
  caseIt("joins a file-watch reconciliation through its observer before retiring", async owner => {
    const f = await fixture(owner);
    const reading = outsideLatch(), reader = outsideLatch(), publishing = outsideLatch(), observer = outsideLatch(), finished = outsideLatch();
    let hold = false, disposed = false;
    const errors: unknown[] = [];
    const outside = new OutsideChanges(TEST_SETTINGS_SCHEMA, f.tronHome, f.agentDir, f.record, {
      ...f.settingsModel.owner.observedReaders,
      global: async () => {
        const values = await f.settingsModel.owner.observedReaders.global();
        if (hold) { reading.release(); await reader.promise; }
        return values;
      },
    });
    owner.outsides.push(outside);
    await outside.reconcile([{ kind: "global" }]);
    outside.observe({ outside: async () => {
      publishing.release();
      try {
        await observer.promise;
        await outside.reconcile([{ kind: "global" }]);
        await writeFile(join(f.root, "published"), "settled\n");
      }
      finally { finished.release(); }
    } });
    outside.startWatching(error => { errors.push(error); finished.release(); });
    await watcherDelivers(outside, f.agentDir);
    hold = true;
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ retry: { maxRetries: 8 } }));
    await reading.promise;
    const closing = Promise.resolve(outside.dispose()).then(() => { disposed = true; });
    try {
      await writeFile(join(f.root, "retirement-probe"), "reader held\n");
      expect(disposed, "retirement cannot precede the accepted file read").toBe(false);
      reader.release();
      await publishing.promise;
      await readFile(join(f.root, "retirement-probe"));
      expect(disposed, "joining the mutex alone does not join observer publication").toBe(false);
      observer.release();
      await closing;
      expect(await readFile(join(f.root, "published"), "utf8")).toBe("settled\n");
      const observed = await readFile(outside.path, "utf8");
      const history = await f.history();
      expect(history.some(entry => entry.status === "outside" && entry.key === "run.retry.maxRetries")).toBe(true);
      await expect(outside.reconcile([{ kind: "global" }])).rejects.toThrow(/disposed/);
      expect(await readFile(outside.path, "utf8")).toBe(observed);
      expect(errors).toEqual([]);
      transcript.push({ case: "outside retirement", detail: { fileWatch: true, readerJoined: true, observerJoined: true, lateAdmissionRefused: true } });
    } finally {
      reader.release(); observer.release();
      await finished.promise;
      await closing;
    }
  });

  caseIt("joins a failing observer and preserves its filesystem error", async owner => {
    const f = await fixture(owner);
    const publishing = outsideLatch(), observer = outsideLatch(), publishingSecond = outsideLatch(), secondObserver = outsideLatch();
    let calls = 0, disposed = false;
    const outside = new OutsideChanges(TEST_SETTINGS_SCHEMA, f.tronHome, f.agentDir, f.record, f.settingsModel.owner.observedReaders);
    owner.outsides.push(outside);
    await outside.reconcile([{ kind: "global" }]);
    const destination = join(f.root, "observer-destination");
    await mkdir(destination);
    outside.observe({ outside: async () => {
      if (++calls === 1) {
        publishing.release(); await observer.promise;
        await writeFile(destination, "cannot replace a directory\n");
      } else {
        publishingSecond.release(); await secondObserver.promise;
        await writeFile(join(f.root, "second-observer"), "settled\n");
      }
    } });
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ retry: { maxRetries: 8 } }));
    const work = outside.reconcile([{ kind: "global" }]);
    const operation = work.then(() => undefined, (error: unknown) => error);
    await publishing.promise;
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ retry: { maxRetries: 9 } }));
    const secondWork = outside.reconcile([{ kind: "global" }]);
    await publishingSecond.promise;
    const closing = Promise.resolve(outside.dispose()).then(() => { disposed = true; }, (error: unknown) => { disposed = true; return error; });
    try {
      observer.release();
      const error = await operation;
      expect(error).toMatchObject({ code: "EISDIR" });
      await readFile(join(f.agentDir, "settings.json"));
      expect(disposed, "one failure cannot retire another accepted observer").toBe(false);
      secondObserver.release();
      await secondWork;
      const disposal = await closing;
      expect(disposal).toBeInstanceOf(AggregateError);
      expect((disposal as AggregateError).errors).toEqual([error]);
      transcript.push({ case: "outside retirement error", detail: { code: "EISDIR", originalCausePreserved: true } });
    } finally {
      observer.release(); secondObserver.release(); await operation; await secondWork; await closing;
      owner.outsides.splice(owner.outsides.indexOf(outside), 1);
    }
  });
});

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: GIT_ENV }).toString();

const ENROLLED_IPHONE = "00000000-0000-4000-8000-000000000001";

function macTerminalSampleKey(): string {
  const point = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "der", type: "spki" }).subarray(-65);
  const field = (value: Buffer) => { const length = Buffer.alloc(4); length.writeUInt32BE(value.length); return Buffer.concat([length, value]); };
  return `ecdsa-sha2-nistp256 ${Buffer.concat([field(Buffer.from("ecdsa-sha2-nistp256")), field(Buffer.from("nistp256")), field(point)]).toString("base64")}`;
}

function client(sessionIds: string[] = []): ClientContext {
  return { id: "phone", identity: "device:phone", isLocal: false, isSubscribed: (id: string) => sessionIds.includes(id), isRevoked: () => false, revokeDevice: () => {} } as unknown as ClientContext;
}

let command = 0;
const commandId = () => `settings-change-${String(++command).padStart(4, "0")}`;

async function fixture(owner: CaseOwner, options: { segmentEntries?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "tron-settings-change-"));
  owner.roots.push(root);
  const tronHome = join(root, "tron");
  const agentDir = join(tronHome, "agent");
  await mkdir(agentDir, { recursive: true });
  const faux = fauxProvider({ provider: "tron-settings-change", tokensPerSecond: 10_000, models: [{ id: "first", reasoning: true }, { id: "second", reasoning: true }] });
  const runtimeFactory = async () => {
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  };
  const modelRuntime = await runtimeFactory();
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ retry: { maxRetries: 4 } }));
  const trust = new TrustService(agentDir);
  const registry = await createTestRegistry({ agentDir, tronHome, idleRuntimeMs: 60_000, modelRuntimeFactory: runtimeFactory, trust,
    broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {},
  });
  owner.registries.push(registry);
  await registry.initialize();
  const privateService = new MacTerminalService({ root: join(tronHome, "state/mac-terminal"), launchAgentDirectory: join(root, "agents") });
  const macTerminalKeys = new MacTerminalKeys(privateService.root);
  const keychain: string[] = [];
  const mcpAdmin = new McpAdminService(agentDir, join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/cli.js"),
    { async store(_account: string, token: string) { keychain.push(token); } });
  const providerKeys: Array<[string, string]> = [];
  const modelConfig = new ModelConfigService(agentDir, { async store(account: string, secret: string) {
    if (secret === "keychain-refuses") throw new Error("Keychain refused the fixture key");
    providerKeys.push([account, secret]);
  } });
  const settingsModel = new SettingsModel(new SettingsStoreAdapter({ schema: TEST_SETTINGS_SCHEMA, agentDir, tronHome, trust, modelRuntime, macTerminalKeys: privateService, mcpAdmin, modelConfig }));
  const record = new SettingsChangeRecord(tronHome, options.segmentEntries);
  const outside = new OutsideChanges(TEST_SETTINGS_SCHEMA, tronHome, agentDir, record, settingsModel.owner.observedReaders);
  settingsModel.owner.observeOutside(outside);
  owner.outsides.push(outside);
  const settingsChanges = new SettingsChangePath(settingsModel, record, {
    setTrust: async (project, decision) => {
      return trust.setAndApply(project, decision,
        async inspection => { await registry.reloadProject(inspection.projectDir, inspection.effectiveDecision === true, false); },
        async inspection => { await registry.commitProjectReload(inspection.projectDir); },
        async inspection => { await registry.abortProjectReload(inspection.projectDir); });
    },
  });
  registry.setSettings(settingsModel, settingsChanges, settingsInventorySource({ agentDir, trust, modules: registry.moduleHost, mcp: mcpAdmin }));
  const broadcasts: Array<{ topic: string; payload: unknown }> = [];
  const pushes: Array<{ sourceId: string; title: string; message: string }> = [];
  const notifications = { enqueue: async (push: { sourceId: string; title: string; message: string }) => { pushes.push(push); } };
  const globalProviderResources = await GlobalProviderResources.create({ cwd: root, agentDir, modelRuntime, auth: new AuthBroker(modelRuntime, () => {}), log: () => {}, broadcast: () => {} });
  const service = new GatewayService({ display: displayOwnerOf(registry),
    config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome, agentDir },
    modelRuntime, trust, settingsModel, settingsChanges, sessions: registry, receipts: new CommandReceiptStore(tronHome), notifications,
    broadcast: (topic: string, payload: unknown) => broadcasts.push({ topic, payload }),
    globalProviderResources,
    mcpAdmin,
  } as unknown as GatewayServiceDependencies);
  const change = (target: Record<string, unknown>, changes: unknown[], extra: Record<string, unknown> = {}, c = client()) =>
    maintainerChange(service, c, "settings.change", { commandId: commandId(), target, changes, ...extra });
  const agentChange = async (target: Parameters<SettingsChangePath["change"]>[0], changes: Parameters<SettingsChangePath["change"]>[1]) => {
    const result = await settingsChanges.change(target, changes, {
      actor: { kind: "agent", id: "repository-agent" }, reason: "Update repository configuration",
    });
    if (result.status !== "review") return result;
    return settingsChanges.change(target, changes, { actor: { kind: "ui", id: "device:phone" },
      reason: "Update repository configuration", confirmationDigest: result.review!.digest });
  };
  const history = async (filter: Record<string, unknown> = {}) => {
    const entries: ChangeEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await settingsChanges.history({ limit: 50, ...filter, ...(cursor ? { cursor } : {}) }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[]; nextCursor?: string };
      entries.push(...page.entries);
      cursor = page.nextCursor;
    } while (cursor);
    return entries;
  };
  const macDocument = async () => JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
  const published = async (key: string, qualifier?: [string, string]) => {
    for (const event of broadcasts.filter(event => event.topic === "settings.changed")) {
      for (const id of (event.payload as { changeIds: string[] }).changeIds) {
        const entry = await record.find(id);
        if (entry?.key === key && (!qualifier || entry.qualifiers?.[qualifier[0] as "server"] === qualifier[1])) return true;
      }
    }
    return false;
  };
  return { root, tronHome, agentDir, trust, macTerminalKeys, registry, service, record, settingsModel, settingsChanges, broadcasts, pushes, published, outside, change, agentChange, history, macDocument, faux, modelRuntime, keychain, providerKeys };
}

async function applyAgainTool(f: Awaited<ReturnType<typeof fixture>>, changeId: string) {
  const tools: Array<{ execute: (...args: unknown[]) => Promise<{ details: { status: string } }> }> = [];
  const actor = { kind: "home" as const, id: "home-session", sessionId: "home-session" };
  createTronSettingsExtension(() => ({
    applyAgain: (id, input) => f.settingsChanges.applyAgain(id, { actor: { ...actor, toolCallId: input.toolCallId }, reason: input.reason }),
  }) as never, async () => undefined)({ registerTool: tool => { tools.push(tool as never); }, on: () => {} } as never);
  return (await tools[0]!.execute("apply-again", { action: "applyAgain", changeId, reason: "Restore Tron's value" },
    new AbortController().signal, () => {}, { hasUI: true })).details;
}

async function gitProject(root: string, name: string) {
  const project = join(root, name);
  await mkdir(join(project, ".pi"), { recursive: true });
  git(project, "init", "-q", "-b", "main");
  await writeFile(join(project, ".pi", "settings.json"), `${JSON.stringify({ transport: "sse" }, null, 4)}\n`);
  await writeFile(join(project, "README.md"), "fixture\n");
  git(project, "add", ".");
  git(project, "commit", "-q", "-m", "init");
  return project;
}

describe("settings guide", () => {
  caseIt("the guide the Gateway writes under the Tron home lists every key and record subject with its writers and tap", async owner => {
    const f = await fixture(owner);
    await writeSettingsGuide(f.tronHome, TEST_SETTINGS_SCHEMA);
    const guide = await readFile(settingsGuidePath(f.tronHome), "utf8");
    expect(settingsGuidePath(f.tronHome)).toBe(join(f.tronHome, "state", "settings", "guide.md"));
    const entries = new Map(guide.split("\n### ").slice(1).map(entry => [entry.slice(0, entry.indexOf("\n")), entry]));
    for (const key of KEYS) {
      const entry = entries.get(`\`${key.id}\`: ${key.label}`);
      expect(entry, key.id).toBeDefined();
      expect(entry, key.id).toContain(`- Writers: ${key.writers.join(", ")}`);
      expect(entry, key.id).toContain(`- Native tap: ${key.tap ?? "none"}`);
    }
    for (const subject of TEST_SETTINGS_SCHEMA.RECORD_SUBJECTS) expect(guide, subject.id).toContain(`### \`${subject.id}\`: ${subject.label}`);
    for (const action of ["resolve", "change", "history", "undo", "applyAgain", "inventory", "update"]) expect(guide).toContain(`\`${action}\``);
  });
});

describe("settings.change", () => {
  caseIt("persists a schema numeric map and rejects unoffered fields without erasing the current store", async owner => {
    const f = await fixture(owner);
    await f.change({ kind: "global" }, [{ key: "model.thinkingBudgets", layer: "global", op: "set", value: { low: 1_234 } }]);
    expect((await f.macDocument()).thinkingBudgets).toEqual({ low: 1_234 });
    await expect(f.change({ kind: "global" }, [{ key: "model.thinkingBudgets", layer: "global", op: "set", value: { unoffered: 3 } }]))
      .rejects.toMatchObject({ code: "invalid_request" });
    expect((await f.macDocument()).thinkingBudgets).toEqual({ low: 1_234 });
    const resolution = await f.service.invoke(client(), "settings.resolve", {
      target: { kind: "global" }, keys: ["model.thinkingBudgets"],
    }) as unknown as { keys: Array<{ value: unknown }> };
    expect(resolution.keys[0]).toMatchObject({ value: { low: 1_234 } });
    transcript.push({ case: "numeric-map-persistence", detail: resolution });
  });

  caseIt("refuses unauthorized bundles before review and discloses no credentials in a native preview", async owner => {
    const f = await fixture(owner);
    const actor = { actor: { kind: "home" as const, id: "home-fixture" }, reason: "Change the declared setting" };
    await expect(f.settingsChanges.change({ kind: "global" }, [
      { key: "run.retry.maxRetries", layer: "global", op: "set", value: 8 },
      { key: "context.rules.global", layer: "global", op: "set", value: false },
    ], { actor: { kind: "agent", id: "bundle-agent" }, reason: "Change the declared setting" }))
      .rejects.toMatchObject({ code: "invalid_request", message: "Global AGENTS.md cannot be changed by agent" });
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4 });
    expect(await f.history()).toEqual([]);
    const preview = await f.settingsChanges.change({ kind: "global" }, [
      { key: "tools.shell.commandPrefix", layer: "global", op: "set", value: "API_TOKEN=sk-fixturesecret123456789" },
    ], { ...actor, reason: "Use Bearer fixture-secret-token-123456789" });
    expect(preview).toMatchObject({ status: "review", review: { requiresTap: true } });
    expect(JSON.stringify(preview)).not.toContain("sk-fixturesecret123456789");
    expect(JSON.stringify(preview)).not.toContain("fixture-secret-token");
    expect(await f.history()).toEqual([]);
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4 });
  });

  caseIt("removing a source exclusion widens: Home needs the native card to re-enable an excluded extension or skill (#2583)", async owner => {
    const f = await fixture(owner);
    const ui = { actor: { kind: "ui" as const, id: "device:phone" }, reason: "Exclude the probes" };
    const home = { actor: { kind: "home" as const, id: "home-fixture" }, reason: "Re-enable the probes" };
    for (const [key, field, excluded] of [["sources.extensions", "extensions", "-builtin:codemode"], ["sources.skills", "skills", "!probe-*"]] as const) {
      expect(await f.settingsChanges.change({ kind: "global" }, [{ key, layer: "global", op: "set", value: [excluded, "~/kept"] }], ui))
        .toMatchObject({ status: "applied" });
      const removal = await f.settingsChanges.change({ kind: "global" }, [{ key, layer: "global", op: "set", value: ["~/kept"] }], home);
      expect(removal).toMatchObject({ status: "review", review: { requiresTap: true } });
      expect((await f.macDocument())[field]).toEqual([excluded, "~/kept"]);
      const narrowed = await f.settingsChanges.change({ kind: "global" }, [{ key, layer: "global", op: "set", value: [excluded] }], home);
      expect(narrowed).toMatchObject({ status: "applied", review: { requiresTap: false } });
      expect((await f.macDocument())[field]).toEqual([excluded]);
    }
  });

  caseIt("an agent reads its chat's inventory of hooks, packages, MCP status and model providers with credentials masked", async owner => {
    const f = await fixture(owner);
    const cwd = join(f.root, "inventory-chat");
    await mkdir(cwd);
    const slot = await f.registry.create(cwd);
    const model = f.faux.getModel();
    await slot.setModel(model.provider, model.id);
    const pkg = join(f.root, "inventory-package");
    await mkdir(pkg);
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "inventory-package", version: "1.0.0" }));
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), packages: [pkg] }));
    const markers = join(f.root, "inventory-markers");
    await mkdir(markers);
    const launched = join(markers, "stdio-launched");
    const disabledLaunched = join(markers, "disabled-launched");
    const resolved = join(markers, "credential-resolved");
    const mcpPath = join(f.agentDir, "mcp.json");
    const mcpDocument = { mcpServers: {} as Record<string, unknown> };
    mcpDocument.mcpServers["inventory-http"] = { url: "http://user:inventory-secret@127.0.0.1:1/mcp?token=inventory-query-secret" };
    mcpDocument.mcpServers["inventory-stdio"] = { command: "/bin/sh", args: ["-c", `touch ${launched}`] };
    mcpDocument.mcpServers["inventory-disabled"] = { command: "/bin/sh", args: ["-c", `touch ${disabledLaunched}`], enabled: false };
    mcpDocument.mcpServers["inventory-credential"] = { url: "http://127.0.0.1:1/credential", headers: { Authorization: `!touch ${resolved}; printf secret` } };
    mcpDocument.mcpServers["inventory-slash-userinfo"] = { url: "https://user:pa/ss@127.0.0.1:1/mcp" };
    await writeFile(mcpPath, JSON.stringify(mcpDocument, null, 2));
    await writeFile(join(f.agentDir, "models.json"), JSON.stringify({ providers: { "inventory-local": {
      baseUrl: "https://models.inventory.test/v1", api: "openai-completions", apiKey: "inventory-provider-secret",
      models: [{ id: "inventory-model-a" }, { id: "inventory-model-b" }] }, openai: { apiKey: "inventory-builtin-secret" } } }));
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("settings", { action: "inventory" }, { id: "inventory-tool" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await slot.prompt("Read the settings inventory");
    await waitFor(() => !slot.isBusy && !slot.hasActiveAgentRun || undefined, "settings inventory tool turn settled");
    const result = slot.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "inventory-tool");
    if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("No canonical settings tool result");
    expect(result.message.isError).not.toBe(true);
    const inventory = result.message.details as SettingsInventory;
    expect(inventory.hooks.extensions.find(extension => extension.name === "builtin:mcp")?.handlers).toContainEqual({ event: "session_start", count: 1 });
    expect(inventory.packages).toContainEqual(expect.objectContaining({ source: pkg, scope: "user" }));
    expect(existsSync(launched)).toBe(false);
    expect(existsSync(disabledLaunched)).toBe(false);
    expect(existsSync(resolved)).toBe(false);
    expect(inventory.mcp.servers).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "inventory-http", scope: "global", state: "configured", transport: "http" }),
      expect.objectContaining({ name: "inventory-stdio", scope: "global", state: "configured", transport: "stdio" }),
      expect.objectContaining({ name: "inventory-disabled", scope: "global", state: "disabled", enabled: false }),
      expect.objectContaining({ name: "inventory-credential", state: "configured", transport: "http" }),
    ]));
    expect(inventory.mcp.servers).not.toContainEqual(expect.objectContaining({ name: "inventory-slash-userinfo" }));
    expect(inventory.mcp.errors).toBe(1);
    expect(inventory.models).toEqual({ providers: [{ id: "inventory-local", host: "models.inventory.test", api: "openai-completions",
      models: ["inventory-model-a", "inventory-model-b"] }, { id: "openai", models: [] }], errors: 0 });
    await writeFile(join(f.agentDir, "models.json"), "{ not json");
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("settings", { action: "inventory" }, { id: "inventory-broken-models" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await slot.prompt("Read the settings inventory with a broken models.json");
    await waitFor(() => !slot.isBusy && !slot.hasActiveAgentRun || undefined, "broken models inventory turn settled");
    const broken = slot.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "inventory-broken-models");
    if (broken?.type !== "message" || broken.message.role !== "toolResult") throw new Error("No canonical broken-models inventory result");
    expect(broken.message.isError).not.toBe(true);
    expect((broken.message.details as SettingsInventory).models).toEqual({ providers: [], errors: 1 });
    expect((broken.message.details as SettingsInventory).mcp.servers.length).toBeGreaterThan(0);
    expect(JSON.stringify(inventory)).not.toMatch(/inventory-secret|inventory-query-secret|pa\/ss|user:|127\.0\.0\.1|secret/);
  });

  caseIt("an agent pages only its own settings history, never another chat's or the maintainer's rows", async owner => {
    const f = await fixture(owner);
    const cwd = join(f.root, "history-chat");
    await mkdir(cwd);
    const slot = await f.registry.create(cwd);
    const other = await f.registry.create(cwd);
    const model = f.faux.getModel();
    await slot.setModel(model.provider, model.id);
    await other.setModel(model.provider, model.id);
    let calls = 0;
    const turn = async (chat: typeof slot, input: Record<string, unknown>) => {
      const id = `history-tool-${++calls}`;
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", input, { id })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Done"),
      ]);
      await chat.prompt("Use the requested settings action");
      await waitFor(() => !chat.isBusy && !chat.hasActiveAgentRun || undefined, "settings history tool turn settled");
      const result = chat.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id);
      if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("No canonical settings tool result");
      return result.message;
    };
    const entriesOf = (message: { details?: unknown }) => (message.details as { entries: ChangeEntry[]; nextCursor?: string }).entries;
    const changeIdOf = (message: { details?: unknown }) => (message.details as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
    const ownRetry = await turn(slot, { action: "change", reason: "Reduce retry attempts", changes: [
      { key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 },
    ] });
    expect(ownRetry.isError).not.toBe(true);
    const ownId = changeIdOf(ownRetry);
    const otherSession = await turn(other, { action: "change", reason: "Another chat's session retries", changes: [
      { key: "run.retry.maxRetries", layer: "session", op: "set", value: 8 },
    ] });
    expect(otherSession.isError).not.toBe(true);
    const otherSessionId = changeIdOf(otherSession);
    const otherGlobal = await turn(other, { action: "change", reason: "Another chat's private backoff", changes: [
      { key: "run.retry.baseDelayMs", layer: "global", op: "set", value: 1_500 },
    ] });
    expect(otherGlobal.isError).not.toBe(true);
    const otherGlobalId = changeIdOf(otherGlobal);
    const maintainer = await f.change({ kind: "global" }, [{ key: "tools.shell.path", layer: "global", op: "set", value: "/bin/sh" }]);
    const maintainerId = maintainer.changes[0]!.changeId;
    const page = await turn(slot, { action: "history", key: "run.retry.maxRetries", limit: 1 });
    expect(page.isError).not.toBe(true);
    expect(entriesOf(page)).toHaveLength(1);
    expect(entriesOf(page)[0]).toMatchObject({ changeId: ownId, actor: { kind: "agent", sessionId: slot.id }, before: 4, after: 3 });
    const undone = await turn(slot, { action: "undo", changeId: ownId, reason: "Restore retry attempts" });
    expect(undone.isError).not.toBe(true);
    const undoId = changeIdOf(undone);
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4, baseDelayMs: 1_500 });
    expect((await f.history({ key: "run.retry.maxRetries" })).find(entry => entry.undoOf === ownId)).toMatchObject({ changeId: undoId, actor: { kind: "agent", sessionId: slot.id }, status: "applied", before: 3, after: 4 });
    expect(entriesOf(await turn(slot, { action: "history", key: "run.retry.maxRetries" })).map(entry => entry.changeId)).toEqual([undoId, ownId]);
    const latest = (await turn(slot, { action: "history", key: "run.retry.maxRetries", limit: 1 })).details as { entries: ChangeEntry[]; nextCursor: string };
    expect(latest.entries.map(entry => entry.changeId)).toEqual([undoId]);
    expect(latest.nextCursor).toBeTypeOf("string");
    const previous = await turn(slot, { action: "history", key: "run.retry.maxRetries", cursor: latest.nextCursor, limit: 1 });
    expect(entriesOf(previous).map(entry => entry.changeId)).toEqual([ownId]);
    expect((await turn(slot, { action: "history", reason: "Not a history parameter" })).isError).toBe(true);
    const everything = entriesOf(await turn(slot, { action: "history", limit: 200 }));
    const ids = everything.map(entry => entry.changeId);
    expect(ids).toContain(ownId);
    for (const foreign of [otherSessionId, otherGlobalId, maintainerId]) expect(ids).not.toContain(foreign);
    expect(everything.every(entry => entry.actor.sessionId === slot.id || entry.target.kind === "session" && entry.target.sessionId === slot.id)).toBe(true);
    expect(JSON.stringify(everything)).not.toContain("Another chat");
    const agentActor = { kind: "agent" as const, id: "history-agent", sessionId: slot.id };
    const retiredSecret = { changeId: "retired-private-entry", at: new Date().toISOString(), actor: agentActor, target: { kind: "session" as const, sessionId: slot.id },
      layer: "session" as const, key: "retired.apiToken", op: "set" as const, before: "sk-retired-old-secret", after: "sk-retired-new-secret", status: "applied" as const };
    const flaggedSecret = { changeId: "flagged-private-entry", at: new Date().toISOString(), actor: agentActor, target: { kind: "session" as const, sessionId: slot.id },
      layer: "session" as const, key: "run.retry.maxRetries", op: "set" as const, before: "sk-flagged-old-secret", after: "sk-flagged-new-secret", status: "applied" as const, redacted: true as const };
    await f.record.append([retiredSecret, flaggedSecret]);
    const privateView = JSON.stringify(entriesOf(await turn(slot, { action: "history", limit: 200 })));
    expect(privateView).not.toContain("sk-retired");
    expect(privateView).not.toContain("sk-flagged");
    expect(privateView).toContain("retired-private-entry");
    expect(JSON.stringify(await f.history({ key: "retired.apiToken" }))).not.toContain("sk-retired");
    expect(JSON.stringify(await f.history({ key: "run.retry.maxRetries" }))).not.toContain("sk-flagged");
    const otherView = entriesOf(await turn(other, { action: "history", limit: 200 })).map(entry => entry.changeId);
    expect(otherView).toEqual([otherGlobalId, otherSessionId]);
    const presented = entriesOf(await turn(other, { action: "history", key: "run.retry.baseDelayMs" }));
    expect(presented).toEqual([expect.objectContaining({ changeId: otherGlobalId,
      presentation: { label: expect.any(String), section: "run", actor: "A chat's agent", layer: "Global", display: { before: expect.any(String), after: expect.any(String) } } })]);
    const filtered = async (input: Record<string, unknown>) => entriesOf(await turn(other, { action: "history", ...input })).map(entry => entry.changeId);
    expect(await filtered({ layer: "session" })).toEqual([otherSessionId]);
    expect(await filtered({ layer: "global", section: "run", actor: "agent", status: "applied" })).toEqual([otherGlobalId]);
    expect(await filtered({ actor: "agents", section: "run" })).toEqual([otherGlobalId, otherSessionId]);
    expect(await filtered({ actor: "ui" })).toEqual([]);
    for (const [field, value] of [["actor", "unknown"], ["layer", "everywhere"], ["section", "unknown"], ["section", "advanced"]] as const) {
      const refused = await turn(other, { action: "history", [field]: value });
      expect(refused.isError).toBe(true);
      expect(refused.content.map(part => part.type === "text" ? part.text : "").join("")).toContain(`${field} must be one of`);
    }
  });

  caseIt("an agent undoes only its own settings changes and refuses another chat's session change with the exact message", async owner => {
    const f = await fixture(owner);
    const cwd = join(f.root, "undo-chat");
    await mkdir(cwd);
    const slot = await f.registry.create(cwd);
    const other = await f.registry.create(cwd);
    const model = f.faux.getModel();
    await slot.setModel(model.provider, model.id);
    await other.setModel(model.provider, model.id);
    let calls = 0;
    const turn = async (chat: typeof slot, input: Record<string, unknown>) => {
      const id = `undo-tool-${++calls}`;
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", input, { id })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Done"),
      ]);
      await chat.prompt("Use the requested settings action");
      await waitFor(() => !chat.isBusy && !chat.hasActiveAgentRun || undefined, "settings undo tool turn settled");
      const result = chat.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id);
      if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("No canonical settings tool result");
      return result.message;
    };
    const changeIdOf = (message: { details?: unknown }) => (message.details as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
    const text = (message: { content: Array<{ type: string; text?: string }> }) => message.content.map(part => part.type === "text" ? part.text : "").join("");
    const refusal = "An agent can undo only settings changes made by or in its own session";
    const ownRetry = await turn(slot, { action: "change", reason: "Reduce retry attempts", changes: [
      { key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 },
    ] });
    const otherSession = await turn(other, { action: "change", reason: "Another chat's session retries", changes: [
      { key: "run.retry.maxRetries", layer: "session", op: "set", value: 8 },
    ] });
    const refusedSession = await turn(slot, { action: "undo", changeId: changeIdOf(otherSession), reason: "Attempt cross-session undo" });
    expect(refusedSession.isError).toBe(true);
    expect(text(refusedSession)).toBe(refusal);
    expect((await f.service.invoke(client([other.id]), "settings.resolve", { target: { kind: "session", sessionId: other.id }, keys: ["run.retry.maxRetries"] }) as unknown as Resolution).keys[0]!.value).toBe(8);
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 3 });
    const undone = await turn(slot, { action: "undo", changeId: changeIdOf(ownRetry), reason: "Restore retry attempts" });
    expect(undone.isError).not.toBe(true);
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4 });
    const selfUndo = await turn(other, { action: "undo", changeId: changeIdOf(otherSession), reason: "Restore the other chat's retries" });
    expect(selfUndo.isError).not.toBe(true);
    expect((await f.service.invoke(client([other.id]), "settings.resolve", { target: { kind: "session", sessionId: other.id }, keys: ["run.retry.maxRetries"] }) as unknown as Resolution).keys[0]!.value).not.toBe(8);
  });

  caseIt("an agent refuses to undo another chat's Global change or the maintainer's, and its own Global change stays undoable", async owner => {
    const f = await fixture(owner);
    const cwd = join(f.root, "global-undo-chat");
    await mkdir(cwd);
    const slot = await f.registry.create(cwd);
    const other = await f.registry.create(cwd);
    const model = f.faux.getModel();
    await slot.setModel(model.provider, model.id);
    await other.setModel(model.provider, model.id);
    let calls = 0;
    const turn = async (chat: typeof slot, input: Record<string, unknown>) => {
      const id = `global-undo-tool-${++calls}`;
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("settings", input, { id })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Done"),
      ]);
      await chat.prompt("Use the requested settings action");
      await waitFor(() => !chat.isBusy && !chat.hasActiveAgentRun || undefined, "settings global undo tool turn settled");
      const result = chat.canonicalSessionEntries().find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id);
      if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("No canonical settings tool result");
      return result.message;
    };
    const changeIdOf = (message: { details?: unknown }) => (message.details as { changes: Array<{ changeId: string }> }).changes[0]!.changeId;
    const text = (message: { content: Array<{ type: string; text?: string }> }) => message.content.map(part => part.type === "text" ? part.text : "").join("");
    const refusal = "An agent can undo only settings changes made by or in its own session";
    const otherGlobal = await turn(other, { action: "change", reason: "Another chat's private backoff", changes: [
      { key: "run.retry.baseDelayMs", layer: "global", op: "set", value: 1_500 },
    ] });
    const ownGlobal = await turn(slot, { action: "change", reason: "This chat's retries", changes: [
      { key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 },
    ] });
    const maintainer = await f.change({ kind: "global" }, [{ key: "tools.shell.path", layer: "global", op: "set", value: "/bin/sh" }]);
    const refusedGlobal = await turn(slot, { action: "undo", changeId: changeIdOf(otherGlobal), reason: "Attempt another chat's global undo" });
    expect(refusedGlobal.isError).toBe(true);
    expect(text(refusedGlobal)).toBe(refusal);
    expect((await f.service.invoke(client(), "settings.resolve", { target: { kind: "global" }, keys: ["run.retry.baseDelayMs"] }) as unknown as Resolution).keys[0]!.value).toBe(1_500);
    const refusedMaintainer = await turn(slot, { action: "undo", changeId: maintainer.changes[0]!.changeId, reason: "Attempt maintainer undo" });
    expect(refusedMaintainer.isError).toBe(true);
    expect(text(refusedMaintainer)).toBe(refusal);
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 3, baseDelayMs: 1_500 });
    const undone = await turn(slot, { action: "undo", changeId: changeIdOf(ownGlobal), reason: "Restore this chat's retries" });
    expect(undone.isError).not.toBe(true);
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4, baseDelayMs: 1_500 });
  });

  caseIt("records every change once with actor and diff, undoes it, and refuses a stale undo", async owner => {
    const f = await fixture(owner);
    const applied = await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 6, expected: 4 }]);
    expect(applied.status).toBe("applied");
    expect(applied.changes[0]).toMatchObject({ before: 4, after: 6 });
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 6 });
    expect(f.broadcasts).toContainEqual({ topic: "settings.changed", payload: expect.objectContaining({ keys: ["run.retry.maxRetries"], layer: "global" }) });
    const [entry] = await f.history({ key: "run.retry.maxRetries" });
    expect(entry).toMatchObject({ actor: { kind: "ui", id: "device:phone" }, layer: "global", before: 4, after: 6, status: "applied",
      presentation: { label: "Retries", section: "run", actor: "You", layer: "Global", display: { before: "4 retries", after: "6 retries" } } });

    await expect(f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 9, expected: 4 }])).rejects.toMatchObject({ code: "conflict" });
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 6 });

    const undone = await maintainerChange(f.service, client(), "settings.undo", { commandId: commandId(), changeId: applied.changes[0]!.changeId }) as { changes: Array<{ changeId: string }> };
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4 });
    const undoEntry = (await f.history()).find(candidate => candidate.changeId === undone.changes[0]!.changeId);
    expect(undoEntry).toMatchObject({ undoOf: applied.changes[0]!.changeId, before: 6, after: 4 });

    const second = await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 8 }]);
    await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 10 }]);
    await expect(maintainerChange(f.service, client(), "settings.undo", { commandId: commandId(), changeId: second.changes[0]!.changeId }))
      .rejects.toMatchObject({ code: "conflict", details: { current: 10, after: 8,
        display: { current: "10 retries", after: "8 retries" } } });
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 10 });

    await expect(f.change({ kind: "global" }, [{ key: "setup.sessionDir", layer: "global", op: "set", value: "/elsewhere" }])).rejects.toMatchObject({ code: "invalid_request" });
    await f.record.append([{ ...entry!, changeId: "retired-key-entry", key: "retired.setting", actor: { kind: "outside", id: "fixture" }, before: "old", after: "new" }]);
    expect((await f.history({ key: "retired.setting" }))[0]).toMatchObject({ changed: true, redacted: true, presentation: { label: "retired.setting", actor: "Outside Tron", display: { before: "Hidden", after: "Changed" } } });
    expect(JSON.stringify(await f.history({ key: "retired.setting" }))).not.toContain("\"old\"");
    expect((await f.record.entry(entry!.changeId))?.entry).not.toHaveProperty("presentation");
    transcript.push({ case: "record, undo and redaction", detail: await f.history() });
  });

  caseIt("changes a live chat's Session scope through its slot lane and records it", async owner => {
    const f = await fixture(owner);
    const cwd = join(f.root, "chat");
    await mkdir(cwd);
    await f.trust.set(cwd, true);
    const slot = await f.registry.create(cwd);
    const first = f.faux.getModel("first")!;
    const second = f.faux.getModel("second")!;
    await slot.setModel(first.provider, first.id);
    const before = slot.snapshot();
    const result = await f.change({ kind: "session", sessionId: slot.id },
      [{ key: "model.ref[role=chat]", layer: "session", op: "set", value: { provider: second.provider, id: second.id } }],
      { fence: { runtimeGeneration: before.runtimeGeneration, model: before.model } }, client([slot.id]));
    expect(slot.snapshot().model).toEqual({ provider: second.provider, id: second.id });
    expect(result.changes[0]!.revision).toBe(slot.snapshot().revision);
    await expect(f.change({ kind: "session", sessionId: slot.id },
      [{ key: "model.thinking[role=chat]", layer: "session", op: "set", value: "low" }],
      { fence: { runtimeGeneration: "retired", model: before.model } }, client([slot.id]))).rejects.toMatchObject({ code: "conflict" });
    const entry = (await f.history({ key: "model.ref[role=chat]" }))[0]!;
    expect(entry).toMatchObject({ layer: "session", target: { kind: "session", sessionId: slot.id }, before: { provider: first.provider, id: first.id }, after: { provider: second.provider, id: second.id } });
    const failed = (await f.history({ status: "failed" }))[0]!;
    expect(failed).toMatchObject({ key: "model.thinking[role=chat]", status: "failed" });
    transcript.push({ case: "session scope", detail: { entry, failed } });
  });

  caseIt("rolls back every store when a change in the same request fails, leaving both unchanged", async owner => {
    const f = await fixture(owner);
    const homeDirectory = join(f.tronHome, "state", "home");
    await mkdir(homeDirectory, { recursive: true });
    await writeFile(join(homeDirectory, "profile.json"), "{}\n");
    await chmod(homeDirectory, 0o500);
    try {
      await expect(f.change({ kind: "home" }, [
        { key: "run.retry.maxRetries", layer: "global", op: "set", value: 7 },
        { key: "model.thinking[role=worker]", layer: "session", op: "set", value: "low" },
      ])).rejects.toBeDefined();
    } finally { await chmod(homeDirectory, 0o700); }
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 4 });
    expect(await readFile(join(homeDirectory, "profile.json"), "utf8")).toBe("{}\n");
    const failed = await f.history({ status: "failed" });
    expect(failed.map(entry => entry.key).sort()).toEqual(["model.thinking[role=worker]", "run.retry.maxRetries"]);
    expect(failed.find(entry => entry.key === "run.retry.maxRetries")!.failure).toContain("Rolled back");
    transcript.push({ case: "cross-store rollback", detail: failed });
  });

  caseIt("records the store whose compensating write failed instead of reporting it rolled back", async owner => {
    const f = await fixture(owner);
    const project = join(f.root, "rollback-refused");
    await mkdir(project);
    let trustWrites = 0;
    const changes = new SettingsChangePath(f.settingsModel, f.record, { setTrust: async (path, decision) => {
      trustWrites += 1;
      if (trustWrites > 1) throw new Error("trust store unavailable");
      return f.trust.set(path, decision);
    } });
    const request = [
      { key: "permissions.projectTrust", layer: "global", op: "set", value: true, qualifiers: { project } },
      { key: "model.thinking[role=worker]", layer: "session", op: "set", value: "low" },
    ] as Parameters<SettingsChangePath["change"]>[1];
    const context = { actor: { kind: "ui" as const, id: "device:phone" }, reason: "Trust the project and lower worker thinking" };
    const homeDirectory = join(f.tronHome, "state", "home");
    await mkdir(homeDirectory, { recursive: true });
    await writeFile(join(homeDirectory, "profile.json"), "{}\n");
    await chmod(homeDirectory, 0o500);
    try {
      await expect(changes.change({ kind: "home" }, request, context)).rejects.toMatchObject({ details: { outcomeUnknown: true } });
    } finally { await chmod(homeDirectory, 0o700); }
    expect(trustWrites).toBe(2);
    expect((await f.trust.inspect(project)).savedDecision).toBe(true);
    const failed = await f.history({ status: "failed" });
    expect(failed.find(entry => entry.key === "permissions.projectTrust")!.failure)
      .toBe("Not rolled back: the trust store refused its compensating write (trust store unavailable); it may still hold the new value");
  });

  caseIt("refuses every Project write without touching the repository, and badges its git state", async owner => {
    const f = await fixture(owner);
    const transport = (value: string) => [{ key: "run.transport", layer: "project", op: "set", value }] as Parameters<SettingsChangePath["change"]>[1];
    const clean = await gitProject(f.root, "clean");
    await f.trust.set(clean, true);
    const before = await readFile(join(clean, ".pi", "settings.json"), "utf8");
    for (const actor of ["agent", "ui"] as const) {
      const change = actor === "agent" ? f.agentChange({ kind: "project", cwd: clean }, transport("websocket"))
        : f.change({ kind: "project", cwd: clean }, transport("websocket"));
      await expect(change).rejects.toThrow("Project settings are read-only");
    }
    expect(await readFile(join(clean, ".pi", "settings.json"), "utf8")).toBe(before);
    expect(git(clean, "status", "--porcelain").trim()).toBe("");
    expect(await f.history({ key: "run.transport" })).toEqual([]);

    const localBadge = async (cwd: string) => ((await f.service.invoke(client(), "settings.resolve", { target: { kind: "project", cwd }, keys: ["run.transport"] })) as unknown as
      { keys: Array<{ badges: Array<{ label: string; detail?: string }> }> }).keys[0]!.badges.find(badge => badge.label === "Local only");
    const ignored = await gitProject(f.root, "ignored");
    await f.trust.set(ignored, true);
    git(ignored, "rm", "-q", "--cached", ".pi/settings.json");
    await writeFile(join(ignored, ".gitignore"), ".pi/\n");
    git(ignored, "add", ".gitignore");
    git(ignored, "commit", "-q", "-m", "ignore .pi");
    expect(await localBadge(ignored)).toMatchObject({ detail: "Project: .pi is ignored by git" });
    const plain = join(f.root, "plain");
    await mkdir(join(plain, ".pi"), { recursive: true });
    await writeFile(join(plain, ".pi", "settings.json"), `${JSON.stringify({ transport: "sse" })}\n`);
    await f.trust.set(plain, true);
    expect(await localBadge(plain)).toMatchObject({ detail: "Project: not in a git repository" });
    transcript.push({ case: "project writes refused", detail: await f.history({ key: "run.transport" }) });
  });

  caseIt("changes trust through the change path and undoes it", async owner => {
    const f = await fixture(owner);
    const project = join(f.root, "trusted");
    await mkdir(project);
    const granted = await f.change({ kind: "project", cwd: project }, [{ key: "permissions.projectTrust", layer: "global", op: "set", value: true }]);
    expect((await f.trust.inspect(project)).savedDecision).toBe(true);
    expect(f.broadcasts.some(event => event.topic === "trust.changed")).toBe(true);
    expect((await f.history({ key: "permissions.projectTrust" }))[0]).toMatchObject({ after: true, status: "applied" });
    await maintainerChange(f.service, client(), "settings.undo", { commandId: commandId(), changeId: granted.changes[0]!.changeId });
    expect((await f.trust.inspect(project)).savedDecision).toBeNull();

    const repository = await realpath(await gitProject(f.root, "rooted"));
    const subdirectory = join(repository, "packages", "app");
    await mkdir(subdirectory, { recursive: true });
    const rooted = await f.change({ kind: "global" }, [{ key: "permissions.projectTrust", layer: "global", op: "set", value: true, qualifiers: { project: subdirectory } }]);
    expect(rooted.changes[0]).toMatchObject({ qualifiers: { project: repository } });
    expect(await f.trust.inspect(subdirectory)).toMatchObject({ projectDir: repository, savedDecision: true });
    expect((await f.history({ key: "permissions.projectTrust" })).some(entry => entry.actor?.kind === "outside")).toBe(false);

    const parent = join(f.root, "workspace");
    const child = join(parent, "child");
    await mkdir(child, { recursive: true });
    await f.trust.set(parent, true);
    const trustRow = async () => (await f.service.invoke(client(), "settings.resolve", { target: { kind: "project", cwd: child }, keys: ["permissions.projectTrust"] }) as unknown as Resolution).keys[0]!;
    expect(await f.trust.inspect(child)).toMatchObject({ effectiveDecision: true });
    expect(await trustRow()).toMatchObject({ value: true, layer: "global" });
    const blocked = await f.change({ kind: "project", cwd: child }, [{ key: "permissions.projectTrust", layer: "global", op: "set", value: false }]);
    expect(await trustRow()).toMatchObject({ value: false });
    await maintainerChange(f.service, client(), "settings.undo", { commandId: commandId(), changeId: blocked.changes[0]!.changeId });
    expect((await f.trust.inspect(child)).savedDecision).toBe(true);
    expect(JSON.parse(await readFile(join(f.agentDir, "trust.json"), "utf8"))[await realpath(child)]).toBeUndefined();
  });

  caseIt("filters paged Changes by actor, layer and section without dropping older matches", async owner => {
    const f = await fixture(owner, { segmentEntries: 2 });
    const homeRun = await f.settingsChanges.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 2 }], {
      actor: { kind: "home", id: "home" }, reason: "Reduce retries",
    });
    await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 }]);
    const worker = await f.settingsChanges.change({ kind: "global" }, [{ key: "run.transport", layer: "global", op: "set", value: "sse" }], {
      actor: { kind: "worker", id: "worker", taskId: "task" }, reason: "Use streaming HTTP",
    });
    const profile = await f.settingsChanges.change({ kind: "home" }, [{ key: "model.thinking[role=worker]", layer: "session", op: "set", value: "low" }], {
      actor: { kind: "home", id: "home" }, reason: "Use less thinking for workers",
    });
    const ids = async (filter: Record<string, unknown>) => (await f.history(filter)).map(entry => entry.changeId);
    expect(await ids({ actor: "agents", section: "run" })).toEqual([worker.changes[0]!.changeId, homeRun.changes[0]!.changeId]);
    expect(await ids({ actor: "home", layer: "session", section: "workers" })).toEqual([profile.changes[0]!.changeId]);
    expect(await ids({ actor: "home", layer: "global", key: "run.retry.maxRetries", status: "applied" })).toEqual([homeRun.changes[0]!.changeId]);
    expect(await ids({ actor: "ui" })).toHaveLength(1);
    expect(await ids({})).toHaveLength(4);
    for (const filter of [{ actor: "unknown" }, { layer: "everywhere" }, { section: "unknown" }, { section: "advanced" }]) {
      await expect(f.settingsChanges.history(filter, { kind: "ui", id: "device:phone" })).rejects.toMatchObject({ code: "invalid_request" });
    }
    transcript.push({ case: "Changes filters", detail: await f.history({ actor: "agents" }) });
  });

  caseIt("bounds a sparse filtered history page to one segment and resumes without losing older matches", async owner => {
    const f = await fixture(owner, { segmentEntries: 2 });
    const first = await f.settingsChanges.change({ kind: "global" }, [{ key: "run.transport", layer: "global", op: "set", value: "sse" }], {
      actor: { kind: "home", id: "home" }, reason: "Prefer streaming HTTP",
    });
    for (let value = 0; value < 5; value += 1) {
      await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value }]);
    }
    const query = { key: "run.transport", limit: 50 };
    const newest = await f.settingsChanges.history(query, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[]; nextCursor?: string };
    expect(newest.entries).toEqual([]);
    expect(newest.nextCursor).toBeDefined();
    const middle = await f.settingsChanges.history({ ...query, cursor: newest.nextCursor! }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[]; nextCursor?: string };
    expect(middle.entries).toEqual([]);
    expect(middle.nextCursor).toBeDefined();
    const oldest = await f.settingsChanges.history({ ...query, cursor: middle.nextCursor! }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[]; nextCursor?: string };
    expect(oldest.entries.map(entry => entry.changeId)).toEqual([first.changes[0]!.changeId]);
    expect(oldest.nextCursor).toBeUndefined();
    expect((await f.history(query)).map(entry => entry.changeId)).toEqual([first.changes[0]!.changeId]);
    transcript.push({ case: "sparse filtered paging", detail: { newest, middle, oldest } });
  });

  caseIt("keeps every entry forever in bounded segments and pages through them", async owner => {
    const f = await fixture(owner, { segmentEntries: 5 });
    for (let value = 0; value < 23; value += 1) {
      await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: value % 20 }]);
    }
    const pages: number[] = [];
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.settingsChanges.history({ limit: 4, ...(cursor ? { cursor } : {}) }, { kind: "ui", id: "device:phone" }) as unknown as { entries: ChangeEntry[]; nextCursor?: string };
      pages.push(page.entries.length);
      seen.push(...page.entries.map(entry => entry.changeId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(23);
    expect(Math.max(...pages)).toBeLessThanOrEqual(4);
    const files = (await readdir(f.record.path)).filter(name => name.endsWith(".jsonl")).sort();
    expect(files).toHaveLength(5);
    for (const name of files) {
      expect((await readFile(join(f.record.path, name), "utf8")).trim().split("\n").length).toBeLessThanOrEqual(5);
    }
    const all = await f.history();
    expect(all[0]!.after).toBe(22 % 20);
    transcript.push({ case: "paging", detail: { pages, segments: files.length } });
  });
});

describe("outside changes", () => {
  type Row = { key: string; value: unknown; layer: string; badges: Array<{ label: string; detail?: string; action?: { kind: string; changeId?: string } }> };
  const rows = async (f: Awaited<ReturnType<typeof fixture>>, target: Record<string, unknown>, keys: string[]) =>
    (await f.service.invoke(client(), "settings.resolve", { target, keys }) as unknown as { keys: Row[] }).keys;
  const row = async (f: Awaited<ReturnType<typeof fixture>>, target: Record<string, unknown>, key: string) => (await rows(f, target, [key]))[0]!;
  const outsideEntries = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.history()).filter(entry => entry.status === "outside");
  const label = (r: Row, text: string) => r.badges.find(badge => badge.label === text);

  caseIt("Home's settings tool applies again the value Tron wrote after an outside edit replaced it", async owner => {
    const f = await fixture(owner);
    await row(f, { kind: "global" }, "run.retry.maxRetries");
    await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 6 }]);
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...await f.macDocument(), retry: { maxRetries: 9 } }));
    expect((await row(f, { kind: "global" }, "run.retry.maxRetries")).value).toBe(9);
    const outside = (await outsideEntries(f)).find(entry => entry.key === "run.retry.maxRetries")!;
    const tools: Array<{ execute: (...args: unknown[]) => Promise<{ details: { status: string } }> }> = [];
    const actor = { kind: "home" as const, id: "home-session", sessionId: "home-session" };
    const handlers: string[] = [];
    createTronSettingsExtension(() => ({
      applyAgain: (changeId, input) => f.settingsChanges.applyAgain(changeId, { actor: { ...actor, toolCallId: input.toolCallId }, reason: input.reason }),
    }) as never, async () => undefined, settingsGuidePath(f.tronHome))({ registerTool: tool => { tools.push(tool as never); }, on: (event: string) => { handlers.push(event); } } as never);
    expect(handlers).toEqual(["tool_call", "tool_result"]);
    const result = await tools[0]!.execute("apply-again", { action: "applyAgain", changeId: outside.changeId, reason: "Maintainer wants Tron's value back" },
      new AbortController().signal, () => {}, { hasUI: true });
    expect(result.details).toMatchObject({ status: "applied" });
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 6 });
    expect((await f.history())[0]).toMatchObject({ applyAgainOf: outside.changeId, after: 6, actor: { kind: "home" } });
  });

  caseIt("records one outside entry per hand-edited Global key, never Tron's own write, and catches rename-replace", async owner => {
    const f = await fixture(owner);
    await row(f, { kind: "global" }, "run.retry.maxRetries");

    await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 6 }]);
    expect(await outsideEntries(f)).toEqual([]);
    expect(label(await row(f, { kind: "global" }, "run.retry.maxRetries"), "Changed outside Tron")).toBeUndefined();

    const document = await f.macDocument();
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...document, retry: { maxRetries: 9 }, transport: "sse" }));
    const edited = await row(f, { kind: "global" }, "run.retry.maxRetries");
    await row(f, { kind: "global" }, "run.retry.maxRetries");
    const first = await outsideEntries(f);
    expect(first.map(entry => [entry.key, entry.before, entry.after, entry.actor.kind]).sort()).toEqual([
      ["run.retry.maxRetries", 6, 9, "outside"], ["run.transport", undefined, "sse", "outside"],
    ]);
    expect(edited.value).toBe(9);
    const changed = label(edited, "Changed outside Tron")!;
    expect(changed.detail).toBe("Global: 6 retries → 9 retries");
    expect(changed.action).toMatchObject({ kind: "applyAgain", changeId: first.find(entry => entry.key === "run.retry.maxRetries")!.changeId });
    expect(label(await row(f, { kind: "global" }, "run.transport"), "Changed outside Tron")!.action).toBeUndefined();

    const again = await applyAgainTool(f, changed.action!.changeId);
    expect(again.status).toBe("applied");
    expect((await f.macDocument()).retry).toEqual({ maxRetries: 6 });
    expect((await f.history())[0]).toMatchObject({ applyAgainOf: changed.action!.changeId, after: 6, actor: { kind: "home" } });
    expect(label(await row(f, { kind: "global" }, "run.retry.maxRetries"), "Changed outside Tron")).toBeUndefined();
    await expect(applyAgainTool(f, changed.action!.changeId)).rejects.toMatchObject({ code: "conflict" });

    const temporary = join(f.agentDir, "settings.json.swp");
    await writeFile(temporary, JSON.stringify({ ...(await f.macDocument()), retry: { maxRetries: 2 } }));
    await rename(temporary, join(f.agentDir, "settings.json"));
    expect((await row(f, { kind: "global" }, "run.retry.maxRetries")).value).toBe(2);
    expect((await outsideEntries(f)).filter(entry => entry.key === "run.retry.maxRetries").map(entry => entry.after)).toEqual([2, 9]);

    transcript.push({ case: "outside mac", detail: await outsideEntries(f) });
  });

  caseIt("an observed state persisted before a key was retired records no outside entry or mark for it", async owner => {
    const f = await fixture(owner);
    const retired = (key: string) => instanceId(key, {});
    const baseline = (await f.macDocument()).retry as { maxRetries: number };
    await mkdir(dirname(f.outside.path), { recursive: true });
    await writeFile(f.outside.path, JSON.stringify({ version: 1, stores: { global: {
      digest: "stale",
      values: {
        [instanceId("run.retry.maxRetries", {})]: { key: "run.retry.maxRetries", value: baseline.maxRetries },
        [retired("run.httpProxy")]: { key: "run.httpProxy", hash: "a".repeat(64) },
        [retired("setup.sessionDir")]: { key: "setup.sessionDir", value: "/elsewhere" },
      },
      tron: { [retired("setup.sessionDir")]: "old-change" },
      outside: { [retired("run.httpProxy")]: { changeId: "old-outside", applyAgain: false, before: "Set", after: "Not set" } },
    } } }));
    await row(f, { kind: "global" }, "run.retry.maxRetries");
    await f.change({ kind: "global" }, [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 6 }]);
    expect(await outsideEntries(f)).toEqual([]);

    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), retry: { maxRetries: 9 } }));
    expect((await row(f, { kind: "global" }, "run.retry.maxRetries")).value).toBe(9);
    expect((await outsideEntries(f)).map(entry => entry.key)).toEqual(["run.retry.maxRetries"]);
    const stored = JSON.parse(await readFile(f.outside.path, "utf8")).stores.global;
    expect([...Object.keys(stored.values), ...Object.keys(stored.outside), ...Object.keys(stored.tron)]
      .filter(instance => instance.startsWith("run.httpProxy") || instance.startsWith("setup.sessionDir"))).toEqual([]);
  });

  caseIt("a file event alone records and broadcasts each change without a tier push", async owner => {
    const f = await fixture(owner);
    f.outside.startWatching(() => {});
    await row(f, { kind: "global" }, "run.retry.maxRetries");
    await watcherDelivers(f.outside, f.agentDir);
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), retry: { maxRetries: 8 } }));
    await waitFor(() => f.broadcasts.some(event => event.topic === "settings.changed" && JSON.stringify(event.payload).includes("run.retry.maxRetries")), "the file event's settings.changed broadcast");
    expect((await f.record.page({ limit: 10 })).entries.map(entry => [entry.key, entry.status])).toEqual([["run.retry.maxRetries", "outside"]]);
    expect(f.pushes).toEqual([]);
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), packages: ["npm:outside-package"] }));
    await waitFor(() => f.published("sources.packages"), "the file event publishes sources.packages");
    expect(f.pushes).toEqual([]);
  });

  caseIt("a git project: owner edits, commits, a stash and a pull are outside changes Tron never offers to re-apply", async owner => {
    const f = await fixture(owner);
    const project = await gitProject(f.root, "repo");
    await f.trust.set(project, true);
    const target = { kind: "project" as const, cwd: project };
    const transport = async () => row(f, target, "run.transport");
    const write = (value: Record<string, unknown>) => writeFile(join(project, ".pi", "settings.json"), `${JSON.stringify(value, null, 4)}\n`);
    await transport();
    const baseline = (await outsideEntries(f)).length;

    await write({ transport: "websocket" });
    const edited = await transport();
    expect(edited.value).toBe("websocket");
    expect(label(edited, "Uncommitted")).toBeDefined();
    expect(label(edited, "Changed outside Tron")?.action).toBeUndefined();
    expect((await outsideEntries(f)).length).toBe(baseline + 1);
    git(project, "commit", "-q", "-am", "transport");
    const committed = await transport();
    expect(committed.value).toBe("websocket");
    expect(label(committed, "Uncommitted")).toBeUndefined();
    expect((await outsideEntries(f)).length).toBe(baseline + 1);
    await write({ transport: "auto" });
    await transport();
    git(project, "stash", "-q");
    expect((await transport()).value).toBe("websocket");
    expect((await outsideEntries(f))[0]).toMatchObject({ key: "run.transport", before: "auto", after: "websocket", git: { branch: "main" } });
    git(project, "stash", "drop", "-q");

    const clone = join(f.root, "clone");
    git(f.root, "clone", "-q", project, clone);
    await writeFile(join(clone, ".pi", "settings.json"), `${JSON.stringify({ transport: "auto", packages: ["npm:pulled"] }, null, 4)}\n`);
    git(clone, "commit", "-q", "-am", "upstream settings");
    const pushesBefore = f.pushes.length;
    git(project, "pull", "-q", "--ff-only", clone, "main");
    await transport();
    const pulled = (await outsideEntries(f)).filter(entry => entry.git?.head === git(project, "rev-parse", "HEAD").trim());
    expect(pulled.map(entry => entry.key).sort()).toEqual(["run.transport", "sources.packages"]);
    expect(await f.published("sources.packages")).toBe(true);
    expect(await f.published("run.transport")).toBe(true);
    expect(f.pushes.slice(pushesBefore)).toEqual([]);
    transcript.push({ case: "outside git", detail: await outsideEntries(f) });
  });
});

describe("outside changes to MCP servers and custom models", () => {
  const until = async (stage: string, done: () => boolean | Promise<boolean>) => {
    const started = performance.now();
    try {
      await waitFor(done, stage);
    } finally {
      transcript.push({ case: "outside mcp and models stage", detail: { stage, ms: Math.round(performance.now() - started) } });
    }
  };
  type Presented = ChangeEntry & { presentation: { label: string; section?: string; display: { before: string; after: string } } };
  const outsideEntries = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.history()).filter(entry => entry.status === "outside") as Presented[];
  const servers = async (f: Awaited<ReturnType<typeof fixture>>, params: Record<string, unknown>) =>
    ((await f.service.invoke(client(), "mcp.list", params)) as { servers: Array<{ name: string; scope: string }> }).servers.map(server => `${server.scope}:${server.name}`).sort();
  const writeJson = async (path: string, value: unknown) => {
    await writeFile(`${path}.swp`, `${JSON.stringify(value, null, 2)}\n`);
    await rename(`${path}.swp`, path);
  };
  const stagedFixture = async (owner: CaseOwner) => {
    const f = await fixture(owner);
    const invoke = f.service.invoke.bind(f.service);
    f.service.invoke = (async (client: ClientContext, method: string, params: unknown) => {
      const started = performance.now();
      try { return await invoke(client, method, params as never); }
      finally { transcript.push({ case: "outside mcp and models stage", detail: { stage: `invoke ${method}`, ms: Math.round(performance.now() - started) } }); }
    }) as typeof f.service.invoke;
    f.outside.startWatching(() => {});
    await watcherDelivers(f.outside, f.agentDir);
    return f;
  };

  caseEach(["mcp-auth.json", "coalesced.lock"])("reconciles missed global MCP drift from the directory hint %s (#1900)", async (filename, owner) => {
    const f = await fixture(owner);
    const target = join(f.root, "shared-mcp.json");
    await writeFile(target, JSON.stringify({ mcpServers: {} }));
    await symlink(target, join(f.agentDir, "mcp.json"));
    await f.service.invoke(client(), "settings.resolve", { target: { kind: "global" } });
    const failures: string[] = [];
    const filenames: string[] = [];
    f.outside.startWatching(error => { failures.push(String(error)); });
    const native = f.outside as unknown as { watchers: Map<string, import("node:fs").FSWatcher>; timers: Map<string, NodeJS.Timeout>; reconciliations: Set<Promise<void>> };
    for (const watcher of native.watchers.values()) {
      watcher.on("change", (_event, name) => { filenames.push(String(name)); });
    }
    const hint = async () => { await writeFile(join(f.agentDir, filename), "{}\n"); };
    try {
      await waitFor(async () => { await hint(); return filenames.includes(filename); }, "the native auth-file directory event");
      await waitFor(() => native.timers.size === 0 && native.reconciliations.size === 0, "initial native rescans settle before controlled drift");
      filenames.length = 0;
      await writeFile(target, JSON.stringify({ mcpServers: { "missed-write": { command: "echo", args: ["fixture"] } } }));
      await waitFor(async () => {
        await hint();
        return f.published("tools.mcp.server", ["server", "missed-write"]);
      }, "an unclassified directory event publishes the missed MCP change");
      const entries = (await f.history()).filter(entry => entry.actor.kind === "outside");
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ key: "tools.mcp.server", qualifiers: { server: "missed-write" }, status: "outside", redacted: true });
      expect(failures).toEqual([]);
    } finally {
      transcript.push({ case: "coalesced global directory hint", detail: { filename, filenames, broadcasts: f.broadcasts, failures } });
    }
  }, 30_000);

  caseIt("records global Mac mcp.json edits per server by digest, pushes, refreshes the MCP owner, and never records Tron's own writes", async owner => {
    const f = await stagedFixture(owner);
    await f.service.invoke(client(), "settings.resolve", { target: { kind: "global" }, keys: ["run.transport"] });
    const baseline = (await outsideEntries(f)).length;

    await f.change({ kind: "global" }, [{ key: "tools.mcp.server", qualifiers: { server: "tron-added" }, layer: "global", op: "set", value: { url: "http://127.0.0.1:1/tron" } }]);
    expect(f.broadcasts).toContainEqual({ topic: "mcp.changed", payload: { scope: "global" } });
    await f.service.invoke(client(), "settings.resolve", { target: { kind: "global" }, keys: ["run.transport"] });
    expect((await outsideEntries(f)).length).toBe(baseline);
    expect(await servers(f, { scope: "global" })).toEqual(["global:tron-added"]);

    const globalMcp = join(f.agentDir, "mcp.json");
    const current = JSON.parse(await readFile(globalMcp, "utf8")) as { mcpServers: Record<string, unknown> };
    await writeJson(globalMcp, { ...current, mcpServers: { ...current.mcpServers, "hand-added": { url: "http://127.0.0.1:1/hand", headers: { Authorization: "Bearer outside-secret" } } } });
    await until("publication: MCP server hand-added", () => f.published("tools.mcp.server", ["server", "hand-added"]));
    const added = (await outsideEntries(f))[0]!;
    expect(added).toMatchObject({ key: "tools.mcp.server", qualifiers: { server: "hand-added" }, op: "set", added: true, redacted: true,
      layer: "global", target: { kind: "global" }, actor: { kind: "outside", id: globalMcp },
      presentation: { label: "MCP server hand-added", section: "tools", display: { before: "Not configured", after: "Added" } } });
    expect(f.pushes).toEqual([]);
    expect(f.broadcasts.filter(event => event.topic === "mcp.changed").length).toBe(2);
    expect(JSON.stringify(await f.history())).not.toContain("outside-secret");
    await expect(f.service.invoke(client(), "settings.undo", { commandId: commandId(), changeId: added.changeId }))
      .rejects.toMatchObject({ code: "conflict", message: "This change is not undoable; inspect it with its owner" });
    await expect(applyAgainTool(f, added.changeId))
      .rejects.toMatchObject({ code: "conflict", message: "A hidden value cannot be applied again: it was never recorded" });
    expect(await readFile(f.outside.path, "utf8")).not.toContain("outside-secret");
    expect(await servers(f, { scope: "global" })).toEqual(["global:hand-added", "global:tron-added"]);
    const afterAdd = JSON.parse(await readFile(globalMcp, "utf8")) as { mcpServers: Record<string, unknown> };
    delete afterAdd.mcpServers["tron-added"];
    await writeJson(globalMcp, afterAdd);
    await f.service.invoke(client(), "settings.resolve", { target: { kind: "global" }, keys: ["run.transport"] });
    expect((await outsideEntries(f))[0]).toMatchObject({ key: "tools.mcp.server", qualifiers: { server: "tron-added" }, op: "unset",
      presentation: { display: { before: "Configured", after: "Removed" } } });

    const beforeTron = JSON.parse(await readFile(globalMcp, "utf8")) as { mcpServers: Record<string, unknown> };
    await writeJson(globalMcp, { ...beforeTron, mcpServers: { ...beforeTron.mcpServers, "edited-before-tron": { url: "http://127.0.0.1:1/before" } } });
    await f.change({ kind: "global" }, [{ key: "tools.mcp.server", qualifiers: { server: "tron-second" }, layer: "global", op: "set", value: { url: "http://127.0.0.1:1/second" } }]);
    await f.service.invoke(client(), "settings.resolve", { target: { kind: "global" }, keys: ["run.transport"] });
    const aroundTron = await outsideEntries(f);
    expect(aroundTron.filter(entry => entry.qualifiers?.server === "edited-before-tron").map(entry => entry.op)).toEqual(["set"]);
    expect(aroundTron.some(entry => entry.qualifiers?.server === "tron-second")).toBe(false);
    expect((await f.history({ section: "tools" })).some(entry => entry.key === "tools.mcp.server")).toBe(true);
    transcript.push({ case: "outside mcp and models", detail: await outsideEntries(f) });
  });

  caseIt("broadcasts one mcp.changed when Home's settings tool proposes an MCP server and the native card approves it", async owner => {
    const f = await stagedFixture(owner);
    const tools: Array<{ execute: (...args: unknown[]) => Promise<{ details: { status: string } }> }> = [];
    const settingsExtension = createTronSettingsExtension(() => ({
      resolve: async () => { throw new Error("resolve is not used in this proof"); },
      change: (changes, input) => f.settingsChanges.change({ kind: "global" }, changes, {
        actor: { kind: "home", id: "home-session", sessionId: "home-session", toolCallId: input.toolCallId },
        reason: input.reason, ...(input.confirm ? { confirm: input.confirm } : {}),
      }),
    }), async ({ apply }) => apply({ deviceId: "device:phone", commandId: "command-mcp-tool" }), settingsGuidePath(f.tronHome));
    const handlers: string[] = [];
    settingsExtension({ registerTool: tool => { tools.push(tool as never); }, on: (event: string) => { handlers.push(event); } } as never);
    expect(handlers).toEqual(["tool_call", "tool_result"]);
    const [tool] = tools;
    const requests = [{ key: "tools.mcp.server", qualifiers: { server: "home-docs" }, layer: "global", op: "set", value: { command: "npx", args: ["-y", "@acme/docs-mcp"] } }];
    const result = await tool!.execute("call-mcp", { action: "change", changes: requests, reason: "Maintainer asked for the docs server" },
      new AbortController().signal, () => {}, { hasUI: true });
    expect(result.details).toMatchObject({ status: "applied" });
    expect(f.broadcasts.filter(event => event.topic === "mcp.changed")).toEqual([{ topic: "mcp.changed", payload: { scope: "global" } }]);
    expect(JSON.parse(await readFile(join(f.agentDir, "mcp.json"), "utf8")).mcpServers["home-docs"]).toEqual({ command: "npx", args: ["-y", "@acme/docs-mcp"] });
    const [applied] = await f.history({ key: "tools.mcp.server" });
    expect(applied).toEqual(expect.objectContaining({ status: "applied", qualifiers: { server: "home-docs" } }));
    await maintainerChange(f.service, client(), "settings.undo", { commandId: commandId(), changeId: applied!.changeId });
    expect(JSON.parse(await readFile(join(f.agentDir, "mcp.json"), "utf8")).mcpServers["home-docs"]).toBeUndefined();
  });

  caseIt("an agent-requested Mac Terminal key applies only when the device it names accepts the card", async owner => {
    const f = await fixture(owner);
    const key = macTerminalSampleKey();
    const request = [{ key: "permissions.macTerminalKey", qualifiers: { device: ENROLLED_IPHONE }, layer: "global", op: "set", value: key }] as const;
    const accepted = (deviceId: string) => f.settingsChanges.change({ kind: "global" }, request, {
      actor: { kind: "agent", id: "terminal-agent" }, reason: "Enroll the iPhone's Mac Terminal key",
      confirm: async (_review, apply) => apply({ deviceId, commandId: commandId() }),
    });
    await expect(accepted("00000000-0000-4000-8000-000000000002")).rejects.toMatchObject({ code: "invalid_request", message: "Only the iPhone a Mac Terminal key names can accept its card" });
    expect((await f.macTerminalKeys.read())[ENROLLED_IPHONE]).toBeUndefined();
    await expect(accepted(ENROLLED_IPHONE)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("private SSH service") });
    expect((await f.macTerminalKeys.read())[ENROLLED_IPHONE]).toBeUndefined();
  });

  caseIt("the app manages a bearer-token MCP server only through settings.change, holding a Keychain reference and never the token", async owner => {
    const f = await fixture(owner);
    const token = "b1-bearer-never-stored";
    const stored = await f.service.invoke(client(), "mcp.token.set", { commandId: commandId(), server: "bearer-docs", token }) as Record<string, unknown>;
    const reference = { source: "keychain", service: "tron.mcp", account: "tron-mcp-bearer-docs", format: "bearer" };
    expect(stored).toEqual({ server: "bearer-docs", reference });
    expect(f.keychain).toEqual([token]);
    const server = (value: Record<string, unknown>) => [{ key: "tools.mcp.server", qualifiers: { server: "bearer-docs" }, layer: "global", op: "set", value }];
    const added = { url: "https://docs.example.test/mcp", headers: { Authorization: reference } };
    const mcpPath = join(f.agentDir, "mcp.json");
    for (const changes of [server({ ...added, description: "Docs; password: hunter2024" }), server({ ...added, enabled: false, description: "Docs; password: hunter2024" })]) {
      await expect(f.change({ kind: "global" }, changes, { dryRun: true })).resolves.toMatchObject({ status: "failed" });
      await expect(f.change({ kind: "global" }, changes)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(readFile(mcpPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const preview = await f.change({ kind: "global" }, server(added), { dryRun: true });
    expect(preview).toMatchObject({ status: "applied", review: { requiresTap: true } });
    expect(preview.review!.items[0]!.exact).toContain("tron-mcp-bearer-docs");
    expect(await f.change({ kind: "global" }, server(added), { confirmationDigest: preview.review!.digest })).toMatchObject({ status: "applied" });
    expect(JSON.parse(await readFile(mcpPath, "utf8")).mcpServers["bearer-docs"]).toEqual(added);
    expect(f.broadcasts).toContainEqual({ topic: "mcp.changed", payload: { scope: "global" } });
    const disabled = { ...added, enabled: false };
    expect((await f.change({ kind: "global" }, server(disabled), { dryRun: true })).review).toMatchObject({ requiresTap: false });
    await f.change({ kind: "global" }, server(disabled));
    const listed = await f.service.invoke(client(), "mcp.list", { scope: "global" }) as { servers: Array<Record<string, unknown>> };
    expect(listed.servers).toEqual([expect.objectContaining({ name: "bearer-docs", enabled: false, value: disabled })]);
    expect((await f.change({ kind: "global" }, server(added), { dryRun: true })).review).toMatchObject({ requiresTap: true });
    for (const foreign of [{ ...reference, account: "tron-mcp-other" }, { ...reference, service: "login" }, `Bearer ${token}`]) {
      await expect(f.change({ kind: "global" }, server({ ...disabled, headers: { Authorization: foreign } })))
        .rejects.toMatchObject({ code: "invalid_request" });
    }
    await f.change({ kind: "global" }, [{ key: "tools.mcp.server", qualifiers: { server: "bearer-docs" }, layer: "global", op: "unset" }]);
    expect(JSON.parse(await readFile(mcpPath, "utf8")).mcpServers).toEqual({});
    for (const method of ["mcp.add", "mcp.remove", "mcp.update"]) {
      await expect(f.service.invoke(client(), method, { commandId: commandId(), scope: "global", server: "bearer-docs", transport: "http", url: added.url, enabled: true }))
        .rejects.toMatchObject({ code: "not_found", message: `Unknown gateway method: ${method}` });
    }
    expect(JSON.parse(await readFile(mcpPath, "utf8")).mcpServers).toEqual({});
    expect(JSON.stringify([await f.history(), await readFile(mcpPath, "utf8"), f.broadcasts, stored])).not.toContain(token);
  });

  caseIt("records Project mcp.json edits from a late .pi watch, a Git pull, and the Project MCP owner under the Project root", async owner => {
    const f = await stagedFixture(owner);
    const project = await gitProject(f.root, "mcp-repo");
    const subdirectory = join(project, "packages", "app");
    await mkdir(subdirectory, { recursive: true });
    await f.trust.set(project, true);
    const projectTarget = { kind: "project", cwd: subdirectory };
    await f.service.invoke(client(), "settings.resolve", { target: projectTarget, keys: ["run.transport"] });

    const late = join(f.root, "late-pi");
    await mkdir(late);
    await mkdir(join(f.root, "fsevents-probe"));
    const fsEvents = fsEventsProbe(join(f.root, "fsevents-probe"));
    try {
      await f.trust.set(late, true);
      await f.service.invoke(client(), "settings.resolve", { target: { kind: "project", cwd: late }, keys: ["run.transport"] });
      await fsEvents.live();
      await mkdir(join(late, ".pi"));
      await writeJson(join(late, ".pi", "mcp.json"), { mcpServers: { first: { url: "http://127.0.0.1:1/first" } } });
      await until("publication: MCP server first", () => f.published("tools.mcp.server", ["server", "first"]));
      await fsEvents.live();
      await writeJson(join(late, ".pi", "mcp.json"), { mcpServers: { first: { url: "http://127.0.0.1:1/first" }, second: { url: "http://127.0.0.1:1/second" } } });
      await until("publication: MCP server second", () => f.published("tools.mcp.server", ["server", "second"]));
      expect(await f.published("tools.mcp.server", ["server", "second"])).toBe(true);

      const chat = await f.registry.create(subdirectory);
      expect(chat.cwd).toBe(await realpath(subdirectory));
      expect(chat.projectDir).toBe(await realpath(project));
      await fsEvents.live();
      await writeJson(join(project, ".pi", "mcp.json"), { mcpServers: { "project-tron": { url: "http://127.0.0.1:1/project" } } });
      await until("publication: MCP server project-tron", () => f.published("tools.mcp.server", ["server", "project-tron"]));
    } finally {
      fsEvents.close();
    }
    await expect(readFile(join(subdirectory, ".pi", "mcp.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    git(project, "add", ".pi/mcp.json");
    git(project, "commit", "-q", "-m", "project mcp");
    const beforePull = (await outsideEntries(f)).length;
    await f.service.invoke(client(), "settings.resolve", { target: projectTarget, keys: ["run.transport"] });
    expect((await outsideEntries(f)).length).toBe(beforePull);
    const clone = join(f.root, "mcp-clone");
    git(f.root, "clone", "-q", project, clone);
    const cloned = JSON.parse(await readFile(join(clone, ".pi", "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
    await writeFile(join(clone, ".pi", "mcp.json"), `${JSON.stringify({ ...cloned, mcpServers: { ...cloned.mcpServers, pulled: { command: "/usr/bin/false" } } }, null, 2)}\n`);
    git(clone, "commit", "-q", "-am", "add pulled server");
    const pushesBefore = f.pushes.length;
    git(project, "pull", "-q", "--ff-only", clone, "main");
    await f.service.invoke(client(), "settings.resolve", { target: projectTarget, keys: ["run.transport"] });
    const pulled = (await outsideEntries(f))[0]!;
    expect(pulled).toMatchObject({ key: "tools.mcp.server", qualifiers: { server: "pulled" }, added: true, layer: "project",
      target: { kind: "project", cwd: await realpath(project) }, git: { path: ".pi/mcp.json", head: git(project, "rev-parse", "HEAD").trim(), branch: "main" } });
    await until("publication: MCP server pulled", () => f.published("tools.mcp.server", ["server", "pulled"]));
    expect(f.pushes.slice(pushesBefore)).toEqual([]);
    expect(f.broadcasts).toContainEqual({ topic: "mcp.changed", payload: { scope: "project", projectDir: await realpath(project) } });
    expect(await servers(f, { scope: "project", cwd: subdirectory })).toEqual(expect.arrayContaining(["project:project-tron", "project:pulled"]));
    transcript.push({ case: "outside mcp and models", detail: await outsideEntries(f) });
  });

  caseIt("writes custom model providers through the change path, refreshes the catalog, and never records, previews or echoes a credential", async owner => {
    const f = await stagedFixture(owner);
    const global = { kind: "global" as const };
    const modelsPath = join(f.agentDir, "models.json");
    const provider = { baseUrl: "https://tron-models.invalid/v1", api: "openai-completions", models: [{ id: "m" }] };
    const set = (id: string, value: unknown) => ({ key: "accounts.models.provider", qualifiers: { provider: id }, layer: "global" as const, op: "set" as const, value });
    const providers = async () => (JSON.parse(await readFile(modelsPath, "utf8")) as { providers: Record<string, unknown> }).providers;
    const home = { actor: { kind: "home" as const, id: "home" }, reason: "Add the custom model endpoint" };
    await expect(f.settingsChanges.change(global, [set("tron-provider", provider)], { actor: { kind: "agent", id: "chat" }, reason: "Try" }))
      .rejects.toMatchObject({ code: "invalid_request" });
    const review = await f.settingsChanges.change(global, [set("tron-provider", provider)], home);
    expect(review).toMatchObject({ status: "review", review: { requiresTap: true } });
    expect(review.review!.items[0]!.exact).toContain("https://tron-models.invalid/v1");
    expect(await readFile(modelsPath, "utf8").catch(() => undefined)).toBeUndefined();
    expect(await f.settingsChanges.change(global, [set("tron-provider", provider)], { ...home, actor: { kind: "ui", id: "device:phone" }, confirmationDigest: review.review!.digest }))
      .toMatchObject({ status: "applied" });
    expect(await providers()).toEqual({ "tron-provider": provider });
    expect(f.modelRuntime.getModel("tron-provider", "m")).toBeDefined();
    await f.settingsModel.resolve(global);
    expect((await outsideEntries(f)).filter(entry => entry.qualifiers?.provider === "tron-provider")).toEqual([]);
    const secret = "sk-provider-never-echoed";
    const ui = { actor: { kind: "ui" as const, id: "device:phone" }, reason: "Edit the custom model endpoint" };
    for (const value of [{ ...provider, apiKey: secret }, { ...provider, headers: { Authorization: `Bearer ${secret}` } }, { ...provider, baseUrl: `https://user:${secret}@tron-models.invalid/v1` }]) {
      const error = await f.settingsChanges.change(global, [set("new-provider", value)], ui).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "invalid_request" });
      expect(String((error as Error).message)).not.toContain(secret);
    }
    expect(await providers()).toEqual({ "tron-provider": provider });
    const saved = await providers();
    const beforeModels = (await outsideEntries(f)).length;
    await writeJson(modelsPath, { providers: { ...saved, "hand-provider": { ...provider, baseUrl: "https://hand-models.invalid/v1", apiKey: secret } } });
    await f.settingsModel.resolve(global);
    await until("publication: custom model provider hand-provider", () => f.published("accounts.models.provider", ["provider", "hand-provider"]));
    expect((await outsideEntries(f)).length).toBe(beforeModels + 1);
    expect((await outsideEntries(f))[0]).toMatchObject({ key: "accounts.models.provider", qualifiers: { provider: "hand-provider" }, added: true,
      presentation: { label: "Custom model provider hand-provider", section: "accounts" } });
    const handBytes = await readFile(modelsPath, "utf8");
    for (const request of [set("hand-provider", { ...provider, baseUrl: "https://elsewhere.invalid/v1" }), { key: "accounts.models.provider", qualifiers: { provider: "hand-provider" }, layer: "global" as const, op: "unset" as const }]) {
      const error = await f.settingsChanges.change(global, [request], ui).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "conflict" });
      expect(String((error as Error).message)).not.toContain(secret);
    }
    expect(await readFile(modelsPath, "utf8")).toBe(handBytes);
    expect(JSON.stringify(await f.history())).not.toContain(secret);
    const created = (await f.history()).find(entry => entry.key === "accounts.models.provider" && entry.qualifiers?.provider === "tron-provider" && entry.status === "applied")!;
    expect(await f.settingsChanges.undo(created.changeId, { actor: { kind: "home", id: "home" }, reason: "Undo the endpoint" })).toMatchObject({ status: "applied" });
    expect(await providers()).toEqual({ "hand-provider": { ...provider, baseUrl: "https://hand-models.invalid/v1", apiKey: secret } });
    transcript.push({ case: "outside mcp and models", detail: await outsideEntries(f) });
  });
  caseIt("audits outside pi-subagents settings and agent files, and writes them through the typed change path", async owner => {
    const f = await stagedFixture(owner);
    const global = { kind: "global" as const };
    const agentsDir = join(f.agentDir, "agents");
    const scout = "---\nname: scout\ndescription: Fast recon\n---\n\nRead before you write.\n";
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), subagents: { disableBuiltins: true } }));
    await until("publication: outside subagents settings", () => f.published("subagents.settings"));
    expect((await outsideEntries(f)).find(entry => entry.key === "subagents.settings")).toMatchObject({ op: "set", after: { disableBuiltins: true }, actor: { kind: "outside" } });
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(agentsDir, "scout.md"), scout);
    await until("publication: outside subagent definition", () => f.published("subagents.agent", ["agent", "scout"]));
    expect((await outsideEntries(f)).find(entry => entry.key === "subagents.agent")).toMatchObject({ qualifiers: { agent: "scout" }, added: true, redacted: true,
      presentation: { label: "Subagent definition scout", section: "workers" } });
    await writeFile(join(agentsDir, "scout.md"), scout.replace("Read before", "Always read before"));
    await until("publication: outside subagent edit", async () => (await outsideEntries(f)).filter(entry => entry.key === "subagents.agent").length === 2);

    const home = { actor: { kind: "home" as const, id: "home" }, reason: "Add a reviewer subagent" };
    const reviewer = { key: "subagents.agent", qualifiers: { agent: "reviewer" }, layer: "global" as const, op: "set" as const, value: "---\nname: reviewer\ndescription: Reviews changes\n---\n\nReview.\n" };
    await expect(f.settingsChanges.change(global, [reviewer], { actor: { kind: "agent", id: "chat" }, reason: "Try" })).rejects.toMatchObject({ code: "invalid_request" });
    for (const value of ["no frontmatter", "---\nname: other\ndescription: d\n---\n", "---\nname: reviewer\ndescription: d\napiKey: x\n---\n", "---\nname: reviewer\n---\n\nReview.\n"]) {
      await expect(f.settingsChanges.change(global, [{ ...reviewer, value }], home)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const review = await f.settingsChanges.change(global, [reviewer], home);
    expect(review).toMatchObject({ status: "review", review: { requiresTap: true } });
    expect(await f.settingsChanges.change(global, [reviewer], { ...home, actor: { kind: "ui", id: "device:phone" }, confirmationDigest: review.review!.digest }))
      .toMatchObject({ status: "applied" });
    expect(await readFile(join(agentsDir, "reviewer.md"), "utf8")).toBe(reviewer.value);
    const settings = { key: "subagents.settings", layer: "global" as const, op: "set" as const, value: { disableBuiltins: false, defaultThinking: "low" } };
    await expect(f.settingsChanges.change(global, [{ ...settings, value: { agentOverrides: { worker: { env: { API_TOKEN: "x" } } } } }], home)).rejects.toMatchObject({ code: "invalid_request" });
    for (const value of [{ unknownField: 1 }, { agentOverrides: { worker: "x" } }, { agentOverrides: { worker: { tools: "all" } } },
      { machines: { mini: { env: { HOME: "/x" } } } }, { watchdog: { unknown: 1 } }, { modelScope: { enforce: true } }]) {
      await expect(f.settingsChanges.change(global, [{ ...settings, value }], home)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const settingsReview = await f.settingsChanges.change(global, [settings], home);
    await f.settingsChanges.change(global, [settings], { ...home, actor: { kind: "ui", id: "device:phone" }, confirmationDigest: settingsReview.review!.digest });
    expect((await f.macDocument()).subagents).toEqual(settings.value);
    await f.settingsModel.resolve(global);
    const outside = await outsideEntries(f);
    expect(outside.filter(entry => entry.key === "subagents.agent" && entry.qualifiers?.agent === "reviewer")).toEqual([]);
    expect(outside.filter(entry => entry.key === "subagents.settings")).toHaveLength(1);
    const created = (await f.history()).find(entry => entry.key === "subagents.agent" && entry.qualifiers?.agent === "reviewer" && entry.status === "applied")!;
    expect(await f.settingsChanges.undo(created.changeId, { actor: { kind: "ui", id: "device:phone" }, reason: "Remove the reviewer" })).toMatchObject({ status: "applied" });
    expect(existsSync(join(agentsDir, "reviewer.md"))).toBe(false);

    const token = "sk-handwrittensecret0123456789";
    await writeFile(join(agentsDir, "hand.md"), `---\nname: hand\ndescription: Hand written\n---\n\nUse ${token}.\n`);
    await until("publication: hand-written subagent", () => f.published("subagents.agent", ["agent", "hand"]));
    const clean = { ...reviewer, qualifiers: { agent: "hand" }, value: "---\nname: hand\ndescription: Hand written\n---\n\nClean.\n" };
    await expect(f.settingsChanges.change(global, [clean], home)).rejects.toMatchObject({ code: "conflict" });
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()),
      subagents: { agentOverrides: { worker: { systemPrompt: `Use ${token}` } } } }));
    await until("publication: outside secret-bearing subagents settings", async () => (await outsideEntries(f)).filter(entry => entry.key === "subagents.settings").length === 2);
    expect((await outsideEntries(f)).filter(entry => entry.key === "subagents.settings")[0]).toMatchObject({ redacted: true });
    await expect(f.settingsChanges.change(global, [settings], home)).rejects.toMatchObject({ code: "conflict" });
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()),
      subagents: { agentOverrides: { worker: { systemPrompt: "Fetch https://user:pass1234word@example.com/x; password: hunter2hunter" } } } }));
    await until("publication: outside URL-credential subagents settings", async () => (await outsideEntries(f)).filter(entry => entry.key === "subagents.settings").length === 3);
    expect((await outsideEntries(f)).filter(entry => entry.key === "subagents.settings")[0]).toMatchObject({ redacted: true });
    const shapes: Array<[string, string]> = [["Use password: \"S3cretPassw0rd\" here", "S3cretPassw0rd"], ["Use secret: 'abcd1234efgh' here", "abcd1234efgh"],
      ["Export DB_PASSWORD=Abc12345xyz first", "Abc12345xyz"], ["Export ANTHROPIC_API_KEY=abcd1234efgh5678 first", "abcd1234efgh5678"],
      ["Set client_secret=Zq9xLm2pQ7rT now", "Zq9xLm2pQ7rT"], ["git clone https://glpat-abcdefghij1234567890@gitlab.com/x.git", "glpat-abcdefghij1234567890"]];
    let published = 3;
    for (const [systemPrompt] of shapes) {
      await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), subagents: { agentOverrides: { worker: { systemPrompt } } } }));
      published += 1;
      await until(`publication: outside ${systemPrompt}`, async () => (await outsideEntries(f)).filter(entry => entry.key === "subagents.settings").length === published);
      expect((await outsideEntries(f)).filter(entry => entry.key === "subagents.settings")[0], systemPrompt).toMatchObject({ redacted: true });
    }
    for (const secret of [token, "pass1234word", "hunter2hunter", ...shapes.map(([, secret]) => secret)]) {
      expect(JSON.stringify(await f.history()), secret).not.toContain(secret);
      expect(await readFile(f.outside.path, "utf8"), secret).not.toContain(secret);
    }
    const prose = { agentOverrides: { a: { systemPrompt: "see https://example.com" }, b: { systemPrompt: "Ready? If asked for a password: refuse." }, c: { systemPrompt: "Book at https://example.com?email=me@x.com today" } } };
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), subagents: { disableBuiltins: true } }));
    await until("publication: outside clean subagents settings", async () => (await outsideEntries(f)).filter(entry => entry.key === "subagents.settings").length === published + 1);
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), subagents: prose }));
    await until("publication: outside credential-free subagents settings", async () => (await outsideEntries(f)).filter(entry => entry.key === "subagents.settings").length === published + 2);
    const proseEntry = (await outsideEntries(f)).filter(entry => entry.key === "subagents.settings")[0]!;
    expect(proseEntry).toMatchObject({ after: prose });
    expect(proseEntry.redacted).toBeUndefined();
    const guide = { ...reviewer, qualifiers: { agent: "guide" }, value: "---\nname: guide\ndescription: Guides\n---\n\nGuide: https://example.com/guide\n\n**Why?**\n@planner reviews next.\n" };
    expect(await f.settingsChanges.change(global, [guide], home)).toMatchObject({ status: "review" });
    expect(await f.settingsChanges.change(global, [{ ...settings, value: prose }], home)).toMatchObject({ status: "review" });

    await mkdir(join(agentsDir, "folder.md"));
    await writeFile(join(agentsDir, "large.md"), `---\nname: large\ndescription: Large\n---\n\n${"x".repeat(70 * 1024)}\n`);
    await until("publication: large subagent beside a folder named .md", () => f.published("subagents.agent", ["agent", "large"]));
    expect(await f.published("subagents.agent", ["agent", "large"])).toBe(true);
    await expect(f.settingsModel.resolve(global)).resolves.toMatchObject({ target: global });
    const linkedTarget = join(f.root, "linked-agent.md");
    await writeFile(linkedTarget, "---\nname: linked\ndescription: Linked in\n---\n\nLinked.\n");
    await symlink(linkedTarget, join(agentsDir, "linked.md"));
    await symlink(join(f.root, "missing-agent.md"), join(agentsDir, "dangling.md"));
    await until("publication: symlinked subagent beside a dangling link", () => f.published("subagents.agent", ["agent", "linked"]));
    expect(await f.published("subagents.agent", ["agent", "linked"])).toBe(true);
    await expect(f.settingsModel.resolve(global)).resolves.toMatchObject({ target: global });
    transcript.push({ case: "outside pi-subagents", detail: await outsideEntries(f) });
  });

  caseIt("adds a provider API key only through its exact iPhone card: the typed key goes to the Keychain owner and models.json, review, result and history hold only the reference", async owner => {
    const f = await fixture(owner);
    const global = { kind: "global" as const };
    const modelsPath = join(f.agentDir, "models.json");
    const typed = "sk-typed-on-the-iphone-only";
    const reference = { source: "keychain", service: "tron.provider", account: "tron-provider-keyed" };
    const provider = { baseUrl: "https://keyed-models.invalid/v1", api: "openai-completions", models: [{ id: "m" }] };
    const set = (value: unknown) => ({ key: "accounts.models.provider", qualifiers: { provider: "keyed" }, layer: "global" as const, op: "set" as const, value });
    const home = { actor: { kind: "home" as const, id: "home" }, reason: "Add the keyed endpoint" };
    for (const apiKey of [{ ...reference, account: "tron-provider-other" }, { ...reference, format: "bearer" }, typed]) {
      await expect(f.settingsChanges.change(global, [set({ ...provider, apiKey })], home)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const keyed = { ...provider, apiKey: reference };
    const review = await f.settingsChanges.change(global, [set(keyed)], home);
    expect(review).toMatchObject({ status: "review", review: { requiresTap: true, intent: "provider-api-key", items: [{ after: expect.stringContaining("Keychain API key") }] } });
    await expect(f.settingsChanges.change(global, [set(keyed)], { ...home, actor: { kind: "ui", id: "device:phone" }, confirmationDigest: review.review!.digest }))
      .rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("iPhone card") });
    expect(f.providerKeys).toEqual([]);
    const applied = await f.settingsChanges.change(global, [set(keyed)], { ...home,
      confirm: (shown, apply) => apply({ deviceId: "device:phone", commandId: "provider-key-tap" }, shown.digest === review.review!.digest ? typed : "stale") });
    expect(applied).toMatchObject({ status: "applied", changes: [{ after: keyed }] });
    expect(f.providerKeys).toEqual([["tron-provider-keyed", typed]]);
    expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.keyed).toEqual(keyed);
    expect(f.modelRuntime.getModel("keyed", "m")).toBeDefined();
    expect(JSON.stringify([review, applied, await f.history(), await readFile(modelsPath, "utf8")])).not.toContain(typed);
    const renamed = await f.settingsChanges.change(global, [set({ ...keyed, name: "Keyed" })], home);
    expect(renamed).toMatchObject({ status: "applied" });
    expect(renamed.review!.intent).toBeUndefined();
    const removed = await f.settingsChanges.change(global, [{ key: "accounts.models.provider", qualifiers: { provider: "keyed" }, layer: "global", op: "unset" }], home);
    expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.keyed).toBeUndefined();
    const restored = await f.settingsChanges.undo(removed.changes[0]!.changeId, { ...home, reason: "Restore the keyed endpoint",
      confirm: (shown, apply) => { expect(shown.intent).toBeUndefined(); return apply({ deviceId: "device:phone", commandId: "provider-restore-tap" }); } });
    expect(restored).toMatchObject({ status: "applied" });
    expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.keyed).toEqual({ ...keyed, name: "Keyed" });
    expect(f.providerKeys).toHaveLength(1);
    const second = { ...provider, baseUrl: "https://second-models.invalid/v1", apiKey: { ...reference, account: "tron-provider-second" } };
    const third = { ...provider, baseUrl: "https://third-models.invalid/v1", apiKey: { ...reference, account: "tron-provider-third" } };
    const named = (id: string, value: unknown) => ({ ...set(value), qualifiers: { provider: id } });
    await expect(f.settingsChanges.change(global, [named("second", second), named("third", third)], home))
      .rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("one provider API key") });
    const bundle = [{ key: "accounts.models.provider", qualifiers: { provider: "keyed" }, layer: "global" as const, op: "unset" as const }, named("second", second)];
    const failed = await f.settingsChanges.change(global, bundle, { ...home,
      confirm: (_shown, apply) => apply({ deviceId: "device:phone", commandId: "provider-keychain-refuses" }, "keychain-refuses") }).catch((caught: unknown) => caught);
    expect(failed).toMatchObject({ code: "internal" });
    const after = JSON.parse(await readFile(modelsPath, "utf8")).providers;
    expect(after.keyed).toEqual({ ...keyed, name: "Keyed" });
    expect(after.second).toBeUndefined();
    expect((await f.history()).filter(entry => entry.commandId === "provider-keychain-refuses").map(entry => entry.failure))
      .not.toContainEqual(expect.stringContaining("Not rolled back"));
    expect(f.providerKeys).toHaveLength(1);
  });
  caseIt("adds a provider API key as a 1Password op:// reference behind a plain card, with no typed key, and a later switch to the Keychain asks for one", async owner => {
    const f = await fixture(owner);
    const global = { kind: "global" as const };
    const modelsPath = join(f.agentDir, "models.json");
    const op = { source: "1password", reference: "op://Private/Acme models/credential" };
    const provider = { baseUrl: "https://op-models.invalid/v1", api: "openai-completions", models: [{ id: "m" }] };
    const set = (value: unknown) => ({ key: "accounts.models.provider", qualifiers: { provider: "opref" }, layer: "global" as const, op: "set" as const, value });
    const home = { actor: { kind: "home" as const, id: "home" }, reason: "Add the 1Password-keyed endpoint" };
    for (const apiKey of [{ ...op, format: "bearer" }, { ...op, executable: "/bin/sh" }, { source: "1password", reference: "op://only-two" }, { source: "1password", reference: "op://v/sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789/f" }, { source: "1password", reference: "op://Private/\u202Eredoc/credential" }]) {
      await expect(f.settingsChanges.change(global, [set({ ...provider, apiKey })], home)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(f.settingsChanges.change(global, [set({ ...provider, name: "Acme \u2067models\u2069" })], home)).rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("control character") });
    const referenced = { ...provider, apiKey: op };
    const review = await f.settingsChanges.change(global, [set(referenced)], home);
    expect(review).toMatchObject({ status: "review", review: { requiresTap: true, items: [{ after: expect.stringContaining("1Password API key op://Private/Acme models/credential") }] } });
    expect(review.review!.intent).toBeUndefined();
    expect(await f.settingsChanges.change(global, [set(referenced)], { ...home, actor: { kind: "ui", id: "device:phone" }, confirmationDigest: review.review!.digest }))
      .toMatchObject({ status: "applied", changes: [{ after: referenced }] });
    expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.opref).toEqual(referenced);
    expect(f.modelRuntime.getModel("opref", "m")).toBeDefined();
    expect(f.providerKeys).toEqual([]);
    const keychain = { ...provider, apiKey: { source: "keychain", service: "tron.provider", account: "tron-provider-opref" } };
    expect(await f.settingsChanges.change(global, [set(keychain)], home)).toMatchObject({ status: "review", review: { requiresTap: true, intent: "provider-api-key" } });
    expect(await f.settingsChanges.change(global, [set(keychain)], { ...home,
      confirm: (shown, apply) => { expect(shown.intent).toBe("provider-api-key"); return apply({ deviceId: "device:phone", commandId: "op-to-keychain" }, "sk-typed-switch"); } }))
      .toMatchObject({ status: "applied" });
    expect(f.providerKeys).toEqual([["tron-provider-opref", "sk-typed-switch"]]);
    const back = await f.settingsChanges.change(global, [set(referenced)], { ...home, reason: "Back to 1Password" });
    expect(back).toMatchObject({ status: "review", review: { requiresTap: true } });
    expect(back.review!.intent).toBeUndefined();
    expect(await f.settingsChanges.change(global, [set(referenced)], { ...home, reason: "Back to 1Password", actor: { kind: "ui", id: "device:phone" }, confirmationDigest: back.review!.digest }))
      .toMatchObject({ status: "applied" });
    expect(f.providerKeys).toHaveLength(1);
    const renamed = await f.settingsChanges.change(global, [set({ ...referenced, name: "Op" })], home);
    expect(renamed).toMatchObject({ status: "applied" });
    expect(JSON.stringify(await f.history())).toContain("op://Private/Acme models/credential");
  });
  caseIt("refuses a provider write while models.json holds an unrelated invalid entry, and never persists or reports it applied", async owner => {
    const f = await fixture(owner);
    const global = { kind: "global" as const };
    const modelsPath = join(f.agentDir, "models.json");
    const broken = `${JSON.stringify({ providers: { broken: { baseUrl: 5, api: "openai-completions", models: [{ id: "x" }] } } }, null, 2)}\n`;
    await writeFile(modelsPath, broken);
    const set = { key: "accounts.models.provider", qualifiers: { provider: "tron-provider" }, layer: "global" as const, op: "set" as const,
      value: { baseUrl: "https://tron-models.invalid/v1", api: "openai-completions", models: [{ id: "m" }] } };
    const home = { actor: { kind: "home" as const, id: "home" }, reason: "Add the custom model endpoint" };
    const review = await f.settingsChanges.change(global, [set], home);
    const error = await f.settingsChanges.change(global, [set], { ...home, actor: { kind: "ui" as const, id: "device:phone" }, confirmationDigest: review.review!.digest }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "invalid_request", message: expect.stringContaining("Invalid models.json schema") });
    expect(await readFile(modelsPath, "utf8")).toBe(broken);
    expect(f.modelRuntime.getModel("tron-provider", "m")).toBeUndefined();
  });
});

describe("every key at every allowed layer", () => {
  const report: Array<Record<string, unknown>> = [];
  caseEach(["session", "home", "project", "global"])("changes, resolves, stores and undoes each declared key instance at the %s store", async (only, owner) => {
    const f = await fixture(owner);
    const first = f.faux.getModel("first")!, second = f.faux.getModel("second")!;
    await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ ...(await f.macDocument()), defaultProvider: first.provider, defaultModel: first.id }));
    const project = await gitProject(f.root, "every");
    await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ transport: "sse", modelContextWindows: { [`${first.provider}/${first.id}`]: 64_000 } }));
    await f.trust.set(project, true);
    await f.macTerminalKeys.set(ENROLLED_IPHONE, macTerminalSampleKey());
    const slot = await f.registry.create(project);
    await slot.setModel(first.provider, first.id);
    const targets: Record<string, Record<string, unknown>> = {
      session: { kind: "session", sessionId: slot.id }, home: { kind: "home" }, project: { kind: "project", cwd: project }, global: { kind: "global" },
    };
    type Served = { key: string; group: string; qualifiers?: Record<string, string>; value: unknown; layer: string;
      projectSetting?: { file: string; path: string } };
    const resolve = async (layer: string, key: string) => {
      const resolution = await f.service.invoke(client([slot.id]), "settings.resolve", { target: targets[layer], keys: [key] }) as unknown as { keys: Served[] };
      if (key === "permissions.macTerminalKey") expect(resolution.keys[0]?.group).toBe("connections");
      return resolution.keys[0];
    };
    const fence = () => { const snapshot = slot.snapshot(); return { runtimeGeneration: snapshot.runtimeGeneration, model: snapshot.model, revision: snapshot.revision }; };
    const differs = (left: unknown, right: unknown) => JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);
    const sample = async (layer: string, row: Served, key: KeyDeclaration): Promise<unknown> => {
      const { kind: valueKind, options, range } = key.type;
      const { optionsSource } = key;
      if (key.fixed?.role && valueKind === "stringList") return [`${second.provider}/${second.id}`, `${first.provider}/${first.id}`];
      if (optionsSource?.name === "catalog.models") return differs(row.value, { provider: second.provider, id: second.id }) ? { provider: second.provider, id: second.id } : { provider: first.provider, id: first.id };
      if (optionsSource?.name === "catalog.thinkingLevels") {
        const [provider, ...id] = (row.qualifiers?.model ?? `${first.provider}/${first.id}`).split("/");
        return getSupportedThinkingLevels(f.modelRuntime.getModel(provider!, id.join("/"))!).find(value => differs(value, row.value));
      }
      if (optionsSource?.name === "catalog.contextWindow") return row.value === first.contextWindow ? first.contextWindow - 1 : first.contextWindow;
      if (row.key === "permissions.macTerminalKey") return macTerminalSampleKey();
      if (row.key === "decisions.push.quietHours") return "22:00-07:00";
      if (valueKind === "boolean") return row.value !== true;
      if (valueKind === "numberMap") return { [String(options![0]!.value)]: range!.min + 1 };
      if (options?.length) return options.map(option => option.value).find(value => differs(value, row.value));
      if (valueKind === "integer") return Math.floor((range!.min + range!.max) / 2) === row.value ? range!.min : Math.floor((range!.min + range!.max) / 2);
      if (valueKind === "toolSelection") return layer === "home" ? ["settings"] : ["read"];
      if (valueKind === "stringList") return ["sample-entry"];
      if (valueKind === "packages") return ["npm:sample-package"];
      if (valueKind === "text") return "sample-text";
      if (valueKind === "subagentSettings") return { defaultThinking: "low" };
      throw new Error(`No generic sample for ${row.key} (${valueKind})`);
    };
    const stored = async (key: KeyDeclaration, layer: string, qualifiers: Record<string, string>) => {
      const binding = key.layers[layer as "global"]!;
      const json = async (path: string) => JSON.parse(await readFile(path, "utf8").catch(() => "{}")) as Record<string, unknown>;
      const stores = {
        layers: ["session", "home", "project", "global", "default"], global: await json(join(f.agentDir, "settings.json")),
        project: { root: project, document: await json(join(project, ".pi", "settings.json")), applied: true },
        home: await json(join(f.tronHome, "state", "home", "profile.json")),
        trust: await json(join(f.agentDir, "trust.json")) as Record<string, boolean>,
        macTerminal: await f.macTerminalKeys.read(),
        gateway: await json(join(f.tronHome, "state", "settings", "gateway.json")),
        session: slot.settingsSessionLayer(),
      } as unknown as SettingsStores;
      const qualified = binding.store === "pi" && binding.qualified !== undefined && qualifiers.model !== undefined;
      const raw = readBinding(stores, layer as "global", binding, qualifiers, qualified, key.id);
      return key.type.compose && raw !== undefined ? key.type.compose(composedBelow(stores, key, qualifiers, layer as "global"), raw) : raw;
    };
    for (const key of KEYS) {
      for (const layer of Object.keys(key.layers).filter(layer => layer === only)) {
        const row = await resolve(layer, key.id);
        const instance = { key: key.id, layer, qualifiers: row?.qualifiers };
        if (!row) { report.push({ ...instance, result: key.writers.length === 0 ? "verified unserved: no writer" : "no instance on its target" }); continue; }
        const value = await sample(layer, row, key);
        const scope = layer === "home" ? "session" : layer;
        const request = [{ key: key.id, layer: scope, op: "set", value, ...(row.qualifiers ? { qualifiers: row.qualifiers } : {}) }];
        const extra = layer === "session" ? { fence: fence() } : {};
        const homeKey = keyForHome(key, layer === "home");
        const binding = homeKey.layers[layer as "global"];
        if (layer === "project" || !scopeAdmitted(homeKey, layer as "global") || !key.writers.includes("ui") || !binding || binding.store === "session-launch") {
          await expect(f.change(targets[layer]!, request, extra, client([slot.id]))).rejects.toMatchObject({ code: "invalid_request" });
          report.push({ ...instance, result: "verified read-only" });
          continue;
        }
        if (key.id === "permissions.macTerminalKey" || key.id === "permissions.macTerminalServer") {
          const actor = key.id === "permissions.macTerminalKey"
            ? { ...client([slot.id]), identity: ENROLLED_IPHONE } as ClientContext : client([slot.id]);
          expect(await f.change(targets[layer]!, request, { ...extra, dryRun: true }, actor))
            .toMatchObject({ dryRun: true, status: "applied", review: { requiresTap: true } });
          report.push({ ...instance, result: "native mutation: real sshd Gateway round trips" });
          continue;
        }
        let applied: Awaited<ReturnType<typeof f.change>>;
        try {
          const actor = key.id === "permissions.macTerminalKey"
            ? { ...client([slot.id]), identity: ENROLLED_IPHONE } as ClientContext : client([slot.id]);
          applied = await f.change(targets[layer]!, request, extra, actor);
        } catch (error) {
          report.push({ ...instance, result: `refused: ${(error as Error).message}` });
          continue;
        }
        expect(applied.status, `${key.id}@${layer}`).toBe("applied");
        const after = await resolve(layer, key.id);
        expect(after!.layer, `${key.id}@${layer} source`).toBe(scope);
        expect(after!.value, `${key.id}@${layer} value`).toEqual(value);
        expect(await stored(key, layer, after!.qualifiers ?? row.qualifiers ?? {}), `${key.id}@${layer} store`).toEqual(value);
        const undo = maintainerChange(f.service, client([slot.id]), "settings.undo", { commandId: commandId(), changeId: applied.changes[0]!.changeId, ...(layer === "session" ? { fence: fence() } : {}) });
        await undo;
        const undone = await resolve(layer, key.id);
        expect(undone!.value, `${key.id}@${layer} undo`).toEqual(row.value);
        report.push({ ...instance, result: "round-trip", value });
      }
    }
    transcript.push({ case: `every key: ${only}`, detail: report.filter(entry => entry.layer === only) });
    await mkdir(dirname(EVERY_KEY_ARTIFACT), { recursive: true });
    await writeFile(EVERY_KEY_ARTIFACT, `${JSON.stringify(report, null, 2)}\n`);
    const gaps = report.filter(entry => entry.layer === only && !["round-trip", "verified read-only", "verified unserved: no writer", "native mutation: real sshd Gateway round trips"].includes(String(entry.result)) && !String(entry.result).startsWith("Home applier"));
    expect(gaps).toEqual([]);
  }, 60_000);
});

describe("settings-change", () => {
  const fixture = fixtureSettingsChange;


  let knowledge: ProfileStore | undefined;
  afterEach(async () => { knowledge = undefined; await disposeFixtures(); });

  it("prepares a cold-readable, idempotent Home audit without applying domain writes", async () => {
    const f = await fixture(false, false, undefined, false, undefined, { knowledge: () => knowledge });
    knowledge = new ProfileStore(f.registry.moduleHost.contract(workspaceModule));
    const changes = f.settings.settingsChanges;
    const context = { commandId: "prepared-profile-command", actor: { kind: "ui" as const, id: "fixture" }, reason: "Profile placement" };
    const replayAt = "2026-01-01T12:00:00.000Z";
    const writes: SubjectWrite[] = [
      { id: "prepared-first", before: null, after: { text: "First" }, direction: "widen" },
      { id: "prepared-second", before: { text: "Old" }, after: { text: "Second" }, direction: "widen", undoOf: "prior-change" },
    ];
    const profile = new HomeProfileItems(() => knowledge);
    const before = [...await profile.values(writes.map(write => write.id))];
    const ref = await changes.prepareSubjectAudit(writes, context, replayAt);
    expect(await changes.prepareSubjectAudit(writes, context, replayAt)).toEqual(ref);
    expect(await changes.readPreparedSubjectAudit(ref)).toEqual({ writes, context, replayAt });
    expect([...await profile.values(writes.map(write => write.id))]).toEqual(before);
    expect((await changes.history({ key: "home.profile.item" }, { kind: "ui", id: "maintainer" })).entries.map(entry => entry.status)).toEqual(["started", "started"]);
    await expect(changes.prepareSubjectAudit([{ ...writes[0]!, direction: "narrow" }], context, replayAt)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(changes.prepareSubjectAudit([{ ...writes[0]!, after: { text: "Conflicting" } }, writes[1]!], context, replayAt))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(changes.readPreparedSubjectAudit({ ...ref, digest: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });

    const cold = await f.restartToReadiness();
    knowledge = new ProfileStore(cold.moduleHost.contract(workspaceModule));
    const coldChanges = f.settings.settingsChanges;
    expect(await coldChanges.readPreparedSubjectAudit(ref)).toEqual({ writes, context, replayAt });
    const published = await coldChanges.publishSubjectAudit(writes, context, replayAt);
    expect(published.status).toBe("applied");
    expect((await coldChanges.history({ key: "home.profile.item" }, { kind: "ui", id: "maintainer" })).entries.filter(entry => entry.status === "applied")).toHaveLength(2);
    expect(await coldChanges.prepareSubjectAudit(writes, context, replayAt)).toEqual(ref);
    const retained = [];
    let cursor: string | undefined;
    do {
      const page = await coldChanges.history({ key: "home.profile.item", ...(cursor ? { cursor } : {}) }, { kind: "ui", id: "maintainer" });
      retained.push(...page.entries); cursor = page.nextCursor;
    } while (cursor);
    expect(retained.filter(entry => entry.status === "started")).toHaveLength(2);
  });
});
