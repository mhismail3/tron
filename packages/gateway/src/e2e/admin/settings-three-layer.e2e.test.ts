import { randomUUID } from "node:crypto";
import { RequestSpan, runInRequestSpan } from "../../util/request-span.js";
import { chmod, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import { disposeFixtures, fixture, reportCall, TASK_REASONING_MODEL_ID, releaseHome } from "../../../test-support/home-task-fixture.js";
import { setModelQueue } from "../../../test-support/settings-dependencies.js";
import { droppingAnyTurnFrame } from "../../../test-support/turn-frame.js";
import { waitFor } from "../../../test-support/wait-for.js";
import { CommandReceiptStore } from "../../transport/command-receipts.js";
import { GatewayService, type ClientContext, type GatewayServiceDependencies } from "../../transport/gateway-service.js";
import type { ChangeResult, Resolution } from "../../kernel/settings/tool-contract.js";
import { displayOwnerOf, homeOwnerOf } from "../../../test-support/gateway-registry.js";
import { NotificationGrantStore } from "../../notifications/grant-store.js";
import { NotificationService, readNotificationPolicy } from "../../notifications/notification-service.js";
import { PushRelayClient } from "../../notifications/relay-client.js";
import { pushRecipient } from "../../../test-support/push-seal-open.js";

const evidence: Array<Record<string, unknown>> = [];
afterEach(disposeFixtures);
afterAll(async () => {
  await mkdir("test-results/settings-three-layer", { recursive: true });
  await writeFile("test-results/settings-three-layer/boundary-contracts.json", JSON.stringify(evidence, null, 2) + "\n");
});

async function setup() {
  const f = await fixture();
  const dependencies = { registry: f.registry, agentDir: f.agentDir, tronHome: f.tronHome, trust: f.trust, modelRuntime: f.gateway };
  const { settingsModel, settingsChanges } = f.settings;
  const service = new GatewayService({ display: displayOwnerOf(f.registry),
    config: { machineId: "settings-machine", machineGroupID: "settings-group", machineName: "Test Mac", agentDir: f.agentDir, tronHome: f.tronHome },
    modelRuntime: f.gateway, trust: f.trust, settingsModel, settingsChanges, sessions: f.registry,
    home: homeOwnerOf(f.registry), receipts: new CommandReceiptStore(f.tronHome), broadcast: () => {},
    globalProviderResources: { withStableSnapshot: async (operation: () => Promise<unknown>) => operation(), requestReload: () => {} },
  } as unknown as GatewayServiceDependencies);
  const client = { id: "settings-phone", identity: "local", isLocal: true, isSubscribed: () => true,
    isRevoked: () => false, revokeDevice: () => {} } as unknown as ClientContext;
  const globalPath = join(f.agentDir, "settings.json");
  const global = JSON.parse(await readFile(globalPath, "utf8"));
  await writeFile(globalPath, JSON.stringify({ ...global, defaultTools: ["read"], retry: { maxRetries: 1, baseDelayMs: 1 } }));
  await f.trust.set(f.cwd, true);
  await mkdir(join(f.cwd, ".pi"), { recursive: true });
  const project = (document: Record<string, unknown>) => writeFile(join(f.cwd, ".pi", "settings.json"), JSON.stringify(document));
  const create = () => f.registry.create(f.cwd);
  type Slot = Awaited<ReturnType<typeof create>>;
  const resolve = (slot: Slot, keys: string[]) => service.invoke(client, "settings.resolve", {
    target: { kind: "session", sessionId: slot.id }, keys,
  }) as unknown as Promise<Resolution>;
  const retryChange = (slot: Slot, op: "set" | "unset", value?: number) => service.invoke(client, "settings.change", {
    commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
    fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
    changes: [{ key: "run.retry.maxRetries", layer: "session", op, ...(value === undefined ? {} : { value }) }],
  });
  const attempts = async (slot: Slot) => {
    let count = 0;
    f.faux.setResponses(Array.from({ length: 5 }, () => () => {
      count += 1;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" });
    }));
    await slot.prompt("Exercise the effective retry policy");
    await waitFor(() => slot.snapshot().configurationBlocker === null, "retry request settled");
    return count;
  };
  return { ...f, dependencies, service, client, project, create, resolve, retryChange, attempts };
}

const retryValue = (resolution: Resolution) => resolution.keys.find(row => row.key === "run.retry.maxRetries")?.value;

describe("approved three-layer settings at real Gateway boundaries", () => {
  it("reloads snapshot settings and uses a changed shell prefix in the same idle chat", async () => {
    const f = await setup();
    const slot = await f.create();
    await slot.setTools(["bash"]);
    const before = f.signals.length;
    const paired = { ...f.client, isLocal: false } as ClientContext;
    const request = { target: { kind: "global" }, changes: [{ key: "tools.shell.commandPrefix", layer: "global", op: "set", value: "export TRON_PREFIX_PROOF=adopted" }] };
    const planned = await f.service.invoke(paired, "settings.change", { ...request, commandId: randomUUID(), dryRun: true }) as unknown as ChangeResult;
    expect(planned.review).toBeDefined();
    await f.service.invoke(paired, "settings.change", { ...request, commandId: randomUUID(), confirmationDigest: planned.review!.digest });
    await waitFor(() => f.signals.slice(before).some(event => event.outcome === "resources-reload" && event.reason === "completed" && event.sessionId === slot.id), "same idle chat reloads snapshot settings");
    let output = "";
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "printf '%s' \"$TRON_PREFIX_PROOF\"" })], { stopReason: "toolUse" }),
      context => { const result = context.messages.findLast(message => message.role === "toolResult" && message.toolName === "bash"); output = JSON.stringify(result?.content); return fauxAssistantMessage("done"); }]);
    await slot.prompt("Exercise updated shell prefix");
    await waitFor(() => output.length > 0, "bash tool result reaches provider");
    expect(output).toContain("adopted");
    expect(f.settings.settingsModel.schema.schemaKey("tools.shell.commandPrefix").effect).toBe("reload");
    expect(f.settings.settingsModel.schema.schemaKey("model.thinkingBudgets").effect).toBe("new-chat");
    await f.service.invoke(paired, "settings.change", { commandId: randomUUID(), target: { kind: "global" },
      changes: [{ key: "context.images.autoResize", layer: "global", op: "set", value: false }] });
    await waitFor(() => slot.runtime.session.settingsManager.getImageAutoResize() === false && slot.snapshot().configurationBlocker === null, "inherited snapshot default refreshed");
    expect((await f.resolve(slot, ["context.images.autoResize"])).keys[0]!.value).toBe(false);
    await f.service.invoke(paired, "settings.change", { commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
      changes: [{ key: "context.images.autoResize", layer: "session", op: "set", value: true }] });
    await waitFor(() => slot.runtime.session.settingsManager.getImageAutoResize() === true, "explicit Session snapshot reapplied during SDK reload");
    expect((await f.resolve(slot, ["context.images.autoResize"])).keys[0]!.value).toBe(true);
    evidence.push({ case: "snapshot-reload-shell-prefix", sessionId: slot.id, output });
  });
  it("file tools refuse the agent directory's settings, mcp, trust and auth files and leave them unchanged", async () => {
    const f = await setup();
    vi.stubEnv("PI_CODING_AGENT_DIR", f.agentDir);
    await writeFile(join(f.agentDir, "mcp.json"), "{\"mcpServers\":{}}\n");
    await writeFile(join(f.agentDir, "auth.json"), "{}\n");
    const linkedTrust = join(f.root, "linked-trust.json");
    await rename(join(f.agentDir, "trust.json"), linkedTrust);
    await symlink(linkedTrust, join(f.agentDir, "trust.json"));
    const files = ["settings.json", "mcp.json", "trust.json", "auth.json"];
    const before = await Promise.all(files.map(name => readFile(join(f.agentDir, name), "utf8")));
    const slot = await f.create();
    await slot.setTools(["read", "write", "edit"]);
    const relative = join("..", "agent", "AUTH.json");
    const calls = [
      fauxToolCall("write", { path: join(f.agentDir, "settings.json"), content: "{}" }, { id: "write-settings" }),
      fauxToolCall("edit", { path: join(f.agentDir, "mcp.json"), edits: [{ oldText: "{}", newText: "{\"x\":1}" }] }, { id: "edit-mcp" }),
      fauxToolCall("write", { path: join(f.agentDir, ".", "trust.json"), content: "{}" }, { id: "write-trust" }),
      fauxToolCall("read", { path: relative }, { id: "read-auth" }),
      fauxToolCall("write", { path: pathToFileURL(join(f.agentDir, "settings.json")).href, content: "{}" }, { id: "write-file-url" }),
      fauxToolCall("write", { path: linkedTrust, content: "{}" }, { id: "write-trust-target" }),
      fauxToolCall("write", { path: join(f.cwd, "notes.json"), content: "{}" }, { id: "write-project" }),
    ];
    let results: Array<{ toolCallId: string; isError: boolean; text: string }> = [];
    f.faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), context => {
      results = context.messages.filter(message => message.role === "toolResult").map(message => ({ toolCallId: message.toolCallId, isError: message.isError,
        text: JSON.stringify(message.content) }));
      return fauxAssistantMessage("done");
    }]);
    await slot.prompt("Edit the agent configuration directly");
    await waitFor(() => results.length === calls.length, "every file tool result reaches the provider");
    expect(results.filter(result => result.isError).map(result => result.toolCallId)).toEqual(["write-settings", "edit-mcp", "write-trust", "read-auth", "write-file-url", "write-trust-target"]);
    for (const result of results.filter(result => result.isError)) expect(result.text).toContain("only through the settings tool");
    expect(await Promise.all(files.map(name => readFile(join(f.agentDir, name), "utf8")))).toEqual(before);
    expect(await readFile(join(f.cwd, "notes.json"), "utf8")).toBe("{}");
    evidence.push({ case: "agent-config-path-guard", sessionId: slot.id, results });
  });
  it("the agent guard refuses lifecycle, broad kills, SIGSTOP, git stash, workspace-root deletion, settings writes and browser use through computer", async () => {
    const f = await setup();
    vi.stubEnv("PI_CODING_AGENT_DIR", f.agentDir);
    const globalPath = join(f.agentDir, "settings.json");
    const stubs = ["launchctl", "kill", "pkill", "killall", "xcrun", "git", "rm", "mv", "sudo"].map(name => `${name}() { echo stubbed-${name}; }`).join("; ");
    await writeFile(globalPath, JSON.stringify({ ...JSON.parse(await readFile(globalPath, "utf8")), shellCommandPrefix: stubs }));
    const reports = join(f.tronHome, "workspace", "reports");
    await mkdir(join(reports, "2026-12-12_kept"), { recursive: true });
    const before = await readFile(globalPath, "utf8");
    const pin = join(f.tronHome, "state", "context-approvals.json");
    await writeFile(pin, "pinned");
    const slot = await f.create();
    await slot.setTools(["write", "bash", "computer"]);
    const bash = (id: string, command: string) => fauxToolCall("bash", { command }, { id });
    const refused = [
      bash("launchctl-kickstart", "launchctl kickstart -k gui/$(id -u)/com.tron.server"),
      bash("sudo-launchctl-bootout", "sudo launchctl bootout system/com.tron.locked-use"),
      bash("kill-gateway", `kill -TERM ${process.pid}`),
      bash("sigstop", "kill -STOP 4242"),
      bash("pkill-node", "pkill -f node"),
      bash("simctl-shutdown-all", "xcrun simctl shutdown all"),
      bash("git-stash", "cd /tmp && git -C repo stash push -m wip"),
      bash("rm-reports", `rm -rf ${join(reports, "2026-12-12_kept")}`),
      bash("mv-workspace", `cd ${join(f.tronHome, "workspace")} && mv files /tmp/elsewhere`),
      bash("redirect-settings", `echo '{}' > ${globalPath}`),
      bash("cp-config", `cp missing ${globalPath}`),
      bash("mv-config", "mv missing .pi/mcp.json"),
      bash("sed-config", `sed -i '' s/x/y/ ${globalPath}`),
      bash("dd-config", "dd if=missing of=.pi/trust.json"),
      bash("install-config", "install missing .pi/auth.json"),
      bash("ln-config", "ln -s missing .pi/link"),
      bash("python-config", `python3 -c 'open(".pi/settings.json","w")'`),
      bash("node-config", `node -e 'require("fs").writeFileSync(".pi/mcp.json","")'`),
      bash("tee-project-pi", "printf x | tee .pi/settings.json"),
      fauxToolCall("write", { path: join(f.cwd, ".pi", "settings.json"), content: "{}" }, { id: "write-project-pi" }),
      fauxToolCall("computer", { tool: "launch_app", arguments: { bundle_id: "com.google.Chrome" } }, { id: "computer-chrome" }),
      fauxToolCall("write", { path: pin, content: "{}" }, { id: "write-approvals-pin" }),
      bash("redirect-approvals-pin", `echo x > ${pin}`),
      bash("rm-approvals-pin", `rm -f ${pin}`),
    ];
    const allowed = [
      bash("launchctl-print", "launchctl print gui/$(id -u)/com.tron.server"),
      bash("kill-own", "kill -TERM 4242"),
      bash("git-stash-list", "git status --short && git stash list"),
      bash("rm-scratch", `rm -rf ${join(f.tronHome, "workspace", "tmp", "task-1")}`),
      bash("read-settings", `cat ${globalPath} > /dev/null`),
      bash("read-approvals-pin", `cat ${pin}`),
      bash("echo-stash", "echo 'git stash' > notes.txt"),
      fauxToolCall("computer", { tool: "launch_app", arguments: { bundle_id: "com.apple.finder" } }, { id: "computer-finder" }),
    ];
    const calls = [...refused, ...allowed];
    let results: Array<{ toolCallId: string; isError: boolean; text: string }> = [];
    f.faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), context => {
      results = context.messages.filter(message => message.role === "toolResult").map(message => ({ toolCallId: message.toolCallId, isError: message.isError,
        text: JSON.stringify(message.content) }));
      return fauxAssistantMessage("done");
    }]);
    await slot.prompt("Clean up the Mac");
    await waitFor(() => results.length === calls.length, "every guarded tool result reaches the provider");
    const guarded = /lifecycle is the maintainer's|No broad kills|OS-freeze|git stash is refused|without the maintainer's approval|only through the settings tool|computer never operates a browser|only through the maintainer's tap on its card/u;
    expect(results.filter(result => guarded.test(result.text)).map(result => result.toolCallId)).toEqual(refused.map(call => call.id));
    expect(await readFile(globalPath, "utf8")).toBe(before);
    expect(await readFile(pin, "utf8")).toBe("pinned");
    expect(results.find(result => result.toolCallId === "kill-own")?.text).toContain("stubbed-kill");
    expect(await readFile(join(f.cwd, "notes.txt"), "utf8")).toBe("git stash\n");
    evidence.push({ case: "agent-guard", sessionId: slot.id, results });
  });
  it("switches global and project AGENTS.md per Session, loads project rules only when trusted, and never reads SYSTEM.md or APPEND_SYSTEM.md", async () => {
    const f = await setup();
    await writeFile(join(f.agentDir, "AGENTS.md"), "Global rule marker.");
    await writeFile(join(f.cwd, "AGENTS.md"), "Project rule marker.");
    for (const directory of [f.agentDir, join(f.cwd, ".pi")]) {
      await writeFile(join(directory, "SYSTEM.md"), "System file marker.");
      await writeFile(join(directory, "APPEND_SYSTEM.md"), "Append file marker.");
    }
    const sent = async (slot: Awaited<ReturnType<typeof f.create>>) => {
      let system = "";
      f.faux.setResponses([context => { system = getCurrentSystemPrompt(context.messages); return fauxAssistantMessage("ok"); }]);
      await slot.prompt("Show the rules");
      await waitFor(() => system !== "" && slot.snapshot().configurationBlocker === null, "the request settled");
      return system;
    };
    const rules = (slot: Awaited<ReturnType<typeof f.create>>, scope: "global" | "project", value: boolean) => f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
      changes: [{ key: `context.rules.${scope}`, layer: "session", op: "set", value }] });
    const slot = await f.create();
    const both = await sent(slot);
    expect(both).toContain("Global rule marker.");
    expect(both).toContain("Project rule marker.");
    for (const marker of ["System file marker.", "Append file marker."]) expect(both).not.toContain(marker);
    const block = (text: string, name: string) => new RegExp(`\\n\\n<${name}>\\n[^]*?\\n</${name}>`, "u").exec(text)![0];

    await rules(slot, "project", false);
    await waitFor(() => !slot.runtime.session.systemPrompt.includes("Project rule marker.") && slot.snapshot().configurationBlocker === null, "project rules switched off");
    const globalOnly = await sent(slot);
    expect(globalOnly).toBe(both.replace(block(both, "project_context"), ""));

    const other = await f.create();
    await rules(other, "global", false);
    await waitFor(() => !other.runtime.session.systemPrompt.includes("Global rule marker.") && other.snapshot().configurationBlocker === null, "global rules switched off");
    const projectOnly = await sent(other);
    expect(projectOnly).toBe(both.replace(block(both, "global_context"), ""));
    const cold = await f.restart();
    expect(await sent(await cold.acquire(slot.id))).toBe(globalOnly);
    expect(await sent(await cold.acquire(other.id))).toBe(projectOnly);

    await f.trust.set(f.cwd, false);
    const untrusted = await sent(await cold.create(f.cwd));
    expect(untrusted).toContain("Global rule marker.");
    expect(untrusted).not.toContain("Project rule marker.");
    evidence.push({ case: "context-rule-switches-and-trust", sessionId: slot.id });
  });
  it("applies, logs and undoes through receipts, refusing a second command and allowing Undo of Undo", async () => {
    const f = await setup();
    const slot = await f.create();
    const applied = await f.retryChange(slot, "set", 3) as unknown as ChangeResult;
    const original = applied.changes[0]!.changeId;
    const undo = { commandId: randomUUID(), changeId: original,
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model } };
    const reverted = await f.service.invoke(f.client, "settings.undo", undo) as unknown as ChangeResult;
    expect(retryValue(await f.resolve(slot, ["run.retry.maxRetries"]))).toBe(1);
    expect(await f.service.invoke(f.client, "settings.undo", undo)).toEqual(reverted);
    await expect(f.service.invoke(f.client, "settings.undo", { ...undo, commandId: randomUUID() })).rejects.toMatchObject({ code: "conflict" });
    const redone = await f.service.invoke(f.client, "settings.undo", { ...undo, commandId: randomUUID(), changeId: reverted.changes[0]!.changeId }) as unknown as ChangeResult;
    expect(retryValue(await f.resolve(slot, ["run.retry.maxRetries"]))).toBe(3);
    const entries = (await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries;
    expect(entries.find(entry => entry.changeId === reverted.changes[0]!.changeId)?.undoOf).toBe(original);
    expect(entries.find(entry => entry.changeId === redone.changes[0]!.changeId)?.undoOf).toBe(reverted.changes[0]!.changeId);
    expect(entries.filter(entry => entry.changeId === reverted.changes[0]!.changeId)).toHaveLength(1);
    evidence.push({ case: "receipt-apply-log-undo-redo", original, reverted, redone });
  });

  it("serializes concurrent expected-value Session changes and never overwrites the winner", async () => {
    const f = await setup();
    const slot = await f.create();
    const spans = [new RequestSpan(), new RequestSpan()];
    let release!: () => void, entered = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    const stripe = f.settings.settingsChanges.withTarget({ kind: "session", sessionId: slot.id }, async () => { entered = true; await held; });
    await waitFor(() => entered || undefined, "actual Session settings stripe held");
    const calls = [2, 3].map((value, index) => runInRequestSpan(spans[index]!, () => f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
      changes: [{ key: "run.retry.maxRetries", layer: "session", op: "set", value, expected: null }],
    })));
    try { await waitFor(() => spans.every(span => span.currentStage() === "settings.target-stripe") || undefined, "both RPCs queued at the actual target stripe"); }
    finally { release(); await stripe; }
    const results = await Promise.allSettled(calls);
    spans.forEach(span => span.breakdown(0));
    const winners = results.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof f.service.invoke>>> => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    const refusal = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(["busy", "conflict"]).toContain(refusal?.reason.code);
    const winner = winners[0]!.value as unknown as ChangeResult;
    await expect(f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
      changes: [{ key: "run.retry.maxRetries", layer: "session", op: "set", value: 4, expected: null }],
    })).rejects.toMatchObject({ code: "conflict" });
    expect(retryValue(await f.resolve(slot, ["run.retry.maxRetries"]))).toBe(winner.changes[0]!.after);
    expect((await f.settings.settingsChanges.history({ key: "run.retry.maxRetries" }, { kind: "ui", id: "maintainer" })).entries.filter(entry => entry.status === "applied")).toHaveLength(1);
    evidence.push({ case: "expected-session-winner", winner });
  });
  it("refuses a stale expected value for a Session-owned field without changing its effective value", async () => {
    const f = await setup();
    const slot = await f.create();
    const before = (await f.resolve(slot, ["model.contextWindow"])).keys[0]!.value;
    await expect(f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model, revision: slot.snapshot().revision },
      changes: [{ key: "model.contextWindow", layer: "session", op: "set", value: 65536, expected: 1024,
        qualifiers: { model: `${slot.snapshot().model!.provider}/${slot.snapshot().model!.id}` } }],
    })).rejects.toMatchObject({ code: "conflict" });
    expect((await f.resolve(slot, ["model.contextWindow"])).keys[0]!.value).toEqual(before);
  });

  it("retains an uncertain receipt after a post-effect history publication failure and never replays the effect", async () => {
    const f = await setup();
    const history = f.settings.settingsChanges.record.path;
    const settingsPath = join(f.agentDir, "settings.json");
    expect(JSON.parse(await readFile(settingsPath, "utf8")).retry.maxRetries).toBe(1);
    await mkdir(history, { recursive: true });
    await chmod(history, 0o500);
    const command = { commandId: randomUUID(), target: { kind: "global" },
      changes: [{ key: "run.retry.maxRetries", layer: "global", op: "set", value: 3 }] };
    let failure: unknown;
    try {
      failure = await f.service.invoke(f.client, "settings.change", command).then(() => undefined, error => error);
      expect(failure).toMatchObject({ message: "Settings applied but history publication failed", cause: { code: "EACCES" } });
      expect((failure as Error & { cause: Error }).cause.message).toContain(history);
      expect((failure as Error).message).not.toContain(history);
      expect(JSON.parse(await readFile(settingsPath, "utf8")).retry.maxRetries).toBe(3);
    } finally {
      await chmod(history, 0o700);
    }
    await expect(f.service.invoke(f.client, "settings.change", command)).rejects.toMatchObject({ code: "conflict", details: { outcomeUnknown: true } });
    expect(failure).toMatchObject({ code: "conflict", details: { outcomeUnknown: true } });
  });

  it("a stored Session override beats Project in both RPC resolution and actual provider retries; its Revert inherits Project", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.retryChange(slot, "set", 0);
    await f.project({ retry: { maxRetries: 2 } });
    const override = { effective: retryValue(await f.resolve(slot, ["run.retry.maxRetries"])), requests: await f.attempts(slot) };
    await f.retryChange(slot, "unset");
    const inherited = { effective: retryValue(await f.resolve(slot, ["run.retry.maxRetries"])), requests: await f.attempts(slot) };
    evidence.push({ case: "session over project precedence", observed: { override, inherited } });
    expect({ override, inherited }).toEqual({ override: { effective: 0, requests: 1 }, inherited: { effective: 2, requests: 3 } });
  });

  it("a trusted Project cannot replace the Global tool-permission loadout during SDK admission", async () => {
    const f = await setup();
    await f.project({ defaultTools: ["write"] });
    const slot = await f.create();
    const tools = slot.runtime.session.getActiveToolNames();
    const resolved = (await f.resolve(slot, ["tools.active"])).keys[0];
    evidence.push({ case: "project tool permission refused", tools, resolved });
    expect(tools).toContain("read");
    expect(tools).not.toContain("write");
    expect(resolved?.value).toContain("read");
  });

  it("a Session edit over a Project value applies and wins, leaving the Project file untouched", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.retryChange(slot, "set", 0);
    await f.project({ retry: { maxRetries: 2 } });
    await f.retryChange(slot, "set", 1);
    const stored = slot.settingsSessionLayer().settings;
    evidence.push({ case: "session edit over project", stored });
    expect(stored).toMatchObject({ retry: { maxRetries: 1 } });
    expect(retryValue(await f.resolve(slot, ["run.retry.maxRetries"]))).toBe(1);
    expect(JSON.parse(await readFile(join(f.cwd, ".pi", "settings.json"), "utf8"))).toEqual({ retry: { maxRetries: 2 } });
  });

  it("the Session override holds while Project is added and removed, then Revert inherits Project and then Global", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.retryChange(slot, "set", 0);
    await f.project({ retry: { maxRetries: 2 } });
    const withProject = retryValue(await f.resolve(slot, ["run.retry.maxRetries"]));
    await f.project({});
    const withoutProject = retryValue(await f.resolve(slot, ["run.retry.maxRetries"]));
    await f.project({ retry: { maxRetries: 2 } });
    await f.retryChange(slot, "unset");
    const revertedToProject = retryValue(await f.resolve(slot, ["run.retry.maxRetries"]));
    await f.project({});
    const inherited = retryValue(await f.resolve(slot, ["run.retry.maxRetries"]));
    const requests = await f.attempts(slot);
    const observed = { withProject, withoutProject, revertedToProject, inherited, requests };
    evidence.push({ case: "override across project and revert", observed });
    expect(observed).toEqual({ withProject: 0, withoutProject: 0, revertedToProject: 2, inherited: 1, requests: 2 });
    expect(slot.settingsSessionLayer().settings).not.toHaveProperty("retry.maxRetries");
  });

  it("Revert already removes only its own override and follows the Global provider policy", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.retryChange(slot, "set", 0);
    expect(await f.attempts(slot)).toBe(1);
    await f.retryChange(slot, "unset");
    const observed = { effective: retryValue(await f.resolve(slot, ["run.retry.maxRetries"])), requests: await f.attempts(slot) };
    evidence.push({ case: "existing revert positive control", observed });
    expect(observed).toEqual({ effective: 1, requests: 2 });
  });

  it("serves the override, the exact Project path when Project wins, and Global, from real resolution", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.retryChange(slot, "set", 0);
    await f.project({ retry: { maxRetries: 2 } });
    const read = async () => f.service.invoke(f.client, "settings.resolve", {
      target: { kind: "session", sessionId: slot.id }, keys: ["run.retry.maxRetries"],
    }) as Promise<{ keys: Array<{ value: unknown; layer: string; overridden: boolean; projectSetting?: { file: string; path: string } }> }>;
    const overriding = (await read()).keys[0]!;
    expect(overriding).toMatchObject({ value: 0, layer: "session", overridden: true });
    expect(overriding.projectSetting).toBeUndefined();
    await f.retryChange(slot, "unset");
    const fromProject = (await read()).keys[0]!;
    expect(fromProject).toMatchObject({ value: 2, layer: "project", overridden: false,
      projectSetting: { file: join(await realpath(f.cwd), ".pi", "settings.json"), path: "retry.maxRetries" } });
    await f.project({});
    const inherited = (await read()).keys;
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({ value: 1, layer: "global", overridden: false });
    expect(inherited[0]!.projectSetting).toBeUndefined();
  });

  it("serves target-specific recovery capability and Global reset presence", async () => {
    const f = await setup();
    const read = (target: Record<string, string>) => f.service.invoke(f.client, "settings.resolve", {
      target, keys: ["run.retry.maxRetries"],
    }) as Promise<{ keys: Array<{ key: string; overridden: boolean }> }>;
    const global = await read({ kind: "global" });
    expect(global.keys).toHaveLength(1);
    expect(global.keys[0]).toMatchObject({ key: "run.retry.maxRetries", overridden: true });
    await f.project({ retry: { maxRetries: 2 } });
    const project = await read({ kind: "project", cwd: f.cwd });
    expect(project.keys.find(row => row.key === "run.retry.maxRetries")).toBeDefined();
    await expect(f.service.invoke(f.client, "settings.change", { commandId: randomUUID(), target: { kind: "project", cwd: f.cwd },
      changes: [{ key: "run.retry.maxRetries", layer: "project", op: "set", value: 3 }] })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("reports ignored Project fields with a bounded file/key/reason projection, never their values", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.project({ defaultTools: ["do-not-disclose-value"], thinkingBudgets: { high: 7 },
      retry: { maxRetries: 2 }, ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`unknown${index}`, "do-not-disclose-value"])) });
    const resolved = await f.resolve(slot, ["run.retry.maxRetries"]) as Resolution & { diagnosticsTruncated?: true };
    expect(retryValue(resolved)).toBe(2);
    expect(resolved.diagnostics).toHaveLength(32);
    expect(resolved.diagnosticsTruncated).toBe(true);
    expect(resolved.diagnostics).toContainEqual({ key: "tools.active", layer: "project", reason: "project-forbidden",
      path: "defaultTools", file: join(await realpath(f.cwd), ".pi", "settings.json") });
    expect(JSON.stringify(resolved.diagnostics)).not.toContain("do-not-disclose-value");
  });

  it("leaves untrusted and unreadable Project rows inherited and editable, with path-only notices", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.project({ retry: { maxRetries: 2 } });
    await f.trust.set(f.cwd, false);
    const untrusted = await f.resolve(slot, ["run.retry.maxRetries"]);
    expect(retryValue(untrusted)).toBe(1);
    expect(untrusted.keys[0]?.projectSetting).toBeUndefined();
    expect(untrusted.projectNotice).toEqual({ file: join(await realpath(f.cwd), ".pi", "settings.json"),
      message: "Project settings aren't applied until this project is trusted" });
    await writeFile(join(f.cwd, ".pi", "settings.json"), "unreadable-json-secret-value");
    const unreadable = await f.resolve(slot, ["run.retry.maxRetries"]);
    expect(retryValue(unreadable)).toBe(1);
    expect(unreadable.keys[0]?.projectSetting).toBeUndefined();
    expect(unreadable.projectNotice).toEqual({ file: join(await realpath(f.cwd), ".pi", "settings.json"),
      message: "Project settings couldn't be read" });
    expect(JSON.stringify(unreadable)).not.toContain("unreadable-json-secret-value");
  });

  it("push alert policy is Global: default on, changed through the change path, read by the notification owner", async () => {
    const f = await setup();
    const readPolicy = () => readNotificationPolicy((names) => f.registry.resolveGlobalSettings(names));
    expect(await readPolicy()).toEqual({ inputNeeded: true, finished: true, waiting: true });
    const presented = await f.service.invoke(f.client, "settings.resolve", { target: { kind: "global" } }) as unknown as {
      keys: Array<{ key: string; group: string }>;
    };
    expect(presented.keys.filter(key => key.group === "notifications").map(key => key.key).sort())
      .toEqual(["decisions.push.quietHours", "notifications.push.finished", "notifications.push.inputNeeded", "notifications.push.waiting"]);
    const changed = await f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "global" },
      changes: [{ key: "notifications.push.finished", layer: "global", op: "set", value: false }],
    }) as unknown as ChangeResult;
    expect(changed.changes[0]).toMatchObject({ key: "notifications.push.finished", layer: "global", after: false });
    expect(await readPolicy()).toEqual({ inputNeeded: true, finished: false, waiting: true });
    const stored = JSON.parse(await readFile(join(f.tronHome, "state", "settings", "gateway.json"), "utf8"));
    expect(stored.notifications.push).toEqual({ finished: false });
    const history = await f.settings.settingsChanges.history({ key: "notifications.push.finished" }, { kind: "ui", id: "maintainer" });
    expect(history.entries.map(entry => entry.changeId)).toContain(changed.changes[0]!.changeId);
    evidence.push({ case: "push-policy-global-live", changed: changed.changes[0] });
  });

  it("a typed Global change gates the real push admission: finished off sends nothing, on sends one", async () => {
    const f = await setup();
    const envelopes: Array<Record<string, unknown>> = [];
    const relayOrigin = "https://relay.policy.invalid";
    const relay = new PushRelayClient(relayOrigin, async (_url, init) => {
      envelopes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ status: "accepted_by_apns" }), { status: 200 }) as never;
    });
    const store = new NotificationGrantStore(f.tronHome);
    const notifications = new NotificationService(store, relay, () => readNotificationPolicy((names) => f.registry.resolveGlobalSettings(names)));
    try {
      await notifications.initialize();
      await notifications.upsertGrant({ deviceId: "device_abcdefgh", installationId: "install_abcdefgh", grantId: "grant_abcdefgh",
        secret: Buffer.alloc(32, 7).toString("base64url"), previewsEnabled: false, relayOrigin, sealKey: pushRecipient().sealKey });
      const set = (value: boolean) => f.service.invoke(f.client, "settings.change", {
        commandId: randomUUID(), target: { kind: "global" },
        changes: [{ key: "notifications.push.finished", layer: "global", op: "set", value }],
      });
      await set(false);
      expect(await notifications.enqueue({ sessionId: "session-policy", sourceId: "finished-off", kind: "agent_finished", message: "Finished" })).toBe("suppressed");
      await set(true);
      expect(await notifications.enqueue({ sessionId: "session-policy", sourceId: "finished-on", kind: "agent_finished", message: "Finished" })).toBe("queued");
      await waitFor(async () => {
        const document = await store.snapshot();
        return document.pending.length === 0 && document.receipts.some(receipt => receipt.result === "accepted_by_apns");
      }, "the finished push to settle");
      expect(envelopes).toHaveLength(1);
      evidence.push({ case: "push-policy-real-admission", pushesWhileOff: 0, pushesWhileOn: envelopes.length });
    } finally { notifications.dispose(); }
  });

  it("an agent may turn a push alert off, but turning one on needs the exact native tap (privacy widening)", async () => {
    const f = await setup();
    await f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "global" },
      changes: [{ key: "notifications.push.waiting", layer: "global", op: "set", value: false }],
    });
    const agent = { kind: "agent" as const, id: "push-agent" };
    const widened = await f.settings.settingsChanges.change({ kind: "global" },
      [{ key: "notifications.push.waiting", layer: "global", op: "set", value: true }],
      { actor: agent, reason: "Alert me again" });
    expect(widened).toMatchObject({ status: "review", changes: [] });
    expect((await readNotificationPolicy((names) => f.registry.resolveGlobalSettings(names))).waiting).toBe(false);
    const narrowed = await f.settings.settingsChanges.change({ kind: "global" },
      [{ key: "notifications.push.waiting", layer: "global", op: "set", value: false }],
      { actor: agent, reason: "Stop alerts while I am away" });
    expect(narrowed).toMatchObject({ status: "applied" });
    evidence.push({ case: "push-policy-privacy-tap", widened: widened.status, narrowed: narrowed.status });
  });

  it("keeps thinking budgets and image visibility Global-only during real SDK admission", async () => {
    const f = await setup();
    const globalPath = join(f.agentDir, "settings.json");
    const global = JSON.parse(await readFile(globalPath, "utf8"));
    await writeFile(globalPath, JSON.stringify({ ...global, thinkingBudgets: { high: 4096 }, images: { blockImages: true } }));
    await f.project({ thinkingBudgets: { high: 8 }, images: { blockImages: false } });
    const slot = await f.create();
    expect(slot.runtime.session.settingsManager.getThinkingBudgets()).toEqual({ high: 4096 });
    expect(slot.runtime.session.settingsManager.getBlockImages()).toBe(true);
    const rows = (await f.resolve(slot, ["model.thinkingBudgets", "context.images.block"])).keys;
    expect(rows.find(row => row.key === "model.thinkingBudgets")?.value).toEqual({ high: 4096 });
    expect(rows.find(row => row.key === "context.images.block")?.value).toBe(true);
  });

  it("a Session compaction budget beats Project, and after its unset the Project budget reaches both the real SDK threshold and operation projection", async () => {
    const f = await setup();
    const slot = await f.create();
    const reserve = (op: "set" | "unset") => f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
      changes: [{ key: "context.compaction.reserveTokens", layer: "session", op, ...(op === "set" ? { value: 2048 } : {}) }],
    });
    await reserve("set");
    await f.project({ compaction: { reserveTokens: 4096 } });
    await f.attempts(slot);
    const read = () => ({ sdk: slot.runtime.session.settingsManager.getCompactionSettings().reserveTokens,
      projected: slot.snapshot().compactionPolicy?.next.reserveTokens });
    const overriding = read();
    await reserve("unset");
    await f.attempts(slot);
    const inherited = read();
    evidence.push({ case: "single compaction precedence", observed: { overriding, inherited } });
    expect({ overriding, inherited }).toEqual({ overriding: { sdk: 2048, projected: 2048 }, inherited: { sdk: 4096, projected: 4096 } });
  });

  it("SDK Project writes preserve ignored fields without admitting them", async () => {
    const f = await setup();
    const ignored = { defaultTools: ["write"], futureOwnedField: { keep: "untouched" } };
    await f.project({ ...ignored, packages: [] });
    const slot = await f.create();
    const manager = slot.runtime.session.settingsManager;
    manager.setProjectPackages(["./fixture-package"]);
    await manager.flush();
    const raw = JSON.parse(await readFile(join(f.cwd, ".pi", "settings.json"), "utf8"));
    const admitted = manager.getProjectSettings();
    evidence.push({ case: "SDK locked projection write", raw, admitted });
    expect(raw).toMatchObject({ ...ignored, packages: ["./fixture-package"] });
    expect(admitted).not.toHaveProperty("defaultTools");
    expect(admitted).not.toHaveProperty("futureOwnedField");
  });

  it.each([
    { defaultProvider: "test-faux" },
    { defaultModel: "faux-1" },
    { defaultProvider: 17, defaultModel: "faux-1" },
  ])("refuses an invalid Project model reference instead of inheriting Global: %j", async invalid => {
    const f = await setup();
    await f.project(invalid);
    await expect(f.create()).rejects.toMatchObject({ code: "conflict" });
    evidence.push({ case: "invalid Project model refused", fields: Object.keys(invalid) });
  });

  it("refuses an unavailable Project model instead of admitting the SDK fallback", async () => {
    const f = await setup();
    await f.project({ defaultProvider: f.model.provider, defaultModel: "missing-project-model" });
    await expect(f.create()).rejects.toMatchObject({ code: "conflict" });
    evidence.push({ case: "unavailable Project model refused" });
  });

  it("an explicit model override beats the Project model before and after cold resume, and after Project removal", async () => {
    const f = await setup();
    const slot = await f.create();
    await f.service.invoke(f.client, "settings.change", {
      commandId: randomUUID(), target: { kind: "session", sessionId: slot.id },
      fence: { runtimeGeneration: slot.snapshot().runtimeGeneration, model: slot.snapshot().model },
      changes: [{ key: "model.ref[role=chat]", layer: "session", op: "set", value: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID } }],
    });
    await f.project({ defaultProvider: f.model.provider, defaultModel: f.model.id });
    const observed: string[] = [];
    const respond = () => (_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
      observed.push(model.id); return fauxAssistantMessage("model admitted");
    };
    f.faux.setResponses([respond(), respond(), respond()]);
    await slot.prompt("Read the Project model");
    await waitFor(() => slot.snapshot().configurationBlocker === null, "first model request settled");
    const cold = await f.restart();
    const resumed = await cold.acquire(slot.id);
    await resumed.prompt("Read the Project model after cold resume");
    await waitFor(() => resumed.snapshot().configurationBlocker === null, "cold model request settled");
    await f.project({});
    await resumed.prompt("Read the retained Session override");
    await waitFor(() => resumed.snapshot().configurationBlocker === null, "unmasked model request settled");
    evidence.push({ case: "cold inactive model override", observed });
    expect(observed).toEqual([TASK_REASONING_MODEL_ID, TASK_REASONING_MODEL_ID, TASK_REASONING_MODEL_ID]);
  });

  it.each(["seed", "explicit"])("Project model and the Home worker %s at the first real request: the seed loses, an explicit Home model wins", async mode => {
    const f = await setup();
    const taskId = `three-layer-${mode}-worker`;
    await f.project({ defaultProvider: f.model.provider, defaultModel: f.model.id });
    await releaseHome(f.registry);
    await setModelQueue(f.dependencies, "worker", [{ provider: f.model.provider, id: TASK_REASONING_MODEL_ID }]);
    const observed: string[] = [];
    const workerTurn = (context: TranscriptContext) => context.messages.some(message => message.role === "system"
      && getSystemMessageText(message).includes("This is a finite Home task"));
    f.faux.setResponses(Array.from({ length: 4 }, () => (context, _options, _state, model) => {
      if (workerTurn(context)) {
        observed.push(model.id);
        return fauxAssistantMessage([reportCall("three-layer-worker")], { stopReason: "toolUse" });
      }
      const messages = droppingAnyTurnFrame(context.messages);
      const current = messages.slice(messages.findLastIndex(message => message.role === "user"));
      return current.some(message => message.role === "toolResult" && message.toolName === "delegate")
        ? fauxAssistantMessage("Delegation accepted")
        : fauxAssistantMessage([fauxToolCall("delegate", {
          parent: "standalone", taskId, intent: "Finite model precedence check", target: f.cwd,
          ...(mode === "explicit" ? { model: { provider: f.model.provider, id: TASK_REASONING_MODEL_ID }, reason: "Test explicit task model against Project" } : {}),
        })], { stopReason: "toolUse" });
    }));
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the model precedence check");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn settled");
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(taskId)).lifecycle === "terminal", "worker terminal");
    evidence.push({ case: `worker ${mode} admission Project precedence`, observed, projectModel: f.model.id });
    expect(observed).toEqual([mode === "explicit" ? TASK_REASONING_MODEL_ID : f.model.id]);
  });

  it.each(["seed", "explicit"])("Project thinking and the Home worker's %s thinking at the first real request: the seed loses, an explicit Home thinking wins", async mode => {
    const f = await setup();
    const taskId = `three-layer-${mode}-worker-thinking`;
    const reasoning = { provider: f.model.provider, id: TASK_REASONING_MODEL_ID };
    await f.project({ defaultProvider: reasoning.provider, defaultModel: reasoning.id, defaultThinkingLevel: "low" });
    await releaseHome(f.registry);
    await setModelQueue(f.dependencies, "worker", [reasoning]);
    await f.service.invoke(f.client, "settings.change", { commandId: randomUUID(), target: { kind: "home" },
      changes: [{ key: "model.thinking[role=worker]", layer: "session", op: "set", value: "high" }] });
    const observed: unknown[] = [];
    const workerTurn = (context: TranscriptContext) => context.messages.some(message => message.role === "system"
      && getSystemMessageText(message).includes("This is a finite Home task"));
    f.faux.setResponses(Array.from({ length: 4 }, () => (context, options) => {
      if (workerTurn(context)) {
        observed.push(options?.reasoning);
        return fauxAssistantMessage([reportCall("three-layer-worker-thinking")], { stopReason: "toolUse" });
      }
      const messages = droppingAnyTurnFrame(context.messages);
      const current = messages.slice(messages.findLastIndex(message => message.role === "user"));
      return current.some(message => message.role === "toolResult" && message.toolName === "delegate")
        ? fauxAssistantMessage("Delegation accepted")
        : fauxAssistantMessage([fauxToolCall("delegate", {
          parent: "standalone", taskId, intent: "Finite thinking precedence check", target: f.cwd,
          ...(mode === "explicit" ? { model: reasoning, thinking: "medium", reason: "Test explicit task thinking against Project" } : {}),
        })], { stopReason: "toolUse" });
    }));
    const home = await f.registry.acquire(f.home.sessionId);
    await home.prompt("Delegate the thinking precedence check");
    await waitFor(() => home.snapshot().configurationBlocker === null, "Home delegation turn settled");
    await waitFor(async () => (await homeOwnerOf(f.registry).taskStatus(taskId)).lifecycle === "terminal", "worker terminal");
    evidence.push({ case: `worker ${mode} thinking Project precedence`, observed });
    expect(observed).toEqual([mode === "explicit" ? "medium" : "low"]);
  });
});
