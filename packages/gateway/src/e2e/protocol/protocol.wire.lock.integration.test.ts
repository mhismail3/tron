import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import WebSocket from "ws";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startLockGateway, type LockGateway } from "../../../test-support/gateway-lock-harness.js";
import { waitFor } from "../../../test-support/wait-for.js";
import * as Protocol from "../../protocol/types.js";

const REPOSITORY = resolve(import.meta.dirname, "..", "..", "..", "..", "..");
const gateways: LockGateway[] = [];
afterEach(async () => {
  try { await Promise.all(gateways.splice(0).map((gateway) => gateway.dispose())); }
  finally { vi.unstubAllEnvs(); }
});

async function handshake(gateway: LockGateway, protocolVersion: number): Promise<{ frames: unknown[]; close: { code: number; reason: string } | null }> {
  const socket = new WebSocket(gateway.socketUrl, { headers: { authorization: `Bearer ${gateway.token}` } });
  const frames: unknown[] = [];
  let close: { code: number; reason: string } | null = null;
  socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
  socket.on("close", (code, reason) => { close = { code, reason: reason.toString() }; });
  await waitFor(() => socket.readyState === WebSocket.OPEN, "the raw socket to open");
  socket.send(JSON.stringify({ type: "hello", protocolVersion }));
  await waitFor(() => frames.length > 0 || close !== null, "the handshake answer");
  socket.terminate();
  return { frames, close };
}

describe("gateway/protocol wire contract locks", () => {
  it("preserves supervised provenance in raw hello and system.info without changing the base wire", async () => {
    const identity = { sourceRevision: "fixture-source", buildFingerprint: "fixture-build", runtimeEpoch: "fixture-epoch" };
    vi.stubEnv("TRON_GATEWAY_SOURCE_REVISION", identity.sourceRevision);
    vi.stubEnv("TRON_GATEWAY_BUILD_FINGERPRINT", identity.buildFingerprint);
    vi.stubEnv("TRON_GATEWAY_RUNTIME_EPOCH", identity.runtimeEpoch);
    const gateway = await startLockGateway("protocol-wire-supervised");
    gateways.push(gateway);
    const declared = JSON.parse(await readFile(resolve(REPOSITORY, "config", "GatewayProtocol.json"), "utf8")) as { protocolVersion: number };
    const accepted = await handshake(gateway, declared.protocolVersion);
    const phone = await gateway.connect("phone");
    const info = await phone.request("system.info", {});
    expect(accepted.frames[0]).toMatchObject(identity);
    expect(info.ok).toBe(true);
    expect(info.result).toMatchObject(identity);
    const limits = (info.result as { limits: unknown }).limits;
    expect(Protocol.decodeGatewayLimits(limits)).toEqual(limits);
    expect((accepted.frames[0] as { limits?: unknown }).limits).toEqual(limits);
    expect(info.result).not.toHaveProperty("sessionReady");
    const probe = { verifySession: true };
    expect((await phone.request("system.info", probe)).error?.code).toBe("auth_required");
    const local = await gateway.connect("verify", { local: true });
    const pins = resolve(gateway.tronHome, "cache/context-pins");
    await mkdir(resolve(gateway.tronHome, "cache"), { recursive: true });
    await writeFile(pins, "blocked", { flag: "wx" });
    const blocked = await local.request("system.info", probe);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toEqual({ code: "conflict", message: "Tron couldn’t load the instructions saved for this chat.", retryable: false });
    expect((await local.request("system.info", {})).result).toMatchObject(identity);
    await unlink(pins);
    expect(await local.request("system.info", probe)).toMatchObject({ ok: true, result: { ...identity, sessionReady: true } });
    expect(await readdir(pins)).toEqual([]);
    expect(gateway.registry.runtimeEntries()).toHaveLength(0);
    expect(await gateway.registry.list("all")).toHaveLength(0);
    expect(gateway.record().providerRequests).toHaveLength(0);
  });

  it("protocol 15: handshake, refusal and the method shapes clients use", async () => {
    vi.stubEnv("TRON_GATEWAY_SOURCE_REVISION", "");
    vi.stubEnv("TRON_GATEWAY_BUILD_FINGERPRINT", "");
    vi.stubEnv("TRON_GATEWAY_RUNTIME_EPOCH", "");
    const gateway = await startLockGateway("protocol-wire");
    gateways.push(gateway);
    gateway.script([() => fauxAssistantMessage("Wire contract answer.")]);
    const declared = JSON.parse(await readFile(resolve(REPOSITORY, "config", "GatewayProtocol.json"), "utf8")) as { protocolVersion: number; minProtocolVersion: number };

    const accepted = await handshake(gateway, declared.protocolVersion);
    const refused = await handshake(gateway, declared.protocolVersion + 1);
    const older = await handshake(gateway, declared.minProtocolVersion - 1);
    expect(older.frames, "a client older than the minimum gets no hello").toEqual([]);
    expect(older.close, "a client older than the minimum is refused with the mismatch close naming the Gateway's range").toEqual({
      code: 4006,
      reason: JSON.stringify({ code: "protocol_mismatch", gatewayProtocol: declared.protocolVersion, minProtocol: declared.minProtocolVersion }),
    });

    const client = await gateway.connect("phone");
    const calls: Array<{ method: string; params: Record<string, unknown>; response: { ok: boolean; result?: unknown; error?: unknown } }> = [];
    const call = async (method: string, params: Record<string, unknown>) => {
      const response = await client.request(method, params);
      calls.push({ method, params, response });
      return response;
    };
    await call("system.info", {});
    const created = await call("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const opened = await call("session.open", { sessionId });
    await call("session.sync", { sessionId, syncToken: (opened.result as { syncToken: string }).syncToken });
    await call("session.prompt", { commandId: gateway.commandId(), sessionId, text: "wire contract" });
    await gateway.settled(sessionId);
    await call("session.transcript", { sessionId });
    await call("session.list", { scope: "user", archived: "exclude" });
    await call("session.rename", { commandId: gateway.commandId(), sessionId, name: "Wire contract" });
    await call("session.attention.set", { commandId: gateway.commandId(), sessionId, unread: true });
    await call("session.context", { sessionId });
    await call("session.commands", { sessionId });
    await call("session.resources", { sessionId });
    await call("session.tree", { sessionId });
    await call("session.history.list", { sessionId, runtimeGeneration: (opened.result as { session: { runtimeGeneration: string } }).session.runtimeGeneration });
    await call("command.status", { method: "session.rename", commandId: "lock-command-0003" });
    await call("model.list", { sessionId });
    await call("settings.resolve", { target: { kind: "global" }, keys: ["run.retry.maxRetries"] });
    await call("settings.change", { commandId: gateway.commandId(), target: { kind: "global" }, reason: "Wire contract",
      changes: [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 5 }] });
    await call("session.archive.set", { commandId: gateway.commandId(), sessionId, archived: true });
    await call("session.prompt", { commandId: gateway.commandId(), sessionId: "missing-session", text: "refused" });
    await call("no.such.method", {});

    const result = (method: string) => calls.find((entry) => entry.method === method)!.response.result as Record<string, unknown>;
    const deltas = client.events.filter((event) => event.topic === "session.transcriptDelta").map((event) => (event.payload as { data: unknown }).data);
    const typed: Array<[string, (value: unknown) => unknown, unknown[]]> = [
      ["session.open session", Protocol.decodeSessionSnapshot, [result("session.open").session]],
      ["session.transcriptDelta", Protocol.decodeSessionTranscriptDelta, deltas],
      ["session.transcript items", Protocol.decodeTranscriptItem, result("session.transcript").items as unknown[]],
      ["session.list sessions", Protocol.decodeSessionSummary, result("session.list").sessions as unknown[]],
      ["session.commands commands", Protocol.decodeCommandInfo, result("session.commands").commands as unknown[]],
      ["session.tree", Protocol.decodeSessionTreeNode, calls.find((entry) => entry.method === "session.tree")!.response.result as unknown[]],
      ["session.history.list nodes", Protocol.decodeSessionTreeNode, result("session.history.list").nodes as unknown[]],
    ];
    for (const [where, decode, values] of typed) {
      expect(values.length, `${where} carries values`).toBeGreaterThan(0);
      for (const value of values) expect(decode(value), where).toEqual(value);
    }

    const declaredByPhone = await client.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd, integration: "remarkable" });
    expect(declaredByPhone.error?.code, "only the Mac-local credential declares an integration").toBe("auth_required");
    const local = await gateway.connect("local", { local: true });
    const declared2 = await local.request("session.create", { commandId: gateway.commandId(), cwd: gateway.cwd, integration: "remarkable" });
    expect(declared2.ok, JSON.stringify(declared2)).toBe(true);
    const listed = (await local.request("session.list", { scope: "user" })).result.sessions as unknown[];
    const page = listed.map((value) => Protocol.decodeSessionSummary(value)).find((session) => session.id === declared2.result.sessionId);
    expect(page?.integration).toBe("remarkable");
    expect(page?.background).toBeUndefined();

    expect((accepted.frames[0] as { protocolVersion?: unknown })?.protocolVersion).toBe(declared.protocolVersion);
    expect(refused.close?.code, "a client outside the range is refused with the mismatch close").toBeGreaterThanOrEqual(4000);
    expect(calls.filter((entry) => !entry.response.ok).map((entry) => entry.method)).toEqual(["session.prompt", "no.such.method"]);
  });
});
