import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_MODEL, SCRIPTED_MODEL, SCRIPTED_PROVIDER, startGatewayProcess, type GatewayProcess, type ProcessClient } from "../../../../test-support/gateway-process.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { DeviceEventInbox } from "../../../modules/iphone/device-events.js";
import { GatewayError } from "../../../errors.js";
import type { InputMessage } from "../../../kernel/host/input-admission.js";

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
    expect(Number.isFinite(Date.parse(invoke.deadline))).toBe(true);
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
    const gone = await gateway.connect({ token: (await gateway.pair("Closed iPhone")).token });
    await ok(gone, "device.manifest", { commandId: "manifest-gone", appBuild: "1", capabilities: ["shortcut.list", "shortcut.run"] });
    await gone.close();
    const { sessionId } = await ok(mac, "session.create", { commandId: "mac-session", cwd: gateway.cwd });
    await open(mac, sessionId);
    gateway.provider.script(script(run({ name: "Start Timer", device: "iphone" }), "phone-absent", "Absent handled."));
    await ok(mac, "session.prompt", { commandId: "mac-prompt-1", sessionId, text: "Start a timer." });
    let session = await settled(mac, sessionId, "Absent handled.");
    expect(toolText(session, "phone-absent")).toContain("unavailable");
    expect(session.extensionPresentation.pendingInteractions, "a closed iPhone raises no approval card").toEqual([]);
    expect(toolText(session, "phone-absent"), "the fixed wake push was attempted and its admission reported").toContain("Push to open Tron: unavailable");

    gateway.provider.script(script("return JSON.stringify(await tools.iphone_shortcuts_list({ device: \"mac\" }));", "mac-list", "List handled."));
    await ok(mac, "session.prompt", { commandId: "mac-prompt-2", sessionId, text: "List shortcuts." });
    session = await settled(mac, sessionId, "List handled.");
    expect(toolText(session, "mac-list")).toContain("Make GIF");
    expect(gateway.provider.errors).toEqual([]);
  });

  it("captures the iPhone screen only while the device hosts screen.capture, and surfaces the device's refusal with no image", async () => {
    const { gateway, phone, mac } = await started();
    const capture = (id: string, reply: string) => script("const shot = await tools.iphone_screen_capture({}); if (shot.image) image(shot.image); return shot.text;", id, reply);
    const { sessionId } = await ok(mac, "session.create", { commandId: "capture-session", cwd: gateway.cwd });
    await open(mac, sessionId);
    await ok(phone, "device.manifest", { commandId: "capture-manifest-off", appBuild: "1", capabilities: ["shortcut.run"] });
    gateway.provider.script(capture("capture-absent", "Absent handled."));
    await ok(mac, "session.prompt", { commandId: "capture-prompt-1", sessionId, text: "Look." });
    let session = await settled(mac, sessionId, "Absent handled.");
    expect(toolText(session, "capture-absent")).toContain("unavailable");
    expect(phone.events.filter((event) => event.topic === "device.invoke"), "nothing is sent without the capability").toEqual([]);

    await ok(phone, "device.manifest", { commandId: "capture-manifest-on", appBuild: "1", capabilities: ["shortcut.run", "screen.capture"] });
    gateway.provider.script(capture("capture-ok", "Seen."));
    await ok(mac, "session.prompt", { commandId: "capture-prompt-2", sessionId, text: "Look again." });
    const shot = await waitFor(async () => phone.events.find((event) => event.topic === "device.invoke")?.payload, "the capture invoke");
    expect(shot).toMatchObject({ capabilityId: "screen.capture", input: {} });
    const forged = await phone.request("device.result", { commandId: "capture-bad", invocationId: shot.invocationId, outcome: "ok", image: { mimeType: "text/html", data: "PGI+" } });
    expect(forged.error?.code).toBe("invalid_request");
    await ok(phone, "device.result", { commandId: "capture-result-ok", invocationId: shot.invocationId, outcome: "ok", image: { mimeType: "image/png", data: "iVBORw0KGgo=" } });
    session = await settled(mac, sessionId, "Seen.");
    expect(JSON.parse(toolText(session, "capture-ok")), "the script receives the picture and shows it").toContainEqual(expect.objectContaining({ type: "image", mimeType: "image/png", blobId: expect.any(String) }));

    gateway.provider.script(capture("capture-off", "Refusal handled."));
    await ok(mac, "session.prompt", { commandId: "capture-prompt-3", sessionId, text: "Once more." });
    const late = await waitFor(async () => phone.events.filter((event) => event.topic === "device.invoke")[1]?.payload, "the invoke after the toggle went off");
    await ok(phone, "device.result", { commandId: "capture-result-off", invocationId: late.invocationId, outcome: "refused", text: "Let Tron see this screen is off." });
    session = await settled(mac, sessionId, "Refusal handled.");
    expect(toolText(session, "capture-off")).toContain("refused: Let Tron see this screen is off.");
    expect(toolText(session, "capture-off")).not.toContain("image");

    gateway.provider.script(capture("capture-regrant", "Regrant handled."));
    await ok(mac, "session.prompt", { commandId: "capture-prompt-4", sessionId, text: "Look once more." });
    const pending = await waitFor(async () => phone.events.filter(event => event.topic === "device.invoke")[2]?.payload, "the pending capture");
    await ok(phone, "device.manifest", { commandId: "withdraw", appBuild: "1", capabilities: ["shortcut.run"] });
    await ok(phone, "device.manifest", { commandId: "screen-regrant", appBuild: "1", capabilities: ["shortcut.run", "screen.capture"] });
    const stale = await phone.request("device.result", { commandId: "old-shot", invocationId: pending.invocationId, outcome: "ok", image: { mimeType: "image/jpeg", data: "/9j/" } });
    expect(stale.error?.code).toBe("not_found");
    session = await settled(mac, sessionId, "Regrant handled.");
    expect(toolText(session, "capture-regrant")).toContain("unavailable");
    expect(toolText(session, "capture-regrant")).not.toContain("image");
    expect(gateway.provider.errors).toEqual([]);
  });

  it("captures the whole screen through the broadcast extension's own connection, beside the app's capabilities on the same iPhone", async () => {
    const { gateway, mac } = await started();
    const token = (await gateway.pair("Broadcasting iPhone")).token;
    const app = await gateway.connect({ token });
    const broadcast = await gateway.connect({ token });
    await ok(app, "device.manifest", { commandId: "app-manifest", appBuild: "1", capabilities: ["shortcut.list", "screen.capture"] });
    await ok(broadcast, "device.manifest", { commandId: "broadcast-manifest", appBuild: "1", capabilities: ["screen.broadcast"] });
    const { sessionId } = await ok(mac, "session.create", { commandId: "broadcast-session", cwd: gateway.cwd });
    await open(mac, sessionId);

    gateway.provider.script(script("return (await tools.iphone_screen_capture({})).text;", "broadcast-capture", "Whole screen seen."));
    await ok(mac, "session.prompt", { commandId: "broadcast-prompt-1", sessionId, text: "Look at the phone." });
    const shot = await waitFor(async () => broadcast.events.find((event) => event.topic === "device.invoke")?.payload, "the broadcast invoke");
    expect(shot).toMatchObject({ capabilityId: "screen.broadcast", input: {} });
    const crossed = await app.request("device.result", { commandId: "wrong-capture-client", invocationId: shot.invocationId, outcome: "ok", image: { mimeType: "image/jpeg", data: "/9j/" } });
    expect(crossed.error?.code, "the paired app cannot answer for the broadcast connection").toBe("not_found");
    await ok(broadcast, "device.result", { commandId: "broadcast-result", invocationId: shot.invocationId, outcome: "ok", image: { mimeType: "image/jpeg", data: "/9j/" } });
    let session = await settled(mac, sessionId, "Whole screen seen.");
    expect(toolText(session, "broadcast-capture")).toContain("the iPhone's whole screen");
    expect(app.events.filter((event) => event.topic === "device.invoke"), "the app is not asked while the broadcast runs").toEqual([]);

    gateway.provider.script(script("return JSON.stringify(await tools.iphone_shortcuts_list({ device: \"iphone\" }));", "app-list", "List handled."));
    await ok(mac, "session.prompt", { commandId: "broadcast-prompt-2", sessionId, text: "List shortcuts." });
    const list = await waitFor(async () => app.events.find((event) => event.topic === "device.invoke")?.payload, "the app still hosts its shortcuts beside the broadcast");
    expect(list.capabilityId).toBe("shortcut.list");
    const smuggled = await app.request("device.result", { commandId: "shortcut-image", invocationId: list.invocationId, outcome: "ok", image: { mimeType: "image/jpeg", data: "/9j/" } });
    expect(smuggled.error?.code).toBe("invalid_request");
    await ok(app, "device.result", { commandId: "app-list-result", invocationId: list.invocationId, outcome: "ok", text: "Make GIF" });
    session = await settled(mac, sessionId, "List handled.");
    expect(toolText(session, "app-list")).toContain("Make GIF");

    gateway.provider.script(script("return (await tools.iphone_screen_capture({})).text;", "broadcast-replace", "Replacement handled."));
    await ok(mac, "session.prompt", { commandId: "broadcast-prompt-3", sessionId, text: "Look again." });
    const old = await waitFor(async () => broadcast.events.filter(event => event.topic === "device.invoke")[1]?.payload, "the displaced broadcast");
    const replacement = await gateway.connect({ token });
    await ok(replacement, "device.manifest", { commandId: "new-broadcast", appBuild: "1", capabilities: ["screen.broadcast"] });
    for (const [index, client] of [broadcast, replacement].entries()) {
      const late = await client.request("device.result", { commandId: `displaced-${index}`, invocationId: old.invocationId, outcome: "ok", image: { mimeType: "image/jpeg", data: "/9j/" } });
      expect(late.error?.code).toBe("not_found");
    }
    session = await settled(mac, sessionId, "Replacement handled.");
    expect(toolText(session, "broadcast-replace")).toContain("unavailable");

    gateway.provider.script(script("return (await tools.iphone_screen_capture({})).text;", "broadcast-drop", "Disconnect handled."));
    await ok(mac, "session.prompt", { commandId: "broadcast-prompt-4", sessionId, text: "Look once more." });
    await waitFor(async () => replacement.events.find(event => event.topic === "device.invoke"), "the new broadcast");
    await replacement.close();
    session = await settled(mac, sessionId, "Disconnect handled.");
    expect(toolText(session, "broadcast-drop")).toContain("unavailable");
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
    expect(delivered[0].details.inbound, "the typed device event the app draws").toEqual({ kind: "device", event: "Messages notification", payload: "Ali: dinner at 7?" });
    const requests = gateway.provider.requests.filter((request) => request.model === SCRIPTED_MODEL && JSON.stringify(request.messages).includes("Ali: dinner at 7?"));
    expect(requests).toHaveLength(1);
    expect(gateway.provider.errors).toEqual([]);
  });

  it.each(["first wake", "file fault", "text first, directory faults, recovery", "parallel", "file replaced during sync"] as const)("runs Home tool calls only after syncing the chapter file and directory (%s)", async mode => {
    const { gateway, phone } = await started();
    const tag = mode.replace(/[^a-z]+/gu, "-");
    const effects = join(gateway.cwd, "effects");
    await writeFile(effects, "");
    const { sessionId: homeId } = await ok(phone, "home.designate", { commandId: `sync-${tag}-designate`, model: { provider: SCRIPTED_PROVIDER, id: SCRIPTED_MODEL } });
    const fileFlag = join(gateway.tronHome, "test-fail-chapter-fsync");
    const directoryFlag = join(gateway.tronHome, "test-fail-chapter-directory-fsync");
    if (mode === "file fault") await writeFile(fileFlag, "");
    if (mode === "file replaced during sync") await writeFile(join(gateway.tronHome, "test-replace-chapter-during-sync"), "");
    const results: string[] = [];
    let attempt = 0;
    const effect = (id: string) => ({ id, name: "bash", arguments: { command: `printf x >> ${effects}` } });
    gateway.provider.answerModel(SCRIPTED_MODEL, request => {
      const body = JSON.stringify(request.messages);
      const last = request.messages.at(-1);
      if (last?.role === "tool") {
        const tail = request.messages.slice(request.messages.findLastIndex(message => message.role === "assistant") + 1);
        results.push(...tail.filter(message => message.role === "tool").map(message => JSON.stringify(message.content)));
        if (mode === "text first, directory faults, recovery" && JSON.stringify(last.content).includes("did not run")) {
          if (++attempt === 2) rmSync(directoryFlag);
          return { toolCalls: [effect(`retry-${attempt}`)] };
        }
        return { chunks: ["Done."] };
      }
      if (body.includes("SYNC-EFFECT")) return { toolCalls: mode === "parallel" ? [effect("parallel-1"), effect("parallel-2")] : [effect("effect-1")] };
      return { chunks: ["Noted."] };
    });
    if (mode === "text first, directory faults, recovery") {
      await ok(phone, "device.event", { commandId: `sync-${tag}-text`, event: "Text", payload: "SYNC-TEXT" });
      await waitFor(async () => (await open(phone, homeId)).transcript.some((item: Record<string, any>) => item.role === "assistant") || undefined, "the text-only wake wrote the chapter");
      await writeFile(directoryFlag, "");
    }
    await ok(phone, "device.event", { commandId: `sync-${tag}-effect`, event: "Effect", payload: "SYNC-EFFECT" });
    const expectedResults = mode === "parallel" ? 2 : mode === "text first, directory faults, recovery" ? 3 : 1;
    await waitFor(() => results.length >= expectedResults || undefined, "the tool calls returned");
    const chapter = await open(phone, homeId);
    expect(chapter.transcript.some((item: Record<string, any>) => item.role === "user"), "no user message: the chapter began with a wake").toBe(false);
    const expectedRefusals = { "first wake": 0, "file fault": 1, "text first, directory faults, recovery": 2, parallel: 0, "file replaced during sync": 1 }[mode];
    const refused = await waitFor(async () => {
      const reasons = (await gateway.log()).filter(record => record.event === "home.tool-call-refused").map(record => String(record.reason));
      return reasons.length >= expectedRefusals ? reasons : undefined;
    }, "the refusals are logged");
    expect(refused).toHaveLength(expectedRefusals);
    if (mode === "first wake") {
      expect(await readFile(effects, "utf8")).toBe("x");
      expect(results[0]).not.toContain("did not run");
    } else if (mode === "file replaced during sync") {
      expect(await readFile(effects, "utf8"), "a call whose chapter file was replaced while it was synced does not run").toBe("");
      expect(results[0]).toContain("(changed)");
      expect(refused[0]).toMatch(/^changed/u);
    } else if (mode === "file fault") {
      expect(await readFile(effects, "utf8"), "a call whose chapter file did not sync does not run").toBe("");
      expect(results[0]).toContain("file-sync-failed");
      expect(refused.some(reason => reason.startsWith("file-sync-failed"))).toBe(true);
    } else if (mode === "parallel") {
      expect(await readFile(effects, "utf8"), "both parallel calls ran").toBe("xx");
      expect(results.every(result => !result.includes("did not run")), "neither parallel call was refused").toBe(true);
    } else {
      expect(results.slice(0, 2).every(result => result.includes("directory-sync-failed")), "both calls made while the directory could not sync were refused").toBe(true);
      expect(await readFile(effects, "utf8"), "only the call after recovery ran").toBe("x");
      expect(refused.filter(reason => reason.startsWith("directory-sync-failed"))).toHaveLength(2);
    }
  });

  it.each(["distinct id", "reused prior id"] as const)("dispatches nothing when Pi cannot append the assistant entry that requests a Home tool call (%s)", async mode => {
    const { gateway, phone } = await started();
    const tag = mode.replace(/[^a-z]+/gu, "-");
    const prior = join(gateway.cwd, "prior"), second = join(gateway.cwd, "second");
    await writeFile(prior, ""); await writeFile(second, "");
    const { sessionId: homeId } = await ok(phone, "home.designate", { commandId: `append-${tag}-designate`, model: { provider: SCRIPTED_PROVIDER, id: SCRIPTED_MODEL } });
    const toolRequests: string[] = [];
    const call = (id: string, file: string) => ({ id, name: "bash", arguments: { command: `printf x >> ${file}` } });
    gateway.provider.answerModel(SCRIPTED_MODEL, request => {
      const body = JSON.stringify(request.messages);
      if (request.messages.at(-1)?.role === "tool") { toolRequests.push(body.includes("APPEND-SECOND") ? "second" : "prior"); return { chunks: ["Done."] }; }
      if (body.includes("APPEND-SECOND")) return { toolCalls: [call(mode === "reused prior id" ? "call-prior" : "call-second", second)] };
      if (body.includes("APPEND-PRIOR")) return { toolCalls: [call("call-prior", prior)] };
      return { chunks: ["Noted."] };
    });
    await ok(phone, "device.event", { commandId: `append-${tag}-prior`, event: "Prior", payload: "APPEND-PRIOR" });
    await waitFor(() => toolRequests.includes("prior") || undefined, "the prior call ran");
    await waitFor(async () => (await open(phone, homeId)).phase === "idle" || undefined, "the prior wake settled");
    const faults = join(gateway.tronHome, "test-assistant-append-faults.log");
    await writeFile(join(gateway.tronHome, "test-fail-assistant-append"), second);
    await ok(phone, "device.event", { commandId: `append-${tag}-second`, event: "Second", payload: "APPEND-SECOND" });
    await waitFor(async () => (await readFile(faults, "utf8").catch(() => "")).length > 0 || undefined, "the assistant append failed");
    await waitFor(async () => (await open(phone, homeId)).phase === "idle" || undefined, "the failed wake ended");
    expect((await readFile(faults, "utf8")).trim().split("\n"), "exactly one assistant append failed").toHaveLength(1);
    expect(await readFile(second, "utf8"), "the call of the unsaved entry never ran").toBe("");
    expect(await readFile(prior, "utf8"), "the older entry's call was not run again").toBe("x");
    expect(toolRequests, "no tool result was ever returned for the failed wake").toEqual(["prior"]);
    expect((await gateway.log()).filter(record => record.event === "home.tool-call-refused"), "nothing reached the durability check").toEqual([]);
  });

  it("delivers a Tron update to Home as a typed event naming both revisions, its migrations and the released workers", async () => {
    const route = { homeId: "home", routeGeneration: 1, sessionId: "home-session", enabled: true };
    const inbox = new DeviceEventInbox(() => route, () => {}, async () => undefined);
    inbox.versionChanged({ from: "1111111", to: "2222222", migrations: ["m-42"], rolledBack: false, released: ["task-a"] });
    const delivered: InputMessage[] = [];
    await inbox.admit(route, "operation", "user", async (message) => { delivered.push(message); },
      async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 }));
    expect(delivered.map(message => message.details.inbound)).toEqual([{ kind: "tron-updated", from: "1111111", to: "2222222", rolledBack: false,
      migrations: ["m-42"], released: ["task-a"] }]);
  });

  it("keeps a Tell Tron event whose delivery was interrupted and delivers each event once afterwards", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      const inbox = new DeviceEventInbox(() => route, () => {}, async (id) => id === sessionId ? file : undefined);
      inbox.accept({ commandId: "event-1", event: "First", payload: "one" });
      inbox.accept({ commandId: "event-2", event: "Second", payload: "two" });
      const envelope = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      let line = 0;
      const persist = async (message: InputMessage) => {
        await appendFile(file, `${JSON.stringify({ type: "custom_message", id: `entry-${++line}`, parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
          customType: message.customType, content: message.content, details: message.details, display: true })}\n`);
      };
      const interrupted = inbox.admit(route, "operation-1", "user", async (message) => {
        if (line > 0) throw new Error("the admission stopped mid-delivery");
        await persist(message);
        await inbox.committed();
      }, envelope);
      await expect(interrupted).rejects.toThrow("the admission stopped mid-delivery");
      await inbox.committed();
      expect(inbox.pending(route), "the undelivered event is still owed").toBe(true);
      const delivered: string[] = [];
      await inbox.admit(route, "operation-2", "user", async (message) => { delivered.push(String(message.content)); await persist(message); }, envelope);
      await inbox.committed();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain("two");
      expect(inbox.pending(route)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a Tell Tron wake trigger that was returned but never sent, and sends it once later", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      const inbox = new DeviceEventInbox(() => route, () => {}, async (id) => id === sessionId ? file : undefined);
      inbox.accept({ commandId: "event-wake", event: "Only", payload: "solo" });
      const stopped = new AbortController();
      stopped.abort();
      const envelope = (signal: AbortSignal) => async () => ({ signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      await inbox.admit(route, "wake-1", "wake", async () => { throw new Error("nothing is appended for a lone wake trigger"); }, envelope(stopped.signal)).catch(() => undefined);
      await inbox.committed();
      expect(inbox.pending(route), "the abandoned trigger is still owed").toBe(true);
      const sent: string[] = [];
      await inbox.admit(route, "user-1", "user", async (message) => {
        sent.push(String(message.content));
        await appendFile(file, `${JSON.stringify({ type: "custom_message", id: "entry-1", parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
          customType: message.customType, content: message.content, details: message.details, display: true })}\n`);
      }, envelope(new AbortController().signal));
      await inbox.committed();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("solo");
      expect(inbox.pending(route)).toBe(false);
      await inbox.admit(route, "user-2", "user", async () => { throw new Error("a delivered event is never sent again"); }, envelope(new AbortController().signal));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not rerun empty Home wakes or reread the Home transcript while an owed event cannot be delivered", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      let wakes = 0, reads = 0;
      const inbox = new DeviceEventInbox(() => route, () => { wakes += 1; }, async (id) => { reads += 1; return id === sessionId ? file : undefined; });
      inbox.accept({ commandId: "event-full", event: "Too big for now", payload: "later" });
      expect(wakes).toBe(1);
      const full = async () => ({ signal: new AbortController().signal, tokens: 0, freshTokens: 0, bytes: 0, entries: 0 });
      const never = async () => { throw new Error("nothing fits, so nothing is appended"); };
      expect(inbox.pending(route, "wake")).toBe(true);
      expect(await inbox.admit(route, "wake-1", "wake", never, full)).toBeUndefined();
      await inbox.committed();
      expect(inbox.pending(route, "wake"), "an empty wake is not repeated within the cooldown").toBe(false);
      expect(inbox.pending(route, "user"), "a user turn still carries the owed event").toBe(true);
      for (const operationId of ["user-1", "user-2", "user-3"]) {
        await inbox.admit(route, operationId, "user", never, full);
        await inbox.committed();
      }
      expect(reads, "an event that was never handed out needs no transcript read").toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(wakes, "the owed event asks for one wake when the cooldown ends").toBe(2);
      expect(inbox.pending(route, "wake")).toBe(true);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never sends a wake trigger again after the same wake also delivered other owed events", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      const inbox = new DeviceEventInbox(() => route, () => {}, async (id) => id === sessionId ? file : undefined);
      inbox.accept({ commandId: "event-a", event: "First", payload: "alpha" });
      inbox.accept({ commandId: "event-b", event: "Second", payload: "beta" });
      const envelope = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      let line = 0;
      const persist = async (message: InputMessage) => {
        await appendFile(file, `${JSON.stringify({ type: "custom_message", id: `entry-${++line}`, parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
          customType: message.customType, content: message.content, details: message.details, display: true })}\n`);
      };
      const trigger = await inbox.admit(route, "wake-1", "wake", async (message) => { await persist(message); await inbox.committed(); }, envelope);
      expect(trigger).toBeDefined();
      await persist(trigger!.message);
      await inbox.committed();
      expect(inbox.pending(route, "user"), "both events were delivered").toBe(false);
      await inbox.admit(route, "user-1", "user", async () => { throw new Error("a delivered event is never sent again"); }, envelope);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends the empty-wake cooldown by waking Home even when the clock lags the timer, re-arms only after a change, and never cools down with nothing owed", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      let wakes = 0;
      const inbox = new DeviceEventInbox(() => route, () => { wakes += 1; }, async (id) => id === sessionId ? file : undefined);
      const full = async () => ({ signal: new AbortController().signal, tokens: 0, freshTokens: 0, bytes: 0, entries: 0 });
      const room = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      const never = async () => { throw new Error("nothing fits, so nothing is appended"); };

      inbox.accept({ commandId: "event-stuck", event: "Stuck", payload: "does not fit" });
      expect(await inbox.admit(route, "wake-1", "wake", never, full)).toBeUndefined();
      vi.setSystemTime(Date.now() - 5);
      vi.advanceTimersByTime(60_000);
      expect(wakes, "the cooldown ends with one wake").toBe(2);
      expect(inbox.pending(route, "wake"), "that wake is admitted even though the clock lags the timer").toBe(true);

      expect(await inbox.admit(route, "wake-2", "wake", never, full)).toBeUndefined();
      vi.advanceTimersByTime(10 * 60_000);
      expect(wakes, "an event that still does not fit is not retried on a timer").toBe(2);
      expect(inbox.pending(route, "wake")).toBe(false);
      expect(inbox.pending(route, "user"), "a user turn still carries it").toBe(true);
      await inbox.admit(route, "user-1", "user", never, full);
      expect(inbox.pending(route, "wake"), "an admission is a change: the next idle may wake again").toBe(true);

      const trigger = await inbox.admit(route, "wake-3", "wake", never, room);
      expect(trigger).toBeDefined();
      await appendFile(file, `${JSON.stringify({ type: "custom_message", id: "entry-1", parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
        customType: trigger!.message.customType, content: trigger!.message.content, details: trigger!.message.details, display: true })}\n`);
      expect(await inbox.admit(route, "wake-4", "wake", never, room), "nothing is owed after the delivered trigger").toBeUndefined();
      const before = wakes;
      inbox.accept({ commandId: "event-new", event: "New", payload: "fresh" });
      expect(wakes).toBe(before + 1);
      expect(inbox.pending(route, "wake"), "a wake that found nothing owed starts no cooldown").toBe(true);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not hand out an event again while the Home chapter file that would prove its delivery is not yet written", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      const inbox = new DeviceEventInbox(() => route, () => {}, async (id) => id === sessionId ? file : undefined);
      inbox.accept({ commandId: "event-unflushed", event: "Unflushed", payload: "only in memory" });
      const room = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      const trigger = await inbox.admit(route, "wake-1", "wake", async () => { throw new Error("a lone trigger is not appended"); }, room);
      expect(trigger, "the wake hands the event out while the chapter file does not exist yet").toBeDefined();
      await inbox.committed();
      const resent: string[] = [];
      await inbox.admit(route, "user-1", "user", async (message) => { resent.push(String(message.content)); }, room);
      expect(resent, "an event whose delivery cannot be read is not sent again").toEqual([]);
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      await inbox.admit(route, "user-2", "user", async (message) => {
        resent.push(String(message.content));
        await appendFile(file, `${JSON.stringify({ type: "custom_message", id: "entry-1", parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
          customType: message.customType, content: message.content, details: message.details, display: true })}\n`);
      }, room);
      await inbox.committed();
      expect(resent, "once the file proves it absent, it is sent exactly once").toHaveLength(1);
      expect(inbox.pending(route, "user")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("after a chapter change, releases events handed out in the old chapter only once its readable file lacks them", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const header = (id: string) => `${JSON.stringify({ type: "session", id, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`;
      const entry = (message: InputMessage, id: string) => `${JSON.stringify({ type: "custom_message", id, parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
        customType: message.customType, content: message.content, details: message.details, display: true })}\n`;
      const oldFile = join(root, "old.jsonl"), newFile = join(root, "new.jsonl");
      await writeFile(newFile, header("new-chapter"));
      let oldReadable = false;
      const oldRoute = { homeId: "home", routeGeneration: 1, sessionId: "old-chapter", enabled: true };
      const newRoute = { homeId: "home", routeGeneration: 1, sessionId: "new-chapter", enabled: true };
      const inbox = new DeviceEventInbox(() => oldRoute, () => {}, async (id) => id === "new-chapter" ? newFile : id === "old-chapter" && oldReadable ? oldFile : undefined);
      inbox.accept({ commandId: "event-appended", event: "Appended", payload: "absent from the old file" });
      inbox.accept({ commandId: "event-trigger", event: "Trigger", payload: "in the old file" });
      const room = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      const trigger = await inbox.admit(oldRoute, "wake-old", "wake", async () => {}, room);
      expect(trigger).toBeDefined();
      await inbox.committed();
      const sent: string[] = [];
      let line = 0;
      const deliver = async (message: InputMessage) => { sent.push(String(message.content)); await appendFile(newFile, entry(message, `new-${++line}`)); };
      await inbox.admit(newRoute, "user-new-1", "user", deliver, room);
      await inbox.committed();
      expect(sent, "events handed out in an unreadable earlier chapter are not sent again").toEqual([]);
      await writeFile(oldFile, header("old-chapter") + entry(trigger!.message, "old-1"));
      oldReadable = true;
      await inbox.admit(newRoute, "user-new-2", "user", deliver, room);
      await inbox.committed();
      expect(sent, "only the event the readable old file lacks is sent, once").toHaveLength(1);
      expect(sent[0]).toContain("absent from the old file");
      expect(inbox.pending(newRoute, "user")).toBe(false);
      await inbox.admit(newRoute, "user-new-3", "user", deliver, room);
      expect(sent).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a stored event held while the catalog cannot yet prove its Home chapter, then drops it once", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const sessionId = "home-session";
      const file = join(root, "home.jsonl");
      await writeFile(file, `${JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const route = { homeId: "home", routeGeneration: 1, sessionId, enabled: true };
      let proven = false;
      const inbox = new DeviceEventInbox(() => route, () => {}, async (id) => {
        if (!proven) throw new GatewayError("busy", "Session membership is not fully proven yet", true, undefined, "catalog_not_ready");
        return id === sessionId ? file : undefined;
      });
      inbox.accept({ commandId: "event-unproven", event: "Unproven", payload: "stored while the catalog is partial" });
      const room = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      const sent: string[] = [];
      const deliver = async (message: InputMessage) => {
        sent.push(String(message.content));
        await appendFile(file, `${JSON.stringify({ type: "custom_message", id: "entry-1", parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
          customType: message.customType, content: message.content, details: message.details, display: true })}\n`);
      };
      await inbox.admit(route, "user-1", "user", deliver, room);
      await expect(inbox.committed(), "cleanup after a stored message never throws for an unproven chapter").resolves.toBeUndefined();
      await inbox.admit(route, "user-2", "user", deliver, room);
      expect(sent, "the handed-out event is not resent while unproven").toHaveLength(1);
      proven = true;
      await inbox.committed();
      expect(inbox.pending(route, "user")).toBe(false);
      await inbox.admit(route, "user-3", "user", deliver, room);
      expect(sent).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases an event handed out to a chapter Home has left whose file was never written, and sends it once", async () => {
    const root = await mkdtemp(join(tmpdir(), "tron-device-events-"));
    try {
      const oldFile = join(root, "never-written.jsonl"), newFile = join(root, "new.jsonl");
      await writeFile(newFile, `${JSON.stringify({ type: "session", id: "new-chapter", version: 3, timestamp: "2026-11-29T00:00:00.000Z", cwd: root })}\n`);
      const oldRoute = { homeId: "home", routeGeneration: 1, sessionId: "old-chapter", enabled: true };
      const newRoute = { homeId: "home", routeGeneration: 1, sessionId: "new-chapter", enabled: true };
      const inbox = new DeviceEventInbox(() => oldRoute, () => {}, async (id) => id === "old-chapter" ? oldFile : id === "new-chapter" ? newFile : undefined);
      inbox.accept({ commandId: "event-abandoned", event: "Abandoned", payload: "handed to a chapter that never got a conversation" });
      const room = async () => ({ signal: new AbortController().signal, tokens: 1e6, freshTokens: 1e6, bytes: 1e8, entries: 1e4 });
      expect(await inbox.admit(oldRoute, "wake-old", "wake", async () => {}, room)).toBeDefined();
      await inbox.committed();
      const sent: string[] = [];
      const deliver = async (message: InputMessage) => {
        sent.push(String(message.content));
        await appendFile(newFile, `${JSON.stringify({ type: "custom_message", id: "new-1", parentId: null, timestamp: "2026-11-29T00:00:01.000Z",
          customType: message.customType, content: message.content, details: message.details, display: true })}\n`);
      };
      await inbox.admit(oldRoute, "user-old", "user", async (message) => { sent.push(String(message.content)); }, room);
      expect(sent, "while Home is still on that chapter, its missing file keeps the event held").toEqual([]);
      await inbox.admit(newRoute, "user-new-1", "user", deliver, room);
      await inbox.committed();
      expect(sent, "after Home left that chapter, its missing file releases the event, sent once").toHaveLength(1);
      expect(sent[0]).toContain("never got a conversation");
      expect(inbox.pending(newRoute, "user")).toBe(false);
      await inbox.admit(newRoute, "user-new-2", "user", deliver, room);
      expect(sent).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

