import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import { ModelRuntime, createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { type Credential, type CredentialInfo, type CredentialStore, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayService, type ClientContext, type GatewayServiceDependencies } from "../transport/gateway-service.js";
import { AuthBroker } from "../admin/auth-broker.js";
import { GlobalProviderResources } from "../admin/global-provider-resources.js";
import { ModelQueueOwner } from "./model-queue.js";
import { createProviderModelRuntime } from "./provider-runtime.js";
import { ProviderUsageOwner } from "./provider-usage.js";
import { waitFor } from "../../test-support/wait-for.js";
import { createTestRegistry, recentModelsOf } from "../../test-support/gateway-registry.js";
import { TrustService } from "../kernel/resources/trust-service.js";
import { MAXIMUM_RECENT_MODELS, type RecentModelUsage } from "./recent-models.js";
import { RuntimeRegistry } from "../kernel/session/runtime-registry.js";
const client = { id: "provider-usage", identity: "device:provider-usage", isLocal: false, isSubscribed: () => false, isRevoked: () => false, revokeDevice: () => {} } as unknown as ClientContext;
const usageBody = {
  usage: {
    rolling: { status: "ok", percent: 12, resetsAt: "2026-10-15T23:30:33.247Z" },
    weekly: { status: "ok", percent: 34, resetsAt: "2026-10-19T00:00:00.000Z" },
    monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-10-18T21:13:08.000Z" },
  },
};
const refreshedCatalog = [
  { id: "glm-5.3", api: "openai-completions", baseUrl: "https://opencode.ai/inference/go/v1" },
  { id: "minimax-m3", api: "anthropic-messages", baseUrl: "https://opencode.ai/inference/go" },
  { id: "gpt-6-luna", api: "openai-responses", baseUrl: "https://opencode.ai/inference/go/v1" },
  { id: "gemini-4-argon-contributor", api: "google-generative-ai", baseUrl: "https://opencode.ai/inference/go/v1" },
].map((model) => ({
  ...model, name: model.id, provider: "opencode-go", type: "chat", reasoning: true, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 32_000,
}));

class OpenCodeGoKey implements CredentialStore {
  private readonly credential: Credential = { type: "api_key", key: "opencode-go-test-key" };
  async read(providerId: string) { return providerId === "opencode-go" ? this.credential : undefined; }
  async list(): Promise<readonly CredentialInfo[]> { return [{ providerId: "opencode-go", type: "api_key" }]; }
  async modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>) {
    return providerId === "opencode-go" ? fn(this.credential) : undefined;
  }
  async delete() {}
}

describe("provider usage across a model catalog refresh", () => {
  let root = "";
  let service: GatewayService | undefined;
  afterEach(async () => {
    service?.dispose();
    service = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("keeps OpenCode Go usage supported after the catalog moves its models to opencode.ai/inference/go", async () => {
    root = await mkdtemp(join(tmpdir(), "gateway-provider-usage-"));
    vi.stubEnv("PI_OFFLINE", undefined);
    const catalogRequests: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "pi.dev") {
        catalogRequests.push(url.pathname);
        if (url.pathname === "/api/models/providers/opencode-go") {
          return new Response(JSON.stringify(refreshedCatalog), {
            headers: { "content-type": "application/json", etag: "\"refreshed\"", "last-modified": new Date().toUTCString() },
          });
        }
        return new Response("not found", { status: 404 });
      }
      if (url.hostname === "127.0.0.1") return realFetch(input, init);
      return new Response("offline", { status: 503 });
    });
    const usageRequests: Array<{ url: string; authorization: string | null }> = [];
    const providerUsage = new ProviderUsageOwner({ fetch: async (input, init) => {
      usageRequests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify(usageBody), { headers: { "content-type": "application/json" } });
    } });
    const runtime = await ModelRuntime.create({
      modelsPath: join(root, "agent", "models.json"),
      modelsStorePath: join(root, "agent", "models-store.json"),
      refreshOnCreate: true,
      allowModelNetwork: false,
      credentials: new OpenCodeGoKey(),
    });
    service = new GatewayService({ display: {} as never,
      config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome: root },
      modelRuntime: runtime,
      broadcast: () => {},
      providerUsage,
      globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation(), exclusive: async (operation: () => Promise<unknown>) => operation() },
      sessions: { recentModelUsage: () => [] },
      receipts: { execute: async (_identity: string, _method: string, _commandId: string, operation: () => Promise<unknown>) => operation(), status: async () => undefined },
    } as unknown as GatewayServiceDependencies);

    const usageSupported = async () => {
      const list = await service!.invoke(client, "provider.list", {}) as { providers: Array<{ id: string; usageSupported: boolean }> };
      return list.providers.find((provider) => provider.id === "opencode-go")?.usageSupported;
    };
    expect(await usageSupported()).toBe(true);

    const refresh = await service.invoke(client, "models.refresh", { commandId: "refresh-catalog", force: true }) as { errors: Record<string, string> };
    expect(catalogRequests).toContain("/api/models/providers/opencode-go");
    expect(refresh.errors["opencode-go"]).toBeUndefined();
    expect(runtime.getModels("opencode-go").map((model) => model.baseUrl)).toContain("https://opencode.ai/inference/go");

    expect(await usageSupported()).toBe(true);
    const usage = await service.invoke(client, "provider.usage", { providerId: "opencode-go" }) as { providers: Array<Record<string, unknown>> };
    expect(usage.providers).toMatchObject([{
      providerId: "opencode-go", status: "available", source: "opencode-go.usage", scope: "account",
      windows: [
        { id: "rolling", label: "5h", usedPercent: 12, windowSeconds: 18_000 },
        { id: "weekly", label: "Weekly", usedPercent: 34, windowSeconds: 604_800 },
        { id: "monthly", label: "Monthly", usedPercent: 100, windowSeconds: 2_592_000, resetsAt: "2026-10-18T21:13:08.000Z" },
      ],
    }]);
    expect(usageRequests).toEqual([{ url: "https://opencode.ai/zen/go/v1/usage", authorization: "Bearer opencode-go-test-key" }]);
  });
  it("classifies OpenCode Go usage refusals by their error type and never lets a refused read skip a queue model", async () => {
    root = await mkdtemp(join(tmpdir(), "gateway-provider-usage-"));
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const answers: Record<string, () => Response> = {
      entitlement: () => json(403, { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } }),
      forbiddenAuth: () => json(403, { type: "error", error: { type: "AuthError", message: "Unauthorized" } }),
      rejectedKey: () => json(401, { type: "error", error: { type: "AuthError", message: "Unauthorized" } }),
      otherForbidden: () => json(403, { type: "error", error: { type: "RegionError", message: "Not available in this region" } }),
      edgePage: () => new Response("<html><body>Access denied</body></html>", { status: 403, headers: { "content-type": "text/html" } }),
      limited: () => json(429, { type: "error", error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" } }),
      exhausted: () => json(200, usageBody),
    };
    let answer = "entitlement";
    let clock = Date.parse("2026-10-19T06:00:00.000Z");
    const providerUsage = new ProviderUsageOwner({ now: () => clock, fetch: async () => answers[answer]!() });
    const runtime = await ModelRuntime.create({
      modelsPath: join(root, "agent", "models.json"),
      modelsStorePath: join(root, "agent", "models-store.json"),
      refreshOnCreate: false,
      allowModelNetwork: false,
      credentials: new OpenCodeGoKey(),
    });
    const model = `opencode-go/${runtime.getModels("opencode-go")[0]!.id}`;
    const queue = new ModelQueueOwner({ tronHome: root, runtime, usage: providerUsage, queue: async () => [model], now: () => clock });
    service = new GatewayService({ display: {} as never,
      config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome: root },
      modelRuntime: runtime,
      broadcast: () => {},
      providerUsage,
      globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation() },
      sessions: { recentModelUsage: () => [] },
      receipts: { execute: async (_identity: string, _method: string, _commandId: string, operation: () => Promise<unknown>) => operation(), status: async () => undefined },
    } as unknown as GatewayServiceDependencies);

    const observe = async (next: string) => {
      answer = next;
      clock += 31_000;
      const usage = await service!.invoke(client, "provider.usage", { providerId: "opencode-go" }) as { providers: Array<{ status: string; message: string | null }> };
      const { status, message } = usage.providers[0]!;
      const [entry] = (await queue.availability("subagent")).models;
      return { status, message, skipped: entry!.available ? null : entry!.reason };
    };

    const noSubscription = "OpenCode Go reports no active Go subscription for this account";
    expect(await observe("entitlement")).toEqual({ status: "unsupported", message: noSubscription, skipped: null });
    expect(await observe("forbiddenAuth")).toEqual({ status: "authentication_required", message: "Provider authentication was rejected", skipped: null });
    expect(await observe("rejectedKey")).toEqual({ status: "authentication_required", message: "Provider authentication was rejected", skipped: null });
    expect(await observe("otherForbidden")).toEqual({ status: "unavailable", message: "OpenCode Go refused the usage request", skipped: null });
    expect(await observe("edgePage")).toEqual({ status: "unavailable", message: "OpenCode Go refused the usage request", skipped: null });
    expect(await observe("limited")).toEqual({ status: "rate_limited", message: "Provider usage is temporarily rate limited", skipped: null });
    expect(await observe("exhausted")).toEqual({ status: "available", message: null, skipped: "Monthly usage 100%" });
  });

  it("reads Anthropic's account weekly window without an inactive per-model limit and keeps active ones", async () => {
    const oauth: Credential = { type: "oauth", access: "anthropic-test-token", refresh: "refresh", expires: Date.now() + 3_600_000 };
    const credentials: CredentialStore = {
      read: async (providerId) => providerId === "anthropic" ? oauth : undefined,
      list: async () => [{ providerId: "anthropic", type: "oauth" }],
      modify: async (providerId, fn) => providerId === "anthropic" ? fn(oauth) : undefined,
      delete: async () => {},
    };
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: true, allowModelNetwork: false, credentials });
    const weeklyAll = { kind: "weekly_all", group: "weekly", percent: 0, is_active: true, scope: null, resets_at: "2026-11-09T00:00:00Z" };
    const scoped = (name: string, id: string | null, percent: number, active: boolean) =>
      ({ kind: "weekly_scoped", group: "weekly", percent, is_active: active, scope: { model: { display_name: name, id } }, resets_at: "2026-11-09T00:00:00Z" });
    let body: unknown = { five_hour: null, seven_day: { utilization: 0, resets_at: "2026-11-09T00:00:00Z" }, limits: [weeklyAll, scoped("Fable", null, 0, false)] };
    let clock = Date.parse("2026-11-02T12:00:00Z");
    const providerUsage = new ProviderUsageOwner({ now: () => clock, fetch: async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }) });
    const windows = async () => {
      clock += 3_600_000;
      const [snapshot] = (await providerUsage.read(runtime, "anthropic")).providers;
      expect(snapshot).toMatchObject({ providerId: "anthropic", status: "available", message: null });
      return snapshot!.windows.map(({ id, label, usedPercent, windowSeconds }) => ({ id, label, usedPercent, windowSeconds }));
    };
    expect(await windows()).toEqual([{ id: "seven-day", label: "Weekly", usedPercent: 0, windowSeconds: 604_800 }]);

    body = { five_hour: { utilization: 12 }, seven_day: { utilization: 30 }, limits: [weeklyAll, scoped("Opus", "claude-opus", 45, true), scoped("Fable", null, 0, false)] };
    expect(await windows()).toEqual([
      { id: "five-hour", label: "5h", usedPercent: 12, windowSeconds: 18_000 },
      { id: "seven-day", label: "Weekly", usedPercent: 30, windowSeconds: 604_800 },
      { id: "weekly-claude-opus", label: "Opus only", usedPercent: 45, windowSeconds: 604_800 },
    ]);
  });

  it("does not infer rejected credentials from an unrelated 403 type containing unauthorized prose", async () => {
    root = await mkdtemp(join(tmpdir(), "gateway-usage-unrelated-403-"));
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false,
      allowModelNetwork: false, credentials: new OpenCodeGoKey() });
    const providerUsage = new ProviderUsageOwner({ fetch: async () => new Response(
      JSON.stringify({ error: { type: "RegionError", message: "Unauthorized region" } }),
      { status: 403, headers: { "content-type": "application/json" } }
    ) });
    service = new GatewayService({ display: {} as never,
      config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome: root },
      modelRuntime: runtime, broadcast: () => {}, providerUsage,
      globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation() },
      sessions: { recentModelUsage: () => [] },
      receipts: { execute: async (_identity: string, _method: string, _commandId: string, operation: () => Promise<unknown>) => operation(), status: async () => undefined },
    } as unknown as GatewayServiceDependencies);
    expect(await service.invoke(client, "provider.usage", { providerId: "opencode-go" })).toMatchObject({
      providers: [{ status: "unavailable", message: "OpenCode Go refused the usage request" }],
    });
  });
});

async function writePiAnthropicLogin(agentDir: string, login: { access: string; refresh: string; expires: number }) {
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", ...login } }, null, 2), { mode: 0o600 });
}
function piAnthropicLogin(agentDir: string): Promise<{ type: string; access: string; refresh: string; expires: number }> {
  return readFile(join(agentDir, "auth.json"), "utf8").then((text) => JSON.parse(text).anthropic);
}

describe("Anthropic usage under Pi's built-in OAuth", () => {
  let root = "";
  let service: GatewayService | undefined;
  afterEach(async () => {
    service?.dispose();
    service = undefined;
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("reads the usage bearer from Pi's auth.json, lets Pi refresh it once, and never reads retired CortexKit files", async () => {
    root = await mkdtemp(join(tmpdir(), "gateway-anthropic-oauth-usage-"));
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writePiAnthropicLogin(agentDir, { access: "sk-ant-oat01-first", refresh: "sk-ant-ort01-first", expires: Date.now() + 3_600_000 });
    await writeFile(join(agentDir, "anthropic-auth.json"), JSON.stringify({ version: 1, mainAccountId: "main", main: { type: "opencode", provider: "anthropic" }, accounts: [] }));
    await writeFile(join(agentDir, "anthropic-auth-pool.json"), JSON.stringify({ version: 1, mainAccountId: "main", accounts: [{ id: "main", type: "oauth", addedAt: 1 }], claustrum: { mode: "local" } }));
    await writeFile(join(agentDir, "anthropic-auth-pool-state.json"), JSON.stringify({ version: 1,
      accounts: { main: { access: "sk-ant-oat01-retired-pool", refresh: "sk-ant-ort01-retired-pool", expires: Date.now() + 3_600_000 } } }));
    const tokenRequests: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://platform.claude.com/v1/oauth/token") {
        tokenRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(JSON.stringify({ access_token: "sk-ant-oat01-second", refresh_token: "sk-ant-ort01-second", expires_in: 28_800 }),
          { headers: { "content-type": "application/json" } });
      }
      return new Response("offline", { status: 503 });
    });
    const runtime = await createProviderModelRuntime(agentDir);
    let clock = Date.parse("2026-11-09T12:00:00Z");
    const requests: Array<{ url: string; authorization: string | null; beta: string | null }> = [];
    const body = { five_hour: null, seven_day: { utilization: 10, resets_at: "2026-11-16T05:00:00Z" }, limits: [], extra_usage: { is_enabled: false } };
    const providerUsage = new ProviderUsageOwner({ now: () => clock, fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(input), authorization: headers.get("authorization"), beta: headers.get("anthropic-beta") });
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    } });
    service = new GatewayService({ display: {} as never,
      config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome: root },
      modelRuntime: runtime,
      broadcast: () => {},
      providerUsage,
      globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation() },
      sessions: { recentModelUsage: () => [] },
      receipts: { execute: async (_identity: string, _method: string, _commandId: string, operation: () => Promise<unknown>) => operation(), status: async () => undefined },
    } as unknown as GatewayServiceDependencies);

    const list = await service.invoke(client, "provider.list", {}) as { providers: Array<{ id: string; name: string; usageSupported: boolean }> };
    expect(list.providers.find((provider) => provider.id === "anthropic")).toMatchObject({ name: "Anthropic", usageSupported: true });
    const usage = async () => {
      clock += 61_000;
      return (await service!.invoke(client, "provider.usage", { providerId: "anthropic" }) as { providers: Array<Record<string, unknown>> }).providers[0];
    };
    expect(await usage()).toMatchObject({
      providerId: "anthropic", status: "available", source: "anthropic.oauth-usage", scope: "account",
      windows: [{ id: "seven-day", label: "Weekly", usedPercent: 10, windowSeconds: 604_800 }],
    });
    expect(requests).toEqual([{ url: "https://api.anthropic.com/api/oauth/usage", authorization: "Bearer sk-ant-oat01-first", beta: "oauth-2025-04-20" }]);
    expect(tokenRequests).toEqual([]);

    await writePiAnthropicLogin(agentDir, { access: "sk-ant-oat01-first", refresh: "sk-ant-ort01-first", expires: Date.now() + 60_000 });
    requests.length = 0;
    const [snapshot, chat] = await Promise.all([usage(), runtime.getAuth("anthropic")]);
    expect(tokenRequests).toEqual([expect.objectContaining({ grant_type: "refresh_token", refresh_token: "sk-ant-ort01-first" })]);
    expect(chat?.auth.apiKey).toBe("sk-ant-oat01-second");
    expect(snapshot).toMatchObject({ providerId: "anthropic", status: "available" });
    expect(requests.map((request) => request.authorization)).toEqual(["Bearer sk-ant-oat01-second"]);
    expect(await piAnthropicLogin(agentDir)).toMatchObject({ type: "oauth", access: "sk-ant-oat01-second", refresh: "sk-ant-ort01-second" });
  });
});

describe("model queue limits from a real provider response", () => {
  it("benches a model for exactly the Retry-After of a 429 whose body names no end, then reuses it", async () => {
    const root = await mkdtemp(join(tmpdir(), "gateway-retry-after-"));
    const server = createServer((_request, response) => {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "5" });
      response.end(JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests" } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      await mkdir(join(root, "agent"), { recursive: true });
      await writeFile(join(root, "agent", "models.json"), JSON.stringify({ providers: { "local-openai": {
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api: "openai-completions", apiKey: "local-test-key",
        models: [{ id: "plain", name: "Plain", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 1_000 }] } } }));
      const runtime = await createProviderModelRuntime(join(root, "agent"));
      let clock = Date.parse("2026-11-30T12:00:00Z");
      const queue = new ModelQueueOwner({ tronHome: root, runtime, usage: { read: async () => ({ providers: [] }) } as never,
        queue: async () => ["local-openai/plain"], now: () => clock });
      await expect(queue.complete("background", () => ({ context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] } }),
        { caller: { taskId: "retry-after" }, kind: "background" })).rejects.toMatchObject({ limited: true });
      const usable = async () => (await queue.availability("background")).models[0]!.available;
      const limited = clock;
      clock = limited + 4_999;
      expect(await usable()).toBe(false);
      clock = limited + 5_000;
      expect(await usable()).toBe(true);
      queue.source().record("background", "local-openai/plain", '429 Too Many Requests; retry-after: 0');
      expect(await usable()).toBe(true);
      queue.source().record("background", "local-openai/plain", `429 {"error":{"type":"usage_limit_reached","resets_at":${(clock - 1_000) / 1_000}}}`);
      expect(await usable()).toBe(true);

      const resetsAt = clock + 2 * 3_600_000;
      queue.source().record("background", "local-openai/plain", `429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_at":${resetsAt / 1_000}}}`);
      queue.source().record("background", "local-openai/plain", "429 Too Many Requests; retry-after: 5");
      clock = resetsAt - 1;
      expect(await usable()).toBe(false);
      clock = resetsAt;
      expect(await usable()).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("metered provider spend", () => {
  it("skips a pay-per-use provider until a daily limit is approved, brakes at the limit until local midnight, and keeps the baseline across a restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "gateway-metered-spend-"));
    try {
      let balance: number | undefined = 50;
      let clock = new Date(2026, 11, 1, 10, 0, 0).getTime();
      const usage = new ProviderUsageOwner({ now: () => clock, fetch: async (url) => String(url).includes("openrouter")
        ? new Response(JSON.stringify({ data: { limit: 10, limit_remaining: 10 } }), { status: 200, headers: { "content-type": "application/json" } })
        : balance === undefined ? new Response("unavailable", { status: 503 })
        : new Response(JSON.stringify({ code: 0, status: true, data: { available_balance: balance, cash_balance: balance } }), { status: 200, headers: { "content-type": "application/json" } }) });
      const key: Credential = { type: "api_key", key: "metered-test-key" };
      const metered = ["moonshotai", "openrouter"];
      const runtime = await ModelRuntime.create({
        modelsPath: join(root, "agent", "models.json"), modelsStorePath: join(root, "agent", "models-store.json"),
        refreshOnCreate: false, allowModelNetwork: false,
        credentials: { read: async (id: string) => metered.includes(id) ? key : undefined, list: async () => metered.map(providerId => ({ providerId, type: "api_key" as const })),
          modify: async (id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>) => metered.includes(id) ? fn(key) : undefined, delete: async () => {} },
      });
      const model = `moonshotai/${runtime.getModels("moonshotai")[0]!.id}`;
      const keyOnly = `openrouter/${runtime.getModels("openrouter")[0]!.id}`;
      let limits: Record<string, number> = {};
      const owner = () => new ModelQueueOwner({ tronHome: root, runtime, usage, queue: async () => [model], now: () => clock, dailySpendCents: async () => limits });
      let queue = owner();
      const read = async (next: number | undefined) => {
        balance = next;
        clock += 61_000;
        const [entry] = (await queue.availability("worker")).models;
        return entry!.available ? null : entry!.reason;
      };

      expect(await read(50)).toBe("metered: no daily limit approved");
      limits = { moonshotai: 0 };
      expect(await read(50)).toBe("metered: $0.00 of $0.00 today");
      limits = { moonshotai: 200 };
      expect(await read(49)).toBeNull();
      expect(await read(48)).toBe("metered: $2.00 of $2.00 today");
      queue = owner();
      expect(await read(48)).toBe("metered: $2.00 of $2.00 today");
      expect(await read(undefined)).toBe("metered: balance unavailable");
      clock = new Date(2026, 11, 2, 0, 0, 1).getTime();
      expect(await read(47)).toBeNull();
      expect(await read(46)).toBe("metered: $2.00 of $2.00 today");
      limits = { moonshotai: 200, openrouter: 200 };
      const [, openrouter] = (await new ModelQueueOwner({ tronHome: root, runtime, usage, queue: async () => [model, keyOnly], now: () => clock,
        dailySpendCents: async () => limits }).availability("worker")).models;
      expect(openrouter).toMatchObject({ model: keyOnly, available: false, reason: "metered: balance unavailable" });
      limits = { moonshotai: 700 };
      clock = new Date(2026, 11, 3, 9, 0, 0).getTime();
      expect(await read(40)).toBeNull();
      balance = 38;
      clock += 10_000;
      const [cached] = (await queue.availability("worker")).models;
      expect(cached).toMatchObject({ available: false, reason: "metered: $8.00 of $7.00 today" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Antigravity usage from its provider extension", () => {
  it("discovers the catalog at OAuth sign-in, reads the extension's quota reply, keeps only Gemini quota groups and never offers the route to a queue", async () => {
    const root = await mkdtemp(join(tmpdir(), "gateway-antigravity-usage-"));
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(root, "antigravity.ts"), `export default (pi) => {
      const discovered = { id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: true, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 65536 };
      let models = [];
      pi.registerProvider({ id: "antigravity-acp", name: "Google Antigravity",
        auth: { oauth: { name: "Google Antigravity", login: async () => ({ type: "oauth", refresh: "managed", access: "managed", expires: Number.MAX_SAFE_INTEGER }),
          refresh: async (credential) => credential, toAuth: async () => ({ apiKey: "managed" }) } },
        getModels: () => models,
        refreshModels: async (context) => {
          if (context.allowNetwork) await context.publish({ persist: { models: [discovered], checkedAt: 0 }, update: () => { models = [discovered]; } });
        },
        stream: () => { throw new Error("not streamed"); }, streamSimple: () => { throw new Error("not streamed"); } });
      pi.events.on("antigravity-acp:quota:request", (data) => globalThis.antigravityQuotaRequest(data));
    };\n`);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [join(root, "antigravity.ts")] }));
    const events = createEventBus();
    let requests = 0;
    let answering = true;
    (globalThis as { antigravityQuotaRequest?: (data: unknown) => void }).antigravityQuotaRequest = (data) => {
      requests += 1;
      if (!answering) return;
      (data as { reply: (result: unknown) => void }).reply({ ok: true, quota: { at: 0, groups: [
        { displayName: "Gemini Models", buckets: [
          { window: "weekly", remainingFraction: 0.99, resetTime: "2026-12-02T00:27:00.000Z" },
          { window: "5h", remainingFraction: 0.98, resetTime: "2026-11-25T05:27:00.000Z" },
        ] },
        { displayName: "Claude and GPT models", buckets: [{ window: "weekly", remainingFraction: 0 }] },
      ] } });
    };
    const authEvents: string[] = [];
    let clock = Date.parse("2026-11-25T00:30:00Z");
    const providerUsage = new ProviderUsageOwner({ now: () => clock, timeoutMs: 200, events });
    const auth = new AuthBroker(runtime, (_client, topic) => authEvents.push(topic), (topic) => { if (topic === "providers.changed") providerUsage.accountsChanged(); });
    await GlobalProviderResources.create({ cwd: root, agentDir, modelRuntime: runtime, auth, eventBus: events, log: () => {}, broadcast: () => {} });
    const queue = new ModelQueueOwner({ tronHome: root, runtime, usage: providerUsage, queue: async () => ["antigravity-acp/gemini-4-neon"], now: () => clock });
    const service = new GatewayService({ display: {} as never,
      config: { machineId: "machine", machineGroupID: "group", machineName: "Mac", tronHome: root },
      modelRuntime: runtime, broadcast: () => {}, providerUsage,
      globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation() },
      sessions: { recentModelUsage: () => [] },
      receipts: { execute: async (_identity: string, _method: string, _commandId: string, operation: () => Promise<unknown>) => operation(), status: async () => undefined },
    } as unknown as GatewayServiceDependencies);
    const antigravity = async () => (await service.invoke(client, "provider.list", {}) as { providers: Array<{ id: string; usageSupported: boolean; modelCount: number }> })
      .providers.find((provider) => provider.id === "antigravity-acp");
    try {
      expect(await antigravity()).toMatchObject({ usageSupported: false, modelCount: 0 });
      auth.start("phone", "antigravity-acp", "oauth");
      await waitFor(() => authEvents.includes("auth.completed"), "the Antigravity sign-in completion");
      expect(await antigravity()).toMatchObject({ usageSupported: true, modelCount: 1 });
      expect(await service.invoke(client, "provider.usage", {})).toMatchObject({ providers: [{ status: "unavailable", updatedAt: null, message: "Provider usage is refreshing" }] });
      expect(await service.invoke(client, "provider.usage", {})).toMatchObject({ providers: [{
        providerId: "antigravity-acp", status: "available", source: "antigravity-acp.usage", scope: "account", stale: false,
        windows: [
          { id: "gemini-models-5h", label: "5h", usedPercent: 2, resetsAt: "2026-11-25T05:27:00.000Z", windowSeconds: 18_000 },
          { id: "gemini-models-weekly", label: "Weekly", usedPercent: 1, resetsAt: "2026-12-02T00:27:00.000Z", windowSeconds: 604_800 },
        ],
      }] });
      expect((await queue.availability("subagent")).models).toEqual([{ model: "antigravity-acp/gemini-4-neon", available: false, reason: "runs its own tools outside Tron's guards" }]);

      answering = false;
      const knownAt = new Date(clock).toISOString();
      clock += 61_000;
      const before = requests;
      const lastKnown = { providers: [{ status: "available", stale: false, updatedAt: knownAt }] };
      expect(await service.invoke(client, "provider.usage", { providerId: "antigravity-acp" })).toMatchObject(lastKnown);
      expect(await service.invoke(client, "provider.usage", {})).toMatchObject(lastKnown);
      expect(await providerUsage.read(runtime, "antigravity-acp")).toMatchObject({ providers: [{ status: "unavailable", stale: true }] });
      expect(requests).toBe(before + 1);

      clock += 30 * 60_000;
      expect(await service.invoke(client, "provider.usage", { providerId: "antigravity-acp" })).toMatchObject({
        providers: [{ status: "available", stale: true, updatedAt: knownAt }],
      });
      expect(requests).toBe(before + 2);
      await waitFor(async () => (await providerUsage.read(runtime, "antigravity-acp")).providers[0]?.status === "unavailable", "the background refresh failure");
      expect(requests).toBe(before + 2);

      answering = true;
      clock += 61_000;
      expect(await service.invoke(client, "provider.usage", { providerId: "antigravity-acp" })).toMatchObject({ providers: [{ status: "available", stale: true, updatedAt: knownAt }] });
      await waitFor(async () => (await service.invoke(client, "provider.usage", { providerId: "antigravity-acp" }) as { providers: Array<{ stale: boolean }> }).providers[0]?.stale === false, "the background refresh");
      answering = false;
      auth.start("phone", "antigravity-acp", "oauth");
      await waitFor(() => authEvents.filter((topic) => topic === "auth.completed").length === 2, "the second Antigravity sign-in");
      expect(await service.invoke(client, "provider.usage", { providerId: "antigravity-acp" })).toMatchObject({ providers: [{ status: "unavailable", updatedAt: null, windows: [], message: "Provider usage is refreshing" }] });
    } finally {
      service.dispose();
      delete (globalThis as { antigravityQuotaRequest?: unknown }).antigravityQuotaRequest;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("recent-model-usage", () => {
  async function awaitCatalogCut(registry: RuntimeRegistry): Promise<void> {
    await (registry as unknown as { sessionCatalog: { whenPublished(): Promise<void> } })
      .sessionCatalog.whenPublished();
  }

  describe("recent model usage", { concurrent: false }, () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const registries: RuntimeRegistry[] = [];

    afterEach(async () => {
      await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    });

    async function fixture(label: string, seed?: RecentModelUsage[]) {
      const root = await mkdtemp(join(tmpdir(), `tron-recent-models-${label}-`));
      const agentDir = join(root, "agent");
      const tronHome = join(root, "tron");
      const cwd = join(root, "workspace");
      const sessionDirectory = join(agentDir, "sessions", "workspace");
      await Promise.all([mkdir(sessionDirectory, { recursive: true }), mkdir(tronHome, { recursive: true }), mkdir(cwd, { recursive: true })]);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const manager = SessionManager.create(cwd, sessionDirectory);
      manager.appendMessage(fauxAssistantMessage("recent usage fixture"));
      const parentFile = manager.getSessionFile()!;
      const forksDirectory = join(dirname(parentFile), basename(parentFile, ".jsonl"), "forks", "fork-run");
      await mkdir(forksDirectory, { recursive: true });
      const child = SessionManager.forkFrom(parentFile, cwd, forksDirectory);
      child.appendMessage(fauxAssistantMessage("delegated child"));
      if (seed) {
        await mkdir(join(tronHome, "state"), { recursive: true });
        await writeFile(join(tronHome, "state", "model-recents.json"), `${JSON.stringify({ version: 1, models: seed }, null, 2)}\n`, "utf8");
      }
      const faux = fauxProvider({ provider: `tron-recent-${label}`, models: [{ id: "recent-a" }, { id: "recent-b" }], tokensPerSecond: 10_000 });
      faux.setResponses([fauxAssistantMessage("done")]);
      const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      const changes: string[] = [];
      const recentChangeListeners = new Set<() => void>();
      const registry = await createTestRegistry({
        agentDir,
        tronHome,
        idleRuntimeMs: 60_000,
        modelRuntimeFactory: async () => runtime,
        trust: new TrustService(agentDir),
        broadcast: () => {},
        sessionSummaryChanged: () => {},
        sessionListChanged: () => {},
        recentModelsChanged: () => {
          changes.push("models.recentChanged");
          for (const listener of recentChangeListeners) listener();
          recentChangeListeners.clear();
        },
      });
      registries.push(registry);
      await registry.initialize();
      await awaitCatalogCut(registry);
      return {
        root, registry, faux, parentId: manager.getSessionId(), childId: child.getSessionId(), changes,
        nextRecentChange: () => new Promise<void>((resolve) => recentChangeListeners.add(resolve)),
      };
    }

    async function run(slot: Awaited<ReturnType<RuntimeRegistry["acquire"]>>, model: { provider: string; id: string }, prompt: string): Promise<void> {
      await slot.setModel(model.provider, model.id);
      await slot.prompt(prompt);
      await waitFor(() => !slot.isBusy, "the slot to go idle");
    }

    it("orders, dedupes, and bounds recency from admitted user runs, and excludes subagents", async () => {
      const seed: RecentModelUsage[] = Array.from({ length: MAXIMUM_RECENT_MODELS }, (_, index) => ({
        provider: "seeded",
        id: `model-${String(index).padStart(2, "0")}`,
        lastUsedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      }));
      const fixture_ = await fixture("ordering", seed);
      const modelA = fixture_.faux.getModel("recent-a")!;
      const modelB = fixture_.faux.getModel("recent-b")!;
      try {
        const slot = await fixture_.registry.acquire(fixture_.parentId);
        const firstRecorded = fixture_.nextRecentChange();
        await run(slot, modelA, "first");
        await firstRecorded;
        expect(recentModelsOf(fixture_.registry).entries()[0]).toMatchObject({ id: "recent-a" });
        expect(recentModelsOf(fixture_.registry).entries()).toHaveLength(MAXIMUM_RECENT_MODELS);
        expect(recentModelsOf(fixture_.registry).entries().map((model) => model.id).slice(0, 3)).toEqual(["recent-a", "model-00", "model-01"]);
        expect(recentModelsOf(fixture_.registry).entries().some((model) => model.id === "model-11")).toBe(false);

        const secondRecorded = fixture_.nextRecentChange();
        await run(slot, modelB, "second");
        await secondRecorded;
        expect(recentModelsOf(fixture_.registry).entries().map((model) => model.id).slice(0, 3)).toEqual(["recent-b", "recent-a", "model-00"]);

        const thirdRecorded = fixture_.nextRecentChange();
        await run(slot, modelA, "third");
        await thirdRecorded;
        const usage = recentModelsOf(fixture_.registry).entries();
        expect(usage.map((model) => model.id).slice(0, 3)).toEqual(["recent-a", "recent-b", "model-00"]);
        expect(new Set(usage.map((model) => `${model.provider}/${model.id}`)).size).toBe(usage.length);
        expect(usage.every((model) => Number.isFinite(Date.parse(model.lastUsedAt)))).toBe(true);
        expect(fixture_.changes.length).toBeGreaterThan(0);

        await expect(fixture_.registry.acquire(fixture_.childId)).rejects.toMatchObject({
          code: "conflict",
          message: expect.stringContaining("Subagent sessions are informational"),
        });
        expect(recentModelsOf(fixture_.registry).entries().map((model) => model.id).slice(0, 3)).toEqual(["recent-a", "recent-b", "model-00"]);
      } finally {
        await rm(fixture_.root, { recursive: true, force: true });
      }
    });

    it("settles the recorded preference before disposal releases the state directory", async () => {
      const fixture_ = await fixture("disposal");
      const model = fixture_.faux.getModel("recent-a")!;
      try {
        const slot = await fixture_.registry.acquire(fixture_.parentId);
        await run(slot, model, "record before disposal");
        const path = join(fixture_.root, "tron", "state", "model-recents.json");
        await fixture_.registry.dispose();
        const document = JSON.parse(await readFile(path, "utf8")) as { models: Array<{ id: string }> };
        expect(document.models.map((entry) => entry.id)).toContain("recent-a");
        const store = recentModelsOf(fixture_.registry);
        expect(await store.record("session-archive-fixture", "faux-1")).toBe(false);
        expect(JSON.parse(await readFile(path, "utf8"))).toEqual(document);
      } finally {
        await rm(fixture_.root, { recursive: true, force: true });
      }
    });

    it("replaces a malformed preference document instead of failing startup", async () => {
      const root = await mkdtemp(join(tmpdir(), "tron-recent-models-malformed-"));
      const agentDir = join(root, "agent");
      const tronHome = join(root, "tron");
      await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(join(tronHome, "state"), { recursive: true })]);
      await writeFile(join(tronHome, "state", "model-recents.json"), "{ not json", "utf8");
      const registry = await createTestRegistry({
        agentDir,
        tronHome,
        idleRuntimeMs: 60_000,
        trust: new TrustService(agentDir),
        broadcast: () => {},
        sessionSummaryChanged: () => {},
        sessionListChanged: () => {},
      });
      registries.push(registry);
      try {
        await registry.initialize();
        await awaitCatalogCut(registry);
        expect(recentModelsOf(registry).entries()).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
