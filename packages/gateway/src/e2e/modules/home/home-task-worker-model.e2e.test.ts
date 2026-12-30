import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setModelQueue } from "../../../../test-support/settings-dependencies.js";
import { fauxAssistantMessage, getSystemMessageText, fauxProvider, fauxToolCall, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { DelegationOperations } from "../../../kernel/delegation/delegation-operations.js";
import { SESSION_SETTINGS_ENTRY, readSessionFixedSettings } from "../../../sessions/session-settings.js";
import { disposeFixtures, fixture, reportCall, TASK_REASONING_MODEL_ID, TASK_VIRTUAL_MODEL_ID, releaseHome } from "../../../../test-support/home-task-fixture.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { childTasksOf, homeOwnerOf, queueOwnerOf } from "../../../../test-support/gateway-registry.js";
import { droppingAnyTurnFrame, withoutTurnFrame } from "../../../../test-support/turn-frame.js";

import { ProfileStore } from "../../../modules/home/profile-store.js";
import { workspaceModule } from "../../../workspace/workspace-module.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

const briefEvidence: unknown[] = [];
afterAll(async () => {
  await mkdir("test-results", { recursive: true });
  await writeFile("test-results/home-worker-brief-model.json", JSON.stringify(briefEvidence, null, 2) + "\n");
});

type ObservedRequest = { model: string; reasoning: string | undefined };

const queueOwners = (f: Awaited<ReturnType<typeof fixture>>) =>
  ({ registry: f.registry, agentDir: f.agentDir, tronHome: f.tronHome, trust: f.trust, modelRuntime: f.gateway });

function installSettings(f: Awaited<ReturnType<typeof fixture>>) {
  return f.settings.settingsModel.owner;
}

function textOf(message: { content: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map(part => (part as { text?: unknown }).text ?? "").join("") : "";
}

const isWorkerTurn = (context: TranscriptContext) =>
  context.messages.some(message => message.role === "system" && getSystemMessageText(message).includes("This is a finite Home task"));

function scriptedHome(delegate: Record<string, unknown>, observed: ObservedRequest[], refusals: string[]) {
  return (context: TranscriptContext, options: SimpleStreamOptions | undefined, _state: unknown, model: Model<string>): AssistantMessage => {
    if (isWorkerTurn(context)) {
      observed.push({ model: model.id, reasoning: options?.reasoning });
      return fauxAssistantMessage([reportCall("model-thinking")], { stopReason: "toolUse" });
    }
    const messages = droppingAnyTurnFrame(context.messages);
    const current = messages.slice(messages.findLastIndex(message => message.role === "user"));
    const result = current.find(message => message.role === "toolResult" && message.toolName === "delegate");
    if (result?.role === "toolResult" && result.isError) {
      refusals.push(textOf(result));
      return fauxAssistantMessage("Refused.");
    }
    return result ? fauxAssistantMessage("Delegated.")
      : fauxAssistantMessage([fauxToolCall("delegate", { parent: "standalone", ...delegate }, { id: "call-delegate" })], { stopReason: "toolUse" });
  };
}

async function delegateThroughHome(f: Awaited<ReturnType<typeof fixture>>, delegate: Record<string, unknown>) {
  const observed: ObservedRequest[] = [];
  const refusals: string[] = [];
  const homeContexts: string[] = [];
  const workerContexts: string[] = [];
  const workerFrames: string[] = [];
  f.faux.setResponses(Array.from({ length: 4 }, () => {
    const respond = scriptedHome(delegate, observed, refusals);
    return (context, options, state, model) => {
      if (isWorkerTurn(context)) {
        workerContexts.push(withoutTurnFrame(context.messages).filter(message => message.role === "user").map(textOf).join("\n"));
        workerFrames.push(textOf(context.messages.at(-1)!));
      } else homeContexts.push(JSON.stringify(context));
      return respond(context, options, state, model);
    };
  }));
  await releaseHome(f.registry);
  const home = await f.registry.acquire(f.home.sessionId);
  await home.prompt("Delegate the finite work");
  await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn");
  return { observed, refusals, homeContexts, workerContexts, workerFrames };
}

const taskIsTerminal = (f: Awaited<ReturnType<typeof fixture>>, taskId: string) =>
  waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(taskId)).lifecycle === "terminal", `task ${taskId} terminal`);

async function refusalOf(attempt: Promise<unknown>): Promise<Error> {
  const refusal = await attempt.then(() => undefined, (error: Error) => error);
  expect(refusal).toBeInstanceOf(Error);
  return refusal as Error;
}
function validModelList(refusal: Error): string[] {
  const listed = refusal.message.split("Valid models: ")[1]?.replace(/\.$/, "").split(", ") ?? [];
  return listed.sort();
}

describe("Home delegation chooses the worker's model and thinking level", () => {
  it("keeps ordinary subagent and Knowledge queues independent of Home profile", async () => {
    const f = await fixture();
    const owners = f.settings;
    const mac = `${f.model.provider}/${f.model.id}`;
    const home = `${f.model.provider}/${TASK_REASONING_MODEL_ID}`;
    for (const role of ["subagent", "background"] as const) {
      await owners.settingsChanges.change({ kind: "global" }, [{ key: `model.queue[role=${role}]`, layer: "global", op: "set", value: [mac] }],
        { actor: { kind: "ui", id: "fixture" }, commandId: `mac-${role}` });
      await setModelQueue(queueOwners(f), role, [home]);
      expect(await queueOwnerOf(f.registry)!.queue(role), `ordinary ${role} queue must not inherit Home`).toEqual([mac]);
      const homeResolution = await owners.settingsModel.resolve({ kind: "home" }, undefined, [`model.queue[role=${role}]`]);
      expect(homeResolution.keys[0]?.value).toEqual([home]);
    }
    briefEvidence.push({ scenario: "ordinary-queue-home-isolation", mac, home });
  });
  it("routes from typed queues even when an active learned delegation note names a different default", async () => {
    let knowledge: ProfileStore | undefined;
    const f = await fixture(false, undefined, undefined, { knowledge: () => knowledge });
    installSettings(f);
    await releaseHome(f.registry);
    const initialHome = await f.registry.acquire(f.home.sessionId);
    f.faux.setResponses([fauxAssistantMessage("Ready.")]);
    await initialHome.prompt("Hello");
    await waitFor(() => initialHome.snapshot().configurationBlocker === null, "Home persisted before cold open");
    f.registry = await f.restart();
    knowledge = new ProfileStore(f.registry.moduleHost.contract(workspaceModule));
    const mirrored = `Default workers must use ${f.model.provider}/${f.model.id} with off thinking.`;
    await knowledge.createNote({
      commandId: "conflicting-delegation-note", record: { kind: "note", scope: "personal",
        provenance: { actor: "agent", evidence: [] }, relations: [], content: {
          title: mirrored, role: "workflow", confirmed: false, tags: ["home-profile", "kind-delegation-default"],
          profile: { version: 2, path: ["inferred", "review"] },
        } },
    });
    await setModelQueue(queueOwners(f), "worker", [`${f.model.provider}/${TASK_REASONING_MODEL_ID}`]);
    await f.settings.settingsChanges.change({ kind: "home" }, [{ key: "model.thinking[role=worker]", layer: "session", op: "set", value: "high" }],
      { actor: { kind: "ui", id: "fixture" } });
    const { observed, homeContexts, refusals } = await delegateThroughHome(f, { taskId: "typed-not-prose", intent: "Finite work", target: f.cwd });
    await taskIsTerminal(f, "typed-not-prose");
    expect(refusals).toEqual([]);
    expect((await homeOwnerOf(f.registry).profileList()).items).toContainEqual(expect.objectContaining({ text: mirrored, status: "active" }));
    expect(homeContexts.some(context => context.includes("## Learned profile"))).toBe(true);
    expect(homeContexts.some(context => context.includes(mirrored))).toBe(false);
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: "high" }]);
    briefEvidence.push({ scenario: "typed-queue-not-learned-prose", observed });
  });

  it("runs the worker's provider request on the delegated model and thinking level", async () => {
    const f = await fixture();
    await setModelQueue(queueOwners(f), "worker", [`${f.model.provider}/${f.model.id}`]);
    const { observed } = await delegateThroughHome(f, { taskId: "model-thinking", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, thinking: "high", reason: "Reasoning is needed for this task" });
    await taskIsTerminal(f, "model-thinking");
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: "high" }]);
    expect((await homeOwnerOf(f.registry).taskStatus("model-thinking")).workerModel)
      .toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
  });

  it.each([true, false])("keeps explicit eligible child choice authoritative and the queue conditional (explicit=%s)", async explicit => {
    const f = await fixture();
    const first = `${f.model.provider}/${f.model.id}`;
    const chosen = `${f.model.provider}/${TASK_REASONING_MODEL_ID}`;
    await setModelQueue(queueOwners(f), "subagent", [first, chosen]);
    const intent = explicit ? `Use ${chosen} for subagents; do not select the first queue model.` : "Use subagents for the finite lookup.";
    const { workerContexts, workerFrames, refusals } = await delegateThroughHome(f, { taskId: "brief-model", intent, target: f.cwd });
    expect(refusals).toEqual([]);
    await taskIsTerminal(f, "brief-model");
    const task = await homeOwnerOf(f.registry).taskStatus("brief-model");
    briefEvidence.push({ explicit, intent: task.intent.text, providerContext: workerContexts[0] });
    expect(workerContexts).toHaveLength(1);
    const prompt = workerContexts[0]!;
    expect(prompt).toContain(intent);
    expect(workerFrames[0]).toContain(`\nSubagent models: ${first} (available), ${chosen} (available).\n`);
  });

  it("gives the worker its choice and live subagent models in the turn frame", async () => {
    const f = await fixture();
    const first = `${f.model.provider}/${f.model.id}`;
    await setModelQueue(queueOwners(f), "subagent", [first]);
    const workers: TranscriptContext[] = [];
    const observed: ObservedRequest[] = [];
    const refusals: string[] = [];
    f.faux.setResponses(Array.from({ length: 4 }, () => {
      const respond = scriptedHome({ taskId: "frame-facts", intent: "Use subagents for the finite lookup.", target: f.cwd }, observed, refusals);
      return (context, options, state, model) => {
        if (isWorkerTurn(context)) workers.push(context);
        return respond(context, options, state, model);
      };
    }));
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the finite work");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn");
    expect(refusals).toEqual([]);
    await taskIsTerminal(f, "frame-facts");
    expect(workers).toHaveLength(1);
    const worker = workers[0]!;
    const brief = withoutTurnFrame(worker.messages).filter(message => message.role === "user").map(textOf).join("\n");
    const frame = textOf(worker.messages.at(-1)!);
    expect(brief).toContain("Use subagents for the finite lookup.");
    expect(brief).not.toMatch(/Worker choice|Worker at start|Subagent models/u);
    const pattern = first.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    expect(frame).toMatch(new RegExp(`^<turn-frame>[\\s\\S]*\\nWorker choice: ${pattern}\\. Thinking: [^\\n]+\\. Source: model same as Home; thinking same as Home\\.\\nSubagent models: ${pattern} \\(available\\)\\.\\n</turn-frame>$`, "u"));
    expect((await homeOwnerOf(f.registry).taskStatus("frame-facts")).intent.text).toBe("Use subagents for the finite lookup.");
  });

  it("resolves typed worker profile fields at delegation and freezes their source on the worker", async () => {
    const f = await fixture();
    const settings = installSettings(f);
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [`${f.model.provider}/${TASK_REASONING_MODEL_ID}`] }, thinking: { worker: "max" } }));
    const { observed, workerFrames } = await delegateThroughHome(f, { taskId: "profile-model", intent: "Finite work", target: f.cwd });
    await taskIsTerminal(f, "profile-model");
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: "high" }]);
    const task = await homeOwnerOf(f.registry).taskStatus("profile-model");
    expect(task.intent.text).toBe("Finite work");
    expect(workerFrames[0]).toContain("\nWorker choice: ");
    expect(workerFrames[0]).toContain("worker queue");
    expect(workerFrames[0]).toContain("max clamped to high");
    const home = await f.registry.acquire(f.home.sessionId);
    const admission = home.canonicalSessionEntries().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult"
      && entry.message.toolName === "delegate" ? [entry.message] : [])[0];
    expect(admission?.details).toMatchObject({ taskId: "profile-model", worker: {
      model: `${f.model.provider}/${TASK_REASONING_MODEL_ID}`, thinking: "high", modelSource: "worker queue", thinkingSource: "Home profile",
      note: "max clamped to high", queue: [{ model: `${f.model.provider}/${TASK_REASONING_MODEL_ID}`, available: true }] } });
    const entries = await f.registry.readTaskEvidence(task.sessionId!);
    const settingsEntry = entries.findLast(entry => entry.type === "custom" && entry.customType === SESSION_SETTINGS_ENTRY);
    expect(settingsEntry?.type === "custom" ? settingsEntry.data : undefined).toMatchObject({ fixed: {
      "model.ref[role=chat]": { from: "delegate", value: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID } },
      "model.thinking[role=chat]": { from: "delegate", value: "high" },
    } });
  });

  it("lets an explicit model override only its field while profile thinking remains", async () => {
    const f = await fixture();
    installSettings(f);
    await writeFile(join(f.tronHome, "state", "home", "profile.json"), JSON.stringify({ thinking: { worker: "low" } }));
    const { observed } = await delegateThroughHome(f, { taskId: "fieldwise", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, reason: "This task needs reasoning" });
    await taskIsTerminal(f, "fieldwise");
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: "low" }]);
  });

  it("starts an explicit model that lacks Home's thinking at the closest supported level, and the brief says so (Q23)", async () => {
    const f = await fixture();
    installSettings(f);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.setModel(f.model.provider, TASK_REASONING_MODEL_ID);
    await home.setThinking("high");
    const { observed, refusals, workerFrames } = await delegateThroughHome(f, { taskId: "explicit-clamp", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: f.model.id }, reason: "A lookup needs no reasoning" });
    expect(refusals).toEqual([]);
    await taskIsTerminal(f, "explicit-clamp");
    expect(observed).toEqual([{ model: f.model.id, reasoning: undefined }]);
    const task = await homeOwnerOf(f.registry).taskStatus("explicit-clamp");
    expect(task.intent.text).toBe("Finite work");
    expect(workerFrames[0]).toContain("\nWorker choice: ");
    expect(workerFrames[0]).toContain("high clamped to off");
    const evidence = await f.registry.readTaskEvidence(task.sessionId!);
    expect(readSessionFixedSettings(evidence)["model.thinking[role=chat]"]).toMatchObject({ from: "delegate", value: "off" });
    const settings = evidence.findLast(entry => entry.type === "custom" && entry.customType === SESSION_SETTINGS_ENTRY)!;
    const retired = structuredClone(settings) as typeof settings & { data: { fixed: Record<string, { from: string }> } };
    retired.data.fixed["model.thinking[role=chat]"]!.from = "mac";
    expect(() => readSessionFixedSettings([...evidence, retired])).toThrow("Canonical Chat provenance is invalid");
  });

  it.each(["explicit", "inherited", "metered", "unguarded"])("refuses a blocked %s model before creating a worker", async route => {
    const metered = route === "metered", unguarded = route === "unguarded";
    const f = await fixture(false, undefined, undefined, { providerUsage: { read: async (_, provider) => ({ providers: [{
      providerId: provider!, status: "available", source: "fixture", scope: "account", updatedAt: new Date().toISOString(), retryAt: null, stale: false, message: null,
      windows: metered || unguarded || !f.faux.state.callCount ? [] : [{ id: "weekly", label: "Weekly", usedPercent: 100, used: null, limit: null, remaining: null, unit: null, resetsAt: null, windowSeconds: null }],
      balances: metered ? [{ id: "balance", label: "Balance", amount: 50, currency: "USD" }] : [],
    }] }) } });
    const model = metered ? { provider: "moonshotai", id: "paid" } : unguarded ? { provider: "antigravity-acp", id: "gemini" } : { provider: f.model.provider, id: f.model.id };
    if (metered || unguarded) {
      f.gateway.registerNativeProvider(fauxProvider({ provider: model.provider, ...(unguarded ? { api: "antigravity-acp" } : {}), models: [{ id: model.id }] }).provider);
      await setModelQueue(queueOwners(f), "worker", unguarded ? [`${model.provider}/${model.id}`] : [`${f.model.provider}/${f.model.id}`]);
    }
    const create = vi.spyOn(f.registry, "create");
    const { refusals } = await delegateThroughHome(f, { taskId: "blocked", intent: "Finite work", target: f.cwd,
      ...(route === "inherited" || unguarded ? {} : { model, reason: "Use this route" }) });
    const reason = metered ? "metered: no daily limit approved" : unguarded ? "runs its own tools outside Tron's guards" : "Weekly usage 100%";
    expect(create).not.toHaveBeenCalled();
    expect(refusals).toEqual([expect.stringContaining(`${model.provider}/${model.id} — ${reason}`)]);
    expect((await homeOwnerOf(f.registry).taskList({})).items).toEqual([]);
  });

  it("admits an unguarded model only when the maintainer's turn names it for that delegation, and says read-only is not enforced", async () => {
    const neon = fauxProvider({ provider: "antigravity-acp", api: "antigravity-acp", models: [{ id: "gemini" }] });
    const f = await fixture(false, undefined, undefined, { providers: [neon.provider] });
    const model = { provider: "antigravity-acp", id: "gemini" };
    const ref = `${model.provider}/${model.id}`, refused = `${ref} — runs its own tools outside Tron's guards`;
    let neonRequests = 0;
    neon.setResponses(Array.from({ length: 4 }, () => () => { neonRequests += 1; return fauxAssistantMessage([reportCall("named")], { stopReason: "toolUse" }); }));
    const results: Record<string, string> = {};
    f.faux.setResponses(Array.from({ length: 8 }, () => (context: TranscriptContext) => {
      const messages = droppingAnyTurnFrame(context.messages);
      const current = messages.slice(messages.findLastIndex(message => message.role === "user"));
      const taskId = textOf(current[0]!).includes("Delegate the finite work") ? "named" : "woken";
      const result = current.find(message => message.role === "toolResult" && message.toolName === "delegate");
      if (result) { results[taskId] = textOf(result); return fauxAssistantMessage("Done."); }
      return fauxAssistantMessage([fauxToolCall("delegate", { parent: "standalone", taskId, intent: "Read-only audit", target: f.cwd, model, reason: "Named by the maintainer" }, { id: `call-${taskId}` })], { stopReason: "toolUse" });
    }));
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the finite work");
    await waitFor(() => results.named !== undefined, "the maintainer turn's delegation answered");
    expect(results.named).toContain(`Worker: ${ref} (explicit: Named by the maintainer; runs its own tools outside Tron's guards, so read-only and tool limits are not enforced)`);
    await waitFor(() => results.woken !== undefined, "the wake activation's delegation answered");
    await waitFor(() => home.snapshot().phase === "idle" && home.snapshot().configurationBlocker === null, "Home settled");
    expect((await homeOwnerOf(f.registry).taskStatus("named")).workerModel).toEqual(model);
    expect(neonRequests).toBe(1);
    expect(results.woken).toContain(refused);
    await expect(homeOwnerOf(f.registry).taskStatus("woken")).rejects.toThrow();
    const create = vi.spyOn(f.registry, "create");
    expect((await refusalOf(homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: "named" }))).message).toContain(refused);
    const parent = await f.registry.acquire(f.home.sessionId);
    expect((await refusalOf(childTasksOf(f.registry).start(parent.id, { taskId: "neon-child", intent: "Finite work", tools: "read-only", model, wake: true }))).message).toContain(refused);
    expect(neonRequests).toBe(1);
    expect(create).not.toHaveBeenCalled();
  });

  it("honours an explicitly configured unguarded Home model without admitting it as a fallback (#3011)", async () => {
    const neon = fauxProvider({ provider: "antigravity-acp", api: "antigravity-acp", models: [{ id: "gemini" }] });
    const f = await fixture(false, undefined, undefined, { providers: [neon.provider] });
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.setModel("antigravity-acp", "gemini");
    neon.setResponses([fauxAssistantMessage("Ready.")]);
    await home.prompt("Use the configured Home model");
    await waitFor(() => home.snapshot().configurationBlocker === null, "explicit Home choice");
    expect(neon.state.callCount).toBe(1);
    expect((await queueOwnerOf(f.registry)!.availability("worker", undefined, ["antigravity-acp/gemini"])).models[0]?.available).toBe(false);
  });

  it.each(["resume", "child"])("refuses a %s on a model whose usage is now full before any model request", async route => {
    let full = false;
    const f = await fixture(false, undefined, undefined, { providerUsage: { read: async (_, provider) => ({ providers: [{
      providerId: provider!, status: "available", source: "fixture", scope: "account", updatedAt: new Date().toISOString(), retryAt: null, stale: false, message: null,
      windows: [{ id: "weekly", label: "Weekly", usedPercent: full ? 100 : 10, used: null, limit: null, remaining: null, unit: null, resetsAt: null, windowSeconds: null }], balances: [],
    }] }) } });
    const model = { provider: f.model.provider, id: f.model.id };
    let requests = 0;
    f.faux.setResponses(Array.from({ length: 4 }, () => () => { requests += 1; return fauxAssistantMessage([reportCall("settled")], { stopReason: "toolUse" }); }));
    let attempt: () => Promise<unknown>;
    if (route === "resume") {
      const first = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "recorded", intent: "Finite work", target: f.cwd, model });
      await first.completion;
      attempt = () => homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "resume", parent: "standalone", taskId: "recorded" });
    } else {
      const parent = await f.registry.create(f.cwd);
      attempt = () => childTasksOf(f.registry).start(parent.id, { taskId: "explicit-child", intent: "Finite work", tools: "read-only", model, wake: true });
    }
    const before = requests;
    full = true;
    const create = vi.spyOn(f.registry, "create");
    expect((await refusalOf(attempt())).message).toContain(`${model.provider}/${model.id} — Weekly usage 100%`);
    expect(requests).toBe(before);
    expect(create).not.toHaveBeenCalled();
  });

  it("skips an unregistered model and a provider at 95% usage in the worker queue, and tells Home and the worker why", async () => {
    const usage = { providers: { "usage-full": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "fixture-only",
      models: [{ id: "full", name: "Full", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } };
    const read = vi.fn(async (_runtime: unknown, provider: string | undefined) => ({ providers: [provider === "usage-full"
      ? { providerId: provider, status: "available" as const, source: "fixture", scope: "account" as const, updatedAt: new Date().toISOString(), retryAt: null, stale: false, message: null,
        windows: [{ id: "weekly", label: "Weekly", usedPercent: 97, used: null, limit: null, remaining: null, unit: null, resetsAt: null, windowSeconds: null }], balances: [] }
      : { providerId: provider!, status: "unsupported" as const, source: null, scope: null, updatedAt: null, retryAt: null, stale: false, message: null, windows: [], balances: [] }] }));
    const f = await fixture(false, undefined, usage, { providerUsage: { read } });
    const settings = installSettings(f);
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [`${f.model.provider}/removed-model`, "usage-full/full", `${f.model.provider}/${f.model.id}`] } }));
    const { observed, workerFrames } = await delegateThroughHome(f, { taskId: "queue-skips", intent: "Finite work", target: f.cwd });
    await taskIsTerminal(f, "queue-skips");
    expect(observed).toEqual([{ model: f.model.id, reasoning: undefined }]);
    const task = await homeOwnerOf(f.registry).taskStatus("queue-skips");
    expect(task.intent.text).toBe("Finite work");
    expect(workerFrames[0]).toContain(`${f.model.provider}/removed-model skipped: not registered`);
    expect(workerFrames[0]).toContain("usage-full/full skipped: Weekly usage 97%");
    const home = await f.registry.acquire(f.home.sessionId);
    const admission = home.canonicalSessionEntries().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult"
      && entry.message.toolName === "delegate" ? [entry.message] : [])[0];
    expect(textOf(admission!)).toContain("Worker models: tron-task-faux/removed-model skipped (not registered); usage-full/full skipped (Weekly usage 97%); tron-task-faux/faux-1 available.");
  });

  it("refuses a delegation whose worker queue has no available model, naming each model and why", async () => {
    const f = await fixture();
    const settings = installSettings(f);
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [`${f.model.provider}/gone-a`, `${f.model.provider}/gone-b`] } }));
    const { refusals } = await delegateThroughHome(f, { taskId: "queue-exhausted", intent: "Finite work", target: f.cwd });
    expect(refusals).toEqual([expect.stringContaining(`All worker models are unavailable: ${f.model.provider}/gone-a — not registered; ${f.model.provider}/gone-b — not registered.`)]);
    await expect(homeOwnerOf(f.registry).taskStatus("queue-exhausted")).rejects.toThrow();
  });

  it("continues Home on its worker queue, skips a capped choice at admission and refuses exhaustion (#3011)", async () => {
    const f = await fixture();
    const primary = `${f.model.provider}/${f.model.id}`;
    const fallback = `${f.model.provider}/${TASK_REASONING_MODEL_ID}`;
    await setModelQueue(queueOwners(f), "worker", [fallback, primary]);
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const observed: string[] = [];
    f.faux.setResponses(Array.from({ length: 4 }, () => (_context, _options, _state, model) => {
      observed.push(model.id);
      return observed.length === 1 ? fauxAssistantMessage("", { stopReason: "error", errorMessage: '429 {"type":"error","error":{"type":"GoUsageLimitError","message":"Monthly usage limit reached"}}' })
        : fauxAssistantMessage("Ready.");
    }));
    const activate = async () => {
      await home.prompt("Continue");
      await waitFor(() => home.snapshot().configurationBlocker === null, "Home activation settled");
    };
    await activate();
    expect(observed).toEqual([f.model.id, TASK_REASONING_MODEL_ID]);
    await activate();
    expect(observed).toEqual([f.model.id, TASK_REASONING_MODEL_ID, TASK_REASONING_MODEL_ID]);
    const entries = home.canonicalSessionEntries();
    expect(entries.flatMap(entry => entry.type === "custom" && entry.customType === "tron.model-queue" ? [entry.data] : []))
      .toEqual(Array(2).fill({ role: "home", skipped: primary, reason: expect.stringContaining("usage-limit error: 429"), next: fallback }));
    expect(entries.flatMap(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop" ? [entry.message.model] : []))
      .toEqual([TASK_REASONING_MODEL_ID, TASK_REASONING_MODEL_ID]);
    const resolution = await f.settings.settingsModel.resolve({ kind: "home" }, undefined, ["model.ref[role=chat]"]);
    expect(resolution.keys[0]?.value).toEqual({ provider: f.model.provider, id: f.model.id });
    queueOwnerOf(f.registry)!.recordUsageLimit("worker", fallback, "429 Too Many Requests; retry-after: 600");
    await expect(home.prompt("No route")).rejects.toThrow(`All home models are unavailable: ${primary}`);
    expect(observed).toHaveLength(3);
  });

  it("tries each failed provider model once per Home activation and returns to the configured model (#3011)", async () => {
    const f = await fixture();
    const primary = `${f.model.provider}/${f.model.id}`;
    const fallback = `${f.model.provider}/${TASK_REASONING_MODEL_ID}`;
    await setModelQueue(queueOwners(f), "worker", [fallback, primary]);
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    const observed: string[] = [];
    f.faux.setResponses(Array.from({ length: 3 }, () => (_context, _options, _state, model) => {
      observed.push(model.id);
      return observed.length <= 2 ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized" }) : fauxAssistantMessage("Recovered");
    }));
    await home.prompt("Fail over");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home exhaustion");
    expect(home.canonicalSessionEntries().flatMap(entry => entry.type === "custom_message" && entry.customType === "tron.model-queue" ? [entry.content] : []))
      .toEqual([expect.stringContaining("All home models are unavailable")]);
    await home.prompt("Try again");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home recovery");
    expect(observed).toEqual([f.model.id, TASK_REASONING_MODEL_ID, f.model.id]);
  });

  it("moves a worker to the next queue model on a usage-limit error and retries the same request there", async () => {
    const f = await fixture();
    const settings = installSettings(f);
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [`${f.model.provider}/${f.model.id}`, `${f.model.provider}/${TASK_REASONING_MODEL_ID}`] } }));
    const observed: ObservedRequest[] = [];
    const refusals: string[] = [];
    f.faux.setResponses(Array.from({ length: 6 }, () => (context: TranscriptContext, options: SimpleStreamOptions | undefined, state: unknown, model: Model<string>) => {
      if (isWorkerTurn(context) && model.id === f.model.id) {
        observed.push({ model: model.id, reasoning: options?.reasoning });
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: '429 {"type":"error","error":{"type":"GoUsageLimitError","message":"Monthly usage limit reached"}}' });
      }
      return scriptedHome({ taskId: "usage-limit", intent: "Finite work", target: f.cwd }, observed, refusals)(context, options, state, model);
    }));
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the finite work");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn");
    expect(refusals).toEqual([]);
    await taskIsTerminal(f, "usage-limit");
    const task = await homeOwnerOf(f.registry).taskStatus("usage-limit");
    expect(task.terminalEvidence?.outcome).toBe("final");
    expect(observed.map(request => request.model)).toEqual([f.model.id, TASK_REASONING_MODEL_ID]);
    expect(task.workerModel).toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
    const entries = await f.registry.readTaskEvidence(task.sessionId!);
    expect(entries.filter(entry => entry.type === "custom" && entry.customType === "tron.model-queue").map(entry => entry.type === "custom" ? entry.data : undefined))
      .toEqual([{ role: "worker", skipped: `${f.model.provider}/${f.model.id}`, reason: expect.stringContaining("usage-limit error: 429"), next: `${f.model.provider}/${TASK_REASONING_MODEL_ID}` }]);
    const queue = await queueOwnerOf(f.registry)!.availability("worker", undefined, await f.registry.modelQueueOf("worker", "home"));
    expect(queue.models[0]).toMatchObject({ available: false, reason: expect.stringContaining("GoUsageLimitError") });
  });

  it("keeps an explicit worker model on a usage-limit error instead of moving down the Home queue (#2992)", async () => {
    const f = await fixture();
    const settings = installSettings(f);
    const explicit = `${f.model.provider}/${f.model.id}`;
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [explicit, `${f.model.provider}/${TASK_REASONING_MODEL_ID}`] } }));
    const observed: ObservedRequest[] = [];
    const refusals: string[] = [];
    f.faux.setResponses(Array.from({ length: 6 }, () => (context: TranscriptContext, options: SimpleStreamOptions | undefined, state: unknown, model: Model<string>) => {
      if (isWorkerTurn(context)) {
        observed.push({ model: model.id, reasoning: options?.reasoning });
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: '429 {"type":"error","error":{"type":"GoUsageLimitError","message":"Monthly usage limit reached"}}' });
      }
      return scriptedHome({ taskId: "explicit-limit", intent: "Finite work", target: f.cwd, model: { provider: f.model.provider, id: f.model.id }, reason: "Named by the maintainer" },
        observed, refusals)(context, options, state, model);
    }));
    await releaseHome(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the finite work");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn");
    expect(refusals).toEqual([]);
    await taskIsTerminal(f, "explicit-limit");
    const task = await homeOwnerOf(f.registry).taskStatus("explicit-limit");
    expect(observed.map(request => request.model)).toEqual([f.model.id]);
    expect(task.workerModel).toEqual({ provider: f.model.provider, id: f.model.id });
    const entries = await f.registry.readTaskEvidence(task.sessionId!);
    expect(entries.filter(entry => entry.type === "custom_message" && entry.customType === "tron.model-queue").map(entry => entry.type === "custom_message" ? entry.content : undefined))
      .toEqual([expect.stringContaining(`All worker models are unavailable: ${explicit} — usage-limit error: 429`)]);
  });

  it("brakes a running worker before its next request once metered spend reaches the daily limit, then moves it down the queue (#2916)", async () => {
    let balance = 50;
    const paid = fauxProvider({ provider: "moonshotai", models: [{ id: "paid" }] });
    const f = await fixture(false, undefined, undefined, { providers: [paid.provider], dailySpendCents: async () => ({ moonshotai: 200 }),
      providerUsage: { read: async (_, provider) => ({ providers: [{
        providerId: provider!, status: "available", source: "fixture", scope: "account", updatedAt: new Date().toISOString(), retryAt: null, stale: false, message: null,
        windows: [], balances: provider === "moonshotai" ? [{ id: "balance", label: "Balance", amount: balance, currency: "USD" }] : [],
      }] }) } });
    const metered = "moonshotai/paid", fallback = `${f.model.provider}/${f.model.id}`;
    await setModelQueue(queueOwners(f), "worker", [metered, fallback]);
    await writeFile(join(f.cwd, "note.txt"), "note");
    let paidRequests = 0, fallbackRequests = 0;
    paid.setResponses(Array.from({ length: 4 }, () => () => {
      paidRequests += 1;
      balance -= 2;
      return fauxAssistantMessage([paidRequests < 3 ? fauxToolCall("read", { path: join(f.cwd, "note.txt") }, { id: `read-${paidRequests}` }) : reportCall("overspent")], { stopReason: "toolUse" });
    }));
    f.faux.setResponses(Array.from({ length: 4 }, () => () => { fallbackRequests += 1; return fauxAssistantMessage([reportCall("braked")], { stopReason: "toolUse" }); }));
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "spend-brake", intent: "Finite work", target: f.cwd, model: { provider: "moonshotai", id: "paid" } });
    const result = await run.completion;
    expect(result.terminalEvidence?.outcome).toBe("final");
    expect(paidRequests, "no request reaches the metered provider after the limit").toBe(1);
    expect(fallbackRequests).toBe(1);
    const entries = await f.registry.readTaskEvidence(run.sessionId);
    expect(entries.filter(entry => entry.type === "custom" && entry.customType === "tron.model-queue").map(entry => entry.type === "custom" ? entry.data : undefined))
      .toEqual([{ role: "worker", skipped: metered, reason: "metered: $2.00 of $2.00 today", next: fallback }]);
  });

  it("waits once after a provider error Pi gave up on, then moves the worker down the queue in the same task (#2697)", async () => {
    const f = await fixture();
    const settings = installSettings(f);
    const first = `${f.model.provider}/${f.model.id}`, second = `${f.model.provider}/${TASK_REASONING_MODEL_ID}`;
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [first, second] } }));
    const observed: ObservedRequest[] = [];
    const refusals: string[] = [];
    f.faux.setResponses(Array.from({ length: 6 }, () => (context: TranscriptContext, options: SimpleStreamOptions | undefined, state: unknown, model: Model<string>) => {
      if (isWorkerTurn(context) && model.id === f.model.id) {
        observed.push({ model: model.id, reasoning: options?.reasoning });
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"token_expired"}}' });
      }
      return scriptedHome({ taskId: "provider-error", intent: "Finite work", target: f.cwd }, observed, refusals)(context, options, state, model);
    }));
    await releaseHome(f.registry);
    const waits: number[] = [];
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const providerWait = observed.length === 1 && delay === 60_000;
      if (providerWait) waits.push(delay);
      return schedule(callback, providerWait ? 0 : delay, ...args);
    }) as typeof setTimeout);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the finite work");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn");
    await taskIsTerminal(f, "provider-error");
    expect(waits).toEqual([60_000]);
    expect(refusals).toEqual([]);
    const task = await homeOwnerOf(f.registry).taskStatus("provider-error");
    expect(task.terminalEvidence?.outcome).toBe("final");
    expect(observed.map(request => request.model)).toEqual([f.model.id, f.model.id, TASK_REASONING_MODEL_ID]);
    expect(task.workerModel).toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
    const entries = await f.registry.readTaskEvidence(task.sessionId!);
    const reason = expect.stringContaining("provider error (authentication): 401");
    expect(entries.filter(entry => entry.type === "custom" && entry.customType === "tron.model-queue").map(entry => entry.type === "custom" ? entry.data : undefined))
      .toEqual([{ role: "worker", waitedMs: 60_000, reason, next: first }, { role: "worker", skipped: first, reason, next: second }]);
    const queue = await queueOwnerOf(f.registry)!.availability("worker", undefined, [first]);
    expect(queue.models, "a provider error never marks the model in the shared usage ledger").toEqual([{ model: first, available: true }]);
  });

  it("ends a worker's provider-error wait at once on Stop (#2697)", async () => {
    const f = await fixture();
    const settings = installSettings(f);
    await writeFile(settings.profilePath, JSON.stringify({ modelQueue: { worker: [`${f.model.provider}/${f.model.id}`, `${f.model.provider}/${TASK_REASONING_MODEL_ID}`] } }));
    let requests = 0;
    f.faux.setResponses(Array.from({ length: 4 }, () => () => {
      requests += 1;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Cyber safeguards flagged this message" });
    }));
    const run = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "provider-wait-stop", intent: "Finite work", target: f.cwd });
    const worker = await f.registry.acquire(run.sessionId);
    await waitFor(() => requests === 1 && worker.snapshot().operation?.id === run.operationId, "worker waiting after its provider error");
    await homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "stop", taskId: run.taskId });
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ outcome: "interrupted", reason: "task-stop" });
    expect(requests).toBe(1);
  });

  it("uses the live Home model for tool and direct Home dispatch while ordinary chats keep their own default", async () => {
    const f = await fixture();
    installSettings(f);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.setModel(f.model.provider, TASK_REASONING_MODEL_ID);
    const { observed } = await delegateThroughHome(f, { taskId: "live-home-model", intent: "Finite work", target: f.cwd });
    await taskIsTerminal(f, "live-home-model");
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: home.snapshot().thinkingLevel }]);
    f.faux.appendResponses(Array.from({ length: 4 }, () => (context: TranscriptContext) => isWorkerTurn(context)
      ? fauxAssistantMessage([reportCall("direct-report")], { stopReason: "toolUse" }) : fauxAssistantMessage("Noted.")));
    const direct = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "ordinary-default-control", intent: "Finite work", target: f.cwd });
    expect((await direct.completion).terminalEvidence?.outcome).toBe("final");
    const worker = await f.registry.acquire(direct.sessionId);
    expect(worker.snapshot().model).toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
    const ordinary = await f.registry.create(f.cwd);
    expect(ordinary.snapshot().model).toEqual({ provider: f.model.provider, id: f.model.id });
  });

  it("defaults a worker to Home's live model and thinking, and tells Home that identity", async () => {
    const f = await fixture();
    installSettings(f);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.setModel(f.model.provider, TASK_REASONING_MODEL_ID);
    await home.setThinking("high");
    const { observed, homeContexts } = await delegateThroughHome(f, { taskId: "default-model", intent: "Finite work", target: f.cwd });
    await taskIsTerminal(f, "default-model");
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: "high" }]);
    expect((await homeOwnerOf(f.registry).taskStatus("default-model")).workerModel)
      .toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
    expect(homeContexts[0]).toContain(`\\nModel: ${f.model.provider}/${TASK_REASONING_MODEL_ID}. Thinking: high.\\n`);
  });

  it("adopts a Home model change queued behind a Home resource reload (#1672)", async () => {
    const f = await fixture();
    installSettings(f);
    const home = await f.registry.acquire(f.home.sessionId);
    const reloaded = home.reload();
    await home.setModel(f.model.provider, TASK_REASONING_MODEL_ID);
    await reloaded;
    expect(home.snapshot().model).toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
  });

  it("accepts thinking alone for Home's current model", async () => {
    const f = await fixture();
    installSettings(f);
    const home = await f.registry.acquire(f.home.sessionId);
    await home.setModel(f.model.provider, TASK_REASONING_MODEL_ID);
    await home.setThinking("high");
    const { observed, refusals } = await delegateThroughHome(f, { taskId: "thinking-only", intent: "Finite work", target: f.cwd, thinking: "low", reason: "Keep this finite task light" });
    expect(refusals).toEqual([]);
    await taskIsTerminal(f, "thinking-only");
    expect(observed).toEqual([{ model: TASK_REASONING_MODEL_ID, reasoning: "low" }]);
  });

  it("distinguishes an unknown task from a changed identity", async () => {
    const f = await fixture();
    await expect(homeOwnerOf(f.registry).taskTool(f.home.sessionId, { action: "status", taskId: "unknown-task" }))
      .rejects.toMatchObject({ code: "not_found", message: expect.stringMatching(/^task status: no task "unknown-task"\./u) });
  });

  it("refuses each invalid choice before any task record or worker session exists", async () => {
    const f = await fixture();
    const owner = homeOwnerOf(f.registry);
    const create = vi.spyOn(f.registry, "create");
    const cases: Array<{ name: string; choice: Record<string, unknown>; reason: string; message: string }> = [
      { name: "unregistered model", choice: { model: { provider: f.model.provider, id: "no-such-model" } },
        reason: "unregistered-model", message: "is not registered" },
      { name: "virtual model", choice: { model: { provider: f.model.provider, id: TASK_VIRTUAL_MODEL_ID } },
        reason: "virtual-model", message: "is virtual" },
      { name: "thinking the non-reasoning default does not support", choice: { model: { provider: f.model.provider, id: f.model.id }, thinking: "high" },
        reason: "unsupported-thinking", message: "does not support thinking level \"high\"" },
      { name: "xhigh on a reasoning model without a mapping", choice: { model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, thinking: "xhigh" },
        reason: "unsupported-thinking", message: "does not support thinking level \"xhigh\"" },
      { name: "thinking unsupported by Home's default model", choice: { thinking: "high" },
        reason: "unsupported-thinking", message: "does not support thinking level" },
    ];
    for (const [index, { name, choice, reason, message }] of cases.entries()) {
      const taskId = `refused-${index}`;
      await expect(owner.dispatchTask(f.home.sessionId, { taskId, intent: "Finite work", target: f.cwd, ...choice }), name)
        .rejects.toMatchObject({ code: "invalid_request", details: { reason }, message: expect.stringContaining(message) });
      expect(await owner.taskStatus(taskId).catch(() => "absent"), name).toBe("absent");
    }
    expect((await owner.taskList({})).items).toEqual([]);
    expect(create, "a refused choice creates no worker session").not.toHaveBeenCalled();
  });

  it("names only fixed, usable models when the named model is unregistered", async () => {
    const f = await fixture();
    const error = await refusalOf(homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "fixed-list", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: "no-such-model" } }));
    expect(validModelList(error)).toEqual([`${f.model.provider}/${f.model.id}`, `${f.model.provider}/${TASK_REASONING_MODEL_ID}`].sort());
  });

  it("refuses a registered model without usable credentials before any task or session exists", async () => {
    const f = await fixture();
    const bulk = fauxProvider({ provider: "tron-task-bulk", models: [{ id: "bulk-0" }] });
    f.gateway.registerNativeProvider(bulk.provider);
    vi.spyOn(f.gateway, "checkAuth").mockImplementation(async provider => provider === "tron-task-bulk" ? undefined : { type: "api_key" });
    const create = vi.spyOn(f.registry, "create");
    await expect(homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "no-credentials", intent: "Finite work", target: f.cwd,
      model: { provider: "tron-task-bulk", id: "bulk-0" } })).rejects.toMatchObject({ code: "invalid_request", details: { reason: "unavailable-model" } });
    expect((await homeOwnerOf(f.registry).taskList({})).items).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it("lists at most twenty valid models when many are usable", async () => {
    const f = await fixture();
    const bulk = fauxProvider({ provider: "tron-task-bulk", models: Array.from({ length: 22 }, (_, index) => ({ id: `bulk-${index}` })) });
    f.gateway.registerNativeProvider(bulk.provider);
    const listed = validModelList(await refusalOf(homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "bounded-list", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: "no-such-model" } })));
    expect(listed).toHaveLength(20);
    for (const reference of listed) {
      const [provider, ...id] = reference.split("/");
      expect(f.gateway.getModel(provider!, id.join("/")), reference).toBeDefined();
    }
  });

  it("returns the refusal to Home as a delegate error and creates no task", async () => {
    const f = await fixture();
    const { refusals } = await delegateThroughHome(f, { taskId: "refused-by-home", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: TASK_VIRTUAL_MODEL_ID }, reason: "Testing invalid routing refusal" });
    expect(refusals).toEqual([expect.stringContaining("is virtual")]);
    expect((await homeOwnerOf(f.registry).taskList({})).items).toEqual([]);
  });

  it("shows the worker's chosen model in status while the worker is still running", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.faux.setResponses([async () => { await gate; return fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }); }]);
    const owner = homeOwnerOf(f.registry);
    try {
      const { completion } = await owner.dispatchTask(f.home.sessionId, { taskId: "live-status", intent: "Finite work", target: f.cwd,
        model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, thinking: "medium" });
      await waitFor(async () => (await owner.taskStatus("live-status")).lifecycle === "active", "live task status");
      expect((await owner.taskStatus("live-status")).workerModel).toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
      release();
      await completion;
    } finally {
      release();
    }
  });

  it("reports no worker model, not an error, when the worker never wrote a conversation", async () => {
    const f = await fixture();
    const create = DelegationOperations.prototype.createWorker;
    vi.spyOn(DelegationOperations.prototype, "createWorker").mockImplementation(async function(cwd, reports) {
      const lease = await create.call(this, cwd, reports);
      vi.spyOn((lease.slot as any).runtime.session, "prompt").mockRejectedValue(new Error("preflight refused"));
      return lease;
    });
    const { completion } = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "no-conversation", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, thinking: "low" });
    await expect(completion).resolves.toMatchObject({ lifecycle: "terminal", terminalEvidence: { reason: "evidence-unavailable" } });
    vi.restoreAllMocks();
    const cold = await f.restart();
    await expect(homeOwnerOf(cold).taskStatus("no-conversation")).resolves.toMatchObject({ lifecycle: "terminal", workerModel: null });
  });

  it("keeps worker model and read-only launch queues after settling and Gateway restart", async () => {
    const f = await fixture(false);
    const captured = [`${f.model.provider}/${TASK_REASONING_MODEL_ID}`];
    await setModelQueue(queueOwners(f), "worker", captured);
    await setModelQueue(queueOwners(f), "subagent", captured);
    f.faux.setResponses([fauxAssistantMessage([reportCall("settled-model")], { stopReason: "toolUse" })]);
    const { completion } = await homeOwnerOf(f.registry).dispatchTask(f.home.sessionId, { taskId: "settled-model", intent: "Finite work", target: f.cwd,
      model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, thinking: "low" });
    await completion;
    await setModelQueue(queueOwners(f), "subagent", [`${f.model.provider}/${f.model.id}`]);
    const cold = await f.restart();
    const task = await homeOwnerOf(cold).taskStatus("settled-model");
    expect(task.workerModel).toEqual({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
    const worker = await cold.acquire(task.sessionId!);
    const owners = (cold as unknown as { settingsOwners: {
      model: ReturnType<typeof settingsDependencies>["settingsModel"];
    } }).settingsOwners;
    const source = { cwd: f.cwd, home: false, session: worker.settingsSessionLayer(), modelRuntime: worker.modelRuntime };
    const keys = ["model.queue[role=worker]", "model.queue[role=subagent]"];
    const retained = await owners.model.resolve({ kind: "session", sessionId: worker.id }, source, keys);
    expect(retained.keys).toHaveLength(2);
    for (const row of retained.keys) expect(row).toMatchObject({
      value: captured, layer: "session", fixedAt: { from: "delegate", via: "home-profile" },
    });
    const path = worker.sessionFile!;
    await cold.dispose();
    const entries = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    for (const entry of entries) if (entry.type === "custom" && entry.customType === SESSION_SETTINGS_ENTRY && entry.data?.fixed) {
      for (const key of keys) delete entry.data.fixed[key];
    }
    await writeFile(path, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    const legacy = await f.restart();
    const legacyWorker = await legacy.acquire(task.sessionId!);
    expect(legacyWorker.snapshot().model).toMatchObject({ provider: f.model.provider, id: TASK_REASONING_MODEL_ID });
    for (const key of keys) expect(legacyWorker.settingsSessionLayer().fixed?.[key]).toBeUndefined();
  }, 60_000);
});
