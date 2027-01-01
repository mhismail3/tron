import { lstat, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { acquireAgentRuntimeLock } from "../../sessions/agent-runtime-lock.js";
import { SCRIPTED_MODEL, SCRIPTED_PROVIDER, startGatewayProcess, type GatewayProcess } from "../../../test-support/gateway-process.js";
import { waitFor } from "../../../test-support/wait-for.js";

const gateways: GatewayProcess[] = [];
afterAll(async () => {
  const failures = (await Promise.allSettled(gateways.map((gateway) => gateway.dispose())))
    .flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "Gateway process disposal failed");
});

it.runIf(process.platform === "darwin")("a paused Gateway excludes aliases after its heartbeat expires", async () => {
  const gateway = await startGatewayProcess();
  gateways.push(gateway);
  const alias = join(gateway.root, "alias");
  await symlink(gateway.agentDir, alias);
  process.kill(gateway.pid(), "SIGSTOP");
  try {
    await utimes(join(alias, ".tron-gateway-runtime.lock.lock"), 0, 0);
    await expect(acquireAgentRuntimeLock(alias)).rejects.toMatchObject({ code: "conflict" });
  } finally {
    process.kill(gateway.pid(), "SIGKILL");
  }
});

it.runIf(process.platform === "darwin")("an exact witness keeps a paused owner exclusive and admits its crash successor", async () => {
  const gateway = await startGatewayProcess();
  gateways.push(gateway);
  const witness = join(gateway.agentDir, ".tron-gateway-runtime.lock.lock");
  const marker = "tron-agent-runtime-lock-v1\n";
  const workspaceWitness = join(gateway.tronHome, "state", "workspace-state.lock");
  await gateway.restart({ whileStopped: async () => {
    await writeFile(witness, marker, { flag: "wx", mode: 0o600 });
    await writeFile(workspaceWitness, "tron-workspace-lock-v1\n", { flag: "wx", mode: 0o600 });
  } });
  const inode = (await lstat(witness)).ino;
  const alias = join(gateway.root, "marked-alias");
  await symlink(gateway.agentDir, alias);
  process.kill(gateway.pid(), "SIGSTOP");
  try {
    await expect(acquireAgentRuntimeLock(alias)).rejects.toThrow("Another Tron Gateway already owns");
  } finally {
    process.kill(gateway.pid(), "SIGKILL");
  }
  await gateway.restart();
  expect(await readFile(witness, "utf8")).toBe(marker);
  expect((await lstat(witness)).ino).toBe(inode);

  const pending = "tron-agent-runtime-lock-??\n";
  await expect(gateway.restart({ whileStopped: () => writeFile(witness, pending) }))
    .rejects.toThrow("Invalid runtime ownership witness");
  expect(await readFile(witness, "utf8")).toBe(pending);
});

it("refuses a Home prompt whose chapter sealed before its first write as not sent, and admits its resend once in the successor, durably across a restart (#3026)", async () => {
  const gateway = await startGatewayProcess({ settings: { defaultProjectTrust: "always" } });
  gateways.push(gateway);
  await gateway.restart({ whileStopped: () => rm(join(gateway.tronHome, "context", "APPROVALS.md"), { force: true }) });
  let grown = false;
  const texts: string[] = [];
  gateway.provider.answerModel(SCRIPTED_MODEL, (request) => {
    const body = JSON.stringify(request.messages);
    if (body.includes("GROW-CHAPTER") && !grown) { grown = true; return { chunks: Array.from({ length: 25 }, () => "y".repeat(1_048_576)) }; }
    texts.push(...(body.match(/AFTER-GROWTH-[a-z]+/gu) ?? []));
    return { chunks: ["Noted."] };
  });
  const token = (await gateway.pair("Rollover phone")).token;
  let phone = await gateway.connect({ token });
  expect((await phone.request("home.designate", { commandId: "rollover-home", model: { provider: SCRIPTED_PROVIDER, id: SCRIPTED_MODEL } })).ok).toBe(true);
  expect((await phone.request("home.prompt", { commandId: "rollover-grow", text: "GROW-CHAPTER" })).ok).toBe(true);
  await waitFor(async () => ((await phone.request("home.chapterList", {})).result?.chapters?.[0]?.bytes ?? 0) > 25 * 1_048_576 || undefined, "the growing reply is saved");
  const send = (commandId: string) => waitFor(async () => {
    const response = await phone.request("home.prompt", { commandId, text: "AFTER-GROWTH-message" });
    return response.ok || response.error?.code !== "busy" ? response : undefined;
  }, `${commandId} answered`);
  const refused = await send("rollover-after");
  expect(refused, "the first write met a sealed chapter").toMatchObject({ ok: false, error: { code: "conflict", retryable: true, details: { reason: "home-chapter-rolled", admitted: false } } });
  expect((await phone.request("command.status", { method: "home.prompt", commandId: "rollover-after" })).result, "a refusal before the first write leaves no receipt").toEqual({ status: "missing" });
  const accepted = await send("rollover-after");
  expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
  await waitFor(() => texts.length > 0 || undefined, "the successor ran the message");
  await gateway.restart();
  phone = await gateway.connect({ token });
  expect((await phone.request("home.prompt", { commandId: "rollover-after", text: "AFTER-GROWTH-message" })).result, "a duplicate after a restart replays the admission").toEqual(accepted.result);
  const chapters = (await phone.request("home.chapterList", {})).result.chapters as Array<{ ordinal: number; state: string; sessionId: string }>;
  expect(chapters.map(chapter => chapter.state)).toEqual(["sealed", expect.stringMatching(/^(active|materializing)$/u)]);
  expect(accepted.result.sessionId, "admitted in the successor").toBe(chapters[1]!.sessionId);
  const names = await readdir(gateway.agentDir, { recursive: true });
  const copies = await Promise.all(chapters.map(async (chapter) => {
    const files = names.filter(name => name.endsWith(`${chapter.sessionId}.jsonl`));
    expect(files, `chapter ${chapter.ordinal} file`).toHaveLength(1);
    const lines = (await readFile(join(gateway.agentDir, files[0]!), "utf8")).split("\n").filter(line => line.includes("AFTER-GROWTH-message"));
    return chapter.state === "sealed" ? lines.length : lines.filter(line => line.includes('"role":"user"')).length;
  }));
  expect(copies, "nothing of the message reached the sealed chapter; the successor saved it once").toEqual([0, 1]);
  const successor = names.find(name => name.endsWith(`${chapters[1]!.sessionId}.jsonl`))!;
  const carry = (await readFile(join(gateway.agentDir, successor), "utf8")).split("\n").filter(line => line.includes('"customType":"tron-interrupted-carry"'));
  expect(carry.map(line => JSON.parse(line).data), "the real rollover wrote one carry record for the successor").toEqual([
    { v: 1, chapter: chapters[1]!.sessionId, out: [], gaps: [], digest: expect.stringMatching(/^[0-9a-f]{16}$/u) }]);
});
