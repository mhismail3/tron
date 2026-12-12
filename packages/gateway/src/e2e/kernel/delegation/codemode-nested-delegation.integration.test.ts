import { createTestRegistry } from "../../../../test-support/gateway-registry.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrustService } from "../../../kernel/resources/trust-service.js";
import { RuntimeRegistry } from "../../../kernel/session/runtime-registry.js";
import { waitFor } from "../../../../test-support/wait-for.js";

const registries: RuntimeRegistry[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.dispose().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.unstubAllGlobals();
});

describe("codemode nested Jev tools", () => {
  it("enforces Jev ceilings before concurrent HTTP dispatch", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-codemode-nested-delegation-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    const extensionDir = join(cwd, ".pi", "extensions");
    await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(extensionDir, { recursive: true })]);
    const sdkUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
    let activeJevRequests = 0;
    let maximumConcurrentJevRequests = 0;
    await Promise.all([
      writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] })),
      writeFile(join(extensionDir, "codemode.ts"), `import { createCodemodeExtension } from ${JSON.stringify(sdkUrl)}; export default createCodemodeExtension({ mode: "on" });\n`),
    ]);
    const jevRequests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      jevRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      activeJevRequests += 1;
      maximumConcurrentJevRequests = Math.max(maximumConcurrentJevRequests, activeJevRequests);
      try { await new Promise((resolve) => setTimeout(resolve, 25)); return new Response(JSON.stringify({ model: "jev-latest", answers: { decision: { type: "choice", choice: "yes", probabilities: { yes: 1, no: 0 }, confidence: 1 } }, usage: { input_tokens: 3, output_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } }); }
      finally { activeJevRequests -= 1; }
    });
    const faux = fauxProvider({ provider: "tron-codemode-nested-delegation", tokensPerSecond: 10_000 });
    const request = (maxChargeCents: number, id: string) => ({
      state: { id }, maxChargeCents,
      questions: { decision: { type: "choice", instructions: "Evaluate", criteria: { yes: null, no: null } } },
    });
    const script = `const jev = await Promise.allSettled([
` +
      `  tools.jev(${JSON.stringify(request(0.2, "over-limit-a"))}),
` +
      `  tools.jev(${JSON.stringify(request(0.2, "over-limit-b"))}),
` +
      `  tools.jev(${JSON.stringify(request(0.3, "admitted-a"))}),
` +
      `  tools.jev(${JSON.stringify(request(0.3, "admitted-b"))}),
` +
      `]); return JSON.stringify({ jev: jev.map(item => item.status) });`;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: script }, { id: "delegation-parent" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const modelRuntimeFactory = async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      await runtime.setRuntimeApiKey("typesafe", "synthetic-typesafe-key");
      return runtime;
    };
    const trust = new TrustService(agentDir);
    await trust.set(cwd, true);
    const registry = await createTestRegistry({
      agentDir, tronHome: join(root, "tron"), idleRuntimeMs: 60_000, modelRuntimeFactory, trust,
      broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {},
    });
    registries.push(registry);
    await registry.initialize();
    const slot = await registry.create(cwd);
    const model = faux.getModel();
    await slot.setModel(model.provider, model.id);
    await slot.prompt("Run nested Jev calls");
    await waitFor(() => !slot.isBusy, "the slot to go idle");
    expect(jevRequests).toHaveLength(2);
    expect(maximumConcurrentJevRequests).toBe(2);
    expect(jevRequests.map((item) => (item.state as { id: string }).id).sort()).toEqual(["admitted-a", "admitted-b"]);
    expect(jevRequests.every((item) => item.model === "jev-latest")).toBe(true);
    expect(slot.snapshot().extensionPresentation.pendingInteractions).toEqual([]);
    expect(slot.snapshot().toolExecutions).toEqual([]);
    expect(slot.snapshot().transcript.filter((entry) => entry.kind === "message" && entry.role === "toolResult")).toHaveLength(1);
  });
});
