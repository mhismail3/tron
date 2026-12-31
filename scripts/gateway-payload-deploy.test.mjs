import { strict as assert } from "node:assert";

import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { after, test } from "node:test";

import {
  payloadFingerprint, buildSourcePayload, stagePayload, runBounded,
  captureLocalProcess, captureLocalListenerProcess, waitForDrainCompletion, selectInitialDevCandidate,
} from "./gateway-payload-deploy.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";

async function makeTreeWritable(root) {
  await runBounded("/bin/chmod", ["-R", "u+w", root], { timeoutMs: 30_000 }).catch(() => {});
}

let fixtureBaseRootPromise;
const fixtureBases = new Map();
after(async () => {
  if (fixtureBaseRootPromise) await rm(await fixtureBaseRootPromise, { recursive: true, force: true });
});

async function cloneFixture(name, root, build) {
  if (!fixtureBases.has(name)) {
    fixtureBaseRootPromise ??= mkdtemp(join(tmpdir(), "tron-payload-fixture-bases-"));
    fixtureBases.set(name, (async () => {
      const base = join(await fixtureBaseRootPromise, name);
      await build(base);
      return base;
    })());
  }
  const base = await fixtureBases.get(name);
  await mkdir(root, { recursive: true });
  await runBounded("/bin/cp", ["-c", "-R", join(base, "payload"), join(root, "payload")], { timeoutMs: 120_000 });
  return join(root, "payload");
}

let pinnedNpmRootPromise;
async function pinnedNpmRoot() {
  if (pinnedNpmRootPromise) return pinnedNpmRootPromise;
  pinnedNpmRootPromise = (async () => {
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const nodeVersion = (await readFile(join(repoRoot, ".node-version"), "utf8")).trim();
    assert.equal(process.version, `v${nodeVersion}`, "payload tests require the repository-pinned Node version");
    const nodeRoot = process.env.TRON_NODE_ROOT
      ? resolve(process.env.TRON_NODE_ROOT)
      : resolve(dirname(process.execPath), "..");
    const archiveNpmRoot = join(nodeRoot, "lib", "node_modules", "npm");
    let npmRoot = archiveNpmRoot;
    try { await lstat(npmRoot); }
    catch (error) {
      if (error?.code !== "ENOENT" || !nodeRoot.includes("/Contents/Resources/Gateway/runtime")) throw error;
      npmRoot = join(nodeRoot, `npm-${process.arch}`);
      await lstat(npmRoot);
    }
    const toolchain = await readFile(fileURLToPath(new URL("../config/ci-toolchain.env", import.meta.url)), "utf8");
    const expected = toolchain.match(/^TRON_NODE_NPM_TREE_SHA256=([a-f0-9]{64})$/mu)?.[1];
    assert.ok(expected, "pinned Node npm-tree digest is missing from config/ci-toolchain.env");
    const actual = (await execFileAsync("python3", [
      fileURLToPath(new URL("./hash-npm-runtime.py", import.meta.url)), npmRoot,
    ])).stdout.trim();
    assert.equal(actual, expected, `npm tree at ${npmRoot} must match the pinned Node archive tree`);
    return npmRoot;
  })();
  return pinnedNpmRootPromise;
}

async function addRuntimeNodeAliases(root) {
  const piPackage = join(root, "app", "node_modules", "@earendil-works", "pi-coding-agent");
  const piCli = join(piPackage, "dist", "cli.js");
  await mkdir(dirname(piCli), { recursive: true });
  await mkdir(join(root, "app", "node_modules", ".bin"), { recursive: true });
  await writeFile(join(piPackage, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/cli.js" } }));
  await writeFile(piCli, "#!/usr/bin/env node\n");
  await chmod(piCli, 0o755);
  try {
    await symlink("../@earendil-works/pi-coding-agent/dist/cli.js", join(root, "app", "node_modules", ".bin", "pi"));
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const xcodegen = join(root, "runtime", "xcodegen", "bin", "xcodegen");
  await mkdir(dirname(xcodegen), { recursive: true });
  await writeFile(xcodegen, `#!/bin/sh\nprintf 'Version: 2.45.3\\n'\n#${"x".repeat(1_048_576)}\n`);
  await chmod(xcodegen, 0o755);
  const basePreset = join(root, "runtime", "xcodegen", "share", "xcodegen", "SettingPresets", "base.yml");
  await mkdir(dirname(basePreset), { recursive: true });
  await writeFile(basePreset, "PRODUCT_NAME: $TARGET_NAME\n");
  const officialNpmRoot = await pinnedNpmRoot();
  for (const architecture of ["arm64", "x64"]) {
    const directory = join(root, "runtime", `bin-${architecture}`);
    const npmRoot = join(root, "runtime", `npm-${architecture}`);
    await mkdir(directory, { recursive: true });
    await runBounded("/bin/cp", ["-c", "-R", officialNpmRoot, npmRoot], { timeoutMs: 120_000 });
    await symlink(`../node-${architecture}`, join(directory, "node"));
    await symlink(`../npm-${architecture}/bin/npm-cli.js`, join(directory, "npm"));
    await symlink("../../app/node_modules/.bin/pi", join(directory, "pi"));
  }
}

const execFileAsync = promisify(execFile);
const { protocolVersion, minProtocolVersion } = JSON.parse(await readFile(new URL("../config/GatewayProtocol.json", import.meta.url), "utf8"));

async function makePreflightFixture(root) {
  return cloneFixture("preflight", root, buildPreflightFixture);
}

async function buildPreflightFixture(root) {
  const payload = join(root, "payload");
  await mkdir(join(payload, "app", "dist"), { recursive: true });
  await mkdir(join(payload, "app", "scripts"), { recursive: true });
  await mkdir(join(payload, "app", "node_modules"), { recursive: true });
  await mkdir(join(payload, "app", "node_modules", "native-probe", "prebuilds", `darwin-${process.arch}`), { recursive: true });
  await mkdir(join(payload, "runtime"), { recursive: true });
  await writeFile(join(payload, "app", "dist", "index.js"), "x".repeat(1_024));
  await writeFile(join(payload, "app", "dist", "version.js"), `export const PROTOCOL_VERSION = ${protocolVersion}; export const MIN_PROTOCOL_VERSION = ${minProtocolVersion};\n`);
  await writeFile(join(payload, "app", "package.json"), "{}\n");
  await writeFile(join(payload, "app", "package-lock.json"), "{}\n");
  await writeFile(join(payload, "app", "PushService.xcconfig"), "TRON_PUSH_SERVICE_ORIGIN = https:/$()/push.example.test\n");
  await writeFile(join(payload, "app", "scripts", "gateway-payload-deploy.mjs"), "// updater\n");
  await writeFile(join(payload, "app", "node_modules", "native-probe", "prebuilds", `darwin-${process.arch}`, "probe.node"), "native-fixture\n");
  await writeFile(join(payload, "runtime", "node-arm64"), "n".repeat(1_048_576));
  await writeFile(join(payload, "runtime", "node-x64"), "n".repeat(1_048_576));
  await chmod(join(payload, "runtime", "node-arm64"), 0o755);
  await chmod(join(payload, "runtime", "node-x64"), 0o755);
  await addRuntimeNodeAliases(payload);
  const fingerprint = await payloadFingerprint(payload);
  await writeFile(join(payload, "manifest.json"), JSON.stringify({
    schema: 1, kind: "tron-gateway-payload", channel: "stable", version: "preflight",
    gatewayVersion: "1", protocolVersion: String(protocolVersion), minProtocolVersion: String(minProtocolVersion), nodeVersion: "22",
    sourceRevision: "0123456789abcdef0123456789abcdef01234567", runtimeEpoch: "01234567-89ab-cdef-0123-456789abcdef",
    payloadFingerprint: fingerprint, dependencyTreeCoverage: "app/** and runtime/** regular files",
  }));
  return payload;
}

test("tron-dev candidate source stages through the real payload manifest validator", async () => {
  const root = await mkdtemp(join(tmpdir(), "tron-dev-candidate-stage-"));
  try {
    const payload = await makePreflightFixture(join(root, "source"));
    const manifestPath = join(payload, "manifest.json");
    await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(await readFile(manifestPath, "utf8")), channel: "dev" }));
    const checkout = join(root, "checkout");
    await mkdir(checkout);
    await writeFile(join(checkout, "tracked.ts"), "export {};\n");
    await execFileAsync("git", ["init", "-q"], { cwd: checkout });
    await execFileAsync("git", ["add", "."], { cwd: checkout });
    await execFileAsync("git", ["-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-q", "-m", "fixture"], { cwd: checkout });
    const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const helper = new URL("./tron-dev-state.mjs", import.meta.url).pathname;
    const deploy = new URL("./gateway-payload-deploy.mjs", import.meta.url).pathname;
    const home = join(root, "dev-home");
    await writeFile(join(checkout, "tracked.ts"), "export const edited = true;\n");
    for (const expectedDirty of ["true", "false"]) {
      if (expectedDirty === "false") await execFileAsync("git", ["checkout", "-q", "--", "tracked.ts"], { cwd: checkout });
      const [revision, dirty, version] = (await execFileAsync(process.execPath, [helper, "candidate-source", checkout])).stdout.trim().split(" ");
      assert.equal(dirty, expectedDirty);
      const { stdout } = await execFileAsync(process.execPath, [
        deploy, "stage", "--channel", "dev", "--home", home, "--source", payload, "--version", version, "--source-revision", revision,
      ]);
      const staged = JSON.parse(stdout).manifest;
      assert.equal(staged.sourceRevision, head);
      assert.equal(staged.version, version);
    }
  } finally {
    await makeTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  }
});

const payloadContract = JSON.parse(await readFile(
  new URL("../packages/mac-app/scripts/gateway-payload-contract.json", import.meta.url), "utf8"));

test("deploy writers emit the shared payload and selection contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "tron-payload-contract-"));
  try {
    const source = await makePreflightFixture(join(root, "source"));
    const manifestPath = join(source, "manifest.json");
    await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(await readFile(manifestPath, "utf8")), channel: "dev" }));
    const home = join(root, "home");
    const { manifest } = await stagePayload({
      home, channel: "dev", source, version: "contract", sourceRevision: "0123456789abcdef0123456789abcdef01234567",
    });
    const channelRoot = join(home, "state", "payloads", "dev");
    const staged = JSON.parse(await readFile(join(channelRoot, "versions", "contract", "manifest.json"), "utf8"));
    assert.deepEqual(Object.keys(staged).sort(), [...payloadContract.manifestKeys].sort());
    assert.equal(staged.schema, payloadContract.schema);
    assert.equal(staged.kind, payloadContract.payloadKind);
    assert.equal(staged.dependencyTreeCoverage, payloadContract.dependencyTreeCoverage);
    await selectInitialDevCandidate({ home, version: "contract", expectedFingerprint: manifest.payloadFingerprint });
    const selection = JSON.parse(await readFile(join(channelRoot, "current.json"), "utf8"));
    assert.deepEqual(Object.keys(selection).sort(), [...payloadContract.selectionKeys].sort());
    assert.equal(selection.schema, payloadContract.schema);
    assert.equal(selection.kind, payloadContract.selectionKind);
  } finally {
    await makeTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  }
});

test("source apply uses the trusted checkout builder and retains installed promotion admission", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tron-source-updater-")));
  try {
    const payload = await makePreflightFixture(join(root, "source-payload"));
    const checkout = join(root, "checkout");
    const home = join(root, "home");
    const scratch = join(root, "tmp");
    const deploy = fileURLToPath(new URL("./gateway-payload-deploy.mjs", import.meta.url));
    await mkdir(scratch);
    for (const marker of ["packages/gateway/package.json", "packages/gateway/package-lock.json",
      "scripts/gateway-install-inputs.mjs"]) {
      await mkdir(dirname(join(checkout, marker)), { recursive: true });
      await writeFile(join(checkout, marker), "{}\n");
    }
    const sourceBuilder = join(checkout, "scripts/gateway-payload-deploy.mjs");
    await writeFile(sourceBuilder, `
      export { SOURCE_PAYLOAD_WRITER_PROTOCOL } from ${JSON.stringify(new URL("./gateway-payload-deploy.mjs", import.meta.url).href)};
      import { stagePayload } from ${JSON.stringify(new URL("./gateway-payload-deploy.mjs", import.meta.url).href)};
      export async function buildSourcePayload({ paths, candidateVersion }) {
        return stagePayload({ home: paths.home, channel: paths.channel,
          source: ${JSON.stringify(payload)}, version: candidateVersion });
      }
      export function applyPayload() { throw new Error("source must not own apply"); }
    `);
    await mkdir(join(home, "state"), { recursive: true });
    await writeFile(join(home, "state", "update-config.json"), JSON.stringify({
      schema: 1, kind: "tron-gateway-update-config", sourceRoot: checkout,
      updatedAt: new Date().toISOString(),
    }));
    const channelRoot = join(home, "state", "payloads", "stable");
    const environment = {
      PATH: process.env.PATH, HOME: home, TMPDIR: scratch,
      TRON_DATA_DIR: home, TRON_GATEWAY_SUPERVISED: "1", TRON_GATEWAY_CHANNEL: "stable",
      TRON_GATEWAY_HEALTH_HOST: "127.0.0.1",
    };
    const invoke = version => execFileAsync(process.execPath, [deploy, "apply", "--channel", "stable",
      "--mode", "source", "--candidate-version", version, "--command-id", `source-build-${version}`],
    { env: environment, timeout: 120_000 });
    if (process.platform === "darwin") {
      const goodBuilder = await readFile(sourceBuilder);
      await writeFile(sourceBuilder, `
        export { SOURCE_PAYLOAD_WRITER_PROTOCOL } from ${JSON.stringify(new URL("./gateway-payload-deploy.mjs", import.meta.url).href)};
        export async function buildSourcePayload() {
          console.log("writer-ready");
          setInterval(() => {}, 1000);
          await new Promise(() => {});
        }
      `);
      await execFileAsync("/usr/bin/python3", ["-B", "-c", `
import select, subprocess, sys
from pathlib import Path
node, deploy, home = sys.argv[1:]
sys.path.insert(0, str(Path(deploy).parent))
from tron_mac_reinstall import Stop, exclusive, require_stable_selection_idle
channel = Path(home) / 'state/payloads/stable'
maintenance = Path(home).parent / '.tron-maintenance'
command = [node, deploy, 'apply', '--channel', 'stable', '--mode', 'source',
           '--candidate-version', 'lease-fixture', '--command-id', 'lease-fixture']
with exclusive(maintenance):
    result = subprocess.run(command, capture_output=True, text=True, timeout=10)
    assert result.returncode and 'offline for maintenance' in result.stderr, result
    assert not channel.exists()
with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as worker:
    try:
        assert select.select([worker.stdout], [], [], 10)[0] and worker.stdout.readline().strip() == 'writer-ready'
        legacy = subprocess.run([node, '-e', '''
const lockfile = require(process.argv[1]);
lockfile.lock(process.argv[2], { realpath: false }).then(async release => {
  await release();
  process.exitCode = 1;
}, error => { if (error.code !== 'ELOCKED') throw error; });
''', str(Path(deploy).parent.parent / 'packages/gateway/node_modules/proper-lockfile'),
            str(channel / '.operation.lock')], timeout=10)
        assert legacy.returncode == 0, 'the prior deployment lease did not exclude a legacy updater'
        with exclusive(maintenance):
            try:
                require_stable_selection_idle(channel)
            except Stop as error:
                assert 'operation is in flight' in str(error), error
            else:
                raise AssertionError('maintenance admitted a live writer')
            worker.kill()
            worker.wait(timeout=10)
            require_stable_selection_idle(channel)
            (channel / '.operation.lock.lock').rmdir()
    finally:
        if worker.poll() is None:
            worker.kill()
`, process.execPath, deploy, home], { env: environment, timeout: 30_000 });
      await writeFile(sourceBuilder, goodBuilder);
    }
    await assert.rejects(invoke("new-builder"), error => {
      assert.match(error.stderr, /local Gateway credential is missing or unsafe/);
      return true;
    });
    const candidate = JSON.parse(await readFile(join(channelRoot, "versions/new-builder/manifest.json"), "utf8"));
    assert.equal(candidate.version, "new-builder");
    assert.equal(candidate.payloadFingerprint, await payloadFingerprint(join(channelRoot, "versions/new-builder")));
    assert.equal((await lstat(join(channelRoot, "versions/new-builder"))).mode & 0o222, 0);
    await assert.rejects(readFile(join(channelRoot, "current.json")), { code: "ENOENT" });
    let progress = JSON.parse(await readFile(join(channelRoot, "update-progress.json"), "utf8"));
    assert.equal(progress.state, "failure");
    assert.equal(progress.commandId, "source-build-new-builder");
    const records = (await readFile(join(home, "logs/deploy.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    const builderRecord = records.find(record => record.event === "deploy.source-builder" && record.commandId === "source-build-new-builder");
    assert.ok(builderRecord, "the build owner must be diagnosable in the deployment timeline");
    assert.match(builderRecord.builderSha256, /^[a-f0-9]{64}$/);

    await writeFile(join(home, "state", "local-auth.json"), JSON.stringify({
      version: 2, purpose: "local-wrapper-health", bearerToken: "f".repeat(32), lastUpdated: new Date().toISOString(),
    }), { mode: 0o600 });
    await writeFile(sourceBuilder, `
      import { stagePayload } from ${JSON.stringify(new URL("./gateway-payload-deploy.mjs", import.meta.url).href)};
      export { SOURCE_PAYLOAD_WRITER_PROTOCOL } from ${JSON.stringify(new URL("./gateway-payload-deploy.mjs", import.meta.url).href)};
      import { chmod, writeFile } from "node:fs/promises";
      import { join } from "node:path";
      export async function buildSourcePayload({ paths, candidateVersion }) {
        const result = await stagePayload({ home: paths.home, channel: paths.channel,
          source: ${JSON.stringify(payload)}, version: candidateVersion });
        const file = join(result.root, "app/dist/index.js");
        await chmod(file, 0o600);
        await writeFile(file, "tampered".repeat(200));
        await chmod(file, 0o444);
        return result;
      }
    `);
    await assert.rejects(invoke("corrupt-builder"), error => {
      assert.match(error.stderr, /fingerprint/);
      return true;
    });
    await assert.rejects(readFile(join(channelRoot, "current.json")), { code: "ENOENT" });
    progress = JSON.parse(await readFile(join(channelRoot, "update-progress.json"), "utf8"));
    assert.equal(progress.state, "failure");
    assert.equal(progress.commandId, "source-build-corrupt-builder");
  } finally {
    await makeTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  }
});

test("runBounded settles at the kill deadline when a descendant retains pipes", async () => {
  const started = Date.now();
  await assert.rejects(
    runBounded(process.execPath, ["-e", "require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},100000)'],{stdio:'inherit'}); setInterval(()=>{},100000)"], { timeoutMs: 50, maxOutputBytes: 1024 }),
    /timed out/
  );
  assert.ok(Date.now() - started < 4_000);
});

async function oldGatewayFixture({ releaseAfterMs, then }) {
  const program = `
    const server = require("node:net").createServer().listen(0, "127.0.0.1", () => {
      process.stdout.write(server.address().port + "\\n");
      process.stdin.once("data", () => setTimeout(() => server.close(() => {
        if (${JSON.stringify(then)} === "exit") process.exit(0);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }), ${releaseAfterMs}));
    });`;
  const child = spawn(process.execPath, ["-e", program], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(child, "exit");
  const [line] = await once(child.stdout, "data");
  const port = Number(String(line).trim());
  let identity;
  for (let attempt = 0; attempt < 50 && !identity; attempt++) {
    identity = await captureLocalListenerProcess(port);
    if (!identity) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(identity?.pid, child.pid);
  child.stdin.write("release\n");
  return { child, exited, port, identity };
}

async function waitWithin(promise, boundMs, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not settle within ${boundMs} ms`)), boundMs); })]);
  } finally { clearTimeout(timer); }
}

for (const scenario of [
  { name: "a draining old Gateway is never killed while it still holds its port", releaseAfterMs: 2_500, then: "exit", killed: false },
  { name: "an old Gateway that exits after releasing its port is not signalled", releaseAfterMs: 100, then: "exit", killed: false },
  { name: "an old Gateway stuck in exit after releasing its port is killed once its stall limit passes", releaseAfterMs: 100, then: "hang", killed: true },
]) {
  test(`drain wait: ${scenario.name}`, async () => {
    const fixture = await oldGatewayFixture(scenario);
    const stalls = [];
    try {
      await waitWithin(waitForDrainCompletion(fixture.identity, (pid) => captureLocalProcess(pid), undefined, {
        readListener: () => captureLocalListenerProcess(fixture.port),
        stallLimitMs: 1_000,
        onExitStalled: (stall) => stalls.push(stall),
      }), 20_000, "drain wait");
      const [code, signal] = await waitWithin(fixture.exited, 5_000, "old Gateway exit");
      if (scenario.killed) {
        assert.equal(signal, "SIGKILL");
        assert.equal(stalls.length, 1);
        assert.equal(stalls[0].pid, fixture.identity.pid);
        assert.ok(stalls[0].releasedForMs >= 1_000);
      } else {
        assert.deepEqual([code, signal], [0, null]);
        assert.deepEqual(stalls, []);
      }
    } finally {
      if (fixture.child.exitCode === null && fixture.child.signalCode === null) fixture.child.kill("SIGKILL");
    }
  });
}

test("a crash inside the rollback keeps a startable selection (#2316 F8)", async () => {
  for (const marker of [false, true]) for (const crashAt of ["current.json", "previous.json"]) {
    const root = await mkdtemp(join(tmpdir(), "tron-rollback-crash-"));
    try {
      const channelRoot = join(root, "state", "payloads", "dev");
      await mkdir(channelRoot, { recursive: true });
      const pointer = (version, digit) => ({ schema: 1, kind: "tron-gateway-selection", channel: "dev", version, payloadFingerprint: digit.repeat(64) });
      const paths = { channel: "dev", channelRoot, current: join(channelRoot, "current.json"), previous: join(channelRoot, "previous.json"),
        pending: join(channelRoot, "pending-attempt.json") };
      await writeFile(paths.previous, `${JSON.stringify(pointer("good", "a"))}\n`);
      await writeFile(paths.current, `${JSON.stringify(pointer("failed", "b"))}\n`);
      if (marker) await writeFile(paths.pending, `${JSON.stringify({ schema: 1, kind: "tron-gateway-pending-attempt", channel: "dev", attempt: "launched",
        version: "failed", payloadFingerprint: "b".repeat(64), previousVersion: "good", previousFingerprint: "a".repeat(64) })}\n`);
      const preload = join(root, "crash-at-rename.mjs");
      await writeFile(preload, [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const rename = fs.promises.rename;",
        `fs.promises.rename = async (from, to) => { if (String(to).endsWith(${JSON.stringify(`/${crashAt}`)})) process.kill(process.pid, "SIGKILL"); return rename(from, to); };`,
        "syncBuiltinESMExports();",
      ].join("\n"));
      const module = new URL("./gateway-payload-deploy.mjs", import.meta.url).href;
      const child = spawn(process.execPath, ["--import", preload, "--input-type=module", "-e",
        `const { rollbackSelectionAndClearAttempt } = await import(${JSON.stringify(module)}); await rollbackSelectionAndClearAttempt(${JSON.stringify(paths)});`],
        { stdio: "ignore" });
      const [, signal] = await once(child, "exit");
      const label = `${marker ? "with" : "without"} a marker, crash at ${crashAt}`;
      assert.equal(signal, "SIGKILL", `the fault fired (${label})`);
      const [current, previous] = await Promise.all([paths.current, paths.previous].map(async (path) => JSON.parse(await readFile(path, "utf8")).version));
      const pending = await readFile(paths.pending, "utf8").then(JSON.parse, () => undefined);
      if (pending) assert.equal(current, pending.version, `the launcher would refuse current=${current} against marker ${pending.version} (${label})`);
      else assert.ok([current, previous].includes("good"), `rollback target lost (${label}): current=${current} previous=${previous}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

const FAKE_GATEWAY = `
import { createServer } from "node:http";
import { createRequire } from "node:module";
const [, , wsPackage, portText, identityText] = process.argv;
const { WebSocketServer } = createRequire(wsPackage)("ws");
const identity = JSON.parse(identityText);
const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ status: "ok", readiness: "ready", ...identity }));
});
const sockets = new WebSocketServer({ server, path: "/v1/socket" });
sockets.on("connection", (socket) => socket.on("message", (raw) => {
  const frame = JSON.parse(String(raw));
  if (frame.type === "hello") return socket.send(JSON.stringify({ type: "hello", protocolVersion: ${protocolVersion}, minProtocolVersion: ${minProtocolVersion} }));
  const result = frame.method === "system.info" ? { gatewayChannel: "dev", ...identity } : { restarting: true };
  socket.send(JSON.stringify({ type: "response", id: frame.id, ok: true, result }));
  if (frame.method === "gateway.restart") setTimeout(() => { sockets.close(); server.close(); process.exit(75); }, 200);
}));
server.listen(Number(portText), "127.0.0.1");
`;

async function makeDevPromotionPayload(root, name) {
  const payload = await makePreflightFixture(join(root, name));
  await rm(join(payload, "app", "node_modules", "native-probe"), { recursive: true });
  await rm(join(payload, "runtime", `node-${process.arch}`));
  await runBounded("/bin/cp", ["-c", process.execPath, join(payload, "runtime", `node-${process.arch}`)], { timeoutMs: 60_000 });
  await writeFile(join(payload, "app", "package.json"), "{\"type\":\"module\"}\n");
  await writeFile(join(payload, "app", "dist", "index.js"), `export const payload = ${JSON.stringify(name)};\n//${"x".repeat(1_024)}\n`);
  const manifest = JSON.parse(await readFile(join(payload, "manifest.json"), "utf8"));
  const index = name === "prior" ? "1" : "2";
  await writeFile(join(payload, "manifest.json"), JSON.stringify({
    ...manifest, channel: "dev", version: name, sourceRevision: index.repeat(40),
    runtimeEpoch: `00000000-0000-4000-8000-00000000000${index}`, payloadFingerprint: await payloadFingerprint(payload),
  }));
  return payload;
}

test("a failed Debug promotion restores the prior selection and never takes the Stable recovery path (#699)", { timeout: 180_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tron-dev-promote-")));
  const children = new Set();
  try {
    const home = join(root, "home");
    const staged = {};
    for (const name of ["prior", "candidate"]) {
      const result = await stagePayload({ home, channel: "dev", source: await makeDevPromotionPayload(root, name), version: name });
      staged[name] = result.manifest;
    }
    await selectInitialDevCandidate({ home, version: "prior", expectedFingerprint: staged.prior.payloadFingerprint });
    await writeFile(join(home, "state", "local-auth.json"), JSON.stringify({
      version: 2, purpose: "local-wrapper-health", bearerToken: "d".repeat(32), lastUpdated: new Date().toISOString(),
    }), { mode: 0o600 });
    const gatewayScript = join(root, "fake-gateway.mjs");
    await writeFile(gatewayScript, FAKE_GATEWAY);
    const wsPackage = fileURLToPath(new URL("../packages/gateway/package.json", import.meta.url));
    const freePort = async () => {
      const { createServer } = await import("node:net");
      const probe = createServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const { port } = probe.address();
      probe.close();
      await once(probe, "close");
      return port;
    };
    const currentVersion = async () => JSON.parse(await readFile(join(home, "state", "payloads", "dev", "current.json"), "utf8")).version;
    const launch = (port, manifest) => {
      const child = spawn(process.execPath, [gatewayScript, wsPackage, String(port), JSON.stringify({
        buildFingerprint: manifest.payloadFingerprint, sourceRevision: manifest.sourceRevision, runtimeEpoch: manifest.runtimeEpoch,
      })], { stdio: "ignore" });
      children.add(child);
      child.once("exit", () => children.delete(child));
      return child;
    };
    const waitForListener = async (port) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try { await fetch(`http://127.0.0.1:${port}/health`); return; } catch { await new Promise((done) => setTimeout(done, 50)); }
      }
      throw new Error("fake Gateway did not listen");
    };

    for (const supervisorLive of [false, true]) {
      assert.equal(await currentVersion(), "prior");
      const port = await freePort();
      const first = launch(port, staged.prior);
      await waitForListener(port);
      first.once("exit", async (code) => {
        if (!supervisorLive || code !== 75) return;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (await currentVersion().catch(() => undefined) === "prior") {
            await new Promise((done) => setTimeout(done, 500));
            launch(port, staged.prior);
            return;
          }
          await new Promise((done) => setTimeout(done, 100));
        }
      });
      const result = await new Promise((done) => execFile(process.execPath, [
        fileURLToPath(new URL("./gateway-payload-deploy.mjs", import.meta.url)), "promote", "--channel", "dev", "--home", home,
        "--version", "candidate", "--fingerprint", staged.candidate.payloadFingerprint,
        "--host", "127.0.0.1", "--port", String(port), "--timeout-ms", "5000", "--command-id", `debug-update-699-${supervisorLive}`,
      ], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: root, TRON_GATEWAY_CHANNEL: "dev", TRON_GATEWAY_SUPERVISED: "1" }, timeout: 120_000 },
      (error, stdout, stderr) => done({ error, stdout, stderr })));
      const label = supervisorLive ? "live supervisor" : "supervisor down";
      assert.ok(result.error, `the failed candidate is reported (${label})`);
      assert.doesNotMatch(result.stderr, /Stable/u, `Debug recovery never takes the Stable path (${label}): ${result.stderr}`);
      assert.equal(await currentVersion(), "prior", `prior selection restored (${label})`);
      const state = JSON.parse(await readFile(join(home, "state", "payloads", "dev", "deployment-state.json"), "utf8"));
      if (supervisorLive) {
        assert.equal(state.state, "rolled-back", `${label}: ${result.stderr}`);
        const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.equal(health.buildFingerprint, staged.prior.payloadFingerprint);
      } else {
        assert.equal(state.state, "failed", `${label}: ${result.stderr}`);
        assert.match(result.stderr, /scripts\/tron dev start/u, `${label}: ${result.stderr}`);
      }
      for (const child of children) { child.kill("SIGTERM"); await once(child, "exit"); }
    }
  } finally {
    for (const child of children) child.kill("SIGKILL");
    await makeTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  }
});
