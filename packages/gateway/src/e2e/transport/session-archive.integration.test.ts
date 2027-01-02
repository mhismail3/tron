import { displayOwnerOf, createTestRegistry, homeOwnerOf } from "../../../test-support/gateway-registry.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import WebSocket from "ws";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { TrustService } from "../../kernel/resources/trust-service.js";
import { DeviceStore } from "../../security/device-store.js";
import { RuntimeRegistry } from "../../kernel/session/runtime-registry.js";
import { CommandReceiptStore } from "../../transport/command-receipts.js";
import { GatewayService } from "../../transport/gateway-service.js";
import { GatewayServer } from "../../transport/server.js";
import { awaitsWithin, waitFor } from "../../../test-support/wait-for.js";
import { sessionStates } from "../../../test-support/session-states.js";
import { PROTOCOL_VERSION } from "../../version.js";

const REPORT_PATH = join(process.cwd(), "test-results", "session-archive.integration.json");
const report: {
  generatedAt: string;
  cases: Array<{ name: string; passed: boolean; evidence: Record<string, unknown> }>;
} = { generatedAt: new Date().toISOString(), cases: [] };

function archiveCase(name: string, body: () => Promise<Record<string, unknown>>): void {
  it(name, async () => {
    try {
      report.cases.push({ name, passed: true, evidence: await body() });
    } catch (error) {
      report.cases.push({
        name,
        passed: false,
        evidence: { error: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  });
}

afterAll(async () => {
  await mkdir(dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  const results = await Promise.allSettled(cleanup.splice(0).map((dispose) => dispose()));
  vi.restoreAllMocks();
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Archive fixture cleanup failed");
});

interface Stack {
  registry: RuntimeRegistry;
  service: GatewayService;
  server: GatewayServer;
  receipts: CommandReceiptStore;
  port: number;
}

interface Client {
  frames: any[];
  send(id: string, method: string, params: object): void;
  request(id: string, method: string, params: object): Promise<any>;
}

async function fixture(options: {
  extensions?: Array<{ name: string; source: (root: string) => string }>;
  settings?: Record<string, unknown>;
  duringStartupRecovery?: (registry: RuntimeRegistry, cwd: string) => Promise<void>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "tron-session-archive-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const sessionDirectory = join(agentDir, "sessions", "workspace");
  await Promise.all([mkdir(sessionDirectory, { recursive: true }), mkdir(cwd, { recursive: true })]);
  if (options.extensions?.length) {
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    for (const extension of options.extensions) {
      await writeFile(join(agentDir, "extensions", extension.name), extension.source(root));
    }
  }
  if (options.settings) {
    await writeFile(join(agentDir, "settings.json"), `${JSON.stringify(options.settings)}\n`, "utf8");
  }
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const faux = fauxProvider({ provider: "session-archive-fixture", tokensPerSecond: 10_000 });
  faux.setResponses([fauxAssistantMessage("archive fixture response")]);
  const runtimeFactory = vi.fn(async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  });
  const listChanged = vi.fn();
  const archiveDiagnostic = vi.fn();
  const logs: Array<{ level: string; message: string; metadata: Record<string, unknown> }> = [];
  const captureLog = (level: string, message: string, metadata: Record<string, unknown>) => logs.push({ level, message, metadata });
  const sockets: WebSocket[] = [];
  const devices = new DeviceStore(root, "fixture-machine");
  await devices.initialize();
  const invitation = await devices.ensureEnrollment();
  const paired = await devices.pair(invitation.code, "Fixture phone");
  await devices.ensureEnrollment();

  let current: Stack | undefined;
  let server: GatewayServer | undefined;
  const start = async (): Promise<Stack> => {
    server = undefined;
    const registry = await createTestRegistry({ agentDir,
      tronHome: root,
      idleRuntimeMs: 60_000,
      modelRuntimeFactory: runtimeFactory as never,
      trust: new TrustService(agentDir),
      broadcast: (sessionId: string, topic: string, payload: unknown) => {
        server?.broadcastSession(sessionId, topic, payload as never);
      },
      sessionSummaryChanged: () => {},
      sessionListChanged: () => { listChanged(); server?.notifySessionListChanged(); },
      sessionRekeyed: (previousId: string, nextId: string) => server?.rekeySession(previousId, nextId),
      archiveDiagnostic,
    });
    await registry.initialize();
    await (registry as unknown as { sessionCatalog: { whenPublished(): Promise<void> } })
      .sessionCatalog.whenPublished();
    await options.duringStartupRecovery?.(registry, cwd);
    await registry.recoverCanonicalAttention();
    const uploads = {
      acquire: vi.fn(),
      materialize: vi.fn(async () => ({ envelope: "", images: [], attachments: [], photoCount: 0, fileAttachmentCount: 0 })),
      removeSession: vi.fn(async () => {}),
    };
    const receipts = new CommandReceiptStore(root);
    const service = new GatewayService({
      display: displayOwnerOf(registry),
      config: { tronHome: root },
      devices,
      sessions: registry,
      receipts,
      uploads,
      terminals: { belongsToSession: () => false },
      logger: { log: captureLog },

    } as never);
    server = new GatewayServer({ display: displayOwnerOf(registry),
      host: "127.0.0.1",
      port: 0,
      maxFrameBytes: 1_048_576,
      devices,
      sessions: registry,
      service,
      uploads: uploads as never,
      auth: { cancelOwner: () => {}, detachClient: () => {} } as never,
      logger: { log: captureLog } as never,
    });
    await server.listen();
    const port = (server as unknown as { server: { address(): { port: number } } }).server.address().port;
    current = { registry, service, server, receipts, port };
    return current;
  };
  await start();
  cleanup.push(async () => {
    if (current) {
      sockets.forEach((socket) => socket.terminate());
      await current.server.close();
      await current.registry.dispose();
      await current.receipts.dispose();
      current = undefined;
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  const restart = async (): Promise<Stack> => {
    sockets.forEach((socket) => socket.terminate());
    sockets.splice(0);
    const previous = current!;
    current = undefined;
    await previous.server.close();
    await previous.registry.dispose();
    await previous.receipts.dispose();
    return start();
  };
  const connect = async (): Promise<Client> => {
    const active = current!;
    const socket = new WebSocket(`ws://127.0.0.1:${active.port}/v1/socket`, { headers: { authorization: `Bearer ${paired.token}` } });
    sockets.push(socket);
    const frames: any[] = [];
    socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await waitFor(() => socket.readyState === WebSocket.OPEN, "socket open");
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => frames.some((frame) => frame.type === "hello"), "hello");
    const send = (id: string, method: string, params: object) => socket.send(JSON.stringify({ type: "request", id, method, params }));
    return {
      frames,
      send,
      request: async (id: string, method: string, params: object) => {
        send(id, method, params);
        await waitFor(() => frames.some((frame) => frame.id === id), `response ${method}`);
        return frames.find((frame) => frame.id === id);
      },
    };
  };
  const settle = async (): Promise<void> => {
    const owner = (current!.registry as unknown as {
      sessionCatalog: { reconcile(): Promise<void>; settled(): Promise<void> };
    }).sessionCatalog;
    await owner.reconcile();
    await owner.settled();
  };
  const coldSession = async (label: string): Promise<{ id: string; file: string }> => {
    const manager = SessionManager.create(cwd, sessionDirectory);
    manager.appendMessage(fauxAssistantMessage(`${label} canonical response`));
    const file = manager.getSessionFile()!;
    await settle();
    return { id: manager.getSessionId(), file };
  };
  const rawSession = async (label: string, id: string): Promise<{ id: string; file: string; entryId: string }> => {
    const timestamp = new Date().toISOString();
    const entryId = `${label}-entry`;
    const file = join(sessionDirectory, id, "session.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, [
      JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }),
      JSON.stringify({
        type: "message", id: entryId, parentId: null, timestamp,
        message: {
          role: "assistant", content: [{ type: "text", text: `${label} canonical response` }],
          api: "faux", provider: "faux", model: "faux-1", stopReason: "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
      }),
    ].join("\n") + "\n", "utf8");
    await settle();
    return { id, file, entryId };
  };
  return { root, agentDir, cwd, sessionDirectory, devices, paired, faux, runtimeFactory, listChanged, archiveDiagnostic, logs, connect, coldSession, rawSession, settle, restart, current: () => current! };
}

const wakeExtension = (root: string) => `
        import { existsSync, unlinkSync, writeFileSync } from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        export default function (pi) {
          writeFileSync(${JSON.stringify(join(root, "wake-polling"))}, "polling");
          void (async () => {
            for (;;) {
              if (existsSync(${JSON.stringify(join(root, "wake-trigger"))})) {
                pi.sendMessage({ customType: "external-wake", content: "external wake", display: false }, { triggerTurn: true });
                writeFileSync(${JSON.stringify(join(root, "wake-sent"))}, "sent");
                unlinkSync(${JSON.stringify(join(root, "wake-polling"))});
                return;
              }
              await delay(5);
            }
          })();
        }
      `;

const holdCommandExtension = (root: string) => `
        import { existsSync } from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        export default function (pi) {
          pi.registerCommand("hold", { handler: async (_args, ctx) => {
            ctx.ui.setStatus("hold", "waiting");
            while (!existsSync(${JSON.stringify(join(root, "hold-release"))})) await delay(5);
            ctx.ui.setStatus("hold", "released");
          }});
        }
      `;

const switchCommandExtension = () => `
        export default function (pi) {
          pi.registerCommand("switch", { handler: async (args, ctx) => {
            await ctx.switchSession(args.trim());
          }});
        }
      `;

const selectCommandExtension = () => `
        export default function (pi) {
          pi.registerCommand("select-hold", { handler: async (_args, ctx) => {
            const answer = await ctx.ui.select("Choose a path", ["Keep", "Change"]);
            ctx.ui.setStatus("answer", answer ?? "Cancelled");
          }});
        }
      `;

const list = async (client: Client, archived: "exclude" | "only", extra: Record<string, unknown> = {}) => {
  const response = await client.request(`list-${archived}-${Math.random().toString(36).slice(2, 8)}`, "session.list", { scope: "user", archived, ...extra });
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return response.result as {
    sessions: Array<{ id: string; name?: string; archivedAt?: string; phase?: string; updatedAt?: string; isUnread?: boolean; attentionRevision?: number }>;
    listRevision: number;
    projectionToken: string;
    notModified?: boolean;
    archivedCount?: number;
    nextCursor?: string;
  };
};

const openSession = async (client: Client, sessionId: string) => {
  const opened = await client.request(`open-${sessionId}`, "session.open", { sessionId });
  expect(opened.ok, JSON.stringify(opened)).toBe(true);
  const synced = await client.request(`sync-${sessionId}`, "session.sync", { sessionId, syncToken: opened.result.syncToken });
  expect(synced.ok, JSON.stringify(synced)).toBe(true);
};

const archiveSession = async (client: Client, sessionId: string, commandId: string) => {
  const response = await client.request(`archive-${commandId}`, "session.archive.set", { commandId, sessionId, archived: true });
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return response.result as { archived: boolean; archivedAt: string };
};

const listedIds = async (client: Client, archived: "exclude" | "only") =>
  (await list(client, archived)).sessions.map((session) => session.id);

const archivedRecord = async (root: string, sessionId: string): Promise<unknown> => {
  const document = JSON.parse(await readFile(join(root, "state", "session-archive.json"), "utf8")) as {
    sessions: Record<string, unknown>;
  };
  return document.sessions[sessionId];
};

const attentionRecord = async (root: string, sessionId: string): Promise<unknown> => {
  const document = JSON.parse(await readFile(join(root, "state", "session-attention.json"), "utf8")) as {
    sessions: Record<string, unknown>;
  };
  return document.sessions[sessionId];
};

function stallOutboundWrites(server: GatewayServer): () => void {
  const sockets = server as unknown as { localSockets: { clients: Set<WebSocket> }; pairedSockets: { clients: Set<WebSocket> } };
  let stalled = true;
  const held: Array<() => void> = [];
  for (const socket of [...sockets.localSockets.clients, ...sockets.pairedSockets.clients]) {
    const send = socket.send.bind(socket);
    socket.send = ((data: string, complete: (error?: Error) => void) => send(data, (error) => {
      if (stalled) held.push(() => complete(error));
      else complete(error);
    })) as WebSocket["send"];
  }
  return () => {
    stalled = false;
    for (const complete of held.splice(0)) complete();
  };
}

function failArchiveRemovals(registry: RuntimeRegistry): () => void {
  const store = (registry as unknown as { archive: { remove(sessionId: string): Promise<boolean> } }).archive;
  const durable = store.remove.bind(store);
  store.remove = async () => { throw new Error("Fixture archive write failure"); };
  return () => { store.remove = durable; };
}

const listChangedFrames = (client: Client) =>
  client.frames.filter((frame) => frame.type === "event" && frame.topic === "session.listChanged").length;

const deliveredAuthorityFrames = (client: Client, sessionId: string) =>
  sessionStates(client.frames, sessionId)
    .filter(({ index }) => client.frames[index].type === "event")
    .map(({ snapshot }) => ({ payload: snapshot }));


const runningInRegistry = (registry: RuntimeRegistry, sessionId: string): boolean =>
  (registry as unknown as { latestSummaries: Map<string, { phase?: string }> }).latestSummaries.get(sessionId)?.phase === "running";

const latestSnapshot = (client: Client, sessionId: string) =>
  deliveredAuthorityFrames(client, sessionId).at(-1)?.payload as { archivedAt?: string } | undefined;

describe("session archive over the real Gateway", () => {
  archiveCase("archives an idle session without touching its canonical file", async () => {
    const f = await fixture();
    const client = await f.connect();
    const archived = await f.coldSession("archived");
    const visible = await f.coldSession("visible");
    const before = await readFile(archived.file, "utf8");
    const beforeRow = (await list(client, "exclude")).sessions.find((session) => session.id === archived.id);
    expect(beforeRow?.updatedAt).toBeDefined();
    const factoryCallsBeforeArchive = f.runtimeFactory.mock.calls.length;
    f.listChanged.mockClear();

    const response = await client.request("archive-1", "session.archive.set", {
      commandId: "archive-command-0001", sessionId: archived.id, archived: true,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    expect(response.result).toMatchObject({ archived: true });
    expect(typeof response.result.archivedAt).toBe("string");

    const excluded = await list(client, "exclude");
    expect(excluded.sessions.map((session) => session.id)).toEqual([visible.id]);
    expect(excluded.archivedCount).toBe(1);
    const only = await list(client, "only");
    expect(only.sessions.map((session) => session.id)).toEqual([archived.id]);
    expect(typeof only.sessions[0]?.archivedAt).toBe("string");
    expect(only.sessions[0]?.archivedAt).toBe(response.result.archivedAt);
    expect(only.sessions[0]?.updatedAt).toBe(beforeRow!.updatedAt);
    expect(only.archivedCount).toBeUndefined();
    expect(f.listChanged).toHaveBeenCalled();

    expect(await readFile(archived.file, "utf8")).toBe(before);
    const row = (await list(client, "exclude")).sessions.find((session) => session.id === visible.id);
    expect(row).toBeDefined();
    expect(f.runtimeFactory.mock.calls.length).toBe(factoryCallsBeforeArchive);
    return {
      archivedAt: response.result.archivedAt,
      archivedCount: excluded.archivedCount,
      canonicalBytes: before.length,
      updatedAtUnchanged: only.sessions[0]?.updatedAt === beforeRow!.updatedAt,
      runtimeStartsDuringArchive: f.runtimeFactory.mock.calls.length - factoryCallsBeforeArchive,
    };
  });

  archiveCase("keeps one receipt, one timestamp and one archived row for a replayed command", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("replay");
    const first = await client.request("archive-first", "session.archive.set", {
      commandId: "archive-command-replay", sessionId: session.id, archived: true,
    });
    const second = await client.request("archive-second", "session.archive.set", {
      commandId: "archive-command-replay", sessionId: session.id, archived: true,
    });
    expect(second.ok).toBe(true);
    expect(second.result).toEqual(first.result);
    const only = await list(client, "only");
    expect(only.sessions).toHaveLength(1);
    expect(only.sessions[0]?.archivedAt).toBe(first.result.archivedAt);

    const third = await client.request("archive-third", "session.archive.set", {
      commandId: "archive-command-replay-again", sessionId: session.id, archived: true,
    });
    expect(third.result).toEqual(first.result);
    expect((await list(client, "only")).sessions).toHaveLength(1);
    return {
      archivedAt: first.result.archivedAt,
      archivedRows: (await list(client, "only")).sessions.length,
    };
  });

  archiveCase("answers an unchanged projection token without rows and re-reads after the projection moves", async () => {
    const f = await fixture();
    const client = await f.connect();
    const phone = await f.connect();
    const session = await f.rawSession("revision", "revision-session");
    const other = await f.rawSession("revision-other", "revision-other-session");
    const third = await f.rawSession("revision-third", "revision-third-session");
    const delegatedId = "revision-delegated-session";
    const delegatedFile = join(session.file.slice(0, -".jsonl".length), "w", "run-1", "session.jsonl");
    await mkdir(dirname(delegatedFile), { recursive: true });
    await writeFile(delegatedFile, `${JSON.stringify({ type: "session", version: 3, id: delegatedId, timestamp: new Date().toISOString(), cwd: f.cwd })}\n`, "utf8");
    const model = { provider: f.faux.getModel().provider, id: f.faux.getModel().id };
    const homeId = (await homeOwnerOf(f.current().registry).designate({ model }, () => model)).sessionId;
    await f.settle();
    const first = await list(client, "exclude");
    expect(first.sessions.map((row) => row.id)).not.toContain(homeId);
    expect(first.sessions.map((row) => row.id)).not.toContain(delegatedId);
    const all = await list(client, "exclude", { scope: "all" });
    expect(all.sessions.map((row) => row.id)).toContain(delegatedId);
    const delegatedAttention = await phone.request("attention-delegated", "session.attention.set", {
      commandId: "revision-delegated-attention-command", sessionId: delegatedId, unread: true,
    });
    expect(delegatedAttention.ok, JSON.stringify(delegatedAttention)).toBe(true);
    expect((await list(client, "exclude", { projectionToken: first.projectionToken })).notModified).toBe(true);
    const allAfter = await list(client, "exclude", { scope: "all", projectionToken: all.projectionToken });
    expect(allAfter.notModified).toBeUndefined();
    expect(allAfter.projectionToken).not.toBe(all.projectionToken);
    const homeRename = await phone.request("rename-home", "session.rename", {
      commandId: "revision-home-rename-command", sessionId: homeId, name: "Home renamed",
    });
    expect(homeRename.ok, JSON.stringify(homeRename)).toBe(true);
    await f.settle();
    expect((await list(client, "exclude", { projectionToken: first.projectionToken })).notModified).toBe(true);
    expect((await list(client, "exclude", { scope: "all", projectionToken: allAfter.projectionToken })).notModified).toBe(true);
    expect(first.sessions.map((row) => row.id)).toEqual(expect.arrayContaining([session.id, other.id, third.id]));
    const token = first.projectionToken;
    expect(token).toContain(":");

    const unchanged = await list(client, "exclude", { projectionToken: token });
    expect(unchanged).toMatchObject({ notModified: true, projectionToken: token, sessions: [] });
    expect(unchanged.listRevision).toBe(first.listRevision);
    expect(unchanged.nextCursor).toBeUndefined();
    expect(unchanged.archivedCount).toBeUndefined();

    const attention = await phone.request(`attention-${session.id}`, "session.attention.set", {
      commandId: "revision-attention-command", sessionId: session.id, unread: true,
    });
    expect(attention.ok, JSON.stringify(attention)).toBe(true);
    const afterAttention = await list(client, "exclude", { projectionToken: token });
    expect(afterAttention.notModified).toBeUndefined();
    expect(afterAttention.listRevision).toBe(first.listRevision);
    expect(afterAttention.projectionToken).not.toBe(token);
    expect(afterAttention.sessions.find((row) => row.id === session.id)?.isUnread).toBe(true);

    const attentionToken = afterAttention.projectionToken;
    await openSession(client, session.id);
    await archiveSession(client, session.id, "revision-archive-command");
    const afterArchive = await list(client, "exclude", { projectionToken: attentionToken });
    expect(afterArchive.notModified).toBeUndefined();
    expect(afterArchive.sessions.map((row) => row.id)).not.toContain(session.id);
    const archivedToken = afterArchive.projectionToken;
    const revalidated = await list(client, "exclude", { projectionToken: archivedToken });
    expect(revalidated).toMatchObject({ notModified: true, projectionToken: archivedToken });

    const paged = await list(client, "exclude", { limit: 1 });
    expect(paged.nextCursor).toBeDefined();
    const continued = await client.request("revision-cursor", "session.list", {
      scope: "user", archived: "exclude", limit: 1, cursor: paged.nextCursor, projectionToken: paged.projectionToken,
    });
    expect(continued.ok, JSON.stringify(continued)).toBe(true);
    const continuedResult = continued.result as { sessions: unknown[]; notModified?: boolean };
    expect(continuedResult.notModified).toBeUndefined();
    expect(continuedResult.sessions).toHaveLength(1);

    const malformed = await client.request("revision-malformed", "session.list", {
      scope: "user", archived: "exclude", projectionToken: "",
    });
    expect(malformed).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    await f.restart();
    const replacement = await f.connect();
    const beforeRename = await list(replacement, "exclude");
    const userRename = await replacement.request("rename-user", "session.rename", {
      commandId: "revision-user-rename-command", sessionId: other.id, name: "Other renamed",
    });
    expect(userRename.ok, JSON.stringify(userRename)).toBe(true);
    const afterRename = await list(replacement, "exclude", { projectionToken: beforeRename.projectionToken });
    expect(afterRename.notModified).toBeUndefined();
    expect(afterRename.sessions.find((row) => row.id === other.id)?.name).toBe("Other renamed");
    const restarted = await list(replacement, "exclude", { projectionToken: archivedToken });
    expect(restarted.notModified).toBeUndefined();
    expect(restarted.sessions.length).toBeGreaterThan(0);
    return {
      token,
      attentionToken,
      archivedToken,
      afterAttentionRevision: afterAttention.listRevision,
      firstRevision: first.listRevision,
      restartedToken: restarted.projectionToken,
      continuedRowCount: continuedResult.sessions.length,
      malformedTokenCode: (malformed as { error: { code: string } }).error.code,
    };
  });

  archiveCase("moves the projection token when an acknowledged recovery clears a cold row's marker", async () => {
    const f = await fixture();
    const session = await f.coldSession("recovered-automation");
    const { RunMarkerStore } = await import("../../kernel/run/run-markers.js");
    const operationId = "automation:10000000-0000-4000-8000-0000000000a9";
    await new RunMarkerStore(f.root).mark(session.id, operationId);
    const restarted = await f.restart();
    const client = await f.connect();
    const first = await list(client, "exclude");
    const row = first.sessions.find((candidate) => candidate.id === session.id);
    expect(row?.phase).toBe("interrupted");
    const token = first.projectionToken;
    expect((await list(client, "exclude", { projectionToken: token })).notModified).toBe(true);

    const listChangesBefore = f.listChanged.mock.calls.length;
    await restarted.registry.clearOwnedOperationMarker(session.id, operationId);
    expect(f.listChanged.mock.calls.length).toBeGreaterThan(listChangesBefore);
    const after = await list(client, "exclude", { projectionToken: token });
    expect(after.notModified).toBeUndefined();
    expect(after.sessions.find((candidate) => candidate.id === session.id)?.phase).toBe("idle");
    expect(after.projectionToken).not.toBe(token);
    expect((await list(client, "exclude", { projectionToken: after.projectionToken })).notModified).toBe(true);
    return {
      phaseBefore: row?.phase,
      phaseAfter: after.sessions.find((candidate) => candidate.id === session.id)?.phase,
      tokenMoved: after.projectionToken !== token,
      listChanges: f.listChanged.mock.calls.length - listChangesBefore,
    };
  });

  archiveCase("binds a list cursor to its archive filter and orders the archived list newest first", async () => {
    const f = await fixture();
    const client = await f.connect();
    const older = await f.coldSession("cursor-archived-older");
    const visible = await f.coldSession("cursor-visible");
    const visibleOther = await f.coldSession("cursor-visible-other");
    const archive = (id: string, commandId: string) => client.request(commandId, "session.archive.set", {
      commandId, sessionId: id, archived: true,
    });
    const firstArchived = await archive(older.id, "archive-command-cursor-older");
    expect(firstArchived.ok).toBe(true);
    const newer = await f.coldSession("cursor-archived-newer");
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 1_000);
    const secondArchived = await archive(newer.id, "archive-command-cursor-newer").finally(() => vi.useRealTimers());
    expect(secondArchived.ok).toBe(true);
    expect((await list(client, "only")).sessions.map((row) => row.id)).toEqual([newer.id, older.id]);

    const received: string[] = [];
    let page = await list(client, "exclude", { limit: 1 });
    expect(page.archivedCount).toBe(2);
    received.push(...page.sessions.map((row) => row.id));
    while (page.nextCursor) {
      const continued = await client.request(`cursor-continue-${received.length}`, "session.list", {
        scope: "user", archived: "exclude", limit: 1, cursor: page.nextCursor,
      });
      expect(continued.ok).toBe(true);
      expect(continued.result.archivedCount).toBeUndefined();
      received.push(...continued.result.sessions.map((session: { id: string }) => session.id));
      page = continued.result;
    }
    expect(received).toHaveLength(2);
    expect([...received].sort()).toEqual([visible.id, visibleOther.id].sort());
    expect(new Set(received).size).toBe(received.length);
    const excludeCursor = (await list(client, "exclude", { limit: 1 })).nextCursor;
    expect(excludeCursor).toBeDefined();
    const mismatched = await client.request("cursor-mismatch", "session.list", {
      scope: "user", archived: "only", limit: 1, cursor: excludeCursor,
    });
    expect(mismatched).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    return {
      archivedOnlyOrder: [newer.id, older.id],
      excludeTraversal: received,
      mismatchedFilterRejected: mismatched.error.code,
    };
  });

  archiveCase("logs the exact operation and age for attention-pending RPC refusals", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("attention-pending-log");
    await openSession(client, session.id);
    const slot = await f.current().registry.acquire(session.id);
    const completion = {
      id: "synthetic-completion-id",
      completedAt: new Date(Date.now() - 2_500).toISOString(),
      operationId: "synthetic-pending-operation",
    };
    const barrier = Promise.reject(new Error("injected pending-attention failure"));
    void barrier.catch(() => {});
    const internals = (slot as unknown as { runAttention: {
      attentionBarrier: Promise<void> | undefined;
      pendingAssistantCompletion: typeof completion | undefined;
    } }).runAttention;
    const previousBarrier = internals.attentionBarrier;
    const previousCompletion = internals.pendingAssistantCompletion;
    internals.attentionBarrier = barrier;
    internals.pendingAssistantCompletion = completion;
    try {
      const response = await client.request("attention-pending-rpc", "session.prompt", {
        commandId: "attention-pending-command",
        sessionId: session.id,
        text: "must be held behind pending attention",
      });
      expect(response).toMatchObject({
        ok: false,
        error: {
          code: "busy",
          details: { reason: "attention-pending", operationId: "synthetic-pending-operation", ageMs: expect.any(Number) },
        },
      });
      await waitFor(() => f.logs.some(({ metadata }) => metadata.event === "rpc.error"
        && metadata.method === "session.prompt" && metadata.reason === "attention-pending"),
      "the attention-pending RPC error log");
      const log = f.logs.find(({ metadata }) => metadata.event === "rpc.error"
        && metadata.method === "session.prompt" && metadata.reason === "attention-pending");
      expect(log?.metadata).toMatchObject({
        code: "busy",
        reason: "attention-pending",
        operationId: "synthetic-pending-operation",
        ageMs: expect.any(Number),
      });
      expect(log?.metadata.ageMs).toBeGreaterThanOrEqual(2_500);
      return { reason: log?.metadata.reason, operationId: log?.metadata.operationId, ageMs: log?.metadata.ageMs };
    } finally {
      internals.attentionBarrier = previousBarrier;
      internals.pendingAssistantCompletion = previousCompletion;
    }
  });

  archiveCase("rejects archiving a session that is running", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("busy");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    f.faux.setResponses([async () => { await barrier; return fauxAssistantMessage("finished"); }]);
    const opened = await client.request("busy-open", "session.open", { sessionId: session.id });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    await client.request("busy-sync", "session.sync", { sessionId: session.id, syncToken: opened.result.syncToken });
    const prompt = await client.request("busy-prompt", "session.prompt", {
      commandId: "busy-prompt-command", sessionId: session.id, text: "stay running",
    });
    expect(prompt.ok, JSON.stringify(prompt)).toBe(true);
    await waitFor(async () => (await list(client, "exclude")).sessions.some((row) => row.id === session.id && row.phase === "running"), "running phase");
    const running = await client.request("busy-archive", "session.archive.set", {
      commandId: "busy-archive-command", sessionId: session.id, archived: true,
    });
    expect(running).toMatchObject({ ok: false, error: { code: "busy" } });
    release();
    await waitFor(async () => (await list(client, "exclude")).sessions.some((row) => row.id === session.id && row.phase === "idle"), "idle phase");

    expect((await list(client, "exclude")).sessions.map((row) => row.id)).toContain(session.id);
    expect((await list(client, "only")).sessions).toHaveLength(0);
    return {
      running: running.error.code,
      archivedRowsAfterRejections: (await list(client, "only")).sessions.length,
    };
  });

  archiveCase("rejects archive promptly while a long session-lane request is in flight", async () => {
    const f = await fixture({ extensions: [{ name: "hold.ts", source: holdCommandExtension }] });
    const client = await f.connect();
    const held = await f.coldSession("lane-holder");
    const unrelated = await f.coldSession("lane-bystander");
    await openSession(client, held.id);

    const holding = client.request("lane-hold-prompt", "session.prompt", {
      commandId: "lane-hold-prompt-command", sessionId: held.id, text: "/hold",
    });
    const registry = f.current().registry as unknown as { slots: Map<string, { isBusy: boolean }> };
    await waitFor(() => registry.slots.get(held.id)?.isBusy === true, "held session lane");
    const projection = (await list(client, "exclude")).sessions.find((row) => row.id === held.id);
    expect(projection?.phase).toBe("idle");

    const archive = await client.request("lane-hold-archive", "session.archive.set", {
      commandId: "lane-hold-archive-command", sessionId: held.id, archived: true,
    });
    expect(archive).toMatchObject({ ok: false, error: { code: "busy" } });
    const bystander = await client.request("lane-bystander-open", "session.open", { sessionId: unrelated.id });
    expect(bystander.ok, JSON.stringify(bystander)).toBe(true);
    expect(await listedIds(client, "exclude")).toContain(unrelated.id);
    expect(registry.slots.get(held.id)?.isBusy).toBe(true);

    await writeFile(join(f.root, "hold-release"), "", "utf8");
    const released = await holding;
    expect(released.ok, JSON.stringify(released)).toBe(true);
    expect(await archivedRecord(f.root, held.id)).toBeUndefined();
    return {
      archiveError: archive.error.code,
      archiveRetryable: archive.error.retryable,
      projectionWhileHeld: projection?.phase,
      unrelatedOpenWhileHeld: bystander.ok,
    };
  });

  archiveCase("rejects an archive retryably when only another request's entry blocks it", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("transient-blocker");
    await openSession(client, session.id);
    const work = (f.current().registry as unknown as {
      workRegistry: { begin(admission: { kind: string; method: string; sessionId: string; hostEpoch: string }): { settle(): void } };
    }).workRegistry.begin({
      kind: "rpc-mutation", method: "session.rename", sessionId: session.id, hostEpoch: "",
    });
    try {
      const archive = await client.request("transient-archive", "session.archive.set", {
        commandId: "transient-archive-command", sessionId: session.id, archived: true,
      });
      expect(archive).toMatchObject({ ok: false, error: { code: "busy", retryable: true } });
      expect(await archivedRecord(f.root, session.id)).toBeUndefined();
      expect(await listedIds(client, "exclude")).toContain(session.id);
    } finally {
      work.settle();
    }
    const retried = await archiveSession(client, session.id, "transient-retry-archive-command");
    return {
      retriedArchivedAt: retried.archivedAt,
      archivedRows: (await list(client, "only")).sessions.map((row) => row.id),
    };
  });

  archiveCase("keeps a session unarchived when an automation holds its lease", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("automation-lease");
    await openSession(client, session.id);
    const lease = await f.current().registry.acquireOwnedSessionLease(session.id);
    try {
      const archive = await client.request("automation-lease-archive", "session.archive.set", {
        commandId: "automation-lease-archive-command", sessionId: session.id, archived: true,
      });
      expect(archive).toMatchObject({ ok: false, error: { code: "busy" } });
      expect(await archivedRecord(f.root, session.id)).toBeUndefined();
      expect(await listedIds(client, "exclude")).toContain(session.id);
      return { archiveError: archive.error.code, archiveRetryable: archive.error.retryable };
    } finally {
      lease.release();
    }
  });

  archiveCase("rejects archiving a session waiting for a real user interaction", async () => {
    const f = await fixture({ extensions: [{ name: "select-hold.ts", source: selectCommandExtension }] });
    const client = await f.connect();
    const session = await f.coldSession("waiting-interaction");
    await openSession(client, session.id);
    const command = client.request("waiting-command", "session.prompt", {
      commandId: "waiting-command-command", sessionId: session.id, text: "/select-hold",
    });
    await waitFor(async () => (await list(client, "exclude")).sessions.some(
      (row) => row.id === session.id && row.waitingForUser === true), "waiting for user");
    const projection = (await list(client, "exclude")).sessions.find((row) => row.id === session.id);
    const reopened = await client.request("waiting-reopen", "session.open", { sessionId: session.id });
    const pending = reopened.result.session.extensionPresentation.pendingInteractions[0] as {
      id: string; hostEpoch: string; presentationRevision: number; method: string;
    };
    expect(pending, "pending interaction").toBeDefined();

    const archive = await client.request("waiting-archive", "session.archive.set", {
      commandId: "waiting-archive-command", sessionId: session.id, archived: true,
    });
    expect(archive).toMatchObject({ ok: false, error: { code: "busy", retryable: false } });
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();

    const answered = await client.request("waiting-respond", "extension.respond", {
      commandId: "waiting-respond-command",
      sessionId: session.id,
      interactionId: pending.id,
      hostEpoch: pending.hostEpoch,
      presentationRevision: pending.presentationRevision,
      value: "Keep",
    });
    expect(answered.ok, JSON.stringify(answered)).toBe(true);
    await waitFor(async () => !(await list(client, "exclude")).sessions.some(
      (row) => row.id === session.id && row.waitingForUser === true), "interaction settled");
    await command;

    const retried = await archiveSession(client, session.id, "waiting-retry-archive-command");
    expect(retried.archivedAt).toBeDefined();
    return {
      archiveError: archive.error.code,
      archiveRetryable: archive.error.retryable,
      waitingForUserProjection: projection?.waitingForUser,
      interactionMethod: pending.method,
      archivedAfterAnswer: (await list(client, "only")).sessions.map((row) => row.id),
    };
  });

  archiveCase("keeps the record of a session that started before startup recovery finished", async () => {
    let liveSessionId = "";
    const f = await fixture({
      duringStartupRecovery: async (registry, cwd) => {
        const slot = await registry.create(cwd);
        liveSessionId = slot.id;
        await registry.setArchived(slot.id, true);
      },
    });
    const client = await f.connect();
    expect(await archivedRecord(f.root, liveSessionId)).toBeDefined();
    expect(await listedIds(client, "only")).toEqual([liveSessionId]);
    expect(await listedIds(client, "exclude")).not.toContain(liveSessionId);
    return {
      liveSessionId,
      archivedRows: (await list(client, "only")).sessions.map((row) => row.archivedAt),
    };
  });

  archiveCase("keeps the record of a session archived while startup recovery was scanning", async () => {
    let liveSessionId = "";
    let archiving: Promise<void> | undefined;
    const f = await fixture({
      duringStartupRecovery: async (registry, cwd) => {
        const attention = (registry as unknown as {
          attention: { prune(retainedSessionIds: ReadonlySet<string>): Promise<boolean> };
        }).attention;
        const durablePrune = attention.prune.bind(attention);
        let entered!: () => void;
        const inPrune = new Promise<void>((resolve) => { entered = resolve; });
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => { release = resolve; });
        attention.prune = async (retained) => {
          entered();
          await barrier;
          return durablePrune(retained);
        };
        archiving = (async () => {
          await inPrune;
          const slot = await registry.create(cwd);
          liveSessionId = slot.id;
          await registry.setArchived(slot.id, true);
          release();
        })();
      },
    });
    const client = await f.connect();
    await archiving;
    expect(await archivedRecord(f.root, liveSessionId)).toBeDefined();
    expect(await listedIds(client, "only")).toEqual([liveSessionId]);
    expect(await listedIds(client, "exclude")).not.toContain(liveSessionId);
    return {
      liveSessionId,
      archivedRows: (await list(client, "only")).sessions.map((row) => row.archivedAt),
    };
  });

  archiveCase("unarchives a session while its run is still active", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("unarchive-running");
    await openSession(client, session.id);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    f.faux.setResponses([async () => { await barrier; return fauxAssistantMessage("running"); }]);
    await archiveSession(client, session.id, "unarchive-running-archive-command");
    const prompt = await client.request("unarchive-running-prompt", "session.prompt", {
      commandId: "unarchive-running-prompt-command", sessionId: session.id, text: "run while I unarchive",
    });
    expect(prompt.ok, JSON.stringify(prompt)).toBe(true);
    await waitFor(async () => (await list(client, "exclude")).sessions.some(
      (row) => row.id === session.id && row.phase === "running"), "running phase");
    const unarchive = await client.request("unarchive-running-reset", "session.archive.set", {
      commandId: "unarchive-running-reset-command", sessionId: session.id, archived: false,
    });
    expect(unarchive.ok, JSON.stringify(unarchive)).toBe(true);
    release();
    return {
      runningPhase: (await list(client, "exclude")).sessions.find((row) => row.id === session.id)?.phase,
      unarchiveResult: unarchive.result,
      archivedRows: (await list(client, "only")).sessions.length,
    };
  });

  archiveCase("keeps archive state across a Gateway restart and an open", async () => {
    const f = await fixture();
    const first = await f.connect();
    const session = await f.coldSession("restart");
    const archived = await first.request("restart-archive", "session.archive.set", {
      commandId: "restart-archive-command", sessionId: session.id, archived: true,
    });
    expect(archived.ok).toBe(true);
    await f.restart();
    const second = await f.connect();
    expect((await list(second, "exclude")).sessions.map((row) => row.id)).not.toContain(session.id);
    const only = await list(second, "only");
    expect(only.sessions.map((row) => row.id)).toEqual([session.id]);
    expect(only.sessions[0]?.archivedAt).toBe(archived.result.archivedAt);

    const opened = await second.request("restart-open", "session.open", { sessionId: session.id });
    expect(opened.ok).toBe(true);
    await second.request("restart-sync", "session.sync", { sessionId: session.id, syncToken: opened.result.syncToken });
    expect((await list(second, "exclude")).sessions.map((row) => row.id)).not.toContain(session.id);
    expect((await list(second, "only")).sessions.map((row) => row.id)).toEqual([session.id]);
    return {
      archivedAt: archived.result.archivedAt,
      archivedRowsAfterRestart: (await list(second, "only")).sessions.map((row) => row.id),
      archivedRowsAfterOpen: (await list(second, "only")).sessions.map((row) => row.id),
    };
  });

  archiveCase("keeps a renamed session archived and forks an unarchived child", async () => {
    const f = await fixture();
    const client = await f.connect();
    const parent = await f.coldSession("fork-parent");
    await client.request("fork-archive", "session.archive.set", {
      commandId: "fork-archive-command", sessionId: parent.id, archived: true,
    });
    const renamed = await client.request("fork-rename", "session.rename", {
      commandId: "fork-rename-command", sessionId: parent.id, name: "Archived and renamed",
    });
    expect(renamed.ok).toBe(true);
    const only = await list(client, "only");
    expect(only.sessions.map((row) => row.id)).toEqual([parent.id]);

    const opened = await client.request("fork-open", "session.open", { sessionId: parent.id });
    await client.request("fork-sync", "session.sync", { sessionId: parent.id, syncToken: opened.result.syncToken });
    const entryId = (SessionManager.open(parent.file).getBranch().at(-1) as { id?: string } | undefined)?.id;
    expect(typeof entryId).toBe("string");
    const forked = await client.request("fork-request", "session.fork", {
      commandId: "fork-command", sessionId: parent.id, entryId: entryId!, position: "at",
    });
    expect(forked.ok, JSON.stringify(forked)).toBe(true);
    const childId = forked.result.sessionId as string;
    expect(childId).not.toBe(parent.id);

    const excluded = await list(client, "exclude");
    const child = excluded.sessions.find((row) => row.id === childId);
    expect(child).toBeDefined();
    expect(child?.archivedAt).toBeUndefined();
    expect((await list(client, "only")).sessions.map((row) => row.id)).toEqual([parent.id]);
    return {
      childId,
      childArchivedAt: child?.archivedAt ?? null,
      archivedRows: (await list(client, "only")).sessions.map((row) => row.id),
    };
  });

  archiveCase("rejects archiving a runtime-owned subagent session", async () => {
    const f = await fixture();
    const client = await f.connect();
    const parent = await f.coldSession("subagent-parent");
    const childDirectory = join(f.sessionDirectory, parent.id, "worker", "run-0");
    await mkdir(childDirectory, { recursive: true });
    const childId = "runtime-owned-subagent-child";
    await writeFile(join(childDirectory, "session.jsonl"), `${JSON.stringify({
      type: "session", version: 3, id: childId, timestamp: new Date().toISOString(), cwd: f.cwd,
    })}\n`);
    await f.settle();
    const rejected = await client.request("subagent-archive-request", "session.archive.set", {
      commandId: "subagent-archive-command", sessionId: childId, archived: true,
    });
    expect(rejected).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect((await list(client, "only")).sessions).toHaveLength(0);
    return { code: rejected.error.code };
  });

  archiveCase("deletes an archived session and never resurrects its archive record", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("delete");
    await client.request("delete-archive", "session.archive.set", {
      commandId: "delete-archive-command", sessionId: session.id, archived: true,
    });
    expect((await list(client, "only")).sessions).toHaveLength(1);
    const deleted = await client.request("delete-session", "session.delete", {
      commandId: "delete-archived-session-command", sessionId: session.id,
    });
    expect(deleted.ok, JSON.stringify(deleted)).toBe(true);
    const store = JSON.parse(await readFile(join(f.root, "state", "session-archive.json"), "utf8")) as { sessions: Record<string, unknown> };
    expect(Object.keys(store.sessions)).toEqual([]);
    expect((await list(client, "only")).sessions).toHaveLength(0);
    expect((await list(client, "exclude")).archivedCount).toBe(0);

    await writeFile(session.file, `${JSON.stringify({
      type: "session", version: 3, id: session.id, timestamp: new Date().toISOString(), cwd: f.cwd,
    })}\n${JSON.stringify({
      type: "message", id: "recreated-entry", timestamp: Date.now(),
      message: { role: "assistant", content: [{ type: "text", text: "re-created" }] },
    })}\n`);
    await f.settle();
    const afterRecreate = await list(client, "exclude");
    expect(afterRecreate.sessions.map((row) => row.id)).toContain(session.id);
    expect(afterRecreate.archivedCount).toBe(0);
    expect((await list(client, "only")).sessions).toHaveLength(0);
    return {
      storeAfterDelete: Object.keys(store.sessions),
      recreatedSessionVisible: afterRecreate.sessions.some((row) => row.id === session.id),
      archivedCountAfterRecreate: afterRecreate.archivedCount,
    };
  });

  archiveCase("archives a live idle session and unarchives it again", async () => {
    const f = await fixture();
    const client = await f.connect();
    const slot = await f.current().registry.create(f.cwd);
    const response = await client.request("live-archive", "session.archive.set", {
      commandId: "live-archive-command", sessionId: slot.id, archived: true,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    expect(slot.persistedSessionFile).toBeUndefined();
    expect((await list(client, "only")).sessions.map((row) => row.id)).toEqual([slot.id]);

    const restored = await client.request("live-unarchive", "session.archive.set", {
      commandId: "live-unarchive-command", sessionId: slot.id, archived: false,
    });
    expect(restored.result).toEqual({ archived: false });
    expect((await list(client, "only")).sessions).toHaveLength(0);
    expect((await list(client, "exclude")).sessions.map((row) => row.id)).toEqual([slot.id]);
    return {
      liveOnlyArchivedAt: response.result.archivedAt,
      unarchiveResult: restored.result,
      runtimeStarts: f.runtimeFactory.mock.calls.length,
    };
  });

  archiveCase("carries archive state on the opened snapshot and republishes it on every change", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("snapshot-archive");
    const archivedWhileCold = await archiveSession(client, session.id, "snapshot-cold-archive-command");
    await openSession(client, session.id);
    const opened = client.frames.find((frame) => frame.id === `open-${session.id}`);
    expect(opened.result.session.archivedAt).toBe(archivedWhileCold.archivedAt);

    const beforeUnarchive = deliveredAuthorityFrames(client, session.id).length;
    const unarchive = await client.request("snapshot-unarchive", "session.archive.set", {
      commandId: "snapshot-unarchive-command", sessionId: session.id, archived: false,
    });
    expect(unarchive.ok, JSON.stringify(unarchive)).toBe(true);
    await waitFor(() => deliveredAuthorityFrames(client, session.id).length > beforeUnarchive
      && latestSnapshot(client, session.id)?.archivedAt === undefined, "unarchive republish");

    const archivedWhileLive = await archiveSession(client, session.id, "snapshot-live-archive-command");
    await waitFor(() => latestSnapshot(client, session.id)?.archivedAt !== undefined, "archive republish");
    expect(latestSnapshot(client, session.id)?.archivedAt).toBe(archivedWhileLive.archivedAt);

    f.faux.setResponses([fauxAssistantMessage("awake")]);
    const prompt = await client.request("snapshot-prompt", "session.prompt", {
      commandId: "snapshot-prompt-command", sessionId: session.id, text: "come back",
    });
    expect(prompt.ok, JSON.stringify(prompt)).toBe(true);
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();
    await waitFor(() => latestSnapshot(client, session.id)?.archivedAt === undefined, "admission republish");
    return {
      archivedAtOnOpen: opened.result.session.archivedAt,
      snapshotWhileArchived: archivedWhileLive.archivedAt,
      snapshotAfterUnarchive: latestSnapshot(client, session.id)?.archivedAt ?? null,
      snapshotWhileRunning: latestSnapshot(client, session.id)?.archivedAt ?? null,
    };
  });

  archiveCase("clears archive state before a prompt is admitted and announces it to every client", async () => {
    const f = await fixture();
    const first = await f.connect();
    const second = await f.connect();
    const session = await f.coldSession("prompt-unarchive");
    await openSession(first, session.id);
    await archiveSession(first, session.id, "prompt-archive-command");
    expect(await listedIds(first, "exclude")).not.toContain(session.id);
    const announcementAt = { first: listChangedFrames(first), second: listChangedFrames(second) };
    f.faux.setResponses([fauxAssistantMessage("awake")]);

    const prompt = await first.request("prompt-unarchive-request", "session.prompt", {
      commandId: "prompt-unarchive-command", sessionId: session.id, text: "come back",
    });
    expect(prompt.ok, JSON.stringify(prompt)).toBe(true);
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();

    await waitFor(async () => (await listedIds(first, "exclude")).includes(session.id), "visible on the prompting client");
    await waitFor(async () => (await listedIds(second, "exclude")).includes(session.id), "visible on the observing client");
    await waitFor(() => listChangedFrames(first) > announcementAt.first, "first client list change");
    await waitFor(() => listChangedFrames(second) > announcementAt.second, "second client list change");
    expect(f.archiveDiagnostic).toHaveBeenCalledWith({ outcome: "auto-unarchived", trigger: "admission" });
    await waitFor(async () => (await list(first, "exclude")).sessions.some(
      (row) => row.id === session.id && row.phase === "idle"), "settled");
    return {
      canonicalRecord: (await archivedRecord(f.root, session.id)) ?? null,
      promptingClientListChanged: listChangedFrames(first) - announcementAt.first,
      observingClientListChanged: listChangedFrames(second) - announcementAt.second,
    };
  });

  archiveCase("clears archive state when Bash is admitted", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("bash-unarchive");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "bash-archive-command");

    const bash = await client.request("bash-unarchive-request", "session.bash", {
      commandId: "bash-unarchive-command", sessionId: session.id, command: "echo archive-bash", excludeFromContext: true,
    });
    expect(bash.ok, JSON.stringify(bash)).toBe(true);
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();
    expect(await listedIds(client, "exclude")).toContain(session.id);
    expect(f.archiveDiagnostic).toHaveBeenCalledWith({ outcome: "auto-unarchived", trigger: "admission" });
    return {
      canonicalRecord: (await archivedRecord(f.root, session.id)) ?? null,
      archivedRows: (await list(client, "only")).sessions.length,
    };
  });

  archiveCase("clears archive state when a manual compaction is admitted", async () => {
    const f = await fixture({ settings: { compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 0 } } });
    const client = await f.connect();
    const session = await f.coldSession("compaction-unarchive");
    await openSession(client, session.id);
    f.faux.setResponses([
      fauxAssistantMessage(`History for compaction. ${"detail ".repeat(200)}`),
      fauxAssistantMessage("turn prefix summary"),
      fauxAssistantMessage("compacted summary"),
      fauxAssistantMessage("compacted summary"),
    ]);
    const primed = await client.request("compaction-prime", "session.prompt", {
      commandId: "compaction-prime-command", sessionId: session.id, text: `Prime the history. ${"context ".repeat(200)}`,
    });
    expect(primed.ok, JSON.stringify(primed)).toBe(true);
    await waitFor(async () => (await list(client, "exclude")).sessions.some(
      (row) => row.id === session.id && row.phase === "idle"), "primed history settled");
    await archiveSession(client, session.id, "compaction-archive-command");

    const compaction = await client.request("compaction-unarchive-request", "session.compact", {
      commandId: "compaction-unarchive-command", sessionId: session.id,
    });
    expect(compaction.ok, JSON.stringify(compaction)).toBe(true);
    expect(compaction.result).toMatchObject({ compacted: true });
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();
    expect(await listedIds(client, "exclude")).toContain(session.id);
    expect(f.archiveDiagnostic).toHaveBeenCalledWith({ outcome: "auto-unarchived", trigger: "admission" });
    return {
      queued: compaction.result.queued,
      canonicalRecord: (await archivedRecord(f.root, session.id)) ?? null,
    };
  });

  archiveCase("keeps a refused manual compaction archived", async () => {
    const f = await fixture();
    const client = await f.connect();
    await f.current().registry.initializeBlobStorage();
    const session = await f.coldSession("refused-compaction");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "refused-compaction-archive");

    const exports = (f.current().registry as unknown as {
      exports: { withFileProductionAdmission<T>(operation: () => Promise<T>): Promise<T> };
    }).exports;
    const durableAdmission = exports.withFileProductionAdmission.bind(exports);
    let producing = false;
    let releaseExport!: () => void;
    const exportBarrier = new Promise<void>((resolve) => { releaseExport = resolve; });
    exports.withFileProductionAdmission = async (operation) => {
      producing = true;
      await exportBarrier;
      return durableAdmission(operation);
    };
    const exporting = client.request("refused-compaction-export", "session.export", { sessionId: session.id, format: "html" });
    await waitFor(() => producing, "export in flight");

    const refused = await client.request("refused-compaction-request", "session.compact", {
      commandId: "refused-compaction-command", sessionId: session.id,
    });
    expect(refused).toMatchObject({ ok: false, error: { code: "busy" } });
    expect(await archivedRecord(f.root, session.id)).toBeDefined();
    expect(await listedIds(client, "only")).toEqual([session.id]);
    expect(await listedIds(client, "exclude")).not.toContain(session.id);
    expect(f.archiveDiagnostic).not.toHaveBeenCalledWith({ outcome: "auto-unarchived", trigger: "admission" });

    releaseExport();
    const exported = await exporting;
    expect(exported.ok, JSON.stringify(exported)).toBe(true);
    exports.withFileProductionAdmission = durableAdmission;
    return {
      compactionError: refused.error.code,
      retainedRecord: (await archivedRecord(f.root, session.id)) ?? null,
      exportBlobId: exported.result.blobId,
    };
  });

  archiveCase("clears archive state for an automation-owned prompt on an existing session", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("automation-unarchive");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "automation-archive-command");
    f.faux.setResponses([fauxAssistantMessage("scheduled response")]);

    const lease = await f.current().registry.acquireOwnedSessionLease(session.id);
    const admission = await lease.slot.prompt(
      "scheduled run",
      [],
      undefined,
      { text: "scheduled run", attachmentEnvelope: "", attachmentCount: 0 },
      undefined,
      {
        operationId: "automation:fixture-operation",
        origin: { kind: "gateway", ownerId: "fixture-automation", title: "Automation", confidence: "boundary" },
        onTerminal: () => {},
      },
    );
    lease.release();
    expect(admission.operationId).toBe("automation:fixture-operation");
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();
    await waitFor(async () => (await listedIds(client, "exclude")).includes(session.id), "automation target visible");
    await waitFor(async () => !(await f.current().registry.acquire(session.id)).isBusy, "automation run settled");
    return {
      operationId: admission.operationId,
      canonicalRecord: (await archivedRecord(f.root, session.id)) ?? null,
    };
  });

  archiveCase("treats a queued prompt as busy for archive admission", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("queued-unarchive");
    await openSession(client, session.id);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    f.faux.setResponses([async () => { await barrier; return fauxAssistantMessage("finished"); }]);

    const running = await client.request("queued-running-prompt", "session.prompt", {
      commandId: "queued-running-prompt-command", sessionId: session.id, text: "stay running",
    });
    expect(running.ok, JSON.stringify(running)).toBe(true);
    await waitFor(async () => (await list(client, "exclude")).sessions.some(
      (row) => row.id === session.id && row.phase === "running"), "running phase");
    const queued = await client.request("queued-follow-up", "session.prompt", {
      commandId: "queued-follow-up-command", sessionId: session.id, text: "queued follow-up", behavior: "followUp",
    });
    expect(queued.ok, JSON.stringify(queued)).toBe(true);

    const archive = await client.request("queued-archive", "session.archive.set", {
      commandId: "queued-archive-command", sessionId: session.id, archived: true,
    });
    expect(archive).toMatchObject({ ok: false, error: { code: "busy" } });
    release();
    await waitFor(async () => (await list(client, "exclude")).sessions.some(
      (row) => row.id === session.id && row.phase === "idle"), "settled");
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();
    return {
      archiveError: archive.error.code,
      queuedOperationId: queued.result.operationId,
    };
  });

  archiveCase("clears archive state when an extension starts a turn without Gateway admission", async () => {
    const f = await fixture({ extensions: [{ name: "wake.ts", source: wakeExtension }] });
    const client = await f.connect();
    const session = await f.coldSession("backstop-unarchive");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "backstop-archive-command");
    expect(await listedIds(client, "exclude")).not.toContain(session.id);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    f.faux.setResponses([async () => { await barrier; return fauxAssistantMessage("woke by itself"); }]);
    try {
      await writeFile(join(f.root, "wake-trigger"), "", "utf8");
      await waitFor(async () => (await list(client, "exclude")).sessions.some(
        (row) => row.id === session.id && row.phase === "running"), "externally started run");
      const visibleWhileRunning = (await list(client, "exclude")).sessions.find((row) => row.id === session.id);
      expect(visibleWhileRunning?.phase).toBe("running");
      expect(visibleWhileRunning?.archivedAt).toBeUndefined();
      await waitFor(() => f.archiveDiagnostic.mock.calls.some(
        (call) => JSON.stringify(call[0]) === JSON.stringify({ outcome: "auto-unarchived", trigger: "backstop" })), "backstop diagnostic");
      expect(await archivedRecord(f.root, session.id)).toBeUndefined();
      release();
      await waitFor(async () => (await list(client, "exclude")).sessions.some(
        (row) => row.id === session.id && row.phase === "idle"), "settled");
      return {
        visibleWhileRunning: visibleWhileRunning?.phase,
        canonicalRecord: (await archivedRecord(f.root, session.id)) ?? null,
        diagnostics: f.archiveDiagnostic.mock.calls.map((call) => call[0]),
      };
    } finally {
      release();
    }
  });

  archiveCase("restores visibility and retries the record when the backstop write fails", async () => {
    const f = await fixture({ extensions: [{ name: "wake.ts", source: wakeExtension }] });
    const client = await f.connect();
    const session = await f.coldSession("backstop-write-failure");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "backstop-failure-archive-command");
    const listChangesBefore = listChangedFrames(client);
    const restoreRemovals = failArchiveRemovals(f.current().registry);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    f.faux.setResponses([async () => { await barrier; return fauxAssistantMessage("woke by itself"); }]);
    try {
      await writeFile(join(f.root, "wake-trigger"), "", "utf8");
      await waitFor(() => listChangedFrames(client) > listChangesBefore, "restoration membership change");
      const visible = (await list(client, "exclude")).sessions.find((row) => row.id === session.id);
      expect(visible?.phase).toBe("running");
      expect(visible?.archivedAt).toBeUndefined();
      expect(f.archiveDiagnostic).toHaveBeenCalledWith({ outcome: "failure", stage: "auto-unarchive" });
      expect(await archivedRecord(f.root, session.id)).toBeDefined();

      restoreRemovals();
      release();
      await waitFor(async () => (await archivedRecord(f.root, session.id)) === undefined, "record cleared on retry");
      await waitFor(async () => (await list(client, "only")).sessions.length === 0, "archived projection empty");
      return {
        listChanges: listChangedFrames(client) - listChangesBefore,
        visibleWhileRunning: visible?.phase,
        canonicalRecordAfterRetry: (await archivedRecord(f.root, session.id)) ?? null,
        archivedRowsAfterRetry: (await list(client, "only")).sessions.length,
      };
    } finally {
      restoreRemovals();
      release();
    }
  });

  archiveCase("settles a pending backstop write before disposal resolves", async () => {
    const f = await fixture({ extensions: [{ name: "wake.ts", source: wakeExtension }] });
    const client = await f.connect();
    const session = await f.coldSession("dispose-drain");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "dispose-drain-archive-command");
    const registry = f.current().registry;
    const store = (registry as unknown as { archive: { remove(sessionId: string): Promise<boolean> } }).archive;
    const durable = store.remove.bind(store);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    let settled = false;
    store.remove = async (sessionId: string) => {
      entered = true;
      await barrier;
      const removed = await durable(sessionId);
      settled = true;
      return removed;
    };
    let resume!: () => void;
    const runBarrier = new Promise<void>((resolve) => { resume = resolve; });
    f.faux.setResponses([async () => { await runBarrier; return fauxAssistantMessage("woke by itself"); }]);
    await writeFile(join(f.root, "wake-trigger"), "", "utf8");
    await waitFor(() => entered, "backstop write in flight");
    resume();

    const disposing = registry.dispose();
    const outcome = await Promise.race([
      disposing.then(() => "disposed" as const),
      new Promise<"waiting">((resolve) => { setTimeout(() => resolve("waiting"), 250); }),
    ]);
    expect(outcome).toBe("waiting");
    release();
    await disposing;
    expect(settled).toBe(true);
    expect(await archivedRecord(f.root, session.id)).toBeUndefined();
    return {
      outcomeWhileWriteBlocked: outcome,
      settledBeforeDisposeResolved: settled,
      recordAfterDispose: (await archivedRecord(f.root, session.id)) ?? null,
      pendingAttempts: (registry as unknown as { archiveRestorationAttempts: Map<string, unknown> })
        .archiveRestorationAttempts.size,
    };
  });

  archiveCase("re-archives a pending restoration with its own timestamp", async () => {
    const f = await fixture({ extensions: [{ name: "wake.ts", source: wakeExtension }] });
    const client = await f.connect();
    const session = await f.coldSession("pending-restoration");
    await openSession(client, session.id);
    const first = await archiveSession(client, session.id, "pending-archive-command");
    const restoreRemovals = failArchiveRemovals(f.current().registry);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    f.faux.setResponses([async () => { await barrier; return fauxAssistantMessage("woke by itself"); }]);
    try {
      await writeFile(join(f.root, "wake-trigger"), "", "utf8");
      await waitFor(async () => (await list(client, "exclude")).sessions.some(
        (row) => row.id === session.id && row.phase === "running"), "externally started run");
      release();
      await waitFor(() => !(f.current().registry as unknown as { slots: Map<string, { isBusy: boolean }> })
        .slots.get(session.id)?.isBusy, "run settled");
      expect(await archivedRecord(f.root, session.id)).toBeDefined();
      restoreRemovals();
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(Date.parse(first.archivedAt) + 1_000);
      const second = await archiveSession(client, session.id, "pending-rearchive-command").finally(() => vi.useRealTimers());
      expect(Date.parse(second.archivedAt)).toBeGreaterThan(Date.parse(first.archivedAt));
      const stored = await archivedRecord(f.root, session.id) as { archivedAt: string };
      expect(stored.archivedAt).toBe(second.archivedAt);
      return {
        firstArchivedAt: first.archivedAt,
        secondArchivedAt: second.archivedAt,
        archivedRows: (await list(client, "only")).sessions.map((row) => row.archivedAt),
      };
    } finally {
      restoreRemovals();
    }
  });

  archiveCase("rejects a prompt retryably when archive state cannot be cleared", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("persist-failure");
    await openSession(client, session.id);
    await archiveSession(client, session.id, "failure-archive-command");
    const registry = f.current().registry as unknown as {
      markers: { evidence(): Promise<ReadonlyMap<string, readonly unknown[]>> };
    };
    const restoreRemovals = failArchiveRemovals(f.current().registry);
    f.faux.setResponses([fauxAssistantMessage("must never run")]);

    let prompt: any;
    try {
      prompt = await client.request("failure-prompt", "session.prompt", {
        commandId: "failure-prompt-command", sessionId: session.id, text: "must not run",
      });
    } finally {
      restoreRemovals();
    }
    expect(prompt).toMatchObject({ ok: false, error: { code: "busy", retryable: true } });
    expect(f.archiveDiagnostic).toHaveBeenCalledWith({ outcome: "failure", stage: "auto-unarchive" });
    expect(await archivedRecord(f.root, session.id)).toBeDefined();
    expect(await listedIds(client, "only")).toEqual([session.id]);
    expect([...(await registry.markers.evidence()).keys()]).not.toContain(session.id);
    const slot = await f.current().registry.acquire(session.id);
    expect(slot.isBusy).toBe(false);
    expect(slot.snapshot().phase).toBe("idle");
    return {
      promptError: prompt.error.code,
      retryable: prompt.error.retryable,
      runMarkers: (await registry.markers.evidence()).size,
      phaseAfterRejection: slot.snapshot().phase,
    };
  });

  archiveCase("holds the session lane from archive admission through the durable commit", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("lane-hold");
    await openSession(client, session.id);
    const registry = f.current().registry as unknown as {
      archive: { archive(sessionId: string): Promise<string> };
    };
    const durableArchive = registry.archive.archive.bind(registry.archive);
    let enteredCommit!: () => void;
    const inCommit = new Promise<void>((resolve) => { enteredCommit = resolve; });
    let releaseCommit!: () => void;
    const commitBarrier = new Promise<void>((resolve) => { releaseCommit = resolve; });
    registry.archive.archive = async (sessionId: string) => {
      enteredCommit();
      await commitBarrier;
      return durableArchive(sessionId);
    };
    f.faux.setResponses([fauxAssistantMessage("must not be hidden")]);
    let promptSettled = false;
    try {
      const archivePromise = client.request("lane-hold-archive", "session.archive.set", {
        commandId: "lane-hold-archive-command", sessionId: session.id, archived: true,
      });
      await inCommit;
      const promptPromise = client.request("lane-hold-prompt", "session.prompt", {
        commandId: "lane-hold-prompt-command", sessionId: session.id, text: "must not run hidden",
      }).then((response) => { promptSettled = true; return response; });
      const lane = (await f.current().registry.acquire(session.id)).lane as unknown as { waiting: Set<unknown> };
      await waitFor(() => promptSettled || lane.waiting.size > 0, "the prompt queues behind the archive commit on the session lane");
      await new Promise((resolve) => setImmediate(resolve));
      const admittedDuringCommit = promptSettled;
      expect(admittedDuringCommit).toBe(false);
      releaseCommit();
      expect((await archivePromise).ok).toBe(true);
      const prompt = await promptPromise;
      expect(prompt.ok, JSON.stringify(prompt)).toBe(true);
      expect(await archivedRecord(f.root, session.id)).toBeUndefined();
      await waitFor(async () => (await list(client, "exclude")).sessions.some((row) => row.id === session.id), "visible after the commit");
      return {
        promptAdmittedDuringCommit: admittedDuringCommit,
        archiveCommitted: (await archivePromise).ok,
        canonicalRecordAfterAdmission: (await archivedRecord(f.root, session.id)) ?? null,
      };
    } finally {
      releaseCommit();
      registry.archive.archive = durableArchive;
    }
  });

  archiveCase("never commits an archive over a run that admission already admitted", async () => {
    const f = await fixture();
    const client = await f.connect();
    const session = await f.coldSession("race");
    await openSession(client, session.id);
    const registry = f.current().registry as unknown as {
      archive: { archivedAt(sessionId: string): string | undefined };
    };
    const slot = await f.current().registry.acquire(session.id);
    const outcomes = { promptAdmitted: 0, archiveWonPromptRejected: 0, bothCommitted: 0 };
    const rounds = 10;
    for (let round = 0; round < rounds; round += 1) {
      f.faux.setResponses([fauxAssistantMessage(`race response ${round}`)]);
      if (round % 2 === 1) await list(client, "exclude", { limit: 1 });
      const [archive, prompt] = await Promise.all([
        client.request(`race-archive-${round}`, "session.archive.set", {
          commandId: `race-archive-command-${round}`, sessionId: session.id, archived: true,
        }),
        client.request(`race-prompt-${round}`, "session.prompt", {
          commandId: `race-prompt-command-${round}`, sessionId: session.id, text: `race ${round}`,
        }),
      ]);
      if (prompt.ok) {
        outcomes.promptAdmitted += 1;
        expect(registry.archive.archivedAt(session.id)).toBeUndefined();
        expect(await archivedRecord(f.root, session.id)).toBeUndefined();
        expect(await listedIds(client, "exclude")).toContain(session.id);
        if (archive.ok) outcomes.bothCommitted += 1;
      } else {
        expect(prompt).toMatchObject({ ok: false, error: { code: "busy" } });
        expect(archive.ok, JSON.stringify(archive)).toBe(true);
        outcomes.archiveWonPromptRejected += 1;
      }
      await waitFor(() => !slot.isBusy, "race run settled");
      const reset = await client.request(`race-reset-${round}`, "session.archive.set", {
        commandId: `race-reset-command-${round}`, sessionId: session.id, archived: false,
      });
      expect(reset.ok).toBe(true);
    }

    const gated = (() => {
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      return { barrier, release: () => release() };
    })();
    f.faux.setResponses([async () => { await gated.barrier; return fauxAssistantMessage("gated response"); }]);
    await archiveSession(client, session.id, "race-gated-archive-command");
    expect(await listedIds(client, "exclude")).not.toContain(session.id);
    const gatedPrompt = await client.request("race-gated-prompt", "session.prompt", {
      commandId: "race-gated-prompt-command", sessionId: session.id, text: "gated race",
    });
    expect(gatedPrompt.ok, JSON.stringify(gatedPrompt)).toBe(true);
    await waitFor(() => slot.snapshot().phase === "running", "gated run started");
    expect(registry.archive.archivedAt(session.id)).toBeUndefined();
    const duringRun = (await list(client, "exclude")).sessions.find((row) => row.id === session.id);
    expect(duringRun?.phase).toBe("running");
    expect(duringRun?.archivedAt).toBeUndefined();
    gated.release();
    await waitFor(() => !slot.isBusy, "gated run settled");
    return {
      rounds,
      outcomes,
      visibleWhileRunning: duringRun?.phase,
    };
  });

  archiveCase("reports the restored row when a run starts during the archive write", async () => {
    const f = await fixture({ extensions: [{ name: "wake.ts", source: wakeExtension }] });
    const client = await f.connect();
    const session = await f.coldSession("started-during-write");
    await openSession(client, session.id);
    const store = (f.current().registry as unknown as {
      archive: { archive(sessionId: string): Promise<string> };
    }).archive;
    const durableArchive = store.archive.bind(store);
    let enteredWrite!: () => void;
    const inWrite = new Promise<void>((resolve) => { enteredWrite = resolve; });
    let releaseWrite!: () => void;
    const writeBarrier = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let archiveWriteHeld = false;
    store.archive = async (sessionId) => {
      archiveWriteHeld = true;
      enteredWrite();
      await writeBarrier;
      archiveWriteHeld = false;
      return durableArchive(sessionId);
    };
    const stallState = () => `archive stall: watcherPolling=${existsSync(join(f.root, "wake-polling"))}, externalRunSubmitted=${existsSync(join(f.root, "wake-sent"))}, archiveWriteHeld=${archiveWriteHeld}`;
    const waitWithStallState = async (condition: () => boolean, label: string) => {
      try {
        await waitFor(condition, label);
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}; ${stallState()}`);
      }
    };
    let releaseRun!: () => void;
    const runBarrier = new Promise<void>((resolve) => { releaseRun = resolve; });
    f.faux.setResponses([async () => { await runBarrier; return fauxAssistantMessage("woke during the write"); }]);
    try {
      const archiving = client.request("started-during-write-request", "session.archive.set", {
        commandId: "started-during-write-command", sessionId: session.id, archived: true,
      });
      void archiving.catch(() => {});
      await inWrite;
      const releaseSocketWrites = stallOutboundWrites(f.current().server);
      await writeFile(join(f.root, "wake-trigger"), "", "utf8");
      await waitWithStallState(() => existsSync(join(f.root, "wake-sent")), "external turn submitted");
      await waitWithStallState(() => runningInRegistry(f.current().registry, session.id), "externally started run in the registry");
      releaseWrite();
      await waitFor(() => f.archiveDiagnostic.mock.calls.some(
        (call) => JSON.stringify(call[0]) === JSON.stringify({ outcome: "auto-unarchived", trigger: "backstop" })), "backstop diagnostic");
      releaseSocketWrites();
      await waitWithStallState(() => deliveredAuthorityFrames(client, session.id).some(
        (frame) => frame.payload?.phase === "running"), "externally started run");
      const response = await archiving;
      expect(response.ok, JSON.stringify(response)).toBe(true);
      expect(response.result).toEqual({ archived: false });
      expect(await listedIds(client, "exclude")).toContain(session.id);
      releaseRun();
      await waitFor(async () => (await archivedRecord(f.root, session.id)) === undefined, "record cleared behind the run");
      await waitFor(async () => (await list(client, "exclude")).sessions.some(
        (row) => row.id === session.id && row.phase === "idle"), "run settled");
      return {
        response: response.result,
        canonicalRecord: (await archivedRecord(f.root, session.id)) ?? null,
      };
    } finally {
      releaseWrite();
      releaseRun();
      store.archive = durableArchive;
    }
  });
  archiveCase("keeps a session switch to a session that already has records admissible", async () => {
    const f = await fixture({ extensions: [{ name: "switch.ts", source: switchCommandExtension }] });
    let client = await f.connect();
    const target = await f.coldSession("switch-target");
    await openSession(client, target.id);
    await client.request("switch-target-prompt", "session.prompt", {
      commandId: "switch-target-prompt-command", sessionId: target.id, text: "target turn",
    });
    await waitFor(async () => (await list(client, "exclude")).sessions.some(
      (row) => row.id === target.id && row.phase === "idle"), "target run settled");
    const attentionBefore = await attentionRecord(f.root, target.id);
    expect(attentionBefore, "target attention record before the switch").toBeDefined();
    await archiveSession(client, target.id, "switch-target-archive-command");
    const archiveBefore = await archivedRecord(f.root, target.id);
    expect(archiveBefore, "target archive record before the switch").toBeDefined();
    await f.restart();
    client = await f.connect();
    expect(await attentionRecord(f.root, target.id)).toEqual(attentionBefore);
    expect(await archivedRecord(f.root, target.id)).toEqual(archiveBefore);

    const source = await f.coldSession("switch-source");
    await openSession(client, source.id);
    const registry = f.current().registry as unknown as { slots: Map<string, unknown> };
    expect([...registry.slots.keys()]).toEqual([source.id]);
    const switched = await client.request("switch-command", "session.prompt", {
      commandId: "switch-command-command", sessionId: source.id, text: `/switch ${target.file}`,
    });
    expect(switched.ok, JSON.stringify(switched)).toBe(true);
    await waitFor(() => registry.slots.has(target.id), "session switch landed");
    expect(client.frames.filter((frame) => frame.type === "event" && frame.topic === "session.extensionError"
      && JSON.stringify(frame.payload).includes("identity already has"))).toEqual([]);

    expect([...registry.slots.keys()]).toEqual([target.id]);
    await openSession(client, target.id);
    expect(await attentionRecord(f.root, target.id)).toEqual(attentionBefore);
    expect(await archivedRecord(f.root, target.id)).toEqual(archiveBefore);
    expect(await listedIds(client, "only")).toEqual([target.id]);
    expect(await listedIds(client, "exclude")).not.toContain(target.id);
    return {
      promptOk: switched.ok,
      liveSlots: [...registry.slots.keys()],
      archivedAfterSwitch: await archivedRecord(f.root, target.id),
      attentionAfterSwitch: await attentionRecord(f.root, target.id),
    };
  });
});

async function invocationReceiptsIn(file: string): Promise<Array<{ receiptKind: string; lifecycle?: string; sessionId: string; name?: string }>> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "custom" && entry.customType === "tron.chat-invocation.v1")
    .map((entry) => entry.data);
}

const replacingCommandExtension = (replace: string, afterReplace = "") => () => `
        export default function (pi) {
          pi.registerCommand("replace", { handler: async (args, ctx) => {
            ${replace}
            ${afterReplace}
          }});
        }
      `;

const gateCall = (gate: string) => `const { existsSync: gateExists } = await import("node:fs");
            const { setTimeout: gateDelay } = await import("node:timers/promises");
            while (!gateExists(${JSON.stringify(gate)})) await gateDelay(5);`;

const refuseSwitchExtension = () => `
        export default function (pi) {
          pi.on("session_before_switch", async () => ({ cancel: true }));
        }
      `;

describe("command-driven session replacement over the real Gateway", () => {
  const replace = async (
    kind: "switch" | "new" | "fork",
    options: { afterReplace?: string } = {},
  ) => {
    const call = {
      switch: "await ctx.switchSession(args.trim());",
      new: "await ctx.newSession();",
      fork: "await ctx.fork(ctx.sessionManager.getLeafId(), { position: \"at\" });",
    }[kind];
    const f = await fixture({ extensions: [{ name: "replace.ts", source: replacingCommandExtension(call, options.afterReplace) }] });
    const client = await f.connect();
    const target = await f.coldSession("replacement-target");
    const origin = await f.coldSession("replacement-origin");
    await openSession(client, origin.id);
    const registry = f.current().registry as unknown as { slots: Map<string, { sessionFile?: string }> };
    const response = await client.request(`replace-${kind}`, "session.prompt", {
      commandId: `replace-${kind}-command`, sessionId: origin.id, text: kind === "switch" ? `/replace ${target.file}` : "/replace",
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    await waitFor(() => !registry.slots.has(origin.id) && registry.slots.size === 1, "replacement landed");
    const replacementId = [...registry.slots.keys()][0]!;
    const replacementFile = registry.slots.get(replacementId)!.sessionFile!;
    await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount === 0, "command work settled");
    return { f, client, origin, replacementId, replacementFile, operationId: response.result.operationId as string };
  };

  const assertSettledInOrigin = async (
    r: Awaited<ReturnType<typeof replace>>,
    replacementPersisted = true,
  ) => {
    const originReceipts = await invocationReceiptsIn(r.origin.file);
    expect(originReceipts.map((receipt) => [receipt.receiptKind, receipt.lifecycle, receipt.sessionId]))
      .toEqual([["start", "staged", r.origin.id], ["terminal", "completed", r.origin.id]]);
    expect((await invocationReceiptsIn(r.replacementFile)).filter((receipt) => receipt.sessionId === r.replacementId)).toEqual([]);
    const markers = join(r.f.root, "state", "runtime-markers");
    const markerFiles = await import("node:fs/promises").then((fs) => fs.readdir(markers).catch(() => [] as string[]));
    expect(markerFiles.filter((name) => name.startsWith(r.origin.id))).toEqual([]);
    await waitFor(() => (deliveredAuthorityFrames(r.client, r.replacementId).at(-1)?.payload as { phase?: string } | undefined)?.phase === "idle",
      "replacement settled snapshot delivered");
    const replacementSnapshot = deliveredAuthorityFrames(r.client, r.replacementId).at(-1)!.payload as {
      transcript: Array<{ semantic?: { operationId?: string; lifecycle?: string } }>;
    };
    expect(replacementSnapshot.transcript.filter((item) => item.semantic?.operationId === r.operationId
      && ["running", "waitingForInput"].includes(item.semantic.lifecycle ?? ""))).toEqual([]);
    expect((await list(r.client, "exclude")).sessions.find((row) => row.id === r.replacementId)?.phase).toBe("idle");
    await openSession(r.client, r.replacementId);
    await r.f.restart();
    const client = await r.f.connect();
    const originOpen = await client.request("origin-after-restart", "session.open", { sessionId: r.origin.id });
    expect(originOpen.ok, JSON.stringify(originOpen)).toBe(true);
    expect(JSON.stringify(originOpen.result)).not.toContain("outcomeUnknown");
    const replacementOpen = await client.request("replacement-after-restart", "session.open", { sessionId: r.replacementId });
    expect(replacementOpen.ok ? "opened" : replacementOpen.error.code).toBe(replacementPersisted ? "opened" : "not_found");
  };

  it("settles a switching command in its origin", async () => {
    await assertSettledInOrigin(await replace("switch"));
  }, 30_000);

  it("settles a new-session command in its origin", async () => {
    await assertSettledInOrigin(await replace("new"), false);
  }, 30_000);

  it("settles a forking command in its origin", async () => {
    await assertSettledInOrigin(await replace("fork"));
  }, 30_000);

  it("keeps a fork-inherited command row out of the running state while the replacement's handler is live", async () => {
    const forkCall = "await ctx.fork(ctx.sessionManager.getLeafId(), { position: \"at\" });";
    const f = await fixture({ extensions: [{
      name: "replace.ts",
      source: (root) => replacingCommandExtension(forkCall, gateCall(join(root, "fork-gate")))(),
    }] });
    const client = await f.connect();
    const origin = await f.coldSession("gated-origin");
    await openSession(client, origin.id);
    const registry = f.current().registry as unknown as { slots: Map<string, unknown> };
    const response = await client.request("gated-fork", "session.prompt", {
      commandId: "gated-fork-command", sessionId: origin.id, text: "/replace",
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    await waitFor(() => !registry.slots.has(origin.id) && registry.slots.size === 1, "fork landed");
    const replacementId = [...registry.slots.keys()][0]!;
    await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount > 0, "forked command live");
    await waitFor(() => deliveredAuthorityFrames(client, replacementId).length > 0, "replacement snapshot delivered while live");
    const operationId = response.result.operationId as string;
    for (const frame of deliveredAuthorityFrames(client, replacementId)) {
      const transcript = (frame.payload as { transcript: Array<{ semantic?: { operationId?: string; lifecycle?: string } }> }).transcript;
      expect(transcript.filter((item) => item.semantic?.operationId === operationId
        && ["running", "waitingForInput"].includes(item.semantic.lifecycle ?? ""))).toEqual([]);
    }
    await writeFile(join(f.root, "fork-gate"), "");
    await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount === 0, "forked command work settled");
    await waitFor(() => (deliveredAuthorityFrames(client, replacementId).at(-1)?.payload as { phase?: string } | undefined)?.phase === "idle",
      "replacement settled snapshot delivered");
    expect((await invocationReceiptsIn(origin.file)).map((receipt) => [receipt.receiptKind, receipt.lifecycle]))
      .toEqual([["start", "staged"], ["terminal", "completed"]]);
  }, 30_000);

  type InvocationSemantic = { kind?: string; operationId?: string; lifecycle?: string; settledInOriginSession?: boolean };
  it("projects a fork's inherited command rows from their origin settlement, never staged", async () => {
    const f = await fixture({ extensions: [{
      name: "replace.ts",
      source: () => `
        export default function (pi) {
          pi.registerCommand("finished", { handler: async () => {} });
          pi.registerCommand("broken", { handler: async () => { throw new Error("broken command"); } });
          pi.registerCommand("replace", { handler: async (args, ctx) => {
            await ctx.fork(ctx.sessionManager.getLeafId(), { position: "at" });
          }});
        }
      `,
    }] });
    let client = await f.connect();
    const origin = await f.coldSession("inherited-origin");
    await openSession(client, origin.id);
    const registry = f.current().registry as unknown as { slots: Map<string, unknown> };
    const runCommand = async (name: string) => {
      const response = await client.request(`command-${name}`, "session.prompt", {
        commandId: `${name}-command`, sessionId: origin.id, text: `/${name}`,
      });
      expect(response.ok, JSON.stringify(response)).toBe(true);
      await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount === 0, `${name} settled`);
      return response.result.operationId as string;
    };
    const finishedOperation = await runCommand("finished");
    const brokenOperation = await runCommand("broken");
    const response = await client.request("command-replace", "session.prompt", {
      commandId: "replace-command", sessionId: origin.id, text: "/replace",
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    const replaceOperation = response.result.operationId as string;
    await waitFor(() => !registry.slots.has(origin.id) && registry.slots.size === 1, "fork landed");
    const replacementId = [...registry.slots.keys()][0]!;
    await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount === 0, "forking command settled");
    await waitFor(() => (deliveredAuthorityFrames(client, replacementId).at(-1)?.payload as { phase?: string } | undefined)?.phase === "idle",
      "replacement settled snapshot delivered");
    const commandRows = (payload: unknown) => (payload as { transcript: Array<{ semantic?: InvocationSemantic }> }).transcript
      .filter((item) => item.semantic?.kind === "command")
      .map((item) => [item.semantic!.operationId, item.semantic!.lifecycle, item.semantic!.settledInOriginSession]);
    const expected = [
      [finishedOperation, "completed", true],
      [brokenOperation, "failed", true],
      [replaceOperation, "completed", true],
    ];
    expect(commandRows(deliveredAuthorityFrames(client, replacementId).at(-1)!.payload)).toEqual(expected);
    expect((await invocationReceiptsIn(origin.file)).filter((receipt) => receipt.receiptKind === "terminal")
      .map((receipt) => receipt.lifecycle)).toEqual(["completed", "failed", "completed"]);

    await f.restart();
    client = await f.connect();
    const reopened = await client.request("replacement-reopened", "session.open", { sessionId: replacementId });
    expect(reopened.ok, JSON.stringify(reopened)).toBe(true);
    expect(commandRows(reopened.result.session)).toEqual(expected);
  }, 30_000);

  it("keeps a failure after the switch out of the replacement", async () => {
    const r = await replace("switch", { afterReplace: "throw new Error(\"after the switch\");" });
    await assertSettledInOrigin(r);
  }, 30_000);

  it("keeps a handoff write that must retry in its origin", async () => {
    const { RunMarkerStore } = await import("../../kernel/run/run-markers.js");
    let rebound = false;
    const append = SessionManager.prototype.appendCustomEntry;
    vi.spyOn(SessionManager.prototype, "appendCustomEntry").mockImplementation(function (this: SessionManager, customType, data) {
      if (!rebound && (data as { receiptKind?: string })?.receiptKind === "terminal") throw new Error("injected transient append failure");
      return append.call(this, customType, data);
    });
    const clear = RunMarkerStore.prototype.clear;
    vi.spyOn(RunMarkerStore.prototype, "clear").mockImplementation(function (this: InstanceType<typeof RunMarkerStore>, ...args) {
      if (!rebound) return Promise.reject(new Error("injected transient marker failure"));
      return clear.apply(this, args);
    });
    const f = await fixture({ extensions: [{ name: "replace.ts", source: replacingCommandExtension("await ctx.switchSession(args.trim());") }] });
    const client = await f.connect();
    const target = await f.coldSession("retry-target");
    const origin = await f.coldSession("retry-origin");
    await openSession(client, origin.id);
    const registry = f.current().registry as unknown as { slots: Map<string, unknown> };
    const response = await client.request("retry", "session.prompt", {
      commandId: "retry-command", sessionId: origin.id, text: `/replace ${target.file}`,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    await waitFor(() => registry.slots.has(target.id), "replacement landed");
    rebound = true;
    await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount === 0, "command work settled");
    expect((await invocationReceiptsIn(origin.file)).map((receipt) => [receipt.receiptKind, receipt.lifecycle, receipt.sessionId]))
      .toEqual([["start", "staged", origin.id], ["terminal", "completed", origin.id]]);
    expect(await invocationReceiptsIn(target.file)).toEqual([]);
    const markerFiles = await import("node:fs/promises").then((fs) => fs.readdir(join(f.root, "state", "runtime-markers")).catch(() => [] as string[]));
    expect(markerFiles.filter((name) => name.startsWith(origin.id))).toEqual([]);
    await openSession(client, target.id);
  }, 30_000);

  it("leaves a refused switch owned and settled by its origin", async () => {
    const f = await fixture({ extensions: [
      { name: "replace.ts", source: replacingCommandExtension("await ctx.switchSession(args.trim());") },
      { name: "refuse.ts", source: refuseSwitchExtension },
    ] });
    const client = await f.connect();
    const target = await f.coldSession("refused-target");
    const origin = await f.coldSession("refused-origin");
    await openSession(client, origin.id);
    const response = await client.request("refused", "session.prompt", {
      commandId: "refused-command", sessionId: origin.id, text: `/replace ${target.file}`,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    await waitFor(async () => (await invocationReceiptsIn(origin.file)).some((receipt) => receipt.receiptKind === "terminal"), "refused command settled");
    const registry = f.current().registry as unknown as { slots: Map<string, unknown> };
    expect([...registry.slots.keys()]).toEqual([origin.id]);
    expect((await invocationReceiptsIn(origin.file)).map((receipt) => [receipt.receiptKind, receipt.lifecycle]))
      .toEqual([["start", "staged"], ["transition", "accepted"], ["terminal", "completed"]]);
    expect(await invocationReceiptsIn(target.file)).toEqual([]);
    await waitFor(() => f.current().registry.administrativeDrainSnapshot().blockerCount === 0, "refused command work settled");
    await openSession(client, origin.id);
  }, 30_000);

  it("lets a shutdown refuse an admission still waiting to unarchive, never unarchives it later, and still drains one already unarchiving", async () => {
    const f = await fixture();
    const client = await f.connect();
    const registry = f.current().registry;
    const lane = (registry as unknown as { attentionLane: { run<T>(operation: () => Promise<T>): Promise<T>; waiting: Set<unknown> } }).attentionLane;
    const waiting = await f.coldSession("shutdown-waiting");
    await openSession(client, waiting.id);
    await archiveSession(client, waiting.id, "shutdown-waiting-archive");
    let unblock!: () => void;
    const blocker = lane.run(() => new Promise<void>(resolve => { unblock = resolve; }));
    const refused = client.request("shutdown-waiting-prompt", "session.prompt", { commandId: "shutdown-waiting-command", sessionId: waiting.id, text: "never sent" });
    await waitFor(() => lane.waiting.size === 1 || undefined, "the admission waits for the attention lane");
    const slot = await registry.acquire(waiting.id);
    await awaitsWithin(slot.shutdown(), "shutdown returns while the admission has written nothing");
    const answer = await refused;
    expect(answer.ok, "the waiting admission is refused").toBe(false);
    expect(JSON.stringify(answer), "with the runtime's shutdown refusal").toMatch(/shutting down/u);
    unblock();
    await blocker;
    await lane.run(async () => {});
    expect(await archivedRecord(f.root, waiting.id), "the refused admission never unarchives after the lane frees").toBeDefined();
    expect(f.archiveDiagnostic).not.toHaveBeenCalledWith({ outcome: "auto-unarchived", trigger: "admission" });
    expect(await readFile(waiting.file, "utf8"), "the refused prompt is never written").not.toContain("never sent");

    const writing = await f.coldSession("shutdown-writing");
    await openSession(client, writing.id);
    await archiveSession(client, writing.id, "shutdown-writing-archive");
    const store = (registry as unknown as { archive: { remove(sessionId: string): Promise<boolean> } }).archive;
    const durable = store.remove.bind(store);
    const order: string[] = [];
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    let finishWrite!: () => void;
    const held = new Promise<void>(resolve => { finishWrite = resolve; });
    store.remove = async sessionId => { entered(); await held; const removed = await durable(sessionId); order.push("archive written"); return removed; };
    f.faux.setResponses([fauxAssistantMessage("awake")]);
    const admitted = client.request("shutdown-writing-prompt", "session.prompt", { commandId: "shutdown-writing-command", sessionId: writing.id, text: "come back" });
    await inside;
    const writer = await registry.acquire(writing.id);
    const drained = writer.shutdown().then(() => { order.push("shutdown returned"); });
    const writerLane = (writer as unknown as { lane: { waiting: Set<unknown> } }).lane;
    await waitFor(() => writerLane.waiting.size > 0 || undefined, "shutdown waits behind the unarchiving admission");
    finishWrite();
    await awaitsWithin(drained, "shutdown returns once the archive write it waited for completes");
    store.remove = durable;
    await admitted;
    expect(order, "shutdown waits for an unarchive already writing").toEqual(["archive written", "shutdown returned"]);
    expect(await archivedRecord(f.root, writing.id), "the write it waited for is durable").toBeUndefined();
  });
});
