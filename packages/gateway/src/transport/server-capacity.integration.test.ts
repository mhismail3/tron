import { createServer, request } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceStore } from "../security/device-store.js";
import { CommandReceiptStore } from "./command-receipts.js";
import { GatewayService } from "./gateway-service.js";
import { DISPOSABLE_READ_DEADLINES_MS, GatewayServer, SUPERSEDED_CLOSE_CODE } from "./server.js";
import { OrderedOutboundQueue } from "./ordered-outbound-queue.js";
import { ResourceSampler } from "./stall-diagnostics.js";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "../version.js";
import { awaitsWithin, HOOK_HANG_BOUND_MS, waitFor } from "../../test-support/wait-for.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("probe did not bind");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

describe("WebSocket connection and outbound capacity", () => {
  const liveClient = async (maximumOutboundBytes: number) => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-outbound-"));
    let gateway: GatewayServer | undefined;
    let socket: WebSocket | undefined;
    cleanups.push(async () => {
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
      try {
        if (gateway) await awaitsWithin(gateway.close(), "outbound fixture close", HOOK_HANG_BOUND_MS);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const activeGateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 512 * 1_024, maximumOutboundBytes,
      devices, uploads: {} as any, sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: {
        info: () => ({ protocolVersion: PROTOCOL_VERSION }), releaseClient: vi.fn(), invoke: vi.fn(),
      } as any,
      logger: logger as any,
    });
    gateway = activeGateway;
    await activeGateway.listen();
    const clientSocket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
    socket = clientSocket;
    clientSocket.on("error", () => {});
    await awaitsWithin(new Promise<void>((resolve, reject) => {
      clientSocket.once("open", () => resolve());
      clientSocket.once("error", reject);
    }), "outbound socket open");
    clientSocket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => logger.log.mock.calls.some((call) => call[2]?.event === "connection.opened"), "the connection opened record");
    const connection = [...(activeGateway as unknown as { clients: Map<string, { outbound: OrderedOutboundQueue; socket: WebSocket }> }).clients.values()][0]!;
    await waitFor(() => connection.outbound.snapshot().completedFrames === 1, "the hello frame written");
    return { gateway: activeGateway, socket: clientSocket, connection, logger };
  };

  it("bounds a same-turn burst of tiny, non-coalescing frames by count while bytes stay far below the budget", async () => {
    const budget = 8 * 1_048_576;
    const { gateway, socket, logger } = await liveClient(budget);
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    for (let index = 0; index < 4_097; index += 1) gateway.broadcast("test.tiny", { index });
    expect(await awaitsWithin(closed, "the count-bound close")).toBe(1013);
    const record = logger.log.mock.calls.find((call) => call[2]?.event === "connection.outbound-capacity")?.[1] as string;
    expect(record).toMatch(new RegExp(`queuedFrames=4096 queuedBytes=\\d+ maximumFrames=4096 maximumBytes=${budget}`, "u"));
    expect(Number(/queuedBytes=(\d+)/u.exec(record)![1])).toBeLessThan(budget / 16);
  });

  it("releases 2,050 completed payloads across real writes and queue compaction", async () => {
    const { gateway, connection } = await liveClient(8 * 1_048_576);
    const forwarded = connection.socket.send.bind(connection.socket) as (data: string, done: (error?: Error) => void) => void;
    const completedWrites: Array<() => void> = [];
    const busyCuts: Array<{ retainedBytes: number; queuedBytes: number }> = [];
    const retainedBytes = () => (connection.outbound as unknown as { frames: Array<{ encoded: string } | undefined> }).frames
      .reduce((sum, frame) => sum + (frame ? Buffer.byteLength(frame.encoded) : 0), 0);
    vi.spyOn(connection.socket, "send").mockImplementation(((encoded: string, done?: (error?: Error) => void) => {
      forwarded(encoded, (error?: Error) => {
        completedWrites.push(() => {
          done?.(error);
          const snapshot = connection.outbound.snapshot();
          if (!error && snapshot.queuedFrames > 0) busyCuts.push({ retainedBytes: retainedBytes(), queuedBytes: snapshot.queuedBytes });
        });
      });
    }) as never);
    const payload = "x".repeat(1_024);
    for (let sequence = 1; sequence <= 2_050; sequence += 1) gateway.broadcast("test.retained", { sequence, payload });
    let compacted = false;
    for (let completed = 0; completed < 2_051; completed += 1) {
      await waitFor(() => completedWrites.length > 0, `real write ${completed + 1} completion`);
      const pendingBefore = (connection.outbound as unknown as { frames: Array<unknown> }).frames.length;
      completedWrites.shift()!();
      const snapshot = connection.outbound.snapshot();
      const pendingAfter = (connection.outbound as unknown as { frames: Array<unknown> }).frames.length;
      if (snapshot.queuedFrames > 0 && pendingAfter < pendingBefore) compacted = true;
      if (snapshot.queuedFrames === 0) break;
    }
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "all 2,050 frames written");
    expect(compacted).toBe(true);
    expect(busyCuts.length).toBeGreaterThan(2_000);
    for (const cut of busyCuts) expect(cut.retainedBytes).toBe(cut.queuedBytes);
    expect(retainedBytes()).toBe(0);
    expect(connection.outbound.snapshot().queuedBytes).toBe(0);
  }, 90_000);

  it("reports one asynchronous write failure as one write-error record, closes the peer, and writes nothing after it", async () => {
    const { gateway, socket, connection, logger } = await liveClient(8 * 1_048_576);
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    let completeWrite: ((error?: Error) => void) | undefined;
    const writes = vi.spyOn(connection.socket, "send").mockImplementation(((_encoded: string, done?: (error?: Error) => void) => {
      setImmediate(() => { completeWrite = done; done?.(new Error("injected socket write failure")); });
    }) as never);
    gateway.broadcast("test.first", { sequence: 1 });
    gateway.broadcast("test.queued", { sequence: 2 });
    await awaitsWithin(closed, "the failed peer's close");
    const writeErrors = () => logger.log.mock.calls.filter((call) => call[2]?.event === "connection.write-error");
    expect(writeErrors()).toHaveLength(1);
    expect(writeErrors()[0]![0]).toBe("error");
    const writtenBefore = writes.mock.calls.length;
    completeWrite?.();
    gateway.broadcast("test.after", { sequence: 2 });
    expect(writes.mock.calls.length).toBe(writtenBefore);
    expect(connection.outbound.snapshot()).toMatchObject({ queuedFrames: 0, queuedBytes: 0, writeActive: false });
    expect(writeErrors()).toHaveLength(1);
  });

  it.each(["local", "paired"] as const)("delivers a real multi-megabyte same-turn burst in exact order to a %s client", async (credential) => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-large-burst-"));
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = credential === "local"
      ? JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken
      : (await devices.pair((await devices.ensureEnrollment()).code, "Phone")).token;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1",
      port,
      maxFrameBytes: 1_048_576,
      maximumOutboundBytes: 8 * 1_048_576,
      devices,
      uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: {
        info: () => ({ gatewayVersion: "test", piVersion: "test", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION, machineId: "machine", machineName: "test", capabilities: [] }),

        releaseClient: vi.fn(),
        invoke: vi.fn(),
      } as any,
      logger: logger as any,
    });
    await gateway.listen();
    cleanups.push(async () => { await gateway.close(); });

    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
    const sequences: string[] = [];
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.topic?.startsWith("test.")) sequences.push(`${frame.topic}:${frame.payload.sequence}`);
    });
    await new Promise<void>((resolve) => socket.once("open", () => resolve()));
    expect(socket.extensions).toBe(credential === "local" ? "" : "permessage-deflate");
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => logger.log.mock.calls.some((call) => call[2]?.event === "connection.opened"), "the connection opened record");
    const connection = [...(gateway as any).clients.values()][0];
    await waitFor(() => connection.outbound.snapshot().completedFrames === 1, "the first completed frame");

    const payload = "x".repeat(512 * 1_024);
    const expected: string[] = [];
    for (let sequence = 1; sequence <= 6; sequence += 1) {
      gateway.broadcast("test.large", { sequence, payload });
      gateway.broadcast("test.small", { sequence });
      expected.push(`test.large:${sequence}`, `test.small:${sequence}`);
    }
    await waitFor(() => sequences.length === 12, "twelve sequenced frames");
    expect(sequences).toEqual(expected);
    await waitFor(() => connection.outbound.snapshot().completedFrames === 13, "the thirteenth completed frame");
    expect(connection.outbound.snapshot()).toMatchObject({ queuedFrames: 0, queuedBytes: 0, writeActive: false });
    expect(connection.lastWriteProgressAt).not.toBeNull();
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(logger.log.mock.calls.some((call) => call[2]?.event === "connection.outbound-capacity")).toBe(false);
    socket.close(1000);
  });

  it("retires an overloaded peer before close completes, without cancelling accepted commands or another peer", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-overload-retirement-"));
    let gateway: GatewayServer | undefined;
    const peers: WebSocket[] = [];
    let finishCommand = () => {};
    const commandGate = new Promise<void>((resolve) => { finishCommand = resolve; });
    cleanups.push(async () => {
      finishCommand();
      for (const peer of peers) if (peer.readyState !== WebSocket.CLOSED) peer.terminate();
      try { await awaitsWithin(gateway?.close() ?? Promise.resolve(), "overload gateway disposal", HOOK_HANG_BOUND_MS); }
      finally { await rm(root, { recursive: true, force: true }); }
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const sessions = { unsubscribeClient: vi.fn(), subscribe: vi.fn() };
    let acceptedContext: any;
    let completedCommands = 0;
    const invoke = vi.fn(async (context: any, method: string) => {
      if (method === "accepted-command") {
        acceptedContext = context;
        await commandGate;
        completedCommands += 1;
      }
      return { method };
    });
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 16_384, maximumOutboundBytes: 8_192,
      maximumConnections: 2, devices, logger: logger as any, sessions: sessions as any,
      uploads: {} as any, auth: { detachClient: vi.fn() } as any,
      service: {
        info: () => ({ protocolVersion: PROTOCOL_VERSION }), invoke, releaseClient: vi.fn(),

      } as any,
    });
    await gateway.listen();
    const open = async () => {
      const peer = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
      peers.push(peer);
      const frames: any[] = [];
      peer.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
      await awaitsWithin(new Promise<void>((resolve, reject) => { peer.once("open", resolve); peer.once("error", reject); }), "overload peer open");
      peer.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
      await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");
      return { peer, frames };
    };
    const target = await open();
    const healthy = await open();
    target.peer.send(JSON.stringify({ type: "request", id: "accepted", method: "accepted-command", params: {} }));
    await waitFor(() => acceptedContext !== undefined, "the accepted context");
    const connection = (gateway as any).clients.get(acceptedContext.id);
    vi.spyOn(connection.socket, "close").mockImplementation(() => {});
    const closed = new Promise<void>((resolve) => target.peer.once("close", () => resolve()));
    gateway.emitToClient(connection.id, "session.summary", { sessionId: "other", revision: 1 });
    gateway.emitToClient(connection.id, "session.summary", { sessionId: "replacement", revision: 1 });
    expect(connection.outbound.snapshot().queuedFrames).toBe(2);
    const oversizedSummary = { sessionId: "replacement", revision: 2, text: "x".repeat(9_000) };
    gateway.emitToClient(connection.id, "session.summary", oversizedSummary);
    expect(connection.closeInitiated).toBe(true);
    expect(acceptedContext.signal.aborted).toBe(true);
    expect(sessions.unsubscribeClient).toHaveBeenCalledExactlyOnceWith(connection.id, "dropped");
    expect((gateway as any).clients.size).toBe(2);
    expect(() => acceptedContext.beginSynchronization("late-session")).toThrow("Connection is closed");
    expect(sessions.subscribe).not.toHaveBeenCalled();
    target.peer.send(JSON.stringify({ type: "request", id: "late", method: "late-command", params: {} }));
    healthy.peer.send(JSON.stringify({ type: "request", id: "healthy", method: "system.info", params: {} }));
    await waitFor(() => healthy.frames.some((frame) => frame.id === "healthy"), "the healthy client's frame");
    finishCommand();
    await waitFor(() => completedCommands === 1, "the completed command");
    await awaitsWithin(closed, "bounded stalled close");
    await waitFor(() => (gateway as any).clients.size === 1, "the single connected client");
    expect(invoke.mock.calls.map((call) => call[1])).toEqual(["accepted-command", "system.info"]);
    expect(completedCommands).toBe(1);
    const completion = () => logger.log.mock.calls.find((call) =>
      call[2]?.event === "rpc.completed" && call[2]?.method === "accepted-command");
    await waitFor(() => completion() !== undefined, "the completion");
    expect(completion()?.[2]).toMatchObject({ outcome: "connectionClosed" });
    expect(completion()?.[1]).toContain("(connectionClosed)");
    expect(sessions.unsubscribeClient).toHaveBeenCalledExactlyOnceWith(connection.id, "dropped");
    expect(healthy.peer.readyState).toBe(WebSocket.OPEN);
    await open();
    const diagnostic = logger.log.mock.calls.find((call) => call[2]?.event === "connection.outbound-capacity")?.[1];
    expect(diagnostic).toContain("maximumBytes=8192");
    expect(diagnostic).toContain("queuedFrames=2");
    expect(diagnostic).toContain("nextTopic=session.summary");
    expect(diagnostic).toContain("oldestTopic=session.summary");
    const expectedBytes = Buffer.byteLength(JSON.stringify({ type: "event", topic: "session.summary", payload: oversizedSummary }));
    expect(diagnostic).toContain(`nextBytes=${expectedBytes}`);
    expect(diagnostic).toMatch(/rssBytes=\d+ heapUsedBytes=\d+ externalBytes=\d+/u);
    expect(diagnostic).not.toContain("xxxx");
  });

  it("queues a paired self-revoke response before closing its socket", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-self-revoke-"));
    let gateway: GatewayServer | undefined;
    let releaseCleanup = () => {};
    cleanups.push(async () => {
      releaseCleanup();
      try {
        await awaitsWithin(gateway?.close() ?? Promise.resolve(), "self-revoke gateway close", HOOK_HANG_BOUND_MS);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const enrollment = await devices.ensureEnrollment();
    const paired = await devices.pair(enrollment.code, "Phone");
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const frames: any[] = [];
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const removeDevice = vi.fn(async () => cleanupGate);
    const service = new GatewayService({
      display: {} as never,
      config: { tronHome: root },
      devices,
      sessions: {},
      receipts: new CommandReceiptStore(root),
      iosDeviceInstallService: { removeDevice, isUsable: false } as never,
    } as never);
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1",
      port,
      maxFrameBytes: 16_384,
      devices,
      uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn(), unsubscribe: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: service as any,
      logger: logger as any,
    });
    await gateway.listen();

    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${paired.token}` } });
    socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve) => socket.once("open", () => resolve()));
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");
    const response = new Promise<Record<string, unknown>>((resolve) => socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.type === "response" && frame.id === "self-revoke") resolve(frame);
    }));
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    socket.send(JSON.stringify({
      type: "request",
      id: "self-revoke",
      method: "device.revoke",
      params: { deviceId: paired.deviceId, commandId: "self-revoke-command" },
    }));
    await waitFor(() => removeDevice.mock.calls.length === 1, "the device removal");
    expect(frames.some((frame) => frame.id === "self-revoke")).toBe(false);
    socket.send(JSON.stringify({ type: "request", id: "late-after-revoke", method: "system.info", params: {} }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(frames.some((frame) => frame.id === "late-after-revoke")).toBe(false);
    releaseCleanup();
    await expect(awaitsWithin(response, "self-revoke response")).resolves.toMatchObject({ ok: true, result: { revoked: true } });
    expect(await awaitsWithin(closed, "self-revoke close")).toBe(1008);
    expect(frames.findIndex((frame) => frame.id === "self-revoke")).toBeGreaterThan(-1);
  });

  it.each(["OPEN", "CLOSING"] as const)("terminates a stalled self-revoke writer in %s state and releases capacity", async (state) => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-self-revoke-stalled-"));
    let gateway: GatewayServer | undefined;
    let target: WebSocket | undefined;
    let replacement: WebSocket | undefined;
    cleanups.push(async () => {
      for (const socket of [target, replacement]) {
        if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }
      try {
        await awaitsWithin(gateway?.close() ?? Promise.resolve(), "stalled self-revoke gateway close", HOOK_HANG_BOUND_MS);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const enrollment = await devices.ensureEnrollment();
    const paired = await devices.pair(enrollment.code, "Phone");
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const service = new GatewayService({
      display: {} as never,
      config: { tronHome: root },
      devices,
      sessions: {},
      receipts: new CommandReceiptStore(root),
      iosDeviceInstallService: { isUsable: false, removeDevice: async () => {} } as never,
    } as never);
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1",
      port,
      maxFrameBytes: 16_384,
      maximumConnections: 1,
      maximumConnectionsPerIdentity: 1,
      devices,
      uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: service as any,
      logger: logger as any,
    });
    await gateway.listen();
    target = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${paired.token}` } });
    const frames: any[] = [];
    target.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await awaitsWithin(new Promise<void>((resolve) => target?.once("open", () => resolve())), "stalled self-revoke open");
    target.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");

    const connection = [...(gateway as any).clients.values()][0] as {
      outbound: OrderedOutboundQueue;
      socket: WebSocket;
      revokeCloseScheduled: boolean;
    };
    connection.outbound = new OrderedOutboundQueue(16_384, () => {}, vi.fn(), vi.fn());
    gateway.broadcast("test.stalled", { sequence: 1 });
    const closed = new Promise<number>((resolve) => target?.once("close", (code) => resolve(code)));
    target.send(JSON.stringify({
      type: "request",
      id: "stalled-self-revoke",
      method: "device.revoke",
      params: { deviceId: paired.deviceId, commandId: "stalled-self-revoke-command" },
    }));
    if (state === "CLOSING") {
      await waitFor(() => connection.revokeCloseScheduled, "the revocation close");
      vi.spyOn(target, "close").mockImplementation(() => {});
      connection.socket.close(1008, "stalled close handshake");
      expect(connection.socket.readyState).toBe(WebSocket.CLOSING);
    }
    await expect(awaitsWithin(closed, "stalled self-revoke close")).resolves.toBe(state === "OPEN" ? 1006 : 1008);
    await waitFor(() => (gateway as any).clients.size === 0, "the last client to leave");
    expect(frames.some((frame) => frame.topic === "test.stalled")).toBe(false);
    expect(frames.some((frame) => frame.id === "stalled-self-revoke")).toBe(false);

    const replacementEnrollment = await devices.ensureEnrollment();
    const replacementPaired = await devices.pair(replacementEnrollment.code, "Replacement");
    replacement = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${replacementPaired.token}` } });
    await awaitsWithin(new Promise<void>((resolve, reject) => {
      replacement?.once("open", () => resolve());
      replacement?.once("error", reject);
    }), "replacement connection open");
    replacement.terminate();
  });

  it("fences only the revoked paired device while preserving the local wrapper", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-revocation-"));
    let gateway: GatewayServer | undefined;
    cleanups.push(async () => { await gateway?.close(); await rm(root, { recursive: true, force: true }); });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const enrollment = await devices.ensureEnrollment();
    const paired = await devices.pair(enrollment.code, "Phone");
    const localToken = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const service = {
      info: () => ({ gatewayVersion: "test", piVersion: "test", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION, machineId: "machine", machineName: "test", capabilities: [] }),

      releaseClient: vi.fn(),
      invoke: vi.fn(async (_client: unknown, method: string) => ({ method })),
    };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1",
      port,
      maxFrameBytes: 16_384,
      devices,
      uploads: { acquire: vi.fn() } as any,
      sessions: { unsubscribeClient: vi.fn(), unsubscribe: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: service as any,
      logger: logger as any,
    });
    await gateway.listen();

    const target = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${paired.token}` } });
    const local = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${localToken}` } });
    const localFrames: any[] = [];
    local.on("message", (raw) => localFrames.push(JSON.parse(raw.toString())));
    await Promise.all([
      new Promise<void>((resolve) => target.once("open", () => resolve())),
      new Promise<void>((resolve) => local.once("open", () => resolve())),
    ]);
    target.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    local.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => localFrames.some((frame) => frame.type === "hello")
      && logger.log.mock.calls.filter((call) => call[2]?.event === "connection.opened").length === 2, "the hello frame and both opened records");

    const closed = new Promise<number>((resolve) => target.once("close", (code) => resolve(code)));
    await devices.revoke(paired.deviceId, () => gateway.disconnectDevice(paired.deviceId));
    expect(await closed).toBe(1008);
    const rejectedHttp = await new Promise<number>((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port, path: "/v1/uploads/missing", headers: { authorization: `Bearer ${paired.token}` } }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      });
      outgoing.once("error", reject);
      outgoing.end();
    });
    expect(rejectedHttp).toBe(401);
    expect(local.readyState).toBe(WebSocket.OPEN);
    local.send(JSON.stringify({ type: "request", id: "local-info", method: "system.info", params: {} }));
    await waitFor(() => localFrames.some((frame) => frame.type === "response" && frame.id === "local-info"), "the local info response");
    expect(service.invoke).toHaveBeenCalledWith(expect.objectContaining({ isLocal: true }), "system.info", {});
    target.close();
    local.close();
  });

  it("distinguishes no application write from inbound ping progress before hello", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-progress-"));
    const sockets: WebSocket[] = [];
    let gateway: GatewayServer | undefined;
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    cleanups.push(async () => {
      try {
        for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        if (gateway) await awaitsWithin(gateway.close(), "progress fixture disposal", HOOK_HANG_BOUND_MS);
        await rm(root, { recursive: true, force: true });
      } finally { now.mockRestore(); }
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, devices, logger: logger as any,
      uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: { releaseClient: vi.fn() } as any,
    });
    await gateway.listen();
    const open = async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
      sockets.push(socket);
      await awaitsWithin(new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      }), "progress socket open");
      return socket;
    };
    const close = async (socket: WebSocket) => {
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.close();
      await awaitsWithin(closed, "progress socket close");
    };
    await close(await open());
    await waitFor(() => logger.log.mock.calls.some((call) => call[2]?.event === "connection.closed"), "the connection closed record");
    expect(logger.log.mock.calls.find((call) => call[2]?.event === "connection.closed")?.[1])
      .toContain("lastInboundAgeMs=unknown lastWriteProgressAgeMs=unknown queuedFrames=0 queuedBytes=0 completedFrames=0");
    const live = await open();
    now.mockReturnValue(2_000);
    const pong = new Promise<void>((resolve) => live.once("pong", () => resolve()));
    live.ping();
    await awaitsWithin(pong, "progress ping round trip");
    now.mockReturnValue(2_600);
    await close(live);
    await waitFor(() => logger.log.mock.calls.filter((call) => call[2]?.event === "connection.closed").length === 2, "both connection closed records");
    expect(logger.log.mock.calls.filter((call) => call[2]?.event === "connection.closed")[1]?.[1])
      .toContain("lastInboundAgeMs=600 lastWriteProgressAgeMs=unknown queuedFrames=0 queuedBytes=0 completedFrames=0");
  });

  it.each([undefined, "mobile"])("admits the exact node ceiling and bounds node- and byte-oversized responses for role %s without disconnecting or leaking contents", async (clientRole) => {
    const root = await mkdtemp(join(tmpdir(), "tron-structural-capacity-"));
    let gateway: GatewayServer | undefined;
    let socket: WebSocket | undefined;
    cleanups.push(async () => {
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>(resolve => socket!.once("close", () => resolve()));
        socket.terminate();
        await awaitsWithin(closed, "structural socket disposal", HOOK_HANG_BOUND_MS);
      }
      if (gateway) await awaitsWithin(gateway.close(), "structural fixture disposal", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const dense = { private: "not-for-logs", rows: Array.from({ length: 8 }, () =>
      Array.from({ length: 1_000 }, () => ({ a: 0, b: 1, c: 2, d: 3 }))) };
    expect(Buffer.byteLength(JSON.stringify(dense))).toBeLessThan(1_048_576);
    const maximumNodes = Array.from({ length: 4 }, (_, index) => Array(index === 3 ? 8_189 : 8_190).fill(0));
    expect(Buffer.byteLength(JSON.stringify(maximumNodes))).toBeLessThan(1_048_576);
    const subscriptions = new Set<string>();
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 1_048_576,
      devices, uploads: {} as any,
      sessions: {
        subscribe: (_client: string, session: string) => subscriptions.add(session),
        unsubscribe: (_client: string, session: string) => subscriptions.delete(session),
        unsubscribeClient: () => subscriptions.clear(),
      } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: {
        info: () => ({ gatewayVersion: "test", piVersion: "test", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION,
          machineId: "machine", machineName: "test", capabilities: [] }),
        releaseClient: vi.fn(),
        invoke: async (context: any, method: string, params: any) => {
          if (method === "session.open") {
            const syncToken = context.beginSynchronization(params.sessionId);
            context.establishSynchronization(params.sessionId, { runtimeGeneration: "generation", eventSequence: 1 });
            return { session: params.dense ? dense : { healthy: true }, syncToken, subscriptionToken: syncToken };
          }
          if (method === "session.sync") {
            context.completeSynchronization(params.sessionId, params.syncToken);
            return { synchronized: true };
          }
          if (method === "test.nodes") return maximumNodes;
          if (method === "test.bytes") return { transcript: "x".repeat(1_100_000) };
          return method === "test.dense" ? dense : { healthy: true };
        },
      } as any,
      logger: logger as any,
    });
    await gateway.listen();
    socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
    const frames: any[] = [];
    socket.on("message", raw => frames.push(JSON.parse(raw.toString())));
    await awaitsWithin(new Promise<void>(resolve => socket!.once("open", resolve)), "structural socket open");
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientRole }));
    await waitFor(() => frames.some(frame => frame.type === "hello"), "the hello frame");
    socket.send(JSON.stringify({ type: "request", id: "dense", method: "test.dense", params: {} }));
    await waitFor(() => frames.some(frame => frame.id === "dense"), "the dense response frame");
    expect(frames.find(frame => frame.id === "dense")).toMatchObject({
      ok: false, error: { code: "response_too_large", details: { maximumNodes: 32_768 } },
    });
    socket.send(JSON.stringify({ type: "request", id: "small", method: "test.small", params: {} }));
    await waitFor(() => frames.some(frame => frame.id === "small"), "the small response frame");
    expect(frames.find(frame => frame.id === "small")).toMatchObject({ ok: true, result: { healthy: true } });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const rejection = logger.log.mock.calls.find(call => call[2]?.event === "connection.projection-rejected")?.[1];
    expect(rejection).toContain("maximumNodes=32768");
    expect(rejection).toContain("nodeCountAtLeast=32769");
    expect(rejection).not.toContain("not-for-logs");

    socket.send(JSON.stringify({ type: "request", id: "open-dense", method: "session.open", params: { sessionId: "session", dense: true } }));
    await waitFor(() => frames.some(frame => frame.id === "open-dense"), "the dense open response");
    expect(frames.find(frame => frame.id === "open-dense")).toMatchObject({ ok: false, error: { code: "response_too_large" } });
    expect(subscriptions.size).toBe(0);
    socket.send(JSON.stringify({ type: "request", id: "open-small", method: "session.open", params: { sessionId: "session" } }));
    await waitFor(() => frames.some(frame => frame.id === "open-small"), "the small open response");
    const opened = frames.find(frame => frame.id === "open-small");
    expect(opened).toMatchObject({ ok: true, result: { session: { healthy: true } } });
    expect(subscriptions.has("session")).toBe(true);
    expect(socket.readyState).toBe(WebSocket.OPEN);

    socket.send(JSON.stringify({ type: "request", id: "bytes", method: "test.bytes", params: {} }));
    await waitFor(() => frames.some(frame => frame.id === "bytes"), "the bytes response frame");
    expect(frames.find(frame => frame.id === "bytes")).toMatchObject({
      ok: false, error: { code: "response_too_large", retryable: false, details: { maximum: 1_048_576 } },
    });
    socket.send(JSON.stringify({ type: "request", id: "after-bytes", method: "test.small", params: {} }));
    await waitFor(() => frames.some(frame => frame.id === "after-bytes"), "the response after the byte ceiling");
    expect(frames.find(frame => frame.id === "after-bytes")).toMatchObject({ ok: true, result: { healthy: true } });
    expect(socket.readyState).toBe(WebSocket.OPEN);

    socket.send(JSON.stringify({ type: "request", id: "ceiling", method: "test.nodes", params: {} }));
    await waitFor(() => frames.some(frame => frame.id === "ceiling"), "the ceiling response frame");
    expect(frames.find(frame => frame.id === "ceiling"))
      .toEqual({ type: "response", id: "ceiling", ok: true, result: maximumNodes });

    socket.send(JSON.stringify({ type: "request", id: "open-small-sync", method: "session.sync",
      params: { sessionId: "session", syncToken: opened.result.syncToken } }));
    await waitFor(() => frames.some(frame => frame.id === "open-small-sync"), "the small session's open response");
    gateway.broadcastSession("session", "session.snapshot", { transcript: "x".repeat(1_100_000) });
    await waitFor(() => frames.some(frame => frame.topic === "transport.resyncRequired" && frame.sessionId === "session"), "the session's resync request");
    expect(frames.find(frame => frame.topic === "transport.resyncRequired" && frame.sessionId === "session")).toMatchObject({
      type: "event", topic: "transport.resyncRequired", sessionId: "session",
      payload: { reason: "oversized projection" },
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("delivers the config-admitted machine identity maxima in the hello frame", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-hello-identity-"));
    let gateway: GatewayServer | undefined;
    let socket: WebSocket | undefined;
    cleanups.push(async () => {
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
      if (gateway) await awaitsWithin(gateway.close(), "hello fixture disposal", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const info = {
      gatewayVersion: "test", piVersion: "test", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION,
      machineId: "i".repeat(256), machineName: "n".repeat(1_024), capabilities: ["sessions.v1"],
    };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 1_048_576, devices, uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: { info: () => info, releaseClient: vi.fn() } as any,
      logger: { log: vi.fn() } as any,
    });
    await gateway.listen();
    socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
    const frames: any[] = [];
    socket.on("message", raw => frames.push(JSON.parse(raw.toString())));
    await awaitsWithin(new Promise<void>(resolve => socket!.once("open", resolve)), "hello socket open");
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => frames.some(frame => frame.type === "hello"), "the hello frame");
    expect(frames.find(frame => frame.type === "hello")).toEqual({ type: "hello", ...info, connectionId: expect.any(String) });
  });

  it("keys every connection record to the peer's hello diagnostics and returns the connection ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-correlation-"));
    const sockets: WebSocket[] = [];
    let gateway: GatewayServer | undefined;
    cleanups.push(async () => {
      for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      await awaitsWithin(gateway?.close() ?? Promise.resolve(), "correlation fixture close", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const phone = await devices.pair((await devices.ensureEnrollment()).code, "Phone");
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 16_384, maximumConnections: 8, maximumConnectionsPerIdentity: 2,
      devices, uploads: {} as any, sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: { info: () => ({ protocolVersion: PROTOCOL_VERSION }), releaseClient: vi.fn(), invoke: vi.fn() } as any,
      logger: logger as any,
    });
    await gateway.listen();
    const connect = async (label: string, diagnostics: unknown) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${phone.token}` } });
      sockets.push(socket);
      const frames: any[] = [];
      socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
      socket.on("error", () => {});
      await awaitsWithin(new Promise<void>((resolve) => socket.once("open", () => resolve())), `${label} open`);
      socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientRole: "mobile", diagnostics }));
      await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");
      const connectionId = frames.find((frame) => frame.type === "hello").connectionId as string;
      expect(connectionId).toMatch(/^[0-9a-f-]{36}$/u);
      return { socket, connectionId };
    };
    const recordFor = (event: string, connectionId: string) => logger.log.mock.calls
      .find((call) => call[2]?.event === event && call[2]?.connectionId === connectionId)?.[2];
    const staleKey = { peerClientId: "client-A", peerAttemptId: "initial", peerEpoch: "1" };

    const stale = await connect("stale", { clientId: "client-A", attemptId: "initial", epoch: "1" });
    const invalid = await connect("invalid", { clientId: "c".repeat(65), attemptId: "loop/../x", epoch: "2" });
    const unkeyed = await connect("not an object", ["client-A"]);
    expect(recordFor("connection.opened", unkeyed.connectionId))
      .toEqual({ event: "connection.opened", source: "transport", connectionId: unkeyed.connectionId });
    expect(recordFor("connection.opened", stale.connectionId))
      .toEqual({ event: "connection.opened", source: "transport", connectionId: stale.connectionId, ...staleKey });
    expect(recordFor("connection.opened", invalid.connectionId))
      .toEqual({ event: "connection.opened", source: "transport", connectionId: invalid.connectionId, peerEpoch: "2" });

    await waitFor(() => recordFor("connection.closed", stale.connectionId) !== undefined, "the stale connection's close record");
    expect(recordFor("connection.superseded", stale.connectionId))
      .toEqual({ event: "connection.superseded", source: "transport", connectionId: stale.connectionId, ...staleKey });
    expect(recordFor("connection.closed", stale.connectionId)).toMatchObject(staleKey);

    const writer = [...(gateway as any).clients.values()].find((client: any) => client.id === invalid.connectionId);
    vi.spyOn(writer.socket, "send").mockImplementation(((_data: unknown, callback: (error?: Error) => void) => {
      queueMicrotask(() => callback(new Error("fixture write failure")));
    }) as any);
    gateway.broadcast("test.event", { sequence: 1 });
    await waitFor(() => recordFor("connection.write-error", invalid.connectionId) !== undefined, "the invalid connection's write error record");
    expect(recordFor("connection.write-error", invalid.connectionId)).toMatchObject({ peerEpoch: "2" });
    expect(recordFor("connection.write-error", invalid.connectionId)).not.toHaveProperty("peerClientId");
  });

  it.each([{ sessions: 1, peers: 1 }, { sessions: 4, peers: 4 }, { sessions: 16, peers: 16 }, { sessions: 16, peers: 32 }])(
    "drops superseded summaries without reordering or losing capacity across $sessions sessions / $peers peers", async ({ sessions: sessionCount, peers: peerCount }) => {
      const root = await mkdtemp(join(tmpdir(), "tron-fanout-qualification-"));
      const devices = new DeviceStore(root, "fixture-machine");
      await devices.initialize();
      const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
      const port = await unusedPort();
      const peers: WebSocket[] = [];
      const physicalSockets: import("node:net").Socket[] = [];
      const gateway = new GatewayServer({ display: {} as never,
        host: "127.0.0.1", port, maxFrameBytes: 1_048_576,
        maximumConnections: peerCount, maximumConnectionsPerIdentity: peerCount,
        devices, uploads: {} as any, sessions: { unsubscribeClient: vi.fn() } as any,
        auth: { detachClient: vi.fn() } as any,
        service: { info: () => ({ protocolVersion: PROTOCOL_VERSION }), releaseClient: vi.fn(), invoke: async () => ({ ready: true }) } as any,
        logger: { log: () => {} } as any,
      });
      (gateway as unknown as { server: import("node:http").Server }).server.on("connection", socket => physicalSockets.push(socket));
      cleanups.push(async () => {
        for (const peer of peers) if (peer.readyState !== WebSocket.CLOSED) peer.terminate();
        await awaitsWithin(gateway.close(), "fanout fixture close", HOOK_HANG_BOUND_MS);
        await rm(root, { recursive: true, force: true });
      });
      await gateway.listen();
      for (let wave = 0; wave < 3; wave++) {
        const physicalStart = physicalSockets.length;
        const clients = await Promise.all(Array.from({ length: peerCount }, async () => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
          peers.push(socket);
          const events: Array<[string, number]> = [];
          let ready!: () => void, fenced!: () => void;
          const hello = new Promise<void>(resolve => { ready = resolve; });
          const fence = new Promise<void>(resolve => { fenced = resolve; });
          socket.on("message", bytes => {
            const frame = JSON.parse(bytes.toString());
            if (frame.type === "hello" && frame.protocolVersion === PROTOCOL_VERSION) ready();
            if (frame.topic === "session.summary") {
              if (events.length >= 128) { socket.terminate(); return; }
              events.push([frame.payload.sessionId, frame.payload.summaryRevision]);
            }
            if (frame.type === "response" && frame.id === "fence" && frame.ok) fenced();
          });
          socket.on("error", () => {});
          await awaitsWithin(new Promise<void>(resolve => socket.once("open", resolve)), "fanout socket open");
          socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientRole: "mobile" }));
          await awaitsWithin(hello, "fanout hello");
          return { socket, events, fence };
        }));
        const broadcast: Array<[string, number]> = [];
        for (let revision = 1; revision <= 8; revision++) {
          for (let session = 0; session < sessionCount; session++) {
            const sessionId = `fixture-session-${session}`;
            broadcast.push([sessionId, revision]);
            gateway.broadcast("session.summary", { sessionId, summaryRevision: revision, phase: "idle" });
          }
        }
        for (const client of clients) client.socket.send(JSON.stringify({ type: "request", id: "fence", method: "test.fence", params: {} }));
        await awaitsWithin(Promise.all(clients.map(client => client.fence)), "fanout fences");
        for (const client of clients) {
          const revisionsBySession = new Map<string, number>();
          let cursor = 0;
          for (const [sessionId, revision] of client.events) {
            const at = broadcast.findIndex((entry, index) => index >= cursor && entry[0] === sessionId && entry[1] === revision);
            expect(at, `${sessionId}@${revision} did not follow the frames before it in broadcast order`).toBeGreaterThanOrEqual(0);
            cursor = at + 1;
            const seen = revisionsBySession.get(sessionId) ?? 0;
            expect(revision, `${sessionId} went backwards to revision ${revision}`).toBeGreaterThan(seen);
            revisionsBySession.set(sessionId, revision);
          }
          expect([...revisionsBySession.keys()].sort()).toEqual(
            Array.from({ length: sessionCount }, (_, index) => `fixture-session-${index}`).sort());
          expect([...revisionsBySession.values()]).toEqual(new Array(sessionCount).fill(8));
          expect(client.socket.readyState).toBe(WebSocket.OPEN);
        }
        const closed = Promise.all(physicalSockets.slice(physicalStart).map(socket => new Promise<void>(resolve => socket.once("close", resolve))));
        for (const client of clients) client.socket.close(1000);
        await awaitsWithin(closed, "fanout physical retirement");
      }
    },
  );

  interface StalledConnection {
    outbound: OrderedOutboundQueue;
    socket: WebSocket;
    subscriptionTokens: Map<string, string>;
  }

  interface StalledLink {
    gateway: GatewayServer;
    socket: WebSocket;
    connection: StalledConnection;
    held: Array<{ encoded: string; done: (error?: Error) => void }>;
    release: () => void;
    sampler: ResourceSampler;
  }

  const connections = (gateway: GatewayServer): StalledConnection[] =>
    [...(gateway as unknown as { clients: Map<string, StalledConnection> }).clients.values()];

  const delivered = (held: StalledLink["held"]): Array<{
    id?: string;
    topic: string;
    sessionId?: string;
    payload: {
      eventSequence?: number;
      subscriptionToken?: string;
      snapshot?: { sessionId: string; eventSequence: number; revision: number };
      sessionId?: string;
      summaryRevision?: number;
      data?: { activity?: { processId: string; marker: string }; removedProcessIds?: string[] };
    };
  }> => held.map((write) => JSON.parse(write.encoded));

  const stalledLink = async (maximumOutboundBytes: number, logger: { log: ReturnType<typeof vi.fn> }): Promise<StalledLink> => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-coalesce-"));
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const sampler = new ResourceSampler({
      readRuntimes: async () => [], durableWrites: () => ({ count: 0, ms: 0 }),
      memoryUsage: () => ({ heapUsed: 1_024, rss: 2_048 }), heapLimitBytes: () => 1_048_576,
      eventLoopDelay: () => ({ p50Ms: 0, p99Ms: 0, maxMs: 0 }),
    });
    const gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 512 * 1_024, maximumOutboundBytes,
      devices, uploads: {} as never, sessions: { unsubscribeClient: vi.fn() } as never,
      auth: { detachClient: vi.fn() } as never, service: {
        info: () => ({ protocolVersion: PROTOCOL_VERSION }), releaseClient: vi.fn(),
        invoke: async () => ({ ok: true }),
      } as never,
      logger: logger as never, resourceSampler: sampler,
    });
    await gateway.listen();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
    const frames: Array<{ type?: string }> = [];
    socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    socket.on("error", () => {});
    cleanups.push(async () => {
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      await awaitsWithin(gateway.close(), "coalescing fixture close", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    await awaitsWithin(new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    }), "coalescing socket open");
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");
    const connection = connections(gateway)[0]!;
    const held: StalledLink["held"] = [];
    vi.spyOn(connection.socket, "send").mockImplementation(((encoded: string, done?: (error?: Error) => void) => {
      held.push({ encoded, done: done ?? (() => {}) });
    }) as never);
    const release = () => { for (let index = 0; index < held.length; index += 1) held[index]!.done(); };
    return { gateway, socket, connection, held, release, sampler };
  };

  it("replaces superseded session state with one rebaseline the client can admit", async () => {
    const logger = { log: vi.fn() };
    const maximumOutboundBytes = 64 * 1_024;
    const { gateway, socket, connection, release, sampler, held } = await stalledLink(maximumOutboundBytes, logger);
    connection.subscriptionTokens.set("coalesce-session", "token");
    const snapshot = (eventSequence: number) => ({
      runtimeGeneration: "generation", eventSequence, revision: eventSequence, data: "x".repeat(24 * 1_024),
    });
    const activity = (eventSequence: number, processId: string) => ({
      runtimeGeneration: "generation", eventSequence, revision: eventSequence,
      data: { activity: { processId, marker: `${processId}-v1` }, processRevision: eventSequence, overview: {} },
    });

    gateway.broadcastSession("coalesce-session", "session.snapshot", snapshot(1));
    gateway.broadcastSession("coalesce-session", "session.progress", { runtimeGeneration: "generation", eventSequence: 2, data: {} });
    gateway.broadcastSession("coalesce-session", "session.processActivity", activity(3, "p1"));
    for (let eventSequence = 4; eventSequence <= 8; eventSequence += 1) {
      gateway.broadcastSession("coalesce-session", "session.snapshot", snapshot(eventSequence));
    }
    const afterBroadcasts = connection.outbound.snapshot();
    expect(afterBroadcasts).toMatchObject({ queuedFrames: 2, acceptedFrames: 3, completedFrames: 1, oldestTopic: "session.snapshot" });
    expect(afterBroadcasts.queuedBytes).toBeLessThanOrEqual(maximumOutboundBytes);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(logger.log.mock.calls.some((call) => call[2]?.event === "connection.outbound-capacity")).toBe(false);

    release();
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "the outbound queue to drain");
    expect(held).toHaveLength(2);
    const [first, survivor] = delivered(held);
    expect(first).toMatchObject({ topic: "session.snapshot", sessionId: "coalesce-session" });
    expect(first!.payload.eventSequence).toBe(1);
    expect(survivor).toMatchObject({ topic: "session.rebaseline", sessionId: "coalesce-session" });
    expect(survivor!.payload.subscriptionToken).toBe("token");
    expect(survivor!.payload.snapshot).toMatchObject({ eventSequence: 8, revision: 8 });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const sample = await sampler.sample();
    expect(sample).toMatchObject({ outboundCoalescedFrames: 6, snapshotBuilds: 6 });
    expect(sample.outboundCoalescedBytes).toBeGreaterThan(4 * Buffer.byteLength(JSON.stringify(snapshot(8))));
  });

  it("keeps a one-shot receipt and everything behind it when its snapshot covers the run after it", async () => {
    const logger = { log: vi.fn() };
    const maximumOutboundBytes = 64 * 1_024;
    const { gateway, socket, connection, release, sampler, held } = await stalledLink(maximumOutboundBytes, logger);
    connection.subscriptionTokens.set("fenced-session", "token");
    const snapshot = (eventSequence: number) => ({
      runtimeGeneration: "generation", eventSequence, revision: eventSequence, data: "x".repeat(24 * 1_024),
    });
    const progress = (eventSequence: number) => ({
      runtimeGeneration: "generation", eventSequence, revision: eventSequence, data: {},
    });
    await sampler.sample();

    gateway.broadcastSession("fenced-session", "session.snapshot", snapshot(1));
    gateway.broadcastSession("fenced-session", "session.progress", progress(2));
    gateway.broadcastSession("fenced-session", "session.operationFailed", {
      runtimeGeneration: "generation", eventSequence: 3, revision: 3,
      data: { message: "the submission failed", operationId: "operation-1" },
    });
    gateway.broadcastSession("fenced-session", "session.snapshot", snapshot(4));
    gateway.broadcastSession("fenced-session", "session.snapshot", snapshot(5));

    expect(connection.outbound.snapshot()).toMatchObject({ queuedFrames: 4, oldestTopic: "session.snapshot" });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(logger.log.mock.calls.some((call) => call[2]?.event === "connection.outbound-capacity")).toBe(false);

    release();
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "the outbound queue to drain");
    const frames = delivered(held);
    expect(frames.map((frame) => frame.topic === "session.rebaseline"
      ? `rebaseline:${frame.payload.snapshot?.eventSequence}`
      : `${frame.topic}:${frame.payload.eventSequence}`)).toEqual([
      "session.snapshot:1",
      "session.progress:2",
      "session.operationFailed:3",
      "rebaseline:5",
    ]);
    expect(JSON.parse(held[2]!.encoded).payload.data.message).toBe("the submission failed");
    expect(frames[3]!.payload.subscriptionToken).toBe("token");
    expect(frames[3]!.payload.snapshot).toMatchObject({ eventSequence: 5 });
    const sample = await sampler.sample();
    expect(sample.outboundCoalescedFrames).toBe(1);
    const handedToSocket = held.reduce((total, write) => total + Buffer.byteLength(write.encoded), 0);
    expect(sample.outboundBytes - sample.outboundCoalescedBytes).toBe(handedToSocket);
  });

  it("delivers a transcript delta behind still-queued progress and rebaselines only over a queued transcript frame", async () => {
    const logger = { log: vi.fn() };
    const { gateway, connection, release, sampler, held } = await stalledLink(64 * 1_024, logger);
    connection.subscriptionTokens.set("delta-session", "token");
    await sampler.sample();
    const state = (eventSequence: number, items: number) => ({
      sessionId: "delta-session", runtimeGeneration: "generation", eventSequence, revision: eventSequence,
      transcriptStart: 0, transcriptTotal: items, leafEntryId: `item-${items}`,
      transcript: Array.from({ length: items }, (_, index) => ({ kind: "message", id: `item-${index + 1}`, text: "x".repeat(1_024) })),
    });
    const progress = (eventSequence: number) => ({ runtimeGeneration: "generation", eventSequence, revision: eventSequence, data: {} });

    gateway.broadcastSession("delta-session", "session.snapshot", state(1, 4));
    gateway.broadcastSession("delta-session", "session.progress", progress(2));
    gateway.broadcastSession("delta-session", "session.snapshot", state(3, 5));
    expect(connection.outbound.snapshot().queuedFrames).toBe(3);
    release();
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "the outbound queue to drain");

    gateway.broadcastSession("delta-session", "session.progress", progress(4));
    gateway.broadcastSession("delta-session", "session.snapshot", state(5, 6));
    gateway.broadcastSession("delta-session", "session.snapshot", state(6, 7));
    release();
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "the outbound queue to drain");

    const frames = delivered(held);
    expect(frames.map((frame) => frame.topic === "session.rebaseline"
      ? `rebaseline:${frame.payload.snapshot?.eventSequence}`
      : `${frame.topic}:${frame.payload.eventSequence}`)).toEqual([
      "session.snapshot:1",
      "session.progress:2",
      "session.transcriptDelta:3",
      "session.progress:4",
      "rebaseline:6",
    ]);
    expect(frames[4]!.payload.subscriptionToken).toBe("token");
    expect(frames[4]!.payload.snapshot).toMatchObject({ eventSequence: 6, transcriptTotal: 7 });
    expect((await sampler.sample()).outboundCoalescedFrames).toBe(1);
  });

  it("supersedes only the frames of the surviving snapshot's own runtime generation", async () => {
    const logger = { log: vi.fn() };
    const { gateway, socket, connection, release, held } = await stalledLink(64 * 1_024, logger);
    connection.subscriptionTokens.set("generation-session", "token");
    const state = (runtimeGeneration: string, eventSequence: number) => ({
      runtimeGeneration, eventSequence, revision: eventSequence, data: {},
    });

    gateway.broadcastSession("generation-session", "session.snapshot", state("generation-1", 1));
    gateway.broadcastSession("generation-session", "session.progress", state("generation-1", 2));
    gateway.broadcastSession("generation-session", "session.toolProgress", state("generation-1", 3));
    gateway.broadcastSession("generation-session", "session.snapshot", state("generation-2", 4));

    release();
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "the outbound queue to drain");
    const described = delivered(held).map((frame) => frame.topic === "session.rebaseline"
      ? `rebaseline:${frame.payload.snapshot?.eventSequence}`
      : `${frame.topic}:${frame.payload.eventSequence}`);
    expect(described).toEqual([
      "session.snapshot:1",
      "session.progress:2",
      "session.toolProgress:3",
      "session.snapshot:4",
    ]);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("supersedes unsent summaries by key and delivers sequenced frames no snapshot covers", async () => {
    const logger = { log: vi.fn() };
    const { gateway, connection, release, sampler, held } = await stalledLink(64 * 1_024, logger);
    connection.subscriptionTokens.set("keyed-session", "token");
    const summary = (sessionId: string, summaryRevision: number) => ({ sessionId, summaryRevision, phase: "idle" });
    const activity = (eventSequence: number, processId: string) => ({
      runtimeGeneration: "generation", eventSequence, revision: eventSequence,
      data: { activity: { processId, marker: `${processId}-v1` }, processRevision: eventSequence, overview: {} },
    });

    gateway.broadcastSession("keyed-session", "session.progress", { runtimeGeneration: "generation", eventSequence: 2, data: {} });
    gateway.broadcast("session.summary", summary("summary-a", 1));
    gateway.broadcast("session.summary", summary("summary-b", 1));
    gateway.broadcastSession("keyed-session", "session.processActivity", activity(3, "p1"));
    gateway.broadcast("session.summary", summary("summary-a", 2));
    gateway.broadcastSession("keyed-session", "session.processActivity", {
      runtimeGeneration: "generation", eventSequence: 4, revision: 4,
      data: {
        activity: { processId: "p2", marker: "p2-v1" },
        removedProcessIds: ["gone-1", "gone-2"], processRevision: 4, overview: {},
      },
    });
    gateway.broadcast("session.summary", summary("summary-a", 3));

    release();
    await waitFor(() => connection.outbound.snapshot().queuedFrames === 0, "the outbound queue to drain");
    const described = delivered(held).map((frame) => {
      if (frame.topic === "session.summary") return `summary:${frame.payload.sessionId}:${frame.payload.summaryRevision}`;
      const data = frame.payload.data ?? {};
      if (data.removedProcessIds !== undefined) return `process-removal:${frame.topic}:${data.removedProcessIds.join(",")}`;
      if (data.activity !== undefined) return `process:${frame.topic}:${data.activity.marker}`;
      return `${frame.topic}:${frame.payload.eventSequence}`;
    });
    expect(described).toEqual([
      "session.progress:2",
      "summary:summary-b:1",
      "process:session.processActivity:p1-v1",
      "process-removal:session.processActivity:gone-1,gone-2",
      "summary:summary-a:3",
    ]);
    const sample = await sampler.sample();
    expect(sample.outboundCoalescedFrames).toBe(2);
    expect(sample.outboundCoalescedBytes).toBeGreaterThan(0);
  });

  it("still closes a stalled link whose queued state no newer frame supersedes", async () => {
    const logger = { log: vi.fn() };
    const maximumOutboundBytes = 64 * 1_024;
    const { gateway, socket, connection } = await stalledLink(maximumOutboundBytes, logger);
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    for (const sessionId of ["distinct-1", "distinct-2", "distinct-3"]) {
      connection.subscriptionTokens.set(sessionId, "token");
      gateway.broadcastSession(sessionId, "session.snapshot", {
        runtimeGeneration: "generation", eventSequence: 1, revision: 1, data: "x".repeat(24 * 1_024),
      });
    }
    await waitFor(() => logger.log.mock.calls.some((call) => call[2]?.event === "connection.outbound-capacity"), "the outbound capacity record");
    const record = logger.log.mock.calls.find((call) => call[2]?.event === "connection.outbound-capacity");
    expect(record?.[1]).toMatch(/oldestTopic=session\.snapshot nextTopic=session\.snapshot nextBytes=\d+/u);
    expect(connection.closeInitiated).toBe(true);
    expect(await awaitsWithin(closed, "capacity close")).toBe(1013);
  });

  it("supersedes an identity's least recently active socket instead of rejecting its reconnect", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-supersede-"));
    const sockets: WebSocket[] = [];
    let gateway: GatewayServer | undefined;
    cleanups.push(async () => {
      for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      await awaitsWithin(gateway?.close() ?? Promise.resolve(), "supersede fixture close", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const phone = await devices.pair((await devices.ensureEnrollment()).code, "Phone");
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1",
      port,
      maxFrameBytes: 16_384,
      maximumConnections: 8,
      maximumConnectionsPerIdentity: 2,
      devices,
      uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: {
        info: () => ({ protocolVersion: PROTOCOL_VERSION }),

        releaseClient: vi.fn(),
        invoke: async () => ({ ok: true }),
      } as any,
      logger: logger as any,
    });
    await gateway.listen();
    const connect = async (label: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${phone.token}` } });
      sockets.push(socket);
      const frames: any[] = [];
      socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
      socket.on("error", () => {});
      await awaitsWithin(new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("unexpected-response", () => reject(new Error(`${label} was rejected`)));
      }), `${label} open`);
      socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientRole: "mobile" }));
      await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");
      return { socket, frames };
    };

    const active = await connect("active");
    const stale = await connect("stale");
    const staleClosed = new Promise<number>((resolve) => stale.socket.once("close", (code) => resolve(code)));
    active.socket.send(JSON.stringify({ type: "request", id: "progress", method: "test.progress", params: {} }));
    await waitFor(() => active.frames.some((frame) => frame.id === "progress"), "the active connection's progress frame");

    const replacement = await connect("replacement");
    expect(await awaitsWithin(staleClosed, "stale supersession")).toBe(4000);
    expect(active.socket.readyState).toBe(WebSocket.OPEN);
    expect(replacement.socket.readyState).toBe(WebSocket.OPEN);
    expect(logger.log.mock.calls.filter((call) => call[2]?.event === "connection.superseded")).toHaveLength(1);
    expect(logger.log.mock.calls.some((call) => call[2]?.reason === "connection_capacity")).toBe(false);
    replacement.socket.send(JSON.stringify({ type: "request", id: "usable", method: "test.usable", params: {} }));
    await waitFor(() => replacement.frames.some((frame) => frame.id === "usable" && frame.ok), "the replacement connection's usable frame");
  });

  it("records a pre-hello socket the Gateway supersedes as the Gateway's ending", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-supersede-before-hello-"));
    const sockets: WebSocket[] = [];
    let gateway: GatewayServer | undefined;
    cleanups.push(async () => {
      for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      await awaitsWithin(gateway?.close() ?? Promise.resolve(), "supersede pre-hello fixture close", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const phone = await devices.pair((await devices.ensureEnrollment()).code, "Phone");
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 16_384, maximumConnectionsPerIdentity: 1,
      devices, uploads: {} as any, sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: { info: () => ({ protocolVersion: PROTOCOL_VERSION }), releaseClient: vi.fn(), invoke: vi.fn() } as any,
      logger: logger as any,
    });
    await gateway.listen();
    const silent = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${phone.token}` } });
    sockets.push(silent);
    silent.on("error", () => {});
    await awaitsWithin(new Promise<void>((resolve) => silent.once("open", () => resolve())), "silent socket open");
    const closed = new Promise<number>((resolve) => silent.once("close", (code) => resolve(code)));
    const newcomer = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${phone.token}` } });
    sockets.push(newcomer);
    newcomer.on("error", () => {});
    await awaitsWithin(new Promise<void>((resolve) => newcomer.once("open", () => resolve())), "newcomer open");
    expect(await awaitsWithin(closed, "superseded pre-hello close")).toBe(SUPERSEDED_CLOSE_CODE);
    await waitFor(() => logger.log.mock.calls.some((call) => call[2]?.event === "http.upgrade"), "the HTTP upgrade record");
    const record = logger.log.mock.calls.find((call) => call[2]?.event === "http.upgrade")!;
    expect(record[0]).toBe("warning");
    expect(record[2]).toMatchObject({ outcome: "abandoned", phaseReached: "handshake", reason: "superseded" });
    expect(record[1]).toContain("superseded by a newer connection");
  });

  it.each(["local", "paired"] as const)("admits same-turn ordered bursts, rejects connection overflow, and closes byte-oversized output for a %s client", async (credential) => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-capacity-"));
    let gateway: GatewayServer | undefined;
    cleanups.push(async () => {
      if (gateway) await awaitsWithin(gateway.close(), "capacity fixture disposal", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const paired = await devices.pair((await devices.ensureEnrollment()).code, "Phone");
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const service = {
      info: () => ({ gatewayVersion: "test", piVersion: "test", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION, machineId: "machine", machineName: "test", capabilities: [] }),

      releaseClient: vi.fn(),
      invoke: vi.fn(),
    };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1",
      port,
      maxFrameBytes: 16_384,
      maximumConnections: 1,
      maximumConnectionsPerIdentity: 1,
      maximumOutboundBytes: 8 * 1_024,
      devices,
      uploads: {} as any,
      sessions: { unsubscribeClient: vi.fn() } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: service as any,
      logger: logger as any,
    });
    await gateway.listen();

    const [firstToken, otherToken] = credential === "local" ? [token, paired.token] : [paired.token, token];
    const first = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${firstToken}` } });
    const frames: any[] = [];
    first.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve) => first.once("open", () => resolve()));
    expect(first.extensions).toBe(credential === "local" ? "" : "permessage-deflate");
    first.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, diagnostics: { clientId: "client-B", attemptId: "initial", epoch: "7" } }));
    await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");

    const rejected = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${otherToken}` } });
    const rejectedStatus = await new Promise<number>((resolve, reject) => {
      rejected.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      rejected.once("error", reject);
    });
    expect(rejectedStatus).toBe(503);
    expect(first.readyState).toBe(WebSocket.OPEN);

    for (let sequence = 1; sequence <= 64; sequence += 1) {
      gateway.broadcast("test.event", { sequence });
    }
    await waitFor(() => frames.filter((frame) => frame.topic === "test.event").length === 64, "sixty-four test events");
    expect(first.readyState).toBe(WebSocket.OPEN);

    gateway.broadcast("session.snapshot", { text: "private-producer-content".repeat(1_000) });
    await waitFor(() => frames.some((frame) => frame.topic === "transport.resyncRequired"), "the resync request");
    const oversized = logger.log.mock.calls.find((call) => call[2]?.event === "connection.projection-rejected")?.[1];
    expect(oversized).toContain("type=event topic=session.snapshot");
    expect(oversized).toContain("maximumBytes=16384");
    expect(oversized).not.toContain("private-producer-content");
    const malformed: any = {};
    malformed.self = malformed;
    gateway.broadcast("test.malformed", malformed);
    expect(logger.log.mock.calls).toContainEqual([
      "error", "Outbound projection encoding failed",
      { event: "connection.projection-rejected", source: "transport" },
    ]);
    expect(first.readyState).toBe(WebSocket.OPEN);

    const closed = new Promise<number>((resolve) => first.once("close", (code) => resolve(code)));
    gateway.broadcast("test.event", { oversized: "x".repeat(10_000) });
    expect(await closed).toBe(1013);
    await waitFor(() => logger.log.mock.calls.some((call) => call[2]?.event === "connection.closed"), "the connection closed record");
    const opened = logger.log.mock.calls.find((call) => call[2]?.event === "connection.opened");
    const correlation = opened?.[2]?.connectionId as string | undefined;
    expect(correlation).toBeTruthy();
    expect(logger.log.mock.calls).toContainEqual([
      "warning",
      expect.stringContaining(`Closing client ${correlation} at outbound queue capacity`),
      {
        event: "connection.outbound-capacity", source: "transport", connectionId: correlation,
        peerClientId: "client-B", peerAttemptId: "initial", peerEpoch: "7",
      },
    ]);
    expect(logger.log.mock.calls).toContainEqual([
      expect.stringMatching(/^(?:info|debug)$/u),
      expect.stringContaining(`Client ${correlation} connection closed`),
      expect.objectContaining({ event: "connection.closed", source: "transport", connectionId: correlation }),
    ]);
    const closeMessage = logger.log.mock.calls.find((call) => call[2]?.event === "connection.closed")?.[1] as string;
    expect(closeMessage).toContain("WebSocket close 1013: client outbound capacity exceeded");
    expect(closeMessage).toMatch(/lastInboundAgeMs=\d+ lastWriteProgressAgeMs=\d+ queuedFrames=\d+ queuedBytes=\d+ completedFrames=\d+/u);
  });

  it("sheds a disposable read at its deadline, releases the subscription it committed, and never sheds an admitted mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-server-deadline-shed-"));
    let gateway: GatewayServer | undefined;
    let socket: WebSocket | undefined;
    const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
    cleanups.push(async () => {
      for (const gate of gates.values()) gate.release();
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>((resolve) => socket!.once("close", () => resolve()));
        socket.terminate();
        await awaitsWithin(closed, "shed socket disposal", HOOK_HANG_BOUND_MS);
      }
      if (gateway) await awaitsWithin(gateway.close(), "shed fixture disposal", HOOK_HANG_BOUND_MS);
      await rm(root, { recursive: true, force: true });
    });
    const devices = new DeviceStore(root, "machine");
    await devices.initialize();
    const token = JSON.parse(await readFile(join(root, "state", "local-auth.json"), "utf8")).bearerToken;
    const port = await unusedPort();
    const logger = { log: vi.fn() };
    const subscriptions = new Set<string>();
    const held = (method: string): { promise: Promise<void>; release: () => void } => {
      const existing = gates.get(method);
      if (existing) return existing;
      let release = (): void => {};
      const entry = { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
      gates.set(method, entry);
      return entry;
    };
    gateway = new GatewayServer({ display: {} as never,
      host: "127.0.0.1", port, maxFrameBytes: 1_048_576,
      devices, logger: logger as any, uploads: {} as any,
      disposableReadDeadlinesMs: new Map([...DISPOSABLE_READ_DEADLINES_MS.keys()].map((method) => [method, 80])),
      sessions: {
        subscribe: (_client: string, session: string) => subscriptions.add(session),
        unsubscribe: (_client: string, session: string) => subscriptions.delete(session),
        unsubscribeClient: () => subscriptions.clear(),
      } as any,
      auth: { detachClient: vi.fn(), cancelOwner: vi.fn() } as any,
      service: {
        info: () => ({ gatewayVersion: "test", piVersion: "test", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION,
          machineId: "machine", machineName: "test", capabilities: [] }),
        releaseClient: vi.fn(),
        invoke: async (context: any, method: string, params: any) => {
          const gate = held(method).promise;
          if (method === "session.open") {
            const syncToken = context.beginSynchronization(params.sessionId);
            context.establishSynchronization(params.sessionId, { runtimeGeneration: "generation", eventSequence: 1 });
            await gate;
            return { session: { healthy: true }, syncToken, subscriptionToken: syncToken };
          }
          await gate;
          return { method };
        },
      } as any,
    });
    await gateway.listen();
    socket = new WebSocket(`ws://127.0.0.1:${port}/v1/socket`, { headers: { authorization: `Bearer ${token}` } });
    const frames: any[] = [];
    socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await awaitsWithin(new Promise<void>((resolve) => socket!.once("open", () => resolve())), "shed socket open");
    socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => frames.some((frame) => frame.type === "hello"), "the hello frame");

    socket.send(JSON.stringify({ type: "request", id: "shed-open", method: "session.open", params: { sessionId: "session" } }));
    await waitFor(() => frames.some((frame) => frame.id === "shed-open"), "the shed open response");
    expect(frames.find((frame) => frame.id === "shed-open")).toMatchObject({
      ok: false, error: { code: "busy", retryable: true, details: { retryAfterMs: 1_000 } },
    });
    await waitFor(() => subscriptions.size === 0, "the subscriptions to drain");
    const shed = () => logger.log.mock.calls.find((call) => call[2]?.event === "gateway.shed" && call[2]?.method === "session.open");
    expect(shed()?.[2]).toMatchObject({ reason: "deadline", source: "transport", counts: { retryAfterMs: 1_000 } });
    expect(shed()?.[1]).toContain("Shed session.open");

    socket.send(JSON.stringify({ type: "request", id: "shed-list", method: "session.list", params: {} }));
    await waitFor(() => frames.some((frame) => frame.id === "shed-list"), "the shed list response");
    expect(frames.find((frame) => frame.id === "shed-list")).toMatchObject({
      ok: false, error: { code: "busy", details: { retryAfterMs: 1_000 } },
    });

    socket.send(JSON.stringify({ type: "request", id: "held-command", method: "accepted-command", params: {} }));
    socket.send(JSON.stringify({ type: "request", id: "held-usage", method: "provider.usage", params: {} }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames.some((frame) => frame.id === "held-command")).toBe(false);
    expect(frames.some((frame) => frame.id === "held-usage")).toBe(false);
    expect(logger.log.mock.calls.some((call) => call[2]?.event === "gateway.shed" && call[2]?.method === "accepted-command")).toBe(false);
    expect(logger.log.mock.calls.some((call) => call[2]?.event === "gateway.shed" && call[2]?.method === "provider.usage")).toBe(false);
    gates.get("accepted-command")?.release();
    gates.get("provider.usage")?.release();
    await waitFor(() => frames.some((frame) => frame.id === "held-command"), "the held command response");
    expect(frames.find((frame) => frame.id === "held-command")).toMatchObject({ ok: true, result: { method: "accepted-command" } });
    await waitFor(() => frames.some((frame) => frame.id === "held-usage"), "the held usage response");
    expect(frames.find((frame) => frame.id === "held-usage")).toMatchObject({ ok: true, result: { method: "provider.usage" } });

    gates.get("session.open")?.release();
    socket.send(JSON.stringify({ type: "request", id: "retry-open", method: "session.open", params: { sessionId: "session" } }));
    await waitFor(() => frames.some((frame) => frame.id === "retry-open"), "the retried open response");
    expect(frames.find((frame) => frame.id === "retry-open")).toMatchObject({ ok: true, result: { session: { healthy: true } } });
    expect(subscriptions.has("session")).toBe(true);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });
});
