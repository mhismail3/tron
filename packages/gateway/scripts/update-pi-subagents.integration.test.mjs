import assert from "node:assert/strict";
import test, { describe, after, before } from "node:test";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const gateway = dirname(dirname(fileURLToPath(import.meta.url)));
const updater = join(gateway, "scripts/update-pi-subagents.mjs");
const RELEASE = JSON.parse(readFileSync(join(gateway, "pi-subagents-pin.json"), "utf8")).upstream.release.slice(1);
function command(bin, args, options = {}) {
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: 30_000, ...options });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout.trim();
}
function fixture(run, usable = false) {
  const root = mkdtempSync(join(tmpdir(), "tron-subagents-update-"));
  try {
    const target = join(root, "gateway");
    const fork = join(root, "fork");
    for (const path of [target, fork, join(target, "scripts"), join(root, "home"), join(root, "tmp")]) mkdirSync(path, { recursive: true });
    cpSync(join(gateway, "artifacts"), join(target, "artifacts"), { recursive: true });
    copyFileSync(join(gateway, "pi-subagents-pin.json"), join(target, "pi-subagents-pin.json"));
    for (const path of ["src", "test-support", "vitest.config.ts", "vitest.nested.config.ts"]) cpSync(join(gateway, path), join(target, path), { recursive: true });
    symlinkSync(join(gateway, "node_modules"), join(target, "node_modules"));
    for (const file of ["check-pi-subagents.mjs", "build-pi-subagents-closure.py"]) copyFileSync(join(gateway, "scripts", file), join(target, "scripts", file));
    const env = { PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), npm_config_registry: usable ? "https://registry.npmjs.org/" : "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000", PYTHONDONTWRITEBYTECODE: "1", NODE_DISABLE_COMPILE_CACHE: "1", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "gc.auto", GIT_CONFIG_VALUE_0: "0", GIT_CONFIG_KEY_1: "maintenance.auto", GIT_CONFIG_VALUE_1: "false" };
    const git = (cwd, ...args) => command("git", ["-C", cwd, ...args], { env });
    for (const repo of [target, fork]) {
      git(repo, "init", "-q"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
    }
    writeFileSync(join(fork, "base"), "upstream\n");
    git(fork, "add", "."); git(fork, "commit", "-qm", "upstream");
    const ancestor = git(fork, "rev-parse", "HEAD");
    const pin = JSON.parse(readFileSync(join(target, "pi-subagents-pin.json"), "utf8"));
    pin.fork = { repository: null, commit: pin.fork.commit };
    pin.upstream = { package: "pi-subagents", release: `v${RELEASE}`, tagCommit: ancestor };
    writeFileSync(join(target, "pi-subagents-pin.json"), JSON.stringify(pin, null, 2) + "\n");
    writeFileSync(join(target, "package.json"), JSON.stringify({ type: "module", scripts: { "check:pi-subagents": "node scripts/check-pi-subagents.mjs" } }));
    git(target, "add", "."); git(target, "commit", "-qm", "initial pin");
    const version = `${RELEASE}-tron.99`;
    const manifest = { name: "pi-subagents", version, dependencies: {}, scripts: { prepack: "node build.mjs" } };
    writeFileSync(join(fork, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(fork, "build.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync("index.js", "export default () => {};\\n");\n');
    writeFileSync(join(fork, "package-lock.json"), JSON.stringify({ name: manifest.name, version, lockfileVersion: 3, packages: { "": { name: manifest.name, version, dependencies: {} } } }));
    if (usable) {
      command("tar", ["-xzf", join(gateway, pin.sourceArchive.path), "--strip-components=1", "-C", fork], { env });
      const realManifest = JSON.parse(readFileSync(join(fork, "package.json"), "utf8"));
      realManifest.version = version; realManifest.scripts = {}; delete realManifest.devDependencies;
      writeFileSync(join(fork, "package.json"), JSON.stringify(realManifest));
      const lock = JSON.parse(readFileSync(join(gateway, pin.lockfile.path), "utf8"));
      lock.version = version; lock.packages[""].version = version; delete lock.packages[""].devDependencies;
      writeFileSync(join(fork, "package-lock.json"), JSON.stringify(lock));
    }
    git(fork, "add", "."); git(fork, "commit", "-qm", "candidate");
    const commit = git(fork, "rev-parse", "HEAD");
    const spawn = (bin, args, options) => {
      if (bin === "git" && args[0] === "ls-remote") return { status: 0, stdout: `${ancestor}\trefs/tags/v${RELEASE}\n`, stderr: "" };
      if (bin === "npm" && args[0] === "view") return { status: 0, stdout: JSON.stringify(args[1] === "pi-subagents" ? "0.77.0" : { version: RELEASE, gitHead: ancestor, "dist.integrity": `sha512-${Buffer.alloc(64).toString("base64")}` }), stderr: "" };
      return spawnSync(bin, args, { ...options, env: { ...env, ...options?.env }, timeout: 120_000 });
    };
    return run({ target, fork, git, commit, pin, spawn, env, root });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function snapshot(root) {
  return Object.fromEntries(readdirSync(join(root, "artifacts")).map((name) => [name, readFileSync(join(root, "artifacts", name))]));
}

test("packs committed objects, builds a closure and retains current as previous", async () => {
  const { runUpdate } = await import(updater);
  fixture(({ target, fork, commit, pin, spawn, env, git }) => {
    writeFileSync(join(fork, "package.json"), "dirty working tree must not be read");
    const unrelated = join(target, "unrelated.txt"); writeFileSync(unrelated, "keep");
    const original = snapshot(target);
    const originalPin = readFileSync(join(target, "pi-subagents-pin.json"));
    const executed = [];
    const beforePublication = (bin, args, options) => {
      if (args.includes("src/e2e/kernel/delegation/managed-subagents.rollback.integration.test.ts")) {
        assert.deepEqual(readFileSync(join(target, "pi-subagents-pin.json")), originalPin);
        assert.deepEqual(snapshot(target), original);
        executed.push(args.find((arg) => arg.endsWith(".test.ts")));
      }
      return spawn(bin, args, options);
    };
    const result = runUpdate({ gatewayDir: target, forkRepo: fork, commit, spawn: beforePublication });
    assert.deepEqual(executed, ["src/e2e/kernel/delegation/managed-subagents.rollback.integration.test.ts"]);
    const candidate = JSON.parse(readFileSync(join(target, "pi-subagents-pin.json"), "utf8"));
    assert.equal(candidate.version, `${RELEASE}-tron.99`);
    assert.deepEqual(candidate.fork, { repository: null, commit });
    const { previous: _olderPin, ...retainedPin } = pin;
    assert.deepEqual(candidate.previous, retainedPin);
    assert.equal(result.latestUpstream, "0.77.0");
    assert.equal(readFileSync(unrelated, "utf8"), "keep");
    for (const [name, bytes] of Object.entries(original)) assert.deepEqual(readFileSync(join(target, "artifacts", name)), bytes);
    command(process.execPath, [join(target, "scripts/check-pi-subagents.mjs")], { env });
    assert.equal(result.rollbackProbe.passed, true);
    for (const name of ["previous", "candidate", "rollback"]) {
      const leg = result.rollbackProbe.legs.find((item) => item.leg === name);
      assert.ok(leg, `missing ${name} execution`);
      const selection = name === "candidate" ? candidate : retainedPin;
      assert.deepEqual(leg.receipt, { version: selection.version, sha512: selection.closure.sha512,
        forkCommit: selection.fork.commit });
    }
    assert.equal(git(fork, "rev-parse", "HEAD"), commit);
    assert.deepEqual(readdirSync(join(env.TMPDIR)), []);
    assert.equal(readdirSync(target).some((name) => name.startsWith(".pi-subagents-update-")), false);
  }, true);
});

test("one staging owner excludes overlapping updates without changing its candidate", async () => {
  const { runUpdate } = await import(updater);
  fixture(({ target, fork, commit, spawn }) => {
    let overlapped = false;
    const duringBuild = (bin, args, options) => {
      if (!overlapped && bin === "npm" && args[0] === "ci") {
        overlapped = true;
        assert.throws(() => runUpdate({ gatewayDir: target, forkRepo: fork, commit, spawn }), /already running|staging owner/);
      }
      return spawn(bin, args, options);
    };
    assert.throws(() => runUpdate({ gatewayDir: target, forkRepo: fork, commit, spawn: duringBuild }), /rollback probe/);
    assert.equal(overlapped, true);
    assert.notEqual(JSON.parse(readFileSync(join(target, "pi-subagents-pin.json"), "utf8")).version, `${RELEASE}-tron.99`);
    assert.equal(readdirSync(target).some((name) => name.startsWith(".pi-subagents-update-")), false);
  });
});

for (const failure of ["ancestor", "version", "missing-source", "dirty", "late-check", "build", "rollback", "join"]) {
  test(`refuses ${failure} and restores only invocation-owned files`, async () => {
    const { runUpdate } = await import(updater);
    fixture(({ target, fork, commit, spawn, git, env, root }) => {
      if (failure === "ancestor") {
        const files = Object.fromEntries(["package.json", "package-lock.json", "build.mjs"].map((name) => [name, readFileSync(join(fork, name))]));
        git(fork, "checkout", "--orphan", "unrelated"); git(fork, "rm", "-rf", ".");
        for (const [name, bytes] of Object.entries(files)) writeFileSync(join(fork, name), bytes);
        git(fork, "add", "."); git(fork, "commit", "-qm", "unrelated");
        commit = git(fork, "rev-parse", "HEAD");
      }
      if (failure === "version") {
        const manifest = JSON.parse(readFileSync(join(fork, "package.json"), "utf8")); manifest.version = RELEASE;
        writeFileSync(join(fork, "package.json"), JSON.stringify(manifest));
        const lock = JSON.parse(readFileSync(join(fork, "package-lock.json"), "utf8")); lock.version = manifest.version; lock.packages[""].version = manifest.version;
        writeFileSync(join(fork, "package-lock.json"), JSON.stringify(lock));
        git(fork, "add", "."); git(fork, "commit", "-qm", "not a Tron build"); commit = git(fork, "rev-parse", "HEAD");
      }
      if (failure === "build") {
        writeFileSync(join(fork, "build.mjs"), "process.exit(1);"); git(fork, "add", "."); git(fork, "commit", "-qm", "broken build"); commit = git(fork, "rev-parse", "HEAD");
      }
      const unrelated = join(target, "unrelated.txt"); writeFileSync(unrelated, "keep");
      if (failure === "dirty") writeFileSync(join(target, "pi-subagents-pin.json"), readFileSync(join(target, "pi-subagents-pin.json"), "utf8") + " ");
      const originalPin = readFileSync(join(target, "pi-subagents-pin.json")); const originalArtifacts = snapshot(target);
      if (failure === "rollback") {
        const probe = join(target, "src/e2e/kernel/delegation/managed-subagents.rollback.integration.test.ts");
        const source = readFileSync(probe, "utf8");
        const altered = source.replace('id: candidateTarget, message: "Return CHILD_ROLLBACK_RESUMED"', 'id: "missing-resume-target", message: "Return CHILD_ROLLBACK_RESUMED"');
        assert.notEqual(altered, source);
        writeFileSync(probe, altered);
      }
      let writerPid;
      let preserved;
      const injected = (bin, args, options) => {
        if (failure === "join" && args.includes("src/e2e/kernel/delegation/managed-subagents.rollback.integration.test.ts")) {
          const pidFile = join(root, "writer.pid");
          const writer = `const fs=require('node:fs'); process.removeAllListeners('SIGTERM'); process.on('SIGTERM',()=>{});
            fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); setInterval(()=>fs.writeFileSync(${JSON.stringify(join(root, "live"))},'writing'),1);`;
          const program = `const fs=require('node:fs'); const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(writer)}],{detached:true,stdio:'ignore'});
            const kill=process.kill.bind(process); process.kill=(pid,signal)=>{ if(signal==='SIGKILL') { const error=new Error('fixture termination denied'); error.code='EPERM'; throw error; } return kill(pid,signal); };
            const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(pidFile)})) return; clearInterval(timer); process.exit(0);},10);`;
          const result = spawnSync(process.execPath, ["--import", join(gateway, "test-support/fixture-process-owner.mjs"), "-e", program], {
            ...options, env: { ...options.env, TRON_TEST_PROCESS_OWNER: root,
              TRON_TEST_PROCESS_OWNER_FAILURE: options.env.TRON_TEST_PROCESS_OWNER_FAILURE ?? join(target, ".pi-subagents-update-staging", "process-owner-failure.jsonl"),
              NODE_OPTIONS: `--import=${join(gateway, "test-support/fixture-process-owner.mjs")}` }, timeout: 10_000,
          });
          writerPid = Number(readFileSync(pidFile, "utf8"));
          preserved = dirname(options.env.TRON_TEST_PROCESS_OWNER_FAILURE ?? join(target, ".pi-subagents-update-staging", "process-owner-failure.jsonl"));
          return result;
        }
        if (failure === "late-check" && bin === "npm" && args.join(" ") === "run check:pi-subagents") {
          assert.equal(JSON.parse(readFileSync(join(target, "pi-subagents-pin.json"), "utf8")).version, `${RELEASE}-tron.99`);
          return { status: 1, stderr: "injected offline check failure" };
        }
        return spawn(bin, args, options);
      };
      try {
        assert.throws(() => runUpdate({ gatewayDir: target, forkRepo: failure === "missing-source" ? undefined : fork, commit, spawn: injected }), {
          message: failure === "ancestor" ? /ancestor/ : failure === "version" ? /-tron/ : failure === "missing-source" ? /--fork-repo/ : failure === "dirty" ? /uncommitted|dirty/ : failure === "build" ? /pack/ : failure === "rollback" ? /rollback probe/ : failure === "join" ? /staging preserved.*fixture termination denied/s : /offline check failure/,
        });
        assert.deepEqual(readFileSync(join(target, "pi-subagents-pin.json")), originalPin);
        assert.deepEqual(snapshot(target), originalArtifacts);
        assert.equal(readFileSync(unrelated, "utf8"), "keep");
        assert.deepEqual(readdirSync(env.TMPDIR), []);
        if (failure === "join") {
          assert.equal(existsSync(preserved), true);
          const records = readFileSync(join(preserved, "process-owner-failure.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
          assert.ok(records.some(record => record.pids.includes(writerPid)));
          assert.ok(records.some(record => record.attemptedSignals.includes("SIGKILL")));
        } else assert.equal(readdirSync(target).some((name) => name.startsWith(".pi-subagents-update-")), false);
        assert.equal(existsSync(join(target, "pi-subagents-pin.json.tmp")), false);
      } finally {
        if (writerPid) {
          // oxlint-disable-next-line no-unsafe-finally -- a cleanup failure must surface even when the guarded block already failed
          try { process.kill(-writerPid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
          const deadline = Date.now() + 5_000;
          while (true) {
            // oxlint-disable-next-line no-unsafe-finally -- a cleanup failure must surface even when the guarded block already failed
            try { process.kill(writerPid, 0); } catch (error) { if (error.code === "ESRCH") break; throw error; }
            assert.ok(Date.now() < deadline, "writer must exit before removing preserved staging");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
        }
      }
    }, failure === "late-check" || failure === "rollback" || failure === "join");
  });
}

function writeLooseBlobs(gitDir, prefix, count) {
  const dir = join(gitDir, "objects", prefix);
  mkdirSync(dir, { recursive: true });
  for (let written = 0, index = 0; written < count; index++) {
    const content = Buffer.from(`auto-gc probe ${index}\n`);
    const header = Buffer.from(`blob ${content.length}\0`);
    const oid = createHash("sha1").update(header).update(content).digest("hex");
    if (!oid.startsWith(prefix)) continue;
    writeFileSync(join(dir, oid.slice(prefix.length)), deflateSync(Buffer.concat([header, content])));
    written++;
  }
}

function startedGitCommands(trace) {
  if (!existsSync(trace)) return [];
  return readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event === "start").map((event) => event.argv[1]);
}

test("fixture Git children never start automatic maintenance", () => {
  fixture(({ target, env, git, root }) => {
    git(target, "config", "gc.auto", "1"); git(target, "config", "gc.autoDetach", "false");
    writeLooseBlobs(join(target, ".git"), "17", 2);
    const guarded = join(root, "guarded.trace");
    command("git", ["-C", target, "commit", "--allow-empty", "-qm", "guarded"], { env: { ...env, GIT_TRACE2_EVENT: guarded } });
    assert.ok(existsSync(guarded), "the guarded commit wrote no trace2 events");
    assert.deepEqual(startedGitCommands(guarded).filter((name) => ["maintenance", "gc", "repack"].includes(name)), [], "fixture commit started automatic maintenance");
    const unguarded = join(root, "unguarded.trace");
    command("git", ["-C", target, "commit", "--allow-empty", "-qm", "unguarded"], { env: { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, GIT_TRACE2_EVENT: unguarded } });
    assert.ok(startedGitCommands(unguarded).includes("repack"), `eligible automatic maintenance did not repack: ${startedGitCommands(unguarded).join(" ")}`);
  });
});

describe("build-pi-subagents-closure", () => {
  const scripts = dirname(fileURLToPath(import.meta.url));
  const hash = (path, algorithm) => createHash(algorithm).update(readFileSync(path)).digest("hex");

  function run(command, args, options = {}) {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, ...options });
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
    return result.stdout;
  }

  test("a runtime-only lock builds with real npm without resolving development dependencies", () => {
    const root = mkdtempSync(join(tmpdir(), "tron-closure-test-"));
    try {
      for (const path of ["scripts", "artifacts", "source/package", "dependency/package", "home", "tmp"]) {
        mkdirSync(join(root, path), { recursive: true });
      }
      copyFileSync(join(scripts, "build-pi-subagents-closure.py"), join(root, "scripts/build.py"));
      const dependency = { name: "closure-test-runtime", version: "1.0.0" };
      writeFileSync(join(root, "dependency/package/package.json"), JSON.stringify(dependency));
      const dependencyArchive = join(root, "artifacts/dependency.tgz");
      run("tar", ["-czf", dependencyArchive, "-C", join(root, "dependency"), "package"]);
      const manifest = {
        name: "pi-subagents", version: "0.59.0",
        dependencies: { "closure-test-runtime": "1.0.0" },
        devDependencies: { "closure-test-unavailable-dev": "1.0.0" },
      };
      writeFileSync(join(root, "source/package/package.json"), JSON.stringify(manifest));
      const sourceArchive = join(root, "artifacts/source.tgz");
      run("tar", ["-czf", sourceArchive, "-C", join(root, "source"), "package/package.json"]);
      const lock = {
        name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
        packages: {
          "": { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies },
          "node_modules/closure-test-runtime": {
            version: dependency.version, resolved: `file:${dependencyArchive}`,
            integrity: `sha512-${createHash("sha512").update(readFileSync(dependencyArchive)).digest("base64")}`,
          },
        },
      };
      const lockPath = join(root, "artifacts/lock.json");
      writeFileSync(lockPath, JSON.stringify(lock));
      writeFileSync(join(root, "pi-subagents-pin.json"), JSON.stringify({
        name: manifest.name, version: manifest.version,
        sourceArchive: { path: "artifacts/source.tgz", sha256: hash(sourceArchive, "sha256") },
        lockfile: { path: "artifacts/lock.json", sha256: hash(lockPath, "sha256") },
        closure: { path: "artifacts/closure.tgz" },
      }));
      run("python3", ["-X", "faulthandler", join(root, "scripts/build.py")], {
        env: {
          PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
          npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0",
          npm_config_fetch_timeout: "1000",
        },
      });
      const archive = join(root, "artifacts/closure.tgz");
      const packaged = JSON.parse(run("tar", ["-xOzf", archive, "package/package.json"]));
      assert.deepEqual(packaged, { ...manifest, bundledDependencies: [dependency.name] });
      assert.deepEqual(JSON.parse(run("tar", ["-xOzf", archive, `package/node_modules/${dependency.name}/package.json`])), dependency);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("check-pi-subagents", () => {
  const checker = join(gateway, "scripts/check-pi-subagents.mjs");
  const pinPath = join(gateway, "pi-subagents-pin.json");

  function check(root) {
    return spawnSync(process.execPath, [checker, ...(root ? ["--root", root] : [])], { cwd: gateway, encoding: "utf8", timeout: 15_000 });
  }
  function copyInputs(root, pin) {
    mkdirSync(join(root, "artifacts"));
    const paths = new Set();
    for (const selection of [pin, pin.previous].filter(Boolean)) {
      paths.add(selection.sourceArchive?.path ?? selection.path);
      paths.add(selection.lockfile?.path);
      paths.add(selection.closure?.path);
    }
    for (const path of paths) copyFileSync(join(gateway, path), join(root, path));
  }

  const digest = (path, algorithm) => createHash(algorithm).update(readFileSync(path)).digest("hex");
  function tar(args) {
    const result = spawnSync("tar", args, { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
  function alterJson(path, alter) {
    const data = JSON.parse(readFileSync(path, "utf8"));
    alter(data);
    writeFileSync(path, JSON.stringify(data));
  }
  let baselineRoot;
  before(() => {
    baselineRoot = mkdtempSync(join(tmpdir(), "tron-closure-baselines-"));
    try {
      for (const selectionName of ["current", "fork predecessor", "registry predecessor"]) {
        const root = join(baselineRoot, selectionName);
        mkdirSync(root);
        const pin = JSON.parse(readFileSync(pinPath, "utf8"));
        if (selectionName === "registry predecessor") {
          const source = "artifacts/pi-subagents-0.59.0.tgz";
          const lock = "artifacts/pi-subagents-0.59.0-package-lock.json";
          const closure = "artifacts/pi-subagents-0.59.0-closure.tgz";
          pin.previous = { version: "0.59.0", path: source, sha512: digest(join(gateway, source), "sha512"),
            sourceIntegrity: `sha512-${createHash("sha512").update(readFileSync(join(gateway, source))).digest("base64")}`,
            lockfile: { path: lock, sha256: digest(join(gateway, lock), "sha256") },
            closure: { path: closure, sha512: digest(join(gateway, closure), "sha512") } };
        }
        copyInputs(root, pin);
        writeFileSync(join(root, "pi-subagents-pin.json"), JSON.stringify(pin));
        const selection = selectionName === "current" ? pin : pin.previous;
        const archive = join(gateway, selection.closure.path);
        const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8", timeout: 10_000 });
        assert.equal(listing.status, 0, listing.stderr || listing.error?.message);
        const manifests = listing.stdout.split("\n").filter((entry) => /\/(?:package\.json|package-lock\.json|\.package-lock\.json)$/u.test(entry));
        mkdirSync(join(root, "unpacked"));
        tar(["-xzf", archive, "-C", join(root, "unpacked"), ...manifests]);
      }
    } catch (error) {
      rmSync(baselineRoot, { recursive: true, force: true });
      throw error;
    }
  });
  after(() => { if (baselineRoot) rmSync(baselineRoot, { recursive: true, force: true }); });

  function alteredClosure(selectionName, alter, run) {
    const root = mkdtempSync(join(tmpdir(), "tron-closure-graph-"));
    try {
      cpSync(join(baselineRoot, selectionName), root, { recursive: true });
      const pin = JSON.parse(readFileSync(join(root, "pi-subagents-pin.json"), "utf8"));
      const selection = selectionName === "current" ? pin : pin.previous;
      const unpacked = join(root, "unpacked");
      alter(join(unpacked, "package"));
      const archive = join(root, "closure.tgz");
      tar(["-czf", archive, "-C", unpacked, "package"]);
      selection.closure = { path: relative(root, archive), sha512: digest(archive, "sha512") };
      writeFileSync(join(root, "pi-subagents-pin.json"), JSON.stringify(pin));
      run(check(root));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  for (const selection of ["current", "fork predecessor"]) {
    test(`refuses a missing transitive runtime dependency in the ${selection}`, () => {
      alteredClosure(selection, (root) => rmSync(join(root, "node_modules/jsbi"), { recursive: true }), (result) => {
        assert.notEqual(result.status, 0, "closure missing jsbi unexpectedly passed");
        assert.match(result.stderr, /missing.*jsbi/iu);
      });
    });
  }

  test("refuses an unpinned nested package that shadows the locked hoisted dependency", () => {
    alteredClosure("current", (root) => {
      const nested = join(root, "node_modules/@js-temporal/polyfill/node_modules/jsbi");
      cpSync(join(root, "node_modules/jsbi"), nested, { recursive: true });
      alterJson(join(nested, "package.json"), (manifest) => { manifest.version = "0.0.0"; });
    }, (result) => {
      assert.notEqual(result.status, 0, "unlocked nested dependency unexpectedly passed");
      assert.match(result.stderr, /dependency.*resolution/iu);
    });
  });

  for (const selection of ["current", "registry predecessor"]) {
    for (const failure of ["version", "integrity", "resolution", "runtime declarations", "source declarations"]) {
      test(`refuses ${failure} mismatch in the ${selection} closure`, () => {
        alteredClosure(selection, (root) => {
          const dependency = selection === "current" ? "jsbi" : "acorn";
          if (failure === "version") alterJson(join(root, `node_modules/${dependency}/package.json`), (manifest) => { manifest.version = "0.0.0"; });
          if (failure === "integrity" || failure === "resolution") alterJson(join(root, "node_modules/.package-lock.json"), (lock) => {
            lock.packages[`node_modules/${dependency}`][failure === "integrity" ? "integrity" : "resolved"] = failure === "integrity" ? `sha512-${Buffer.alloc(64).toString("base64")}` : "https://example.invalid/dependency.tgz";
          });
          if (failure === "runtime declarations") alterJson(join(root, `node_modules/${dependency}/package.json`), (manifest) => { manifest.dependencies = { "not-packaged": "1.0.0" }; });
          if (failure === "source declarations") alterJson(join(root, "package.json"), (manifest) => {
            delete manifest.dependencies.acorn;
            manifest.bundledDependencies = manifest.bundledDependencies.filter((name) => name !== "acorn");
          });
        }, (result) => {
          assert.notEqual(result.status, 0, `${failure} mismatch unexpectedly passed`);
          assert.match(result.stderr, /dependency|dependencies|integrity|resolution/iu);
        });
      });
    }
  }

  test("resolves nested versions, scoped hoisting and cycles without bundling host peers", () => {
    const root = mkdtempSync(join(tmpdir(), "tron-closure-graph-"));
    try {
      const pin = JSON.parse(readFileSync(pinPath, "utf8"));
      pin.previous = null;
      const manifest = { name: pin.name, version: pin.version, dependencies: { alpha: "^1.0.0", "@fixture/beta": "^1.0.0" },
        peerDependencies: { "@earendil-works/pi-ai": "*", typebox: "*" } };
      const nodes = {
        "node_modules/alpha": { name: "alpha", version: "1.0.0", dependencies: { shared: "^2.0.0" } },
        "node_modules/@fixture/beta": { name: "@fixture/beta", version: "1.0.0", dependencies: { shared: "^1.0.0", alpha: "^1.0.0" } },
        "node_modules/shared": { name: "shared", version: "1.0.0", dependencies: { "@fixture/beta": "^1.0.0" } },
        "node_modules/alpha/node_modules/shared": { name: "shared", version: "2.0.0" },
      };
      const records = Object.fromEntries(Object.entries(nodes).map(([path, node]) => [path, { ...node,
        resolved: `https://example.invalid/${node.name}-${node.version}.tgz`, integrity: `sha512-${Buffer.alloc(64).toString("base64")}` }]));
      const lock = { name: pin.name, version: pin.version, lockfileVersion: 3, packages: { "": manifest, ...records } };
      const source = join(root, "source");
      const closure = join(root, "closure");
      mkdirSync(join(source, "package"), { recursive: true });
      mkdirSync(join(closure, "package/node_modules"), { recursive: true });
      writeFileSync(join(source, "package/package.json"), JSON.stringify(manifest));
      writeFileSync(join(closure, "package/package.json"), JSON.stringify({ ...manifest, bundledDependencies: Object.keys(manifest.dependencies) }));
      writeFileSync(join(closure, "package/package-lock.json"), JSON.stringify(lock));
      writeFileSync(join(closure, "package/node_modules/.package-lock.json"), JSON.stringify({ packages: records }));
      for (const [path, node] of Object.entries(nodes)) {
        mkdirSync(join(closure, "package", path), { recursive: true });
        writeFileSync(join(closure, "package", path, "package.json"), JSON.stringify(node));
      }
      const lockPath = join(root, "lock.json");
      writeFileSync(lockPath, JSON.stringify(lock));
      for (const [field, directory] of [["sourceArchive", source], ["closure", closure]]) {
        const archive = join(root, `${field}.tgz`);
        tar(["-czf", archive, "-C", directory, "package"]);
        const algorithm = field === "closure" ? "sha512" : "sha256";
        pin[field] = { path: relative(root, archive), [algorithm]: digest(archive, algorithm) };
      }
      pin.lockfile = { path: relative(root, lockPath), sha256: digest(lockPath, "sha256") };
      writeFileSync(join(root, "pi-subagents-pin.json"), JSON.stringify(pin));
      const result = check(root);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the vendored source and closure match their pinned provenance", () => {
    const result = check();
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  test("a previous pin must bind a source archive and lockfile", () => {
    const root = mkdtempSync(join(tmpdir(), "tron-previous-pin-"));
    try {
      const pin = JSON.parse(readFileSync(pinPath, "utf8"));
      copyInputs(root, pin);
      pin.previous = { version: "0.59.0", path: "artifacts/missing.tgz", sha512: "a".repeat(128) };
      writeFileSync(join(root, "pi-subagents-pin.json"), JSON.stringify(pin));
      const result = check(root);
      assert.notEqual(result.status, 0, "incomplete previous pin unexpectedly passed");
      assert.match(result.stderr, /previous|predecessor/iu);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a modified closure is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "tron-closure-tamper-"));
    try {
      const pin = JSON.parse(readFileSync(pinPath, "utf8"));
      copyInputs(root, pin);
      const artifact = join(gateway, pin.closure.path);
      const tampered = join(root, "tampered.tgz");
      const bytes = readFileSync(artifact);
      bytes[bytes.length - 1] ^= 1;
      writeFileSync(tampered, bytes);
      pin.closure.path = relative(root, tampered);
      writeFileSync(join(root, "pi-subagents-pin.json"), JSON.stringify(pin));
      const result = check(root);
      assert.notEqual(result.status, 0, "tampered closure unexpectedly passed integrity validation");
      assert.match(result.stderr, /SHA-512|digest|integrity|escapes/iu);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
