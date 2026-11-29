import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_MODEL, SCRIPTED_MODEL, SCRIPTED_PROVIDER, startGatewayProcess, type GatewayProcess, type ProcessClient } from "../../../../test-support/gateway-process.js";
import { waitFor } from "../../../../test-support/wait-for.js";

const gateways: GatewayProcess[] = [];
afterEach(async () => { await Promise.all(gateways.splice(0).map((gateway) => gateway.dispose())); });

async function ok(client: ProcessClient, method: string, params: Record<string, unknown>): Promise<any> {
  const response = await client.request(method, params);
  expect(response.ok, `${method}: ${JSON.stringify(response)}`).toBe(true);
  return response.result;
}

async function open(client: ProcessClient, sessionId: string): Promise<Record<string, any>> {
  const opened = await ok(client, "session.open", { sessionId });
  await ok(client, "session.sync", { sessionId, syncToken: opened.syncToken });
  return opened.session;
}

async function started(): Promise<{ gateway: GatewayProcess; phone: ProcessClient; mac: ProcessClient }> {
  const gateway = await startGatewayProcess({ settings: { defaultTools: ["+codemode"] } });
  gateways.push(gateway);
  const phone = await gateway.connect({ token: (await gateway.pair("Fixture iPhone")).token });
  return { gateway, phone, mac: await gateway.connect() };
}

const script = (code: string, id: string, reply: string) => [
  () => ({ toolCalls: [{ id, name: "codemode", arguments: { code } }] }),
  () => ({ chunks: [reply] }),
];
const run = (args: Record<string, unknown>) => `return JSON.stringify(await tools.iphone_shortcut_run(${JSON.stringify(args)}));`;

function toolText(session: Record<string, any>, id: string): string {
  const result = session.transcript.find((item: Record<string, any>) => item.role === "toolResult" && item.toolCallId === id);
  expect(result, `tool result ${id}`).toBeDefined();
  return JSON.stringify(result.content);
}

async function settled(client: ProcessClient, sessionId: string, reply: string): Promise<Record<string, any>> {
  return await waitFor(async () => {
    const session = await open(client, sessionId);
    return session.phase === "idle" && JSON.stringify(session.transcript).includes(reply) ? session : undefined;
  }, `the turn ending in "${reply}" settled`);
}

describe("iPhone shortcuts through device.v1 on a real Gateway process", () => {
  it("runs a shortcut on the paired iPhone once approved, and refuses foreign, repeated and late results", async () => {
    const { gateway, mac } = await started();
    const phoneToken = (await gateway.pair("Fixture iPhone 2")).token;
    let phone = await gateway.connect({ token: phoneToken });
    expect((await ok(phone, "system.info", {})).capabilities).toContain("device.v1");
    const manifest = await mac.request("device.manifest", { commandId: "manifest-from-mac", appBuild: "1", capabilities: ["shortcut.run"] });
    expect(manifest.ok, "a Mac-local connection is not a phone").toBe(false);
    await ok(phone, "device.manifest", { commandId: "manifest-phone-1", appBuild: "1", capabilities: ["shortcut.list", "shortcut.run"] });
    const { sessionId } = await ok(mac, "session.create", { commandId: "iphone-session", cwd: gateway.cwd });
    await open(mac, sessionId);
    await open(phone, sessionId);

    gateway.provider.script(script(run({ name: "Toggle Dark Mode", device: "iphone" }), "run-1", "First run handled."));
    await ok(mac, "session.prompt", { commandId: "iphone-prompt-1", sessionId, text: "Toggle dark mode." });
    const card = await waitFor(async () => (await open(phone, sessionId)).extensionPresentation?.pendingInteractions?.[0], "the first-use card");
    expect(card.review.items[0]).toMatchObject({ exact: "Toggle Dark Mode" });
    expect(phone.events.filter((event) => event.topic === "device.invoke"), "nothing runs before the tap").toEqual([]);
    await ok(phone, "extension.respond", { commandId: "iphone-tap-1", sessionId, interactionId: card.id, hostEpoch: card.hostEpoch,
      presentationRevision: card.presentationRevision, value: { digest: card.review.digest, approved: true } });
    const invoke = await waitFor(async () => phone.events.find((event) => event.topic === "device.invoke")?.payload, "the device.invoke event");
    const intruder = await gateway.connect({ token: (await gateway.pair("Other iPhone")).token });
    expect((await intruder.request("device.result", { commandId: "result-intruder", invocationId: invoke.invocationId, outcome: "ok", text: "forged" })).error?.code).toBe("not_found");
    expect(invoke).toMatchObject({ capabilityId: "shortcut.run", input: { name: "Toggle Dark Mode" } });
    expect(Date.parse(invoke.deadline)).toBeGreaterThan(Date.now());
    const foreign = await mac.request("device.result", { commandId: "result-foreign", invocationId: invoke.invocationId, outcome: "ok", text: "forged" });
    expect(foreign.ok).toBe(false);
    await phone.close();
    phone = await gateway.connect({ token: phoneToken });
    await ok(phone, "device.manifest", { commandId: "manifest-phone-2", appBuild: "1", capabilities: ["shortcut.list", "shortcut.run"] });
    await ok(phone, "device.result", { commandId: "result-1", invocationId: invoke.invocationId, outcome: "ok", text: "Dark mode is on" });
    const repeated = await phone.request("device.result", { commandId: "result-1-again", invocationId: invoke.invocationId, outcome: "ok", text: "again" });
    expect(repeated.error?.code).toBe("not_found");
    let session = await settled(phone, sessionId, "First run handled.");
    expect(toolText(session, "run-1")).toContain("Dark mode is on");
    expect(toolText(session, "run-1")).not.toContain("forged");

    gateway.provider.script(script(run({ name: "Toggle Dark Mode", device: "iphone" }), "run-2", "Second run handled."));
    await ok(mac, "session.prompt", { commandId: "iphone-prompt-2", sessionId, text: "Again." });
    const second = await waitFor(async () => phone.events.filter((event) => event.topic === "device.invoke")[0]?.payload, "the second invoke, with no second card");
    await ok(phone, "device.result", { commandId: "result-2", invocationId: second.invocationId, outcome: "ok" });
    session = await settled(phone, sessionId, "Second run handled.");
    expect(toolText(session, "run-2")).toContain("no output");

    gateway.provider.script(script(run({ name: "Toggle Dark Mode", device: "iphone", timeoutSeconds: 1 }), "run-3", "Third run handled."));
    await ok(mac, "session.prompt", { commandId: "iphone-prompt-3", sessionId, text: "Once more." });
    const third = await waitFor(async () => phone.events.filter((event) => event.topic === "device.invoke")[1]?.payload, "the third invoke");
    session = await settled(phone, sessionId, "Third run handled.");
    expect(toolText(session, "run-3")).toContain("unknown");
    const late = await phone.request("device.result", { commandId: "result-3-late", invocationId: third.invocationId, outcome: "ok", text: "late" });
    expect(late.error?.code).toBe("not_found");
    expect(gateway.provider.errors).toEqual([]);
  });

  it("fails fast without a connected iPhone and runs Mac shortcuts through the shortcuts command", async () => {
    const { gateway } = await started();
    const bin = join(gateway.root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "shortcuts"), [
      "#!/bin/sh",
      "if [ \"$1\" = list ]; then printf 'Tron · List Shortcuts\\nMake GIF\\n'; exit 0; fi",
      "out=''; inp=''; while [ $# -gt 0 ]; do case \"$1\" in -o) out=\"$2\"; shift;; -i) inp=\"$2\"; shift;; esac; shift; done",
      "printf 'made from %s' \"$(cat \"$inp\")\" > \"$out\"",
    ].join("\n"));
    await chmod(join(bin, "shortcuts"), 0o755);
    await gateway.restart({ environment: { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` } });
    const mac = await gateway.connect();
    const { sessionId } = await ok(mac, "session.create", { commandId: "mac-session", cwd: gateway.cwd });
    await open(mac, sessionId);
    const startedAt = Date.now();
    gateway.provider.script(script(run({ name: "Start Timer", device: "iphone" }), "phone-absent", "Absent handled."));
    await ok(mac, "session.prompt", { commandId: "mac-prompt-1", sessionId, text: "Start a timer." });
    let session = await settled(mac, sessionId, "Absent handled.");
    expect(toolText(session, "phone-absent")).toContain("unavailable");
    expect(toolText(session, "phone-absent"), "the fixed wake push was attempted and its admission reported").toContain("Push to open Tron: unavailable");
    expect(Date.now() - startedAt).toBeLessThan(15_000);

    gateway.provider.script(script("return JSON.stringify(await tools.iphone_shortcuts_list({ device: \"mac\" }));", "mac-list", "List handled."));
    await ok(mac, "session.prompt", { commandId: "mac-prompt-2", sessionId, text: "List shortcuts." });
    session = await settled(mac, sessionId, "List handled.");
    expect(toolText(session, "mac-list")).toContain("Make GIF");
    expect(gateway.provider.errors).toEqual([]);
  });

  it("delivers Tell Tron to Home once as an attributed, untrusted message and refuses non-phone senders", async () => {
    const { gateway, phone, mac } = await started();
    const { sessionId: homeId } = await ok(phone, "home.designate", { commandId: "tell-designate", model: { provider: SCRIPTED_PROVIDER, id: SCRIPTED_MODEL } });
    await ok(phone, "settings.change", { commandId: "tell-background-queue", target: { kind: "home" }, changes: [
      { key: "model.queue[role=background]", layer: "session", op: "set", value: [`${SCRIPTED_PROVIDER}/${BACKGROUND_MODEL}`] },
    ] });
    gateway.provider.answerModel(BACKGROUND_MODEL, () => ({ chunks: ["Memory line."] }));
    gateway.provider.script([() => ({ chunks: ["Home is ready."] })]);
    await ok(phone, "home.prompt", { commandId: "tell-bootstrap", text: "Initialize this Home conversation." });
    await settled(phone, homeId, "Home is ready.");

    expect((await mac.request("device.event", { commandId: "tell-from-mac", event: "Mac", payload: "x" })).ok).toBe(false);
    gateway.provider.script([() => ({ chunks: ["Noted Ali's message."] })]);
    const accepted = await ok(phone, "device.event", { commandId: "tell-event-1", event: "Messages notification", payload: "Ali: dinner at 7?" });
    expect(await ok(phone, "device.event", { commandId: "tell-event-1", event: "Messages notification", payload: "Ali: dinner at 7?" })).toEqual(accepted);
    const home = await settled(phone, homeId, "Noted Ali's message.");
    const delivered = home.transcript.filter((item: Record<string, any>) => item.kind === "customMessage" && item.customType === "tron.home-trigger.v1");
    expect(delivered).toHaveLength(1);
    expect(JSON.stringify(delivered[0].content)).toContain("Ali: dinner at 7?");
    expect(JSON.stringify(delivered[0].content)).toContain("authority: none");
    expect(delivered[0].details.trigger).toMatchObject({ kind: "device", title: "Messages notification" });
    const requests = gateway.provider.requests.filter((request) => request.model === SCRIPTED_MODEL && JSON.stringify(request.messages).includes("Ali: dinner at 7?"));
    expect(requests).toHaveLength(1);
    expect(gateway.provider.errors).toEqual([]);
  });
});
