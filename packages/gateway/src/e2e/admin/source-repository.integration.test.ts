import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { drainDurableWriteStats } from "../../foundation/durable-json.js";
import { GatewayUpdateService } from "../../admin/gateway-update-service.js";
import { IosDeviceInstallService } from "../../admin/ios-device-install-service.js";
import { MacReplaceService } from "../../admin/mac-replace-service.js";
import { startLockGateway } from "../../../test-support/gateway-lock-harness.js";
import { GatewayService, type ClientContext } from "../../transport/gateway-service.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const deviceId = "11111111-1111-4111-8111-111111111111";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tron-source-repository-")));
  roots.push(root);
  const tronHome = join(root, "home");
  const update = new GatewayUpdateService({ tronHome, environment: {} });
  const install = new IosDeviceInstallService({ tronHome, environment: { TRON_GATEWAY_SUPERVISED: "1" } });
  const mac = new MacReplaceService({ tronHome, channel: "dev", sourceRoot: async () => (await update.configStatus())?.sourceRoot });
  return { root, tronHome, update, install, mac };
}

it("Gateway and iPhone configuration admit the actual checkout without retired implementation markers", async () => {
  const { update, install } = await fixture();
  const sourceRoot = await realpath(resolve(import.meta.dirname, "../../../../.."));
  expect((await update.configure({ sourceRoot })).sourceRoot).toBe(sourceRoot);
  expect((await install.configure({ deviceId, sourceRoot })).sourceRoot).toBe(sourceRoot);
  expect((await update.configStatus())?.sourceRoot).toBe(sourceRoot);
  expect((await install.configStatus(deviceId))?.sourceRoot).toBe(sourceRoot);
});

it("the Gateway update configuration is synchronized before configure returns, as compact owner-only JSON", async () => {
  const { tronHome, update } = await fixture();
  const sourceRoot = await realpath(resolve(import.meta.dirname, "../../../../.."));
  drainDurableWriteStats();
  const config = await update.configure({ sourceRoot });
  expect(drainDurableWriteStats().count).toBe(2);
  const path = join(tronHome, "state", "update-config.json");
  expect(await readFile(path, "utf8")).toBe(`${JSON.stringify(config)}\n`);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it.each([{ layout: "normal", linkedState: false }, { layout: "linked", linkedState: true }])("records an actual updater spawn failure for $layout state", async ({ linkedState }) => {
  const { root, tronHome } = await fixture();
  const payload = join(root, "payload");
  const helper = join(payload, "helper.mjs");
  const node = join(root, "node");
  const script = join(root, "spawn-failure.mjs");
  await mkdir(payload, { recursive: true });
  await mkdir(tronHome);
  const outside = join(root, "outside");
  await mkdir(outside);
  if (linkedState) await symlink(outside, join(tronHome, "state"));
  await writeFile(helper, 'throw new Error("fixture helper must never execute");');
  await copyFile(process.execPath, node);
  await chmod(node, 0o700);
  const module = pathToFileURL(resolve(import.meta.dirname, "../../admin/gateway-update-service.ts")).href;
  await writeFile(script, `import { unlink } from "node:fs/promises";
import { GatewayUpdateService } from ${JSON.stringify(module)};
const service = new GatewayUpdateService({ tronHome: ${JSON.stringify(tronHome)}, runtimeChannel: "dev", environment: {
  TRON_GATEWAY_SUPERVISED: "1", TRON_GATEWAY_UPDATE_HELPER: ${JSON.stringify(helper)}, TRON_GATEWAY_PAYLOAD_ROOT: ${JSON.stringify(payload)}
} });
await unlink(process.execPath);
await service.update({ channel: "dev", mode: "auto", commandId: "fixture-spawn-failure" });
process.once("beforeExit", async () => { process.stdout.write(JSON.stringify(await service.status("dev"))); });\n`);
  const { stdout } = await promisify(execFile)(node, ["--experimental-transform-types", "--no-warnings", "--import",
    resolve(import.meta.dirname, "../../../test-support/source-ts-resolver-preload.mjs"), script],
  { timeout: 15_000, env: { PATH: process.env.PATH, HOME: tronHome, TMPDIR: root } });
  if (linkedState) {
    expect(JSON.parse(stdout)).toMatchObject({ state: "unknown", channel: "dev", commandId: null, error: null });
    expect(await readdir(outside)).toEqual([]);
    await expect(stat(join(tronHome, "state/payloads/dev/update-progress.json"))).rejects.toThrow(/ENOENT/u);
  } else {
    expect(JSON.parse(stdout)).toMatchObject({ state: "failure", channel: "dev", commandId: "fixture-spawn-failure", error: expect.stringContaining("ENOENT") });
    expect((await stat(join(tronHome, "state/payloads/dev/update-progress.json"))).mode & 0o777).toBe(0o600);
  }
  await expect(stat(join(tronHome, "gateway"))).rejects.toThrow(/ENOENT/u);
});

it("all rebuilds share repository identity, preserve invalid-path errors, and reject linked markers", async () => {
  const { root, update, install, mac } = await fixture();
  const sourceRoot = join(root, "checkout");
  for (const marker of ["packages/gateway/package.json", "packages/ios-app/project.yml", "scripts/tron"]) {
    await mkdir(dirname(join(sourceRoot, marker)), { recursive: true });
    await writeFile(join(sourceRoot, marker), "identity fixture\n");
  }
  await update.configure({ sourceRoot });
  await install.configure({ deviceId, sourceRoot });
  const marker = join(sourceRoot, "packages/ios-app/project.yml");
  await rm(marker);
  for (const read of [() => update.configStatus(), () => install.configStatus(deviceId), () => mac.plan()]) {
    await expect(read()).rejects.toThrow(sourceRoot);
    await expect(read()).rejects.toThrow("packages/ios-app/project.yml");
  }
  await writeFile(join(root, "linked-project.yml"), "linked\n");
  await symlink(join(root, "linked-project.yml"), marker);
  await expect(update.configStatus()).rejects.toThrow(sourceRoot);
  await expect(install.configStatus(deviceId)).rejects.toThrow(sourceRoot);
  await rm(sourceRoot, { recursive: true });
  await expect(update.configStatus()).rejects.toThrow(sourceRoot);
});

it("Gateway and Mac replacement RPCs return the same invalid repository diagnosis, not missing configuration", async () => {
  const gateway = await startLockGateway("source-repository");
  try {
    const sourceRoot = await realpath(gateway.cwd);
    await mkdir(join(gateway.tronHome, "state"), { recursive: true });
    await writeFile(join(gateway.tronHome, "state", "update-config.json"), JSON.stringify({
      schema: 1, kind: "tron-gateway-update-config", sourceRoot, updatedAt: "2026-10-30T00:00:00.000Z",
    }));
    const phone = await gateway.connect("phone");
    const update = await phone.request("gateway.update.config.status", {});
    const replacement = await phone.request("mac.replace.plan", {});
    expect(update.ok).toBe(false);
    expect(replacement.ok).toBe(false);
    expect(update.error.message).toContain(sourceRoot);
    expect(update.error.message).toContain("packages/gateway/package.json");
    expect(replacement.error).toEqual(update.error);
  } finally {
    await gateway.dispose();
  }
});

it("mac.replace.start starts only the plan the phone displayed: a missing or mismatched expected plan starts nothing", async () => {
  const { root } = await fixture();
  const home = join(root, "account");
  const sourceRoot = join(root, "checkout");
  for (const marker of ["packages/gateway/package.json", "packages/ios-app/project.yml", "scripts/tron", "tools/home-layout/home_layout.py"]) {
    await mkdir(dirname(join(sourceRoot, marker)), { recursive: true });
    await writeFile(join(sourceRoot, marker), "identity fixture\n");
  }
  const started = join(root, "started.json");
  await writeFile(join(sourceRoot, "scripts", "tron_mac_replace.py"), `import json, sys
sys.path.insert(0, ${JSON.stringify(resolve(import.meta.dirname, "../../../../../scripts"))})
from tron_mac_replace import Failure, require_expected
args = sys.argv[1:]
if '--plan' in args:
    print(json.dumps({'revision': 'a' * 40, 'migrations': ['budget-task']}))
    sys.exit(0)
expected = json.loads(args[args.index('--expect') + 1]) if '--expect' in args else None
try:
    require_expected({'revision': 'a' * 40, 'migrations': ['budget-task']}, expected)
except Failure as failure:
    print(f'STOP: {failure}', file=sys.stderr)
    sys.exit(2)
open(${JSON.stringify(started)}, 'w').write(json.dumps(args))
print(json.dumps({'operationId': 'fixture', 'outcome': 'started', 'path': 'full', 'reason': 'fixture'}))
`);
  const git = (...args: string[]) => promisify(execFile)("/usr/bin/git", args, { cwd: sourceRoot });
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "target");
  await git("remote", "add", "origin", ".");
  await git("switch", "-qc", "checkout");
  await writeFile(join(sourceRoot, "scripts", "tron_mac_replace.py"), "raise SystemExit('stale checkout')\n");
  await git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qam", "diverged checkout");
  vi.stubEnv("HOME", home);
  vi.stubEnv("TRON_GATEWAY_SUPERVISED", "1");
  vi.stubEnv("TRON_GATEWAY_CHANNEL", "stable");
  try {
    const tronHome = join(home, ".tron");
    const updateService = new GatewayUpdateService({ tronHome, environment: {} });
    await updateService.configure({ sourceRoot: await realpath(sourceRoot) });
    const service = new GatewayService({ display: {} as never, config: { tronHome }, updateService,
      iosDeviceInstallService: new IosDeviceInstallService({ tronHome, launcher: false }),
      sessions: { isAdministrativeDrainStarted: false },
      receipts: { execute: async (_identity: string, _method: string, _command: string, operation: () => Promise<unknown>) => operation() },
    } as never);
    const phone = { id: "phone", identity: "device:phone", isLocal: false, isSubscribed: () => true, isRevoked: () => false } as unknown as ClientContext;
    const start = (params: Record<string, unknown>) => service.invoke(phone, "mac.replace.start", { commandId: "replace-command-1", ...params });
    const plan = { revision: "a".repeat(40), migrations: ["budget-task"] };
    expect(await service.invoke(phone, "mac.replace.plan", {})).toMatchObject(plan);
    for (const refused of [{}, { expected: { revision: plan.revision } }, { expected: { ...plan, extra: true } }]) {
      await expect(start(refused)).rejects.toMatchObject({ code: "invalid_request" });
    }
    for (const mismatched of [{ ...plan, revision: "b".repeat(40) }, { ...plan, migrations: [] }]) {
      await expect(start({ expected: mismatched })).rejects.toThrow(/not the approved/u);
    }
    await expect(stat(started)).rejects.toThrow(/ENOENT/u);
    expect(await start({ expected: plan })).toMatchObject({ outcome: "started" });
    const args = JSON.parse(await readFile(started, "utf8")) as string[];
    expect(JSON.parse(args[args.indexOf("--expect") + 1]!)).toEqual(plan);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("a public distribution withholds the developer delivery capabilities that a source install advertises", async () => {
  const { root, tronHome } = await fixture();
  const payloadRoot = join(root, "payload");
  await mkdir(payloadRoot);
  await writeFile(join(payloadRoot, "update-helper.mjs"), "");
  vi.stubEnv("TRON_GATEWAY_SUPERVISED", "1");
  vi.stubEnv("TRON_GATEWAY_CHANNEL", "stable");
  vi.stubEnv("TRON_GATEWAY_PAYLOAD_ROOT", payloadRoot);
  vi.stubEnv("TRON_GATEWAY_UPDATE_HELPER", join(payloadRoot, "update-helper.mjs"));
  const developer = ["gateway-update.v1", "mac-replace.v1", "ios-device-install.v3"];
  const advertised = () => (new GatewayService({ display: {} as never, config: { tronHome }, sessions: {} } as never).info() as { capabilities: string[] })
    .capabilities.filter(capability => developer.includes(capability));
  try {
    expect(advertised()).toEqual(developer);
    vi.stubEnv("TRON_DISTRIBUTION", "public");
    expect(advertised()).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});
