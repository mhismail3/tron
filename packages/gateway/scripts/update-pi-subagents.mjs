#!/usr/bin/env node
// Prepare a reviewed provider build from immutable git objects, never deploy it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GATEWAY = dirname(dirname(fileURLToPath(import.meta.url)));
const PIN = "pi-subagents-pin.json";
const NESTED_CONFIG = ["--config", "vitest.nested.config.ts"];
const UPSTREAM = "https://github.com/nicobailon/pi-subagents.git";
const hash = (bytes, algorithm) => createHash(algorithm).update(bytes).digest("hex");
function repositoryToolchain() {
  const repository = join(GATEWAY, "../..");
  const npm = /^TRON_NODE_NPM_VERSION=(\S+)$/mu.exec(readFileSync(join(repository, "config/ci-toolchain.env"), "utf8"))?.[1];
  if (!npm) throw new Error("config/ci-toolchain.env names no TRON_NODE_NPM_VERSION");
  return { node: readFileSync(join(repository, ".node-version"), "utf8").trim(), npm };
}
const commitId = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);

export function runUpdate({ gatewayDir = GATEWAY, forkRepo, commit, upstreamRelease, spawn = spawnSync } = {}) {
  const root = resolve(gatewayDir);
  if (!commitId(commit)) throw new Error("fork commit must be one full 40-character commit hash (archives are not accepted)");
  const staging = join(root, ".pi-subagents-update-staging");
  try { mkdirSync(staging, { mode: 0o700 }); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("provider update already running or interrupted: inspect the staging owner before removing .pi-subagents-update-staging");
    throw error;
  }
  const processOwnerFailure = join(staging, "process-owner-failure.jsonl");
  const created = [];
  let published = false;
  let originalBytes;
  const pinPath = join(root, PIN);
  try {
    const invoke = (bin, args, cwd = root, env = process.env, raw = false) => {
      const result = spawn(bin, args, { cwd, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 120_000 });
      if (result.status !== 0) throw new Error(`${bin} ${args.join(" ")} failed (exit ${result.status ?? "unknown"}): ${(result.stderr || result.stdout || result.error?.message || "").trim()}`);
      return raw ? (result.stdout ?? "") : (result.stdout ?? "").trim();
    };
    const dirty = invoke("git", ["status", "--porcelain", "--untracked-files=all", "--", PIN, "artifacts/pi-subagents*", "package.json", "package-lock.json"]);
    if (dirty) throw new Error("refusing update: provider pin, artifacts or package manifests have uncommitted changes");
    if (!lstatSync(pinPath).isFile() || lstatSync(pinPath).isSymbolicLink()) throw new Error("pin must be a regular file");
    originalBytes = readFileSync(pinPath);
    const current = JSON.parse(originalBytes);
    const repository = current.fork?.repository;
    if (repository === null && !forkRepo) throw new Error("--fork-repo is required while fork.repository is null");
    if (repository !== null && forkRepo !== undefined && forkRepo !== repository) throw new Error("--fork-repo must match the pinned fork.repository");
    const source = forkRepo ?? repository;
    if (typeof source !== "string" || !source) throw new Error("fork.repository must be a repository URL or null with --fork-repo");
    const toolchain = repositoryToolchain();
    if (process.versions.node !== toolchain.node) throw new Error(`use the repository-pinned Node ${toolchain.node} (scripts/tron-node exec), not ${process.versions.node}`);
    if (invoke("npm", ["--version"]) !== toolchain.npm) throw new Error(`use npm ${toolchain.npm} paired with the repository-pinned Node`);
    invoke(process.execPath, [join(root, "scripts/check-pi-subagents.mjs")]);

    for (const path of ["home", "tmp", "export", "candidate/scripts", "candidate/artifacts"]) mkdirSync(join(staging, path), { recursive: true });
    const env = { PATH: process.env.PATH, HOME: join(staging, "home"), TMPDIR: join(staging, "tmp"), PYTHONDONTWRITEBYTECODE: "1", npm_config_cache: join(staging, "home/cache"), npm_config_engine_strict: "true", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "30000" };
    if (current.upstream?.package !== "pi-subagents" || !/^v0\.\d+\.\d+$/u.test(current.upstream.release) || !commitId(current.upstream.tagCommit)) throw new Error("upstream release/tag provenance is invalid");
    if (upstreamRelease !== undefined && !/^v0\.\d+\.\d+$/u.test(upstreamRelease)) throw new Error("--upstream must name a release tag such as v0.90.0");
    const release = (upstreamRelease ?? current.upstream.release).slice(1);
    const metadata = JSON.parse(invoke("npm", ["view", `pi-subagents@${release}`, "version", "gitHead", "dist.integrity", "--json", "--prefer-online", "--offline=false", "--registry=https://registry.npmjs.org/"], root, env));
    const integrity = metadata["dist.integrity"] ?? metadata.dist?.integrity;
    const upstream = upstreamRelease === undefined ? current.upstream : { package: "pi-subagents", release: upstreamRelease, tagCommit: metadata.gitHead };
    if (metadata.version !== release || !commitId(metadata.gitHead) || metadata.gitHead !== upstream.tagCommit || typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(integrity)) throw new Error("upstream npm release metadata disagrees with the release/tag");
    const refs = invoke("git", ["ls-remote", UPSTREAM, `refs/tags/${upstream.release}`, `refs/tags/${upstream.release}^{}`], root, env).split("\n").map((line) => line.split(/\s+/u));
    const tagCommit = refs.find(([, ref]) => ref === `refs/tags/${upstream.release}^{}`)?.[0] ?? refs.find(([, ref]) => ref === `refs/tags/${upstream.release}`)?.[0];
    if (tagCommit !== upstream.tagCommit) throw new Error("upstream release tag commit disagrees with npm gitHead");
    const latestUpstream = JSON.parse(invoke("npm", ["view", "pi-subagents", "version", "--json", "--prefer-online", "--offline=false", "--registry=https://registry.npmjs.org/"], root, env));
    let fork = resolve(source);
    if (!existsSync(fork)) {
      fork = join(staging, "fork.git");
      invoke("git", ["clone", "--bare", "--", source, fork], root, env);
    }
    const git = (...args) => invoke("git", ["-C", fork, ...args], root, env);
    if (git("rev-parse", "--verify", `${commit}^{commit}`) !== commit) throw new Error("fork commit is not an exact commit object");
    try { git("merge-base", "--is-ancestor", upstream.tagCommit, commit); }
    catch { throw new Error("pinned upstream tag commit must be an ancestor of fork commit"); }
    const exportRoot = join(staging, "export");
    git("archive", "--format=tar", `--output=${join(staging, "source.tar")}`, commit);
    invoke("tar", ["-xf", join(staging, "source.tar"), "-C", exportRoot], root, env);
    const lockBytes = Buffer.from(invoke("git", ["-C", fork, "show", `${commit}:package-lock.json`], root, env, true));
    const manifest = JSON.parse(readFileSync(join(exportRoot, "package.json"), "utf8"));
    if (manifest.name !== "pi-subagents" || !/^0\.\d+\.\d+-tron\.\d+$/u.test(manifest.version) || !manifest.version.startsWith(`${release}-tron.`)) throw new Error("fork package must be the pinned upstream release with an exact -tron.N version");
    if (manifest.version === current.version) throw new Error("candidate must have a new immutable -tron.N version");
    const paths = {
      source: `artifacts/pi-subagents-${manifest.version}.tgz`,
      lock: `artifacts/pi-subagents-${manifest.version}-package-lock.json`,
      closure: `artifacts/pi-subagents-${manifest.version}-closure.tgz`,
    };
    for (const path of Object.values(paths)) if (existsSync(join(root, path))) throw new Error(`immutable artifact already exists: ${path}`);
    invoke("npm", ["ci", "--ignore-scripts", "--omit=peer", "--engine-strict", "--no-audit", "--no-fund"], exportRoot, env);
    const packed = JSON.parse(invoke("npm", ["pack", "--silent", "--json", `--pack-destination=${join(staging, "candidate/artifacts")}`], exportRoot, env));
    if (!Array.isArray(packed) || packed.length !== 1 || packed[0].filename !== `pi-subagents-${manifest.version}.tgz`) throw new Error("npm pack produced unexpected package identity");
    const candidateRoot = join(staging, "candidate");
    const sourceBytes = readFileSync(join(candidateRoot, paths.source));
    writeFileSync(join(candidateRoot, paths.lock), lockBytes);
    const { previous: _previous, ...previous } = current;
    const candidate = {
      ...previous, version: manifest.version, nodeVersion: toolchain.node, npmVersion: toolchain.npm, fork: { repository, commit }, upstream,
      sourceArchive: { path: paths.source, sha256: hash(sourceBytes, "sha256") },
      lockfile: { path: paths.lock, sha256: hash(lockBytes, "sha256") },
      closure: { path: paths.closure }, previous,
    };
    writeFileSync(join(candidateRoot, PIN), JSON.stringify(candidate, null, 2) + "\n");
    copyFileSync(join(root, "scripts/build-pi-subagents-closure.py"), join(candidateRoot, "scripts/build-pi-subagents-closure.py"));
    invoke("python3", ["-X", "faulthandler", join(candidateRoot, "scripts/build-pi-subagents-closure.py")], candidateRoot, env);
    candidate.closure.sha512 = hash(readFileSync(join(candidateRoot, paths.closure)), "sha512");
    for (const input of [previous.sourceArchive.path, previous.lockfile.path, previous.closure.path]) copyFileSync(join(root, input), join(candidateRoot, input));
    copyFileSync(join(root, "scripts/check-pi-subagents.mjs"), join(candidateRoot, "scripts/check-pi-subagents.mjs"));
    writeFileSync(join(candidateRoot, PIN), JSON.stringify(candidate, null, 2) + "\n");
    invoke(process.execPath, [join(candidateRoot, "scripts/check-pi-subagents.mjs")], candidateRoot, env);
    for (const path of ["src", "test-support", "vitest.config.ts", "vitest.nested.config.ts", "package.json"]) cpSync(join(root, path), join(candidateRoot, path), { recursive: true });
    symlinkSync(join(root, "node_modules"), join(candidateRoot, "node_modules"));
    const gate = (label, file, reportName, reportEnv, config = ["--maxWorkers=2"], extraEnv = {}) => {
      const reportPath = join(staging, reportName);
      try {
        invoke(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", ...config, file], candidateRoot, { ...env, ...extraEnv, [reportEnv]: reportPath, TRON_TEST_PROCESS_OWNER_FAILURE: processOwnerFailure });
        const report = JSON.parse(readFileSync(reportPath, "utf8"));
        if (report.passed !== true) throw new Error("execution report did not pass");
        return report;
      } catch (error) { throw new Error(`${label} failed: ${error.message}`, { cause: error }); }
    };
    const rollbackProbe = gate("previous-candidate-previous rollback probe", "src/e2e/kernel/delegation/managed-subagents.rollback.integration.test.ts", "rollback.json", "TRON_SUBAGENTS_ROLLBACK_REPORT", NESTED_CONFIG, { TRON_SUBAGENTS_SOURCE_GATEWAY: root });
    if (existsSync(processOwnerFailure)) throw new Error("probe process join failed before publication");
    for (const path of Object.values(paths)) {
      const bytes = readFileSync(join(candidateRoot, path));
      const destination = join(root, path);
      const file = openSync(destination, "wx");
      created.push(destination);
      try { writeFileSync(file, bytes); } finally { closeSync(file); }
    }
    renameSync(join(candidateRoot, PIN), pinPath);
    published = true;
    invoke("npm", ["run", "check:pi-subagents"], root, env);
    return { version: candidate.version, forkCommit: commit, upstream, latestUpstream, closureSha512: candidate.closure.sha512, rollbackProbe };
  } catch (error) {
    if (published) {
      const restore = join(staging, "restore-pin.json");
      writeFileSync(restore, originalBytes);
      renameSync(restore, pinPath);
    }
    for (const path of created) rmSync(path);
    throw error;
  } finally {
    if (existsSync(processOwnerFailure)) {
      const failure = readFileSync(processOwnerFailure, "utf8").slice(0, 4_096).trim();
      // oxlint-disable-next-line no-unsafe-finally -- a cleanup failure must surface even when the guarded block already failed
      throw new Error(`probe process join failed; staging preserved at ${staging}: ${failure}`);
    }
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const options = {};
    while (args.length > 1 && (args[0] === "--fork-repo" || args[0] === "--upstream")) options[args.shift() === "--fork-repo" ? "forkRepo" : "upstreamRelease"] = args.shift();
    if (args.length !== 1) throw new Error("usage: update:pi-subagents -- [--fork-repo <path-or-url>] [--upstream <vX.Y.Z>] <full-fork-commit>");
    options.commit = args[0];
    console.log(JSON.stringify(runUpdate(options), null, 2));
  } catch (error) {
    console.error(`pi-subagents update failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
