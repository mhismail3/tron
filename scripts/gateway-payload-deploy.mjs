#!/usr/bin/env node
// Agent-manageable Gateway payload staging and promotion.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { createRequire } from "node:module";
import { appendFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isIP } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  access,
  chmod,
  cp,
  lstat,
  readlink,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const adjacentPackage = join(scriptDirectory, "..", "package.json");
const sourcePackage = join(scriptDirectory, "../packages/gateway/package.json");
const dependencyPackage = (() => {
  try { return existsSync(adjacentPackage) ? adjacentPackage : sourcePackage; } catch { return sourcePackage; }
})();
const requireForDependencies = createRequire(dependencyPackage);
const WebSocket = requireForDependencies("ws");
const lockfile = requireForDependencies("proper-lockfile");
const stableActivity = new AsyncLocalStorage();

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PACKAGE_JSON_BYTES = 64 * 1024;
const MAX_PACKAGE_LOCK_BYTES = 16 * 1024 * 1024;
const MAX_PUSH_CONFIG_BYTES = 4 * 1024;
const SCHEMA = 1;
const KIND = "tron-gateway-payload";
const SELECTION_KIND = "tron-gateway-selection";
const PAYLOAD_FINGERPRINT_COVERAGE = "app/** and runtime/** regular files";
const MANIFEST_KEYS = [
  "schema", "kind", "gatewayVersion", "protocolVersion", "minProtocolVersion", "nodeVersion",
  "sourceRevision", "runtimeEpoch", "channel", "version", "payloadFingerprint", "dependencyTreeCoverage",
];
const PAYLOAD_PI_CLI = "app/node_modules/.bin/pi";
const PAYLOAD_PI_ALIAS_TARGET = "../../app/node_modules/.bin/pi";
const PROTOCOL_VERSION = 24;
const MIN_PROTOCOL_VERSION = 24;
export const PINNED_XCODEGEN_VERSION = "2.45.3";
export const PINNED_NPM_VERSION = "11.21.3";
export const PINNED_NPM_TREE_SHA256 = "7cd1bb241d1892c857f8f2004c57e279d0e0abb1dc397c0aa2167a95b52b9ee7";
const LOCAL_CREDENTIAL_MAX_BYTES = 64 * 1024;
const MAX_RETAINED_VERSIONS = 8;
const PAYLOAD_COPY_TIMEOUT_MS = 120_000;
const MACOS_CP = "/bin/cp";
const PAYLOAD_FINGERPRINT_READ_CONCURRENCY = 16;
const REQUIREMENTS = [
  ["app/dist/index.js", 1_024, false],
  ["app/package.json", 1, false],
  ["app/package-lock.json", 1, false],
  ["app/PushService.xcconfig", 1, false],
  ["app/scripts/gateway-payload-deploy.mjs", 1, false],
  ["app/node_modules", 0, true],
  ["runtime/node-arm64", 1_048_576, false, true],
  ["runtime/node-x64", 1_048_576, false, true],
  ["runtime/npm-arm64/bin/npm-cli.js", 1, false, true],
  ["runtime/npm-x64/bin/npm-cli.js", 1, false, true],
  ["runtime/xcodegen/bin/xcodegen", 1_048_576, false, true],
  ["runtime/xcodegen/share/xcodegen/SettingPresets/base.yml", 1, false, false],
];

function ipv6Bytes(address) {
  if (address.includes("%") || isIP(address) !== 6) return null;
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const parse = (part) => part === "" ? [] : part.split(":").flatMap((piece, index, pieces) => {
    if (piece.includes(".")) {
      if (index !== pieces.length - 1) return [];
      const octets = piece.split(".").map(Number);
      return octets.length === 4 && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
        ? [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]] : [];
    }
    return /^[0-9a-f]{1,4}$/u.test(piece) ? [Number.parseInt(piece, 16)] : [];
  });
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  if (left.length + right.length > 8 || (halves.length === 1 && left.length !== 8)) return null;
  const words = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
  return words.flatMap((word) => [word >>> 8, word & 0xff]);
}

export function isTailscaleAddress(address) {
  if (typeof address !== "string") return false;
  if (isIP(address) === 4) {
    const octets = address.split(".").map(Number);
    return octets.length === 4 && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
      && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }
  const bytes = ipv6Bytes(address);
  return bytes !== null && bytes[0] === 0xfd && bytes[1] === 0x7a && bytes[2] === 0x11
    && bytes[3] === 0x5c && bytes[4] === 0xa1 && bytes[5] === 0xe0;
}

export function resolveDeploymentHost(raw, interfaces = networkInterfaces()) {
  const requested = raw?.trim() || "tailscale";
  if (requested !== "tailscale") return requested;
  const candidates = Object.entries(interfaces).flatMap(([name, addresses]) => (addresses ?? [])
    .filter((candidate) => !candidate.internal && isTailscaleAddress(candidate.address))
    .map((candidate) => ({ ...candidate, name })));
  candidates.sort((left, right) => {
    const family = (value) => value === "IPv4" || value === 4 ? 0 : 1;
    const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
    const compareIPv4 = (a, b) => {
      const leftOctets = a.split(".").map(Number);
      const rightOctets = b.split(".").map(Number);
      for (let index = 0; index < leftOctets.length; index += 1) {
        if (leftOctets[index] !== rightOctets[index]) return leftOctets[index] - rightOctets[index];
      }
      return 0;
    };
    const leftFamily = family(left.family);
    const rightFamily = family(right.family);
    return leftFamily - rightFamily
      || (leftFamily === 0 ? compareIPv4(left.address, right.address) : compare(left.address, right.address))
      || compare(left.name, right.name);
  });
  if (candidates[0]) return candidates[0].address;
  throw new Error("Tailscale is not connected; Tron cannot reach the Gateway");
}

export function protocolHandshakeCompatible(frame, expected = PROTOCOL_VERSION) {
  return !!frame && frame.type === "hello"
    && frame.protocolVersion === expected && frame.minProtocolVersion === expected;
}

export function validComponent(value, maximum) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= maximum
    && value !== "." && value !== ".." && /^[A-Za-z0-9._-]+$/u.test(value);
}

function fingerprint(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function under(root, candidate) {
  const rootPath = resolve(root);
  const candidatePath = resolve(candidate);
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}/`);
}

async function regular(path, minimum = 1) {
  const info = await stat(path);
  return info.isFile() && info.size >= minimum;
}

async function validatePayloadSymlink(root, path, relativePath) {
  if (/[\u0000-\u001f\u007f]/u.test(relativePath)) throw new Error(`payload path contains control bytes: ${relativePath}`);
  const targetText = await readlink(path);
  if (!targetText || /[\u0000-\u001f\u007f]/u.test(targetText)) throw new Error(`payload symlink target contains control bytes: ${relativePath}`);
  const target = await realpath(path).catch(() => { throw new Error(`payload contains a dangling symlink: ${relativePath}`); });
  if (!under(root, target)) throw new Error(`payload symlink escapes root: ${relativePath}`);
  if (!under(join(root, "app"), target) && !under(join(root, "runtime"), target)) {
    throw new Error(`payload symlink target is outside fingerprinted payload trees: ${relativePath}`);
  }
  const targetInfo = await stat(target);
  if (!targetInfo.isFile()) throw new Error(`payload symlink target is not a regular file: ${relativePath}`);
  return readlink(path);
}

async function validateRuntimeNodeAlias(root, architecture) {
  const directory = join(root, "runtime", `bin-${architecture}`);
  const alias = join(directory, "node");
  const runtime = join(root, "runtime", `node-${architecture}`);
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error(`runtime Node alias directory is not regular: ${architecture}`);
  const aliasInfo = await lstat(alias);
  if (!aliasInfo.isSymbolicLink()) throw new Error(`runtime Node alias is not a symlink: ${architecture}`);
  const expectedTarget = `../node-${architecture}`;
  if (await readlink(alias) !== expectedTarget) throw new Error(`runtime Node alias target is invalid: ${architecture}`);
  const [resolvedAlias, resolvedRuntime] = await Promise.all([
    realpath(alias).catch(() => { throw new Error(`runtime Node alias is dangling: ${architecture}`); }),
    realpath(runtime),
  ]);
  if (!under(root, resolvedAlias) || resolvedAlias !== resolvedRuntime) throw new Error(`runtime Node alias does not resolve to its architecture runtime: ${architecture}`);
  const runtimeInfo = await stat(resolvedRuntime);
  if (!runtimeInfo.isFile() || (runtimeInfo.mode & 0o111) === 0) throw new Error(`runtime Node alias target is not executable: ${architecture}`);
}

async function npmRuntimeTreeDigest(root) {
  const records = [];
  const reads = [];
  async function visit(directory, relativeDirectory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => Buffer.from(left.name).compare(Buffer.from(right.name)));
    if (relativeDirectory) records.push({ path: `directory:${relativeDirectory}`, data: undefined });
    for (const entry of entries) {
      const relative = relativeDirectory ? join(relativeDirectory, entry.name) : entry.name;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`npm runtime contains a symlink: ${relative}`);
      if (entry.isDirectory()) await visit(path, relative);
      else if (entry.isFile()) {
        const record = { path: `file:${relative}`, data: undefined };
        records.push(record);
        reads.push({ record, path });
      } else throw new Error(`npm runtime contains an unsupported entry: ${relative}`);
    }
  }
  await visit(root, "");
  for (let start = 0; start < reads.length; start += PAYLOAD_FINGERPRINT_READ_CONCURRENCY) {
    await Promise.all(reads.slice(start, start + PAYLOAD_FINGERPRINT_READ_CONCURRENCY).map(async ({ record, path }) => {
      record.data = await readFile(path);
    }));
  }
  records.sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
  const hash = createHash("sha256");
  for (const record of records) {
    hash.update(record.path); hash.update(Buffer.from([0]));
    if (record.data !== undefined) { hash.update(record.data); hash.update(Buffer.from([0])); }
  }
  return hash.digest("hex");
}

async function validateRuntimeNpmAlias(root, architecture) {
  const runtime = join(root, "runtime", `npm-${architecture}`);
  const packageJson = join(runtime, "package.json");
  const cli = join(runtime, "bin/npm-cli.js");
  const alias = join(root, "runtime", `bin-${architecture}`, "npm");
  const [runtimeInfo, packageInfo, cliInfo, aliasInfo] = await Promise.all([lstat(runtime), lstat(packageJson), lstat(cli), lstat(alias)]);
  if (!runtimeInfo.isDirectory() || runtimeInfo.isSymbolicLink()
    || !packageInfo.isFile() || packageInfo.isSymbolicLink()
    || !cliInfo.isFile() || cliInfo.isSymbolicLink() || (cliInfo.mode & 0o111) === 0) {
    throw new Error(`payload npm runtime is missing or substituted: ${architecture}`);
  }
  let version;
  try {
    version = JSON.parse(await readFile(packageJson, "utf8")).version;
  } catch {
    throw new Error(`payload npm runtime metadata is invalid: ${architecture}`);
  }
  if (version !== PINNED_NPM_VERSION) throw new Error(`payload npm runtime version is not pinned: ${architecture}`);
  if (await npmRuntimeTreeDigest(runtime) !== PINNED_NPM_TREE_SHA256) throw new Error(`payload npm runtime content is not from the pinned Node archive: ${architecture}`);
  if (!aliasInfo.isSymbolicLink() || await readlink(alias) !== `../npm-${architecture}/bin/npm-cli.js`) {
    throw new Error(`runtime npm alias target is invalid: ${architecture}`);
  }
  const [resolvedAlias, resolvedCli] = await Promise.all([realpath(alias), realpath(cli)]);
  if (!under(root, resolvedAlias) || resolvedAlias !== resolvedCli) throw new Error(`runtime npm alias does not resolve to npm CLI: ${architecture}`);
}

async function validateRuntimePiAlias(root, architecture) {
  const directory = join(root, "runtime", `bin-${architecture}`);
  const alias = join(directory, "pi");
  const cli = join(root, PAYLOAD_PI_CLI);
  const packageRoot = join(root, "app/node_modules/@earendil-works/pi-coding-agent");
  const nodeModulesRoot = join(root, "app/node_modules");
  const [cliInfo, aliasInfo, packageInfo, nodeModulesInfo] = await Promise.all([lstat(cli), lstat(alias), lstat(packageRoot), lstat(nodeModulesRoot)]);
  if (!cliInfo.isSymbolicLink() || !packageInfo.isDirectory() || !nodeModulesInfo.isDirectory()) throw new Error("payload npm Pi projection or package root is missing or substituted");
  const [resolvedCli, resolvedPackage, resolvedNodeModules, resolvedApp] = await Promise.all([realpath(cli), realpath(packageRoot), realpath(nodeModulesRoot), realpath(join(root, "app"))]);
  if (!under(resolvedApp, resolvedNodeModules) || !under(resolvedNodeModules, resolvedPackage)) throw new Error("payload Pi package root escapes app/node_modules");
  if (!under(resolvedPackage, resolvedCli)) throw new Error("payload npm Pi projection escapes pi-coding-agent");
  let declaredBin;
  try {
    const packageJsonPath = join(packageRoot, "package.json");
    const packageJsonInfo = await lstat(packageJsonPath);
    if (!packageJsonInfo.isFile() || packageJsonInfo.isSymbolicLink() || packageJsonInfo.size > MAX_PACKAGE_JSON_BYTES) throw new Error("package metadata is missing, substituted, or oversized");
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
    declaredBin = typeof packageJson.bin === "object" && packageJson.bin !== null ? packageJson.bin.pi : undefined;
  } catch {
    throw new Error("payload pi-coding-agent package metadata is missing or invalid");
  }
  if (typeof declaredBin !== "string" || !declaredBin || isAbsolute(declaredBin) || declaredBin.split(/[\\/]/u).includes("..")) {
    throw new Error("payload pi-coding-agent bin.pi is unsafe or missing");
  }
  const resolvedDeclared = await realpath(join(packageRoot, declaredBin));
  if (await readlink(cli) !== relative(dirname(cli), join(packageRoot, declaredBin)) || resolvedDeclared !== resolvedCli) {
    throw new Error("payload npm Pi projection disagrees with declared bin.pi");
  }
  const cliTargetInfo = await stat(resolvedCli);
  if (!cliTargetInfo.isFile() || (cliTargetInfo.mode & 0o111) === 0) throw new Error("payload npm Pi projection target is not executable");
  if (!aliasInfo.isSymbolicLink()) throw new Error(`runtime Pi alias is not a symlink: ${architecture}`);
  if (await readlink(alias) !== PAYLOAD_PI_ALIAS_TARGET) throw new Error(`runtime Pi alias target is invalid: ${architecture}`);
  const resolvedAlias = await realpath(alias);
  if (!under(root, resolvedAlias) || resolvedAlias !== resolvedCli) throw new Error(`runtime Pi alias does not resolve to npm Pi projection: ${architecture}`);
}

async function completePayload(root) {
  const requested = resolve(root);
  if ((await lstat(requested)).isSymbolicLink()) throw new Error("payload root must not be a symlink");
  const resolved = await realpath(requested);
  const rootInfo = await stat(resolved);
  if (!rootInfo.isDirectory()) throw new Error("payload root is not a directory");
  for (const directory of ["app", "runtime"]) {
    const directoryInfo = await lstat(join(resolved, directory));
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error(`payload root is not a regular directory: ${directory}`);
  }
  for (const [path, minimum, directory, executable = false] of REQUIREMENTS) {
    const candidate = join(resolved, path);
    if (!under(resolved, candidate)) throw new Error(`payload path escapes root: ${path}`);
    const linkInfo = await lstat(candidate);
    if (linkInfo.isSymbolicLink()) throw new Error(`payload required entry is not regular: ${path}`);
    const info = await stat(candidate);
    if (directory ? !info.isDirectory() : !info.isFile() || info.size < minimum) {
      throw new Error(`payload is incomplete: ${path}`);
    }
    if (executable && (info.mode & 0o111) === 0) {
      throw new Error(`runtime is not executable: ${path}`);
    }
  }
  for (const [path, maximum] of [
    ["app/package.json", MAX_PACKAGE_JSON_BYTES],
    ["app/package-lock.json", MAX_PACKAGE_LOCK_BYTES],
  ]) {
    if ((await stat(join(resolved, path))).size > maximum) throw new Error(`payload document exceeds ${maximum} byte limit: ${path}`);
  }
  await validateRuntimeNodeAlias(resolved, "arm64");
  await validateRuntimeNodeAlias(resolved, "x64");
  await validateRuntimeNpmAlias(resolved, "arm64");
  await validateRuntimeNpmAlias(resolved, "x64");
  await validateRuntimePiAlias(resolved, "arm64");
  await validateRuntimePiAlias(resolved, "x64");
}

async function regularFiles(root, prefix) {
  const output = [];
  const payloadRoot = await realpath(root);
  async function visit(directory, relativePath) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryRelative = relativePath ? join(relativePath, entry.name) : entry.name;
      if (/[\u0000-\u001f\u007f]/u.test(entry.name)) throw new Error(`payload path contains control bytes: ${entryRelative}`);
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path, entryRelative);
      else if (entry.isFile()) output.push({ path: entryRelative, target: undefined });
      else if (entry.isSymbolicLink()) {
        if (entryRelative.startsWith("runtime/npm-")) throw new Error(`npm runtime contains a symlink: ${entryRelative}`);
        const target = await validatePayloadSymlink(payloadRoot, path, entryRelative);
        output.push({ path: entryRelative, target });
      } else throw new Error(`payload contains unsupported entry: ${entryRelative}`);
    }
  }
  await visit(join(root, prefix), prefix);
  return output;
}

export async function payloadFingerprint(root) {
  await completePayload(root);
  return payloadTreeFingerprint(root);
}

export async function payloadTreeFingerprint(root) {
  return digestEntries(root, [...(await regularFiles(root, "app")), ...(await regularFiles(root, "runtime"))]);
}

async function payloadSubtreeFingerprint(root, prefix) {
  return digestEntries(root, await regularFiles(root, prefix));
}

async function digestEntries(root, entries) {
  const files = entries.sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)));
  const lines = [];
  for (let start = 0; start < files.length; start += PAYLOAD_FINGERPRINT_READ_CONCURRENCY) {
    const batch = files.slice(start, start + PAYLOAD_FINGERPRINT_READ_CONCURRENCY);
    lines.push(...await Promise.all(batch.map(async (entry) => {
      if (entry.target !== undefined) {
        const digest = createHash("sha256").update(`${entry.target}\n`).digest("hex");
        return `symlink:${digest}  ${entry.path}\n`;
      }
      const digest = createHash("sha256").update(await readFile(join(root, entry.path))).digest("hex");
      return `${digest}  ${entry.path}\n`;
    })));
  }
  return createHash("sha256").update(lines.join("")).digest("hex");
}

async function jsonDocument(path, maximum = MAX_MANIFEST_BYTES) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${path} is not a regular file`);
  const data = await readFile(path);
  if (data.length === 0 || data.length > maximum) throw new Error(`${path} is missing, empty, or oversized`);
  try { return { text: data.toString("utf8"), value: JSON.parse(data) }; } catch { throw new Error(`${path} is not valid JSON`); }
}

async function json(path, maximum = MAX_MANIFEST_BYTES) {
  return (await jsonDocument(path, maximum)).value;
}

function keysAreExact(text, keys) {
  let index = 0;
  const skipSpace = () => { while (index < text.length && " \t\r\n".includes(text[index])) index += 1; };
  const take = (character) => { if (text[index] !== character) return false; index += 1; return true; };
  const readString = () => {
    if (!take('"')) return undefined;
    const start = index;
    while (index < text.length && text[index] !== '"') {
      const code = text.charCodeAt(index);
      if (text[index] === "\\" || code < 0x20 || code === 0x7f) return undefined;
      index += 1;
    }
    if (!take('"')) return undefined;
    return text.slice(start, index - 1);
  };
  const seen = new Set();
  skipSpace();
  if (!take("{")) return false;
  for (;;) {
    skipSpace();
    if (take("}")) {
      skipSpace();
      return index === text.length && seen.size === keys.length;
    }
    const key = readString();
    if (key === undefined || !keys.includes(key) || seen.has(key)) return false;
    seen.add(key);
    skipSpace();
    if (!take(":")) return false;
    skipSpace();
    if (key === "schema") {
      if (!take("1")) return false;
    } else if (readString() === undefined) {
      return false;
    }
    skipSpace();
    if (take(",")) continue;
    if (text[index] !== "}") return false;
  }
}

function gatewayTimestamp(value) {
  if (typeof value !== "string" || Buffer.byteLength(value) > 64
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[7] === undefined ? 0 : Number(match[7]);
  const offsetMinute = match[8] === undefined ? 0 : Number(match[8]);
  const days = new Date(Date.UTC(Number(match[1]), month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 59
    && offsetHour <= 23 && offsetMinute <= 59 && Number.isFinite(Date.parse(value));
}

export function validateLocalCredentialDocument(document) {
  if (!document || typeof document !== "object" || Array.isArray(document)) return false;
  const keys = Object.keys(document);
  return keys.length === 4 && keys.every((key) => ["version", "bearerToken", "purpose", "lastUpdated"].includes(key))
    && document.version === 2 && document.purpose === "local-wrapper-health"
    && typeof document.bearerToken === "string" && Buffer.byteLength(document.bearerToken) >= 32
    && Buffer.byteLength(document.bearerToken) <= 256 && gatewayTimestamp(document.lastUpdated);
}

export async function readLocalCredential(path) {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => { throw new Error("local Gateway credential is missing or unsafe"); });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > LOCAL_CREDENTIAL_MAX_BYTES
      || (info.mode & 0o077) !== 0) throw new Error("local Gateway credential is missing or unsafe");
    const chunks = [];
    let remaining = info.size;
    while (remaining > 0) {
      const chunk = Buffer.alloc(Math.min(16 * 1024, remaining));
      const result = await handle.read(chunk, 0, chunk.length, null);
      if (result.bytesRead <= 0) throw new Error("local Gateway credential is truncated");
      chunks.push(chunk.subarray(0, result.bytesRead));
      remaining -= result.bytesRead;
    }
    const document = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!validateLocalCredentialDocument(document)) throw new Error("local Gateway credential has an invalid shape");
    return document.bearerToken;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("local Gateway credential has an invalid shape");
    throw error;
  } finally { await handle.close(); }
}

function payloadManifest(value, expected = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.schema !== SCHEMA || value.kind !== KIND
    || (value.channel !== "stable" && value.channel !== "dev") || !validComponent(value.version, 128)
    || !validComponent(value.gatewayVersion, 127)
    || value.protocolVersion !== String(PROTOCOL_VERSION)
    || value.minProtocolVersion !== String(MIN_PROTOCOL_VERSION)
    || !validComponent(value.nodeVersion, 127)
    || !/^[0-9a-f]{40}$/u.test(value.sourceRevision ?? "")
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value.runtimeEpoch ?? "")
    || !fingerprint(value.payloadFingerprint)
    || value.dependencyTreeCoverage !== PAYLOAD_FINGERPRINT_COVERAGE) {
    throw new Error("payload manifest identity is invalid");
  }
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (expectedValue !== undefined && value[key] !== expectedValue) throw new Error(`payload manifest ${key} does not match expected identity`);
  }
  return value;
}

function validPublicPushHost(host) {
  if (Buffer.byteLength(host) > 253 || !host.includes(".") || host.startsWith(".") || host.endsWith(".")
    || host.includes("..") || !/^[A-Za-z0-9.-]+$/u.test(host) || /^[0-9.]+$/u.test(host)) return false;
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) return false;
  return host.split(".").every((label) => label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(label));
}

export function validatePushServiceConfigurationText(text, channel) {
  if (typeof text !== "string" || Buffer.byteLength(text) === 0 || Buffer.byteLength(text) > MAX_PUSH_CONFIG_BYTES) {
    throw new Error("payload PushService.xcconfig is empty or oversized");
  }
  const assignments = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*TRON_PUSH_SERVICE_ORIGIN\s*=\s*(.*?)\s*$/u.exec(line);
    if (match) assignments.push(match[1]);
  }
  if (assignments.length !== 1) throw new Error("payload PushService.xcconfig must contain exactly one origin assignment");
  const origin = assignments[0];
  if (origin === "") {
    if (channel === "dev") return "";
    throw new Error("stable payload PushService.xcconfig requires a non-empty origin");
  }
  const prefix = "https:/$()/";
  if (!origin.startsWith(prefix) || !validPublicPushHost(origin.slice(prefix.length))) {
    throw new Error("payload PushService.xcconfig origin is not one exact public HTTPS origin");
  }
  return origin;
}

async function validatePayloadPushConfiguration(root, channel) {
  const path = join(root, "app", "PushService.xcconfig");
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    .catch(() => { throw new Error("payload PushService.xcconfig is missing or unsafe"); });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_PUSH_CONFIG_BYTES) {
      throw new Error("payload PushService.xcconfig is missing, empty, or oversized");
    }
    return validatePushServiceConfigurationText((await handle.readFile()).toString("utf8"), channel);
  } finally { await handle.close(); }
}

const RELATIVE_MODULE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)"(\.{1,2}\/[^"]+)"/gu;

async function assertCompiledImportsShipped(root) {
  const appRoot = join(root, "app");
  for (const { path, target } of await regularFiles(root, "app/dist")) {
    if (target !== undefined || !path.endsWith(".js")) continue;
    const file = join(root, path);
    for (const [, specifier] of (await readFile(file, "utf8")).matchAll(RELATIVE_MODULE_SPECIFIER)) {
      const resolved = resolve(dirname(file), specifier);
      if (!under(appRoot, resolved) || !(await regular(resolved).catch(() => false))) {
        throw new Error(`payload module ${path} imports ${specifier}, which is not shipped in app/`);
      }
    }
  }
}

export async function validatePayload(root, expected = {}, checkFingerprint = true) {
  await completePayload(root);
  await assertCompiledImportsShipped(root);
  const document = await jsonDocument(join(root, "manifest.json"));
  if (!keysAreExact(document.text, MANIFEST_KEYS)) throw new Error("payload manifest keys are not the canonical set");
  const manifest = payloadManifest(document.value, expected);
  await validatePayloadPushConfiguration(root, manifest.channel);
  if (checkFingerprint) {
    const actual = await payloadTreeFingerprint(root);
    if (actual !== manifest.payloadFingerprint) throw new Error("payload fingerprint does not match staged files");
  }
  return manifest;
}

function store(home, channel) {
  if (!isAbsolute(home) || !validComponent(channel, 64)) throw new Error("invalid home or channel");
  const channelRoot = join(home, "state", "payloads", channel);
  return {
    home, channel, channelRoot,
    versionsRoot: join(channelRoot, "versions"),
    current: join(channelRoot, "current.json"),
    previous: join(channelRoot, "previous.json"),
    state: join(channelRoot, "deployment-state.json"),
    progress: join(channelRoot, "update-progress.json"),
    pending: join(channelRoot, "pending-attempt.json"),
    config: join(home, "state", "update-config.json"),
    lock: join(channelRoot, ".update.lock"),
    operationLock: join(channelRoot, ".operation.lock"),
  };
}

async function readOptional(path) {
  try { return await json(path); } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

const UPDATE_CONFIG_KIND = "tron-gateway-update-config";
const MAX_UPDATE_CONFIG_PATH_BYTES = 4_096;

export function validateUpdateConfigDocument(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((key) => !["schema", "kind", "sourceRoot", "artifactRoot", "updatedAt"].includes(key))
    || value.schema !== SCHEMA || value.kind !== UPDATE_CONFIG_KIND
    || typeof value.sourceRoot !== "string" || !isAbsolute(value.sourceRoot)
    || Buffer.byteLength(value.sourceRoot) > MAX_UPDATE_CONFIG_PATH_BYTES || /[\u0000-\u001f\u007f]/u.test(value.sourceRoot)
    || (value.artifactRoot !== undefined && (typeof value.artifactRoot !== "string"
      || !isAbsolute(value.artifactRoot) || Buffer.byteLength(value.artifactRoot) > MAX_UPDATE_CONFIG_PATH_BYTES || /[\u0000-\u001f\u007f]/u.test(value.artifactRoot)))
    || typeof value.updatedAt !== "string" || !gatewayTimestamp(value.updatedAt)) return false;
  return true;
}

async function noSymlinkDirectory(path, markers = []) {
  if (!isAbsolute(path) || Buffer.byteLength(path) > MAX_UPDATE_CONFIG_PATH_BYTES) throw new Error("trusted update path must be absolute and bounded");
  const root = resolve(path).split("/")[0] === "" ? "/" : resolve(path).slice(0, resolve(path).indexOf("/") + 1);
  let cursor = root;
  for (const component of resolve(path).slice(root.length).split("/").filter(Boolean)) {
    cursor = join(cursor, component);
    const info = await lstat(cursor).catch(() => undefined);
    if (!info || info.isSymbolicLink()) throw new Error("trusted update path is missing or contains a symlink");
  }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("trusted update path is not a regular directory");
  for (const marker of markers) {
    const markerInfo = await lstat(join(path, marker)).catch(() => undefined);
    if (!markerInfo?.isFile() || markerInfo.isSymbolicLink()) throw new Error("trusted source is not a Tron repository");
  }
  return resolve(path);
}

async function readUpdateConfig(paths) {
  const value = await readOptional(paths.config);
  if (value === undefined || !validateUpdateConfigDocument(value)) throw new Error("trusted Gateway update config is missing or malformed");
  const sourceRoot = await noSymlinkDirectory(value.sourceRoot, [
    "packages/gateway/package.json", "packages/gateway/package-lock.json",
    "scripts/gateway-payload-deploy.mjs",
    "scripts/gateway-install-inputs.mjs",
  ]);
  const artifactRoot = value.artifactRoot === undefined ? undefined : await noSymlinkDirectory(value.artifactRoot);
  return { ...value, sourceRoot, ...(artifactRoot === undefined ? {} : { artifactRoot }) };
}

async function atomicBytes(path, data, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, data, { mode, flag: "wx" });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function atomicJson(path, value) {
  return atomicBytes(path, `${JSON.stringify(value)}\n`);
}

async function withPendingAttemptLock(paths, operation) {
  const lock = `${paths.pending ?? join(paths.channelRoot, "pending-attempt.json")}.lock`;
  const deadline = Date.now() + 5_000;
  while (true) {
    try { await mkdir(lock, { mode: 0o700 }); break; } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const info = await lstat(lock).catch(() => undefined);
      if (info?.isDirectory() && Date.now() - info.mtimeMs > 30_000) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error("timed out waiting for candidate attempt lock");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }
  try { return await operation(); } finally { await rm(lock, { recursive: true, force: true }); }
}

async function writePendingAttempt(paths, candidate, previous) {
  if (!previous) return;
  selection(previous, paths.channel);
  await withPendingAttemptLock(paths, () => atomicJson(paths.pending ?? join(paths.channelRoot, "pending-attempt.json"), {
    schema: SCHEMA, kind: "tron-gateway-pending-attempt", channel: paths.channel,
    attempt: "pending",
    version: candidate.version, payloadFingerprint: candidate.payloadFingerprint,
    previousVersion: previous.version, previousFingerprint: previous.payloadFingerprint,
  }));
}

function matchingPendingAttempt(value, paths, identity) {
  return value?.schema === SCHEMA && value.kind === "tron-gateway-pending-attempt"
    && value.channel === paths.channel && value.version === identity.version
    && value.payloadFingerprint === identity.payloadFingerprint;
}

async function commitPendingAttempt(paths, identity) {
  return withPendingAttemptLock(paths, async () => {
    const pending = paths.pending ?? join(paths.channelRoot, "pending-attempt.json");
    const value = await readOptional(pending);
    if (!matchingPendingAttempt(value, paths, identity)
      || (value.attempt !== "pending" && value.attempt !== "launched")) {
      throw new Error("candidate startup attempt marker is missing or inconsistent");
    }
    await atomicJson(pending, { ...value, attempt: "committed" });
  });
}

export async function clearPendingAttempt(paths, identity, allowConsumedCommittedMarker = false) {
  return withPendingAttemptLock(paths, async () => {
    const pending = paths.pending ?? join(paths.channelRoot, "pending-attempt.json");
    const value = await readOptional(pending);
    if (value === undefined && allowConsumedCommittedMarker) return;
    if (!matchingPendingAttempt(value, paths, identity) || value.attempt !== "committed") {
      throw new Error("candidate startup commit marker is missing or inconsistent");
    }
    await rm(pending, { force: true });
  });
}

async function captureSelectionState(paths) {
  const read = async (path) => {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error(`selection pointer is not a regular file: ${path}`);
      const bytes = await readFile(path);
      selection(JSON.parse(bytes), paths.channel);
      return bytes;
    } catch (error) {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    }
  };
  return { current: await read(paths.current), previous: await read(paths.previous) };
}

async function restoreSelectionState(paths, state) {
  if (state.current === undefined) await rm(paths.current, { force: true });
  else await atomicBytes(paths.current, state.current);
  if (state.previous === undefined) await rm(paths.previous, { force: true });
  else await atomicBytes(paths.previous, state.previous);
}

export async function restoreSelectionStateAndClearAttempt(paths, state) {
  return withPendingAttemptLock(paths, async () => {
    await restoreSelectionState(paths, state);
    await rm(paths.pending ?? join(paths.channelRoot, "pending-attempt.json"), { force: true });
  });
}

async function payloadTreeEntries(root, openDirectory, onSymlink) {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink()) throw new Error("payload root must not be a symlink");
  if (!rootInfo.isDirectory()) throw new Error("payload root is not a directory");
  const files = [];
  const directories = [];
  const visit = async (directory) => {
    directories.push(directory);
    await openDirectory(directory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) await onSymlink(path);
      else if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error("payload contains unsupported entry");
    }
  };
  await visit(root);
  return { files, directories };
}

async function forEachPayloadFile(paths, operation) {
  for (let start = 0; start < paths.length; start += PAYLOAD_FINGERPRINT_READ_CONCURRENCY) {
    await Promise.all(paths.slice(start, start + PAYLOAD_FINGERPRINT_READ_CONCURRENCY).map(operation));
  }
}

export async function makeMutable(root) {
  const { files } = await payloadTreeEntries(root, (directory) => chmod(directory, 0o755), () => {});
  await forEachPayloadFile(files, async (path) => {
    const info = await lstat(path);
    await chmod(path, (info.mode & 0o111) !== 0 ? 0o755 : 0o644);
  });
}

export async function makeImmutable(root) {
  const payloadRoot = await realpath(root);
  const { files, directories } = await payloadTreeEntries(
    root,
    async () => {},
    (path) => validatePayloadSymlink(payloadRoot, path, relative(payloadRoot, path)),
  );
  await forEachPayloadFile(files, async (path) => {
    const info = await lstat(path);
    await chmod(path, (info.mode & 0o111) !== 0 ? 0o555 : 0o444);
  });
  for (const directory of directories.reverse()) await chmod(directory, 0o555);
}

async function publishImmutablePayload(temporary, target) {
  await makeImmutable(temporary);
  await chmod(temporary, 0o755);
  await rename(temporary, target);
  await chmod(target, 0o555);
}

async function assertStoreRoots(paths) {
  const home = paths.home ?? resolve(paths.channelRoot, "../../..");
  const roots = [join(home, "state"), join(home, "state", "payloads"), paths.channelRoot, paths.versionsRoot];
  for (const root of roots) {
    const components = resolve(root).split("/").filter(Boolean);
    let cursor = "/";
    for (const component of components) {
      cursor = join(cursor, component);
      const info = await lstat(cursor).catch(() => undefined);
      const uid = process.getuid?.();
      const ownedRoot = cursor === resolve(home) || cursor.startsWith(`${resolve(home)}/`);
      if (info?.isSymbolicLink() && ownedRoot) throw new Error(`Gateway payload store contains a symlinked root: ${cursor}`);
      if (info && ownedRoot && !info.isDirectory()) throw new Error(`Gateway payload store root is not a directory: ${cursor}`);
      if (info && ownedRoot && uid !== undefined && info.uid !== uid) throw new Error(`Gateway payload store root is not owned by the updater: ${cursor}`);
    }
  }
}

async function withStoreLock(paths, operation) {
  await assertStoreRoots(paths);
  await mkdir(paths.channelRoot, { recursive: true, mode: 0o700 });
  await assertStoreRoots(paths);
  const handle = await open(paths.lock, "a", 0o600);
  await handle.close();
  const release = await lockfile.lock(paths.lock, {
    realpath: false,
    retries: { retries: 100, minTimeout: 25, maxTimeout: 250 },
  });
  try { return await operation(); } finally { await release(); }
}

async function withSourcePayloadBuildLock(paths, operation) {
  await assertStoreRoots(paths);
  await mkdir(paths.channelRoot, { recursive: true, mode: 0o700 });
  await assertStoreRoots(paths);
  const lockPath = join(paths.channelRoot, ".source-build.lock");
  const handle = await open(lockPath, "a", 0o600);
  await handle.close();
  const release = await lockfile.lock(lockPath, {
    realpath: false,
    retries: { retries: 100, minTimeout: 25, maxTimeout: 250 },
  });
  try { return await operation(); } finally { await release(); }
}

async function openExclusiveStableFile(path) {
  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
  const handle = await open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | 0x20, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
      throw new Error("Stable selection lock is not a private regular file");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function stableOperationLease(paths, lockPath) {
  const directory = join(dirname(paths.home), ".tron-maintenance");
  await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error("Stable maintenance directory is not private and owned");
  }
  const maintenance = await openExclusiveStableFile(join(directory, "lock"))
    .catch(error => { if (error.code === "EAGAIN") throw new Error("Stable selection is offline for maintenance"); throw error; });
  try {
    if (await lstat(join(directory, "active.json")).catch(error => { if (error.code !== "ENOENT") throw error; })) {
      throw new Error("Stable selection is reserved by Reinstall");
    }
    await assertStoreRoots(paths);
    await mkdir(paths.channelRoot, { recursive: true, mode: 0o700 });
    await assertStoreRoots(paths);
    return await openExclusiveStableFile(lockPath)
      .catch(error => { if (error.code === "EAGAIN") throw new Error("Another Stable selection operation is in flight"); throw error; });
  } finally {
    await maintenance.close();
  }
}

async function withOperationLock(paths, operation) {
  const lockPath = paths.operationLock ?? join(paths.channelRoot, ".operation.lock");
  const active = paths.channel === "stable" && process.platform === "darwin"
    ? await stableOperationLease(paths, lockPath) : undefined;
  try {
    if (!active) {
      await assertStoreRoots(paths);
      await mkdir(paths.channelRoot, { recursive: true, mode: 0o700 });
      await assertStoreRoots(paths);
      await (await open(lockPath, "a", 0o600)).close();
    }
    const release = await lockfile.lock(lockPath, {
      realpath: false,
      retries: { retries: 100, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      return await (active ? stableActivity.run({ root: paths.channelRoot, fd: active.fd }, operation) : operation());
    } finally { await release(); }
  } finally { await active?.close(); }
}

function selection(value, channel) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.schema !== SCHEMA || value.kind !== SELECTION_KIND || value.channel !== channel
    || !validComponent(value.version, 128) || !fingerprint(value.payloadFingerprint)) {
    throw new Error("selection identity is invalid");
  }
  return value;
}

async function currentSelection(paths) {
  const value = await readOptional(paths.current);
  return value === undefined ? undefined : selection(value, paths.channel);
}

export async function publishSelection(paths, next) {
  selection(next, paths.channel);
  const state = await captureSelectionState(paths);
  const prior = state.current === undefined ? undefined : selection(JSON.parse(state.current), paths.channel);
  try {
    const same = prior && prior.version === next.version && prior.payloadFingerprint === next.payloadFingerprint;
    if (prior && !same) await atomicJson(paths.previous, prior);
    else if (!prior) await rm(paths.previous, { force: true });
    await atomicJson(paths.current, next);
  } catch (error) {
    try { await restoreSelectionState(paths, state); } catch (restoreError) {
      error.message += `; selection restoration failed: ${restoreError.message}`;
    }
    throw error;
  }
  return { previous: prior, current: next };
}

export async function rollbackSelection(paths, { pendingAttempt = false } = {}) {
  const state = await captureSelectionState(paths);
  if (state.previous === undefined) throw new Error("no previous Gateway selection is available for rollback");
  const prior = selection(JSON.parse(state.previous), paths.channel);
  const current = state.current === undefined ? undefined : selection(JSON.parse(state.current), paths.channel);
  const writes = [[paths.current, prior], ...(current ? [[paths.previous, current]] : [])];
  if (pendingAttempt) writes.reverse();
  try {
    for (const [path, value] of writes) await atomicJson(path, value);
  } catch (error) {
    try { await restoreSelectionState(paths, state); } catch (restoreError) {
      error.message += `; selection restoration failed: ${restoreError.message}`;
    }
    throw error;
  }
  return { previous: current, current: prior };
}

export async function rollbackSelectionAndClearAttempt(paths) {
  return withPendingAttemptLock(paths, async () => {
    const pending = paths.pending ?? join(paths.channelRoot, "pending-attempt.json");
    const pendingAttempt = await lstat(pending).then(() => true, (error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    });
    const result = await rollbackSelection(paths, { pendingAttempt });
    await rm(pending, { force: true });
    return result;
  });
}

export function deploymentTransition(state, event) {
  const transitions = {
    prepared: { published: "published", failed: "failed" },
    published: { restartRequested: "restart-requested", failed: "failed" },
    "restart-requested": { ready: "ready", failed: "failed" },
    failed: { rollbackRequested: "rollback-requested" },
    "rollback-requested": { rolledBack: "rolled-back", failed: "failed" },
    ready: {},
    "rolled-back": {},
  };
  const next = transitions[state]?.[event];
  if (!next) throw new Error(`invalid deployment transition: ${state} + ${event}`);
  return next;
}

export function failureText(error, maximum = 2_048) {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (Buffer.byteLength(cleaned) <= maximum) return cleaned || "Gateway update failed.";
  return Buffer.from(cleaned).subarray(0, maximum).toString("utf8").replace(/�+$/u, "");
}

async function writeState(paths, value) {
  await atomicJson(paths.state, {
    schema: SCHEMA, kind: "tron-gateway-deployment", ...value,
    ...(value.error === undefined ? {} : { error: failureText(value.error) }),
    updatedAt: new Date().toISOString(),
  });
}

async function writeProgress(paths, state, commandId, error) {
  await assertStoreRoots(paths);
  await atomicJson(paths.progress, {
    schema: SCHEMA, kind: "tron-gateway-update-progress", channel: paths.channel, state,
    commandId, ...(error ? { error: failureText(error) } : {}), updatedAt: new Date().toISOString(),
  });
  paths.timeline?.enter(state, error);
}

export const DEPLOY_LOG_MAX_BYTES = 1_048_576;
const STARTUP_CAUSE_TAIL_BYTES = 256 * 1_024;
const DEPLOY_OPERATION_STATES = {
  update: { success: "ready", failed: new Set(["failure", "rollback", "rolled-back"]), terminal: new Set(["ready", "failure", "rolled-back"]) },
  rollback: { success: "rolled-back", failed: new Set(["failure"]), terminal: new Set(["rolled-back", "failure"]) },
};

function deployLogPath(home) {
  return join(home, "logs", "deploy.jsonl");
}

function appendDeployRecord(home, level, event, message, fields = {}) {
  try {
    const record = {
      timestamp: new Date().toISOString(), level, event, source: "deploy", process: "deploy",
      message: failureText(message, 2_000), ...fields,
    };
    mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 });
    appendFileSync(deployLogPath(home), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
  }
}

export function rotateDeployLog(home, maximumBytes = DEPLOY_LOG_MAX_BYTES) {
  try {
    const path = deployLogPath(home);
    if (existsSync(path) && statSync(path).size > maximumBytes) renameSync(path, `${path}.1`);
  } catch {
  }
}

function describeDeployError(error) {
  return {
    name: error instanceof Error ? error.name : "Error",
    message: failureText(error, 1_000),
  };
}

export function createDeployTimeline(home, commandId, { operation = "update", now = () => performance.now() } = {}) {
  const states = DEPLOY_OPERATION_STATES[operation];
  if (!states) throw new Error("invalid deploy timeline operation");
  const startedAt = now();
  let phase;
  let phaseStartedAt = startedAt;
  let finished = false;
  const since = (start) => Math.max(0, Math.round(now() - start));
  const timeline = {
    enter(state, error) {
      if (finished) return;
      const previous = phase;
      const durationMs = since(phaseStartedAt);
      appendDeployRecord(
        home,
        states.failed.has(state) ? "error" : "info",
        `deploy.${state}`,
        previous ? `Deploy ${state} after ${previous} took ${durationMs} ms` : `Deploy ${state}`,
        {
          commandId,
          ...(previous ? { durationMs } : {}),
          ...(error === undefined ? {} : { error: describeDeployError(error) }),
        },
      );
      phase = state;
      phaseStartedAt = now();
      if (states.terminal.has(state)) timeline.finish(state, error);
    },
    mark(event, message, level = "info", fields = {}) {
      if (finished) return;
      appendDeployRecord(home, level, event, message, { commandId, durationMs: since(phaseStartedAt), ...fields });
    },
    finish(state, error) {
      if (finished) return;
      finished = true;
      const success = state === states.success;
      const durationMs = since(startedAt);
      appendDeployRecord(
        home,
        success ? "info" : "error",
        "deploy.finished",
        `Deploy finished (${state}) in ${durationMs} ms`,
        {
          commandId, durationMs, outcome: success ? "success" : "failure",
          ...(error === undefined ? {} : { error: describeDeployError(error) }),
        },
      );
    },
  };
  return timeline;
}

function attachDeployTimeline(paths, commandId, operation = "update") {
  rotateDeployLog(paths.home);
  paths.timeline = createDeployTimeline(paths.home, commandId, { operation });
  return paths.timeline;
}

async function readTail(path, maximumBytes) {
  let handle;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, maximumBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

function startupCauseText(record) {
  if (record.event === "gateway.fatal-startup") {
    const error = record.error && typeof record.error === "object" ? record.error : {};
    const root = typeof error.code === "string" || !error.cause || typeof error.cause !== "object" ? error : error.cause;
    const code = typeof root.code === "string" ? `${root.code}: ` : "";
    const detail = typeof root.message === "string" ? root.message : String(record.message ?? "");
    return `New build crashed at startup: ${code}${detail}`;
  }
  return `New build was rolled back by the launcher: ${String(record.message ?? "")}`;
}

export async function candidateStartupFailure(home, candidate, since) {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return undefined;
  const matches = [];
  for (const path of [join(home, "logs", "gateway.jsonl"), deployLogPath(home)]) {
    for (const line of (await readTail(path, STARTUP_CAUSE_TAIL_BYTES)).split("\n")) {
      if (!line.includes("gateway.fatal-startup") && !line.includes("launcher.candidate-rolled-back")) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== "object") continue;
      if (record.event !== "gateway.fatal-startup" && record.event !== "launcher.candidate-rolled-back") continue;
      const timestamp = Date.parse(record.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < sinceMs) continue;
      const namesCandidate = (typeof candidate.runtimeEpoch === "string" && record.runtimeEpoch === candidate.runtimeEpoch)
        || (typeof candidate.version === "string" && record.payloadVersion === candidate.version);
      if (namesCandidate) matches.push({ record, timestamp });
    }
  }
  if (matches.length === 0) return undefined;
  const crashes = matches.filter(({ record }) => record.event === "gateway.fatal-startup");
  const chosen = (crashes.length > 0 ? crashes : matches).sort((left, right) => right.timestamp - left.timestamp)[0];
  return failureText(startupCauseText(chosen.record), 1_024);
}

function homeForChannel(channel, explicit) {
  if (explicit) return resolve(explicit);
  return join(homedir(), channel === "dev" ? ".tron-dev" : ".tron");
}

function validCommandId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{8,160}$/u.test(value);
}

export function validateApplyRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Gateway update apply request is malformed");
  const keys = Object.keys(value);
  if (keys.some((key) => !["channel", "mode", "candidateVersion", "candidateFingerprint", "commandId"].includes(key))) {
    throw new Error("Gateway update apply request contains an unsupported field");
  }
  const channel = value.channel === undefined ? "stable" : value.channel;
  const mode = value.mode === undefined ? "auto" : value.mode;
  const candidateVersion = value.candidateVersion;
  const candidateFingerprint = value.candidateFingerprint;
  const commandId = value.commandId;
  if (channel !== "stable" && channel !== "dev") throw new Error("invalid update channel");
  if (mode !== "source" && mode !== "artifact" && mode !== "auto") throw new Error("invalid update mode");
  if (candidateVersion !== undefined && !validComponent(candidateVersion, 128)) throw new Error("invalid candidate version");
  if (candidateFingerprint !== undefined && !fingerprint(candidateFingerprint)) throw new Error("invalid candidate fingerprint");
  if (mode === "artifact" && (candidateVersion === undefined || candidateFingerprint === undefined)) {
    throw new Error("artifact update requires candidate version and fingerprint");
  }
  if (!validCommandId(commandId)) throw new Error("invalid update command ID");
  return { channel, mode, ...(candidateVersion === undefined ? {} : { candidateVersion }), ...(candidateFingerprint === undefined ? {} : { candidateFingerprint }), commandId };
}

function applyArguments() {
  const values = {};
  const names = new Map([
    ["--channel", "channel"], ["--mode", "mode"],
    ["--candidate-version", "candidateVersion"], ["--candidate-fingerprint", "candidateFingerprint"], ["--command-id", "commandId"],
  ]);
  for (let index = 3; index < process.argv.length; index += 1) {
    const raw = process.argv[index];
    const equals = raw.indexOf("=");
    const flag = equals >= 0 ? raw.slice(0, equals) : raw;
    const name = names.get(flag);
    if (!name) throw new Error("apply accepts only channel, mode, candidateVersion, candidateFingerprint, and commandId");
    const value = equals >= 0 ? raw.slice(equals + 1) : process.argv[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${flag}`);
    values[name] = value;
  }
  return validateApplyRequest({ channel: "stable", mode: "auto", ...values });
}

function argument(name) {
  const equals = process.argv.find((value) => value.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function args() {
  const command = process.argv[2];
  const channel = argument("--channel") ?? "stable";
  if (!validComponent(channel, 64)) throw new Error("invalid channel");
  const home = homeForChannel(channel, argument("--home"));
  return { command, channel, home, paths: store(home, channel) };
}

async function gitRevision(cwd) {
  let revision = "";
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    revision = (await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" })).stdout.trim();
  } catch { revision = ""; }
  if (!/^[0-9a-f]{40}$/u.test(revision)) {
    throw new Error("source revision is unavailable: a payload manifest requires the 40-hex commit identity");
  }
  return revision;
}

async function copyTrustedSourceScripts(sourceRoot, candidateRoot) {
  const files = [
    [join(sourceRoot, "scripts", "gateway-payload-deploy.mjs"), join(candidateRoot, "app", "scripts", "gateway-payload-deploy.mjs")],
  ];
  for (const [source, destination] of files) {
    const info = await lstat(source).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink()) throw new Error(`trusted source script is missing or unsafe: ${source}`);
    await cp(source, destination, { force: true, errorOnExist: false });
    const copied = await lstat(destination);
    if (!copied.isFile() || copied.isSymbolicLink()) throw new Error(`trusted source script copy is unsafe: ${destination}`);
  }
}

async function verifiedSourceCompilerOutput(root) {
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("source compiler output is not a regular directory");
  await regularFiles(root, "");
  if (!(await regular(join(root, "index.js"), 1_024))) throw new Error("source compiler output is incomplete");
  return root;
}

const DEPENDENCY_FIELDS = [
  "dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
  "bundleDependencies", "bundledDependencies",
];

function dependencyManifest(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Gateway ${name} package manifest is malformed`);
  }
  const result = {};
  for (const field of DEPENDENCY_FIELDS) {
    const entry = value[field];
    if (entry !== undefined) result[field] = entry;
  }
  return result;
}

function lockRootPackage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.lockfileVersion !== 3 || !value.packages || typeof value.packages !== "object"
    || Array.isArray(value.packages) || !value.packages[""] || typeof value.packages[""] !== "object"
    || Array.isArray(value.packages[""])) {
    throw new Error("Gateway package lock is malformed");
  }
  return value.packages[""];
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export async function withGatewaySourceBuildLock(sourceRoot, operation) {
  const parent = await noSymlinkDirectory(join(sourceRoot, "packages", "mac-app", "Sources", "Resources"));
  const lockPath = join(parent, ".tron-gateway-bundle.lock");
  const quarantine = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      await writeFile(join(lockPath, "pid"), `${process.pid}\n`, { mode: 0o600, flag: "wx" });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      const info = await lstat(lockPath).catch(() => undefined);
      if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error("Gateway bundle build lock is malformed");
      const pidPath = join(lockPath, "pid");
      const pidInfo = await lstat(pidPath).catch(() => undefined);
      let owner;
      if (pidInfo?.isFile() && !pidInfo.isSymbolicLink() && pidInfo.size <= 32) {
        const text = await readFile(pidPath, "utf8").catch(() => "");
        if (/^[1-9][0-9]{0,9}\n?$/u.test(text)) owner = Number(text.trim());
      }
      if (owner !== undefined && processIsAlive(owner)) throw new Error(`another Gateway bundle build is active (pid ${owner})`);
      if (owner === undefined && info?.isDirectory() && Date.now() - info.mtimeMs < 30_000) {
        throw new Error("Gateway bundle build lock owner is not settled; retry shortly");
      }
      try { await rename(lockPath, quarantine); } catch (renameError) {
        if (renameError?.code === "ENOENT") continue;
        throw renameError;
      }
      await rm(quarantine, { recursive: true, force: true });
    }
  }
  try { return await operation(); } finally { await rm(lockPath, { recursive: true, force: true }); }
}

async function readBoundedRegular(path, maximumBytes) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`refusing non-regular metadata file: ${path}`);
  if (info.size > maximumBytes) throw new Error(`metadata file exceeds ${maximumBytes} byte limit: ${path}`);
  return readFile(path);
}

export async function captureReusableSourcePackage(activeRoot, gatewayRoot) {
  const [activeLock, sourceLock, activePackageBytes, sourcePackageBytes] = await Promise.all([
    readBoundedRegular(join(activeRoot, "app", "package-lock.json"), MAX_PACKAGE_LOCK_BYTES),
    readBoundedRegular(join(gatewayRoot, "package-lock.json"), MAX_PACKAGE_LOCK_BYTES),
    readBoundedRegular(join(activeRoot, "app", "package.json"), MAX_PACKAGE_JSON_BYTES),
    readBoundedRegular(join(gatewayRoot, "package.json"), MAX_PACKAGE_JSON_BYTES),
  ]);
  if (!activeLock.equals(sourceLock)) {
    throw new Error("Gateway dependency lock changed; install a newly signed Tron build before rebuilding from source");
  }
  let activePackage;
  let sourcePackage;
  let sourceLockDocument;
  try {
    activePackage = JSON.parse(activePackageBytes.toString("utf8"));
    sourcePackage = JSON.parse(sourcePackageBytes.toString("utf8"));
    sourceLockDocument = JSON.parse(sourceLock.toString("utf8"));
  } catch {
    throw new Error("Gateway source package or lock manifest is malformed");
  }
  const sourceDependencies = dependencyManifest(sourcePackage, "source");
  if (!isDeepStrictEqual(dependencyManifest(activePackage, "active"), sourceDependencies)) {
    throw new Error("Gateway dependency manifest changed; install a newly signed Tron build before rebuilding from source");
  }
  const lockedRoot = lockRootPackage(sourceLockDocument);
  if (!isDeepStrictEqual(dependencyManifest(lockedRoot, "locked root"), sourceDependencies)
    || sourcePackage.name !== lockedRoot.name || sourcePackage.version !== lockedRoot.version
    || activePackage.name !== lockedRoot.name || activePackage.version !== lockedRoot.version) {
    throw new Error("Gateway package lock does not match the active and source package manifests");
  }
  return { sourcePackage, packageBytes: sourcePackageBytes, lockBytes: sourceLock };
}

export function runBounded(tool, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? 128 * 1_024;
  return new Promise((resolvePromise, rejectPromise) => {
    let output = "";
    let settled = false;
    let terminating = false;
    let timer;
    const child = spawn(tool, args, {
      cwd: options.cwd, env: options.env, shell: false, detached: true,
      stdio: ["ignore", "pipe", "pipe", ...(options.stableWriterFd === undefined ? [] : [options.stableWriterFd])], windowsHide: true,
    });
    const terminateGroup = (signal) => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { } }
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) rejectPromise(error); else resolvePromise(result);
    };
    const failAndTerminate = (message) => {
      if (terminating) return;
      terminating = true;
      terminateGroup("SIGTERM");
      const killTimer = setTimeout(() => {
        terminateGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(new Error(message));
      }, 2_000);
      killTimer.unref?.();
      child.once("close", () => { clearTimeout(killTimer); finish(new Error(message)); });
    };
    const collect = (chunk) => {
      if (terminating) return;
      output += chunk.toString();
      if (Buffer.byteLength(output) > maxOutputBytes) failAndTerminate("Gateway source build output exceeded the limit");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => { if (!terminating) finish(error); });
    child.once("close", (code, signal) => {
      if (terminating) return;
      if (code === 0) finish(undefined, { code, signal, output });
      else {
        const error = new Error(`Gateway source build failed (${signal ?? `exit ${code}`}): ${output.slice(-2_048)}`);
        error.exitCode = code;
        error.signal = signal;
        error.commandOutput = output;
        finish(error);
      }
    });
    timer = setTimeout(() => failAndTerminate("Gateway source build timed out"), timeoutMs);
    timer.unref?.();
  });
}

async function copyPayloadTree(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  try {
    await lstat(destination);
    throw new Error(`payload copy destination already exists: ${destination}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const activity = stableActivity.getStore();
  await runBounded(MACOS_CP, ["-c", "-R", source, destination], {
    timeoutMs: PAYLOAD_COPY_TIMEOUT_MS,
    stableWriterFd: activity && under(activity.root, destination) ? activity.fd : undefined,
  });
}

async function cleanupPayloadVersionsUnlocked(paths, maximum = MAX_RETAINED_VERSIONS) {
  const protectedVersions = new Set();
  for (const pointer of [paths.current, paths.previous]) {
    const value = await readOptional(pointer);
    if (value) protectedVersions.add(selection(value, paths.channel).version);
  }
  const stateValue = await readOptional(paths.state);
  const candidate = stateValue?.candidateIdentity?.version ?? stateValue?.candidateVersion;
  if (validComponent(candidate, 128)) protectedVersions.add(candidate);
  const entries = await readdir(paths.versionsRoot, { withFileTypes: true }).catch((error) => error?.code === "ENOENT" ? [] : Promise.reject(error));
  const versions = [];
  const removed = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink() && (entry.name.startsWith(".staging-") || entry.name.startsWith(".source-staging-"))) {
      await makeMutable(join(paths.versionsRoot, entry.name));
      await rm(join(paths.versionsRoot, entry.name), { recursive: true, force: true });
      removed.push(entry.name);
      continue;
    }
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    if (!validComponent(entry.name, 128)) continue;
    const path = join(paths.versionsRoot, entry.name);
    const info = await lstat(path);
    versions.push({ name: entry.name, path, mtime: Number(info.mtimeMs) });
  }
  versions.sort((left, right) => right.mtime - left.mtime || left.name.localeCompare(right.name));
  const keep = new Set(versions.slice(0, Math.max(0, maximum)).map((entry) => entry.name));
  for (const version of protectedVersions) keep.add(version);
  for (const entry of versions) {
    if (keep.has(entry.name)) continue;
    await makeMutable(entry.path);
    await rm(entry.path, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

async function isMachO(path) {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length) return false;
    switch (header.readUInt32BE()) {
      case 0xfeedface: case 0xcefaedfe:
      case 0xfeedfacf: case 0xcffaedfe:
      case 0xcafebabe: case 0xbebafeca:
      case 0xcafebabf: case 0xbfbafeca:
        return true;
      default: return false;
    }
  } finally { await handle.close(); }
}

async function adoptInstalledNativeFiles(candidateRoot, installedRoot) {
  const refuse = (reason) => new Error(`Debug native payload ${reason}; rebuild and install a signed app before staging`);
  const nativeFiles = [];
  const modulesRoot = await realpath(join(candidateRoot, "app/node_modules"));
  for (const entry of await regularFiles(candidateRoot, "app/node_modules")) {
    if (!await isMachO(join(candidateRoot, entry.path))) continue;
    if (entry.target !== undefined) {
      const target = await realpath(join(candidateRoot, entry.path));
      if (!under(modulesRoot, target)) throw refuse(`native alias leaves npm tree: ${entry.path}`);
    } else nativeFiles.push(entry.path);
  }
  if (nativeFiles.length === 0) return;
  const readPackages = async (root) => {
    try {
      const lock = JSON.parse(await readBoundedRegular(join(root, "app/package-lock.json"), MAX_PACKAGE_LOCK_BYTES));
      lockRootPackage(lock);
      return lock.packages;
    } catch { throw refuse("package lock is malformed"); }
  };
  const candidatePackages = await readPackages(candidateRoot);
  const installedPackages = await readPackages(installedRoot);
  for (const path of nativeFiles) {
    const parts = path.slice("app/".length).split("/");
    const start = parts.lastIndexOf("node_modules") + 1;
    const packageKey = parts.slice(0, start + (parts[start]?.startsWith("@") ? 2 : 1)).join("/");
    const candidate = candidatePackages[packageKey];
    const installed = installedPackages[packageKey];
    for (const field of ["version", "integrity"]) {
      if (typeof candidate?.[field] !== "string" || candidate[field].length === 0
        || candidate[field] !== installed?.[field]) throw refuse(`package identity differs: ${packageKey} (${field})`);
    }
    const installedPath = join(installedRoot, path);
    const info = await lstat(installedPath).catch((error) => {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info?.isFile() || info.isSymbolicLink() || !await isMachO(installedPath)) {
      throw refuse(`installed Mach-O file is missing or substituted: ${path}`);
    }
    await writeFile(join(candidateRoot, path), await readFile(installedPath));
    await chmod(join(candidateRoot, path), info.mode & 0o777);
  }
}

export async function stagePayload({ home, channel, source, version, sourceRevision, runtimeSource, markCandidate = true }) {
  const paths = store(home, channel);
  const sourceRoot = resolve(source);
  const sourceManifest = await validatePayload(sourceRoot, {}, true);
  let runtimeSourceRoot;
  let runtimeSourceManifest;
  if (runtimeSource !== undefined) {
    if (channel !== "dev") throw new Error("an installed runtime source is only valid for dev staging");
    runtimeSourceRoot = resolve(runtimeSource);
    runtimeSourceManifest = await validatePayload(runtimeSourceRoot, {}, true);
  }
  const useInstalledRuntime = runtimeSourceManifest?.nodeVersion === sourceManifest.nodeVersion;
  const targetVersion = version ?? sourceManifest.version;
  if (!validComponent(targetVersion, 128)) throw new Error("invalid payload version");
  const target = join(paths.versionsRoot, targetVersion);
  return withStoreLock(paths, async () => {
    const markCandidateResult = async (result) => {
      if (!markCandidate) return result;
      await writeState(paths, {
        state: "prepared", channel, version: result.manifest.version,
        payloadFingerprint: result.manifest.payloadFingerprint,
        sourceRevision: result.manifest.sourceRevision, runtimeEpoch: result.manifest.runtimeEpoch,
        candidateIdentity: {
          version: result.manifest.version, gatewayVersion: result.manifest.gatewayVersion,
          sourceRevision: result.manifest.sourceRevision, runtimeEpoch: result.manifest.runtimeEpoch,
          payloadFingerprint: result.manifest.payloadFingerprint,
        },
      });
      await cleanupPayloadVersionsUnlocked(paths);
      return result;
    };
    if (!useInstalledRuntime) {
      try {
        await access(target);
        const existing = await validatePayload(target, { channel, version: targetVersion }, true);
        if (existing.payloadFingerprint === sourceManifest.payloadFingerprint) return markCandidateResult({ root: target, manifest: existing, reused: true });
        throw new Error(`version ${targetVersion} already exists with a different payload`);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    const runtimeSnapshot = useInstalledRuntime
      ? join(paths.versionsRoot, `.staging-runtime-${process.pid}-${randomUUID()}`)
      : undefined;
    if (runtimeSnapshot) {
      await copyValidatedPayloadBase({ root: runtimeSourceRoot, manifest: runtimeSourceManifest }, runtimeSnapshot);
    }
    const runtimeSnapshotRoot = runtimeSnapshot ?? runtimeSourceRoot;
    const temporary = join(paths.versionsRoot, `.staging-${targetVersion}-${process.pid}-${randomUUID()}`);
    try {
      const runtimeSourceFingerprint = useInstalledRuntime
        ? await payloadSubtreeFingerprint(runtimeSnapshotRoot, "runtime")
        : undefined;
      await rm(temporary, { recursive: true, force: true });
      await copyPayloadTree(sourceRoot, temporary);
      await makeMutable(temporary);
      const copiedFingerprint = await payloadFingerprint(temporary);
      if (copiedFingerprint !== sourceManifest.payloadFingerprint) throw new Error("staged payload changed during copy");
      let stagedFingerprint = copiedFingerprint;
      if (useInstalledRuntime) {
        await rm(join(temporary, "runtime"), { recursive: true, force: true });
        await copyPayloadTree(join(runtimeSnapshotRoot, "runtime"), join(temporary, "runtime"));
        const copiedRuntimeFingerprint = await payloadSubtreeFingerprint(temporary, "runtime");
        if (copiedRuntimeFingerprint !== runtimeSourceFingerprint) throw new Error("installed runtime changed during dev staging");
        await adoptInstalledNativeFiles(temporary, runtimeSnapshotRoot);
        stagedFingerprint = await payloadFingerprint(temporary);
      }
      if (useInstalledRuntime) {
        const existingInfo = await lstat(target).catch((error) => {
          if (error?.code === "ENOENT") return undefined;
          throw error;
        });
        if (existingInfo) {
          const existing = await validatePayload(target, { channel, version: targetVersion }, true);
          if (existing.payloadFingerprint === stagedFingerprint) {
            await makeMutable(temporary);
            await rm(temporary, { recursive: true, force: true });
            return markCandidateResult({ root: target, manifest: existing, reused: true });
          }
          throw new Error(`version ${targetVersion} already exists with a different payload`);
        }
      }
      const manifest = {
        ...sourceManifest,
        channel,
        version: targetVersion,
        sourceRevision: sourceRevision ?? sourceManifest.sourceRevision ?? await gitRevision(),
        runtimeEpoch: randomUUID(),
        payloadFingerprint: stagedFingerprint,
      };
      payloadManifest(manifest, { channel, version: targetVersion });
      await atomicJson(join(temporary, "manifest.json"), manifest);
      await validatePayload(temporary, { channel, version: targetVersion, payloadFingerprint: stagedFingerprint }, false);
      await publishImmutablePayload(temporary, target);
      return markCandidateResult({ root: target, manifest, reused: false });
    } catch (error) {
      await makeMutable(temporary).catch(() => {});
      await rm(temporary, { recursive: true, force: true });
      throw error;
    } finally {
      if (runtimeSnapshot) {
        await makeMutable(runtimeSnapshot).catch(() => {});
        await rm(runtimeSnapshot, { recursive: true, force: true });
      }
    }
  });
}

export async function authenticatedRequest({ host, port, token, timeoutMs, method, params = {} }) {
  const ws = new WebSocket(`ws://${host.includes(":") ? `[${host}]` : host}:${port}/v1/socket`, {
    headers: { authorization: `Bearer ${token}` }, perMessageDeflate: false,
  });
  return new Promise((resolveResponse, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error(`Gateway ${method} request timed out`)); }, timeoutMs);
    ws.once("error", (error) => { clearTimeout(timer); reject(error); });
    const requestId = randomUUID();
    ws.once("open", () => ws.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientId: randomUUID() })));
    ws.on("message", (raw) => {
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (frame.type === "hello") {
        if (!protocolHandshakeCompatible(frame)) {
          clearTimeout(timer); ws.terminate(); reject(new Error("Gateway protocol handshake is not compatible")); return;
        }
        ws.send(JSON.stringify({ type: "request", id: requestId, method, params }));
        return;
      }
      if (frame.type !== "response" || frame.id !== requestId) return;
      clearTimeout(timer);
      if (frame.ok === true) resolveResponse(frame.result ?? null);
      else reject(new Error(frame.error?.message ?? `authenticated ${method} failed`));
      ws.close();
    });
  });
}

async function requestRestart({ host, port, token, timeoutMs, commandId }) {
  return authenticatedRequest({ host, port, token, timeoutMs, method: "gateway.restart", params: { commandId } });
}

export async function preflightPayload(root, runCommand = runBounded, timeoutMs = 30_000, validatedManifest) {
  const manifest = validatedManifest ?? await validatePayload(root, {}, true);
  const runtime = join(root, process.arch === "arm64" ? "runtime/node-arm64" : "runtime/node-x64");
  const entrypoint = join(root, "app", "dist", "index.js");
  await runCommand(runtime, ["--check", entrypoint], { timeoutMs, maxOutputBytes: 64 * 1024 });
  const xcodegen = join(root, "runtime", "xcodegen", "bin", "xcodegen");
  const xcodegenResult = await runCommand(xcodegen, ["--version"], { timeoutMs, maxOutputBytes: 8 * 1024 });
  if ((xcodegenResult?.output ?? "").trim() !== `Version: ${PINNED_XCODEGEN_VERSION}`) {
    throw new Error(`candidate Gateway bundled XcodeGen must be version ${PINNED_XCODEGEN_VERSION}`);
  }
  const nativeModules = (await regularFiles(root, "app/node_modules"))
    .filter((entry) => entry.target === undefined && entry.path.endsWith(".node"))
    .map((entry) => entry.path)
    .filter((path) => path.includes(`darwin-${process.arch}`) || path.includes("darwin-universal"))
    .sort();
  const nativeProbe = "const path = require('node:path'); const root = process.env.TRON_CANDIDATE_ROOT; for (const file of JSON.parse(process.env.TRON_CANDIDATE_NATIVE_MODULES)) require(path.join(root, file));";
  await runCommand(runtime, ["-e", nativeProbe], {
    timeoutMs, maxOutputBytes: 64 * 1024,
    env: {
      ...process.env,
      TRON_CANDIDATE_ROOT: root,
      TRON_CANDIDATE_NATIVE_MODULES: JSON.stringify(nativeModules),
    },
  });
  const versionModule = join(root, "app", "dist", "version.js");
  const probe = "import(process.env.TRON_CANDIDATE_VERSION_URL).then(({PROTOCOL_VERSION, MIN_PROTOCOL_VERSION}) => { if (!Number.isSafeInteger(PROTOCOL_VERSION) || !Number.isSafeInteger(MIN_PROTOCOL_VERSION)) process.exit(2); process.stdout.write(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION })); }).catch(() => process.exit(3));";
  const probeResult = await runCommand(runtime, ["-e", probe], {
    timeoutMs, maxOutputBytes: 8 * 1024,
    env: { ...process.env, TRON_CANDIDATE_VERSION_URL: pathToFileURL(versionModule).href },
  });
  let protocol;
  let minimum;
  try {
    const value = JSON.parse(probeResult?.output ?? "");
    protocol = value.protocolVersion;
    minimum = value.minProtocolVersion;
  } catch {
    throw new Error("candidate Gateway did not emit a valid protocol version range");
  }
  if (protocol < PROTOCOL_VERSION || minimum > PROTOCOL_VERSION || minimum < 1 || protocol < minimum) {
    throw new Error("candidate Gateway protocol range is incompatible");
  }
  return manifest;
}

export function healthMatchesCandidate(value, expected, oldEpoch, requireEpochChange = true) {
  return value.buildFingerprint === expected.payloadFingerprint
    && value.sourceRevision === expected.sourceRevision
    && value.runtimeEpoch === expected.runtimeEpoch
    && (!requireEpochChange || oldEpoch === undefined || value.runtimeEpoch !== oldEpoch);
}

export function stableSupervisorKickstartSpec(
  channel,
  environment = process.env,
  platform = process.platform,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
) {
  if (channel !== "stable" || environment.TRON_GATEWAY_SUPERVISED !== "1"
    || environment.TRON_GATEWAY_CHANNEL !== "stable") {
    throw new Error("Stable supervisor recovery requires the supervised Stable Gateway boundary");
  }
  if (platform !== "darwin" || !Number.isSafeInteger(uid) || uid < 0) {
    throw new Error("Stable supervisor recovery is unavailable on this runtime");
  }
  return { tool: "/bin/launchctl", args: ["kickstart", "-k", `gui/${uid}/com.tron.server`] };
}

export async function kickstartStableSupervisor(
  channel,
  runCommand = runBounded,
  environment = process.env,
  platform = process.platform,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
) {
  const command = stableSupervisorKickstartSpec(channel, environment, platform, uid);
  await runCommand(command.tool, command.args, { timeoutMs: 10_000, maxOutputBytes: 16 * 1024 });
}

function sameProcess(left, right) {
  return left !== undefined && right !== undefined
    && left.pid === right.pid && left.startIdentity === right.startIdentity;
}

export const RELAUNCH_LIMIT_MS = 60_000;
export const STARTUP_LIMIT_MS = 180_000;

export async function waitForReplacement({
  oldProcess,
  expected,
  oldEpoch,
  requireEpochChange = true,
  relaunchLimitMs = RELAUNCH_LIMIT_MS,
  startupLimitMs = STARTUP_LIMIT_MS,
  naturalGraceMs = Number.POSITIVE_INFINITY,
  readListener,
  readHealth,
  launchSupervisor,
  now = Date.now,
  sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
}) {
  const startedAt = now();
  const relaunchDeadline = startedAt + relaunchLimitMs;
  let startupDeadline;
  let launched = false;
  let observedProcess;
  while (now() < (startupDeadline ?? relaunchDeadline)) {
    const listener = await readListener();
    if (listener) {
      startupDeadline ??= now() + startupLimitMs;
      try {
        const value = await readHealth();
        const after = await readListener();
        if (sameProcess(listener, after) && !sameProcess(after, oldProcess)) {
          if (healthMatchesCandidate(value, expected, oldEpoch, false)) observedProcess = after;
          if (value.status === "ok" && healthMatchesCandidate(value, expected, oldEpoch, requireEpochChange)) {
            return { process: after, health: value };
          }
        }
      } catch {
      }
    }
    if (!launched && now() - startedAt >= naturalGraceMs) {
      const beforeLaunch = await readListener();
      if (!beforeLaunch) {
        await launchSupervisor();
        launched = true;
      }
    }
    await sleep(250);
  }
  const error = new Error(startupDeadline === undefined
    ? "Gateway relaunch did not produce a listener within its bounded window"
    : "Gateway candidate did not become ready within its bounded startup window");
  if (observedProcess) error.observedProcess = observedProcess;
  throw error;
}

export async function waitForDrainedReplacement({ oldProcess, replacement, expected, oldEpoch, relaunchLimitMs = RELAUNCH_LIMIT_MS, startupLimitMs = STARTUP_LIMIT_MS, onDrainComplete, onExitStalled }) {
  await waitForDrainCompletion(oldProcess, replacement.readExactProcess, replacement.sleep, {
    readListener: replacement.readListener,
    onExitStalled,
  });
  onDrainComplete?.();
  return waitForReplacement({
    oldProcess,
    expected,
    oldEpoch,
    relaunchLimitMs,
    startupLimitMs,
    readListener: replacement.readListener,
    readHealth: replacement.readHealth,
    launchSupervisor: replacement.launchSupervisor,
    ...(replacement.now ? { now: replacement.now } : {}),
    ...(replacement.sleep ? { sleep: replacement.sleep } : {}),
  });
}

export async function restoreAndVerifyReplacement({
  restore, validateRestored, beforeLaunch, replacement, expected, oldEpoch,
  relaunchLimitMs = RELAUNCH_LIMIT_MS, startupLimitMs = STARTUP_LIMIT_MS, replaceableProcess,
}) {
  await restore();
  await validateRestored();
  await beforeLaunch?.();
  const proveRecovery = async (ready) => {
    const health = replacement.readAuthenticatedHealth
      ? await replacement.readAuthenticatedHealth()
      : ready.health;
    if (!healthMatchesCandidate(health, expected, oldEpoch, false)) {
      throw new Error("authenticated system.info does not prove the restored selection");
    }
    return { ...ready, health };
  };

  const listener = await replacement.readListener();
  if (listener) {
    let value;
    try { value = await replacement.readHealth(); } catch { }
    const after = await replacement.readListener();
    if (sameProcess(listener, after) && value !== undefined
      && healthMatchesCandidate(value, expected, oldEpoch, false)) {
      return proveRecovery(await waitForReplacement({
        oldProcess: undefined, expected, oldEpoch, requireEpochChange: false,
        relaunchLimitMs, startupLimitMs, readListener: replacement.readListener,
        readHealth: replacement.readHealth, launchSupervisor: replacement.launchSupervisor,
        naturalGraceMs: Number.POSITIVE_INFINITY,
        ...(replacement.now ? { now: replacement.now } : {}),
        ...(replacement.sleep ? { sleep: replacement.sleep } : {}),
      }));
    }
    if (!sameProcess(listener, after) || !sameProcess(after, replaceableProcess)) {
      throw new Error("Gateway recovery found a foreign live listener; supervisor kickstart was withheld");
    }
  }

  await replacement.launchSupervisor();
  return proveRecovery(await waitForReplacement({
    oldProcess: listener,
    expected,
    oldEpoch,
    requireEpochChange: false,
    relaunchLimitMs,
    startupLimitMs,
    readListener: replacement.readListener,
    readHealth: replacement.readHealth,
    launchSupervisor: replacement.launchSupervisor,
    naturalGraceMs: Number.POSITIVE_INFINITY,
    ...(replacement.now ? { now: replacement.now } : {}),
    ...(replacement.sleep ? { sleep: replacement.sleep } : {}),
  }));
}

function commandProvedAbsence(error) {
  return error?.exitCode === 1 && String(error?.commandOutput ?? "").trim().length === 0;
}

export async function captureLocalProcess(pid, runCommand = runBounded) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("invalid Gateway PID");
  const output = (await runCommand("/bin/ps", ["-axo", "pid=,lstart="], {
    timeoutMs: 2_000, maxOutputBytes: 512 * 1024,
  })).output;
  const lines = output.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw new Error("Gateway process probe returned an empty process table");
  const startPattern = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+[ 0-9][0-9]\s+[0-9]{2}:[0-9]{2}:[0-9]{2}\s+[0-9]{4}$/u;
  const matches = [];
  for (const line of lines) {
    const match = /^([1-9][0-9]*)\s+(.+)$/u.exec(line.trim());
    if (!match || !startPattern.test(match[2]) || Buffer.byteLength(match[2]) > 512) {
      throw new Error("Gateway process probe returned malformed process identity");
    }
    if (Number(match[1]) === pid) matches.push(match[2]);
  }
  if (matches.length === 0) return undefined;
  if (matches.length !== 1) throw new Error("Gateway process probe returned duplicate process identities");
  return { pid, startIdentity: matches[0] };
}

export async function captureLocalListenerProcess(port, runCommand = runBounded) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("invalid Gateway port");
  let output;
  try {
    output = (await runCommand("/usr/sbin/lsof", ["-nP", "-w", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], {
      timeoutMs: 2_000, maxOutputBytes: 8 * 1024,
    })).output;
  } catch (error) {
    if (commandProvedAbsence(error)) return undefined;
    throw error;
  }
  const lines = output.split(/\r?\n/u).filter(Boolean);
  if (lines.some((line) => !/^[1-9][0-9]*$/u.test(line))) {
    throw new Error("Gateway listener probe returned malformed output");
  }
  const pids = [...new Set(lines.map(Number))];
  if (pids.length === 0) throw new Error("Gateway listener probe returned an empty successful result");
  if (pids.length !== 1) throw new Error(`Gateway port ${port} has multiple listeners`);
  return captureLocalProcess(pids[0], runCommand);
}

export const DRAIN_EXIT_STALL_LIMIT_MS = 30_000;

export async function waitForDrainCompletion(
  oldProcess,
  readExactProcess,
  sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
  {
    readListener,
    stallLimitMs = DRAIN_EXIT_STALL_LIMIT_MS,
    now = () => performance.now(),
    onExitStalled,
    killProcess = (pid) => process.kill(pid, "SIGKILL"),
  } = {},
) {
  if (!oldProcess || !Number.isSafeInteger(oldProcess.pid) || oldProcess.pid < 1 || !oldProcess.startIdentity) {
    throw new Error("old Gateway listener process identity is unavailable");
  }
  let releasedAt;
  let killed = false;
  while (true) {
    const current = await readExactProcess(oldProcess.pid);
    if (!sameProcess(current, oldProcess)) return current;
    if (readListener && !killed) {
      let listener;
      let listenerKnown = true;
      try { listener = await readListener(); } catch { listenerKnown = false; }
      if (!listenerKnown || sameProcess(listener, oldProcess)) {
        releasedAt = undefined;
      } else {
        releasedAt ??= now();
        const releasedForMs = now() - releasedAt;
        if (releasedForMs >= stallLimitMs) {
          const exact = await readExactProcess(oldProcess.pid);
          if (!sameProcess(exact, oldProcess)) return exact;
          onExitStalled?.({ pid: oldProcess.pid, releasedForMs: Math.round(releasedForMs) });
          try { killProcess(oldProcess.pid); } catch { }
          killed = true;
        }
      }
    }
    await sleep(500);
  }
}

async function captureRestartBoundary(port) {
  const processIdentity = await captureLocalListenerProcess(port);
  if (!processIdentity) throw new Error("Gateway listener process identity is unavailable before restart");
  return processIdentity;
}

function requireAuthenticatedRuntimeInfo(value, channel) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.gatewayChannel !== channel
    || !fingerprint(value.buildFingerprint)
    || typeof value.sourceRevision !== "string" || Buffer.byteLength(value.sourceRevision) === 0
    || Buffer.byteLength(value.sourceRevision) > 256 || /[\u0000-\u001f\u007f]/u.test(value.sourceRevision)
    || !validComponent(value.runtimeEpoch, 128)) {
    throw new Error(`authenticated ${channel} Gateway identity is incomplete or has the wrong channel`);
  }
  return value;
}

async function captureAuthenticatedRestartBoundary({ host, port, token, timeoutMs, channel }) {
  const info = requireAuthenticatedRuntimeInfo(
    await authenticatedRequest({ host, port, token, timeoutMs, method: "system.info" }),
    channel,
  );
  const process = await captureRestartBoundary(port);
  return { info, process };
}

async function readHttpHealth(host, port) {
  const healthHost = host.includes(":") ? `[${host}]` : host;
  const response = await fetch(`http://${healthHost}:${port}/health`, { signal: AbortSignal.timeout(2_000) });
  const body = await response.json();
  if (!body || typeof body !== "object" || typeof body.buildFingerprint !== "string"
    || typeof body.sourceRevision !== "string" || typeof body.runtimeEpoch !== "string") {
    throw new Error("Gateway health identity is incomplete");
  }
  return body;
}

function productionReplacementDependencies({ channel, host, port, token, timeoutMs }) {
  return {
    readExactProcess: (pid) => captureLocalProcess(pid),
    readListener: () => captureLocalListenerProcess(port),
    readHealth: () => readHttpHealth(host, port),
    readAuthenticatedHealth: async () => requireAuthenticatedRuntimeInfo(await authenticatedRequest({
      host, port, token, timeoutMs, method: "system.info",
    }), channel),
    launchSupervisor: channel === "dev" ? async () => {} : () => kickstartStableSupervisor(channel),
  };
}

async function requireSelectedPayload(paths, expected) {
  const selected = await currentSelection(paths);
  if (!selected || selected.version !== expected.version
    || selected.payloadFingerprint !== expected.payloadFingerprint) {
    throw new Error("restored Gateway selection does not match the validated recovery payload");
  }
}

export async function requireBundledPayload(paths, expected, bundledCandidatesOverride) {
  let externalSelectionIsAdmissible = false;
  try {
    const selected = await currentSelection(paths);
    if (selected) {
      await validatePayload(join(paths.versionsRoot, selected.version), {
        channel: paths.channel, version: selected.version, payloadFingerprint: selected.payloadFingerprint,
      }, true);
      externalSelectionIsAdmissible = true;
    }
  } catch { }
  if (externalSelectionIsAdmissible) {
    throw new Error("restored Gateway still has an admissible external payload selection");
  }
  const bundled = await bundledPayload(bundledCandidatesOverride);
  if (bundled.manifest.version !== expected.version
    || bundled.manifest.payloadFingerprint !== expected.payloadFingerprint) {
    throw new Error("restored bundled Gateway does not match the validated recovery payload");
  }
}

export async function resolveRecoveryPayload(paths, recoverySelectionValue, bundledCandidatesOverride) {
  if (recoverySelectionValue) {
    try {
      const manifest = await validatePayload(join(paths.versionsRoot, recoverySelectionValue.version), {
        channel: paths.channel, version: recoverySelectionValue.version,
        payloadFingerprint: recoverySelectionValue.payloadFingerprint,
      }, true);
      return { manifest, usesBundledFallback: false };
    } catch { }
  }
  const bundled = await bundledPayload(bundledCandidatesOverride);
  return { manifest: bundled.manifest, usesBundledFallback: true };
}

export async function verifyIdempotentPromotion({ paths, channel, manifest, current, requestInfo }) {
  if (current?.version !== manifest.version || current.payloadFingerprint !== manifest.payloadFingerprint) return undefined;
  const [stateValue, pending] = await Promise.all([
    readOptional(paths.state),
    readOptional(paths.pending ?? join(paths.channelRoot, "pending-attempt.json")),
  ]);
  if (pending !== undefined || !stateValue || typeof stateValue !== "object" || Array.isArray(stateValue)
    || stateValue.state !== "ready" || stateValue.channel !== channel
    || stateValue.version !== manifest.version || stateValue.payloadFingerprint !== manifest.payloadFingerprint
    || stateValue.sourceRevision !== manifest.sourceRevision || stateValue.runtimeEpoch !== manifest.runtimeEpoch) return undefined;
  if (stateValue.candidateOrigin !== undefined) validateDebugCandidateState(stateValue, manifest);
  const info = requireAuthenticatedRuntimeInfo(await requestInfo(), channel);
  if (!healthMatchesCandidate(info, manifest, undefined, false)) return undefined;
  return { state: "ready", manifest, health: info, idempotent: true };
}

async function promote({ paths, channel, version, expectedFingerprint, host, port, token, timeoutMs, commandId, replacement }) {
  return withStoreLock(paths, async () => {
    const targetRoot = join(paths.versionsRoot, version);
    const manifest = await validatePayload(targetRoot, { channel, version }, true);
    if (expectedFingerprint && expectedFingerprint !== manifest.payloadFingerprint) throw new Error("requested fingerprint does not match staged manifest");
    const priorState = await captureSelectionState(paths);
    const prior = priorState.current === undefined ? undefined : selection(JSON.parse(priorState.current), channel);
    const idempotent = await verifyIdempotentPromotion({
      paths, channel, manifest, current: prior,
      requestInfo: () => authenticatedRequest({ host, port, token, timeoutMs, method: "system.info" }),
    });
    if (idempotent) return idempotent;
    const candidateAlreadyPublished = prior?.version === version && prior.payloadFingerprint === manifest.payloadFingerprint;
    const recoverySelectionValue = candidateAlreadyPublished
      ? (priorState.previous === undefined ? undefined : selection(JSON.parse(priorState.previous), channel))
      : prior;
    const recovery = await resolveRecoveryPayload(paths, recoverySelectionValue);
    const recoveryManifest = recovery.manifest;
    const recoveryUsesBundledFallback = recovery.usesBundledFallback;
    const boundary = await captureAuthenticatedRestartBoundary({ host, port, token, timeoutMs, channel });
    const before = boundary.info;
    const oldProcess = boundary.process;
    const replacementBoundary = replacement ?? productionReplacementDependencies({ channel, host, port, token, timeoutMs });
    await preflightPayload(targetRoot, runBounded, Math.min(timeoutMs, 30_000), manifest);
    const target = { schema: SCHEMA, kind: SELECTION_KIND, channel, version, payloadFingerprint: manifest.payloadFingerprint };
    const priorDeploymentState = await readOptional(paths.state);
    const debugProvenance = priorDeploymentState?.candidateOrigin === "debug"
      ? (validateDebugCandidateState(priorDeploymentState, manifest), {
          candidateOrigin: "debug",
          debugOriginIdentity: priorDeploymentState.debugOriginIdentity,
        })
      : {};
    const stateBase = {
      channel, version, payloadFingerprint: manifest.payloadFingerprint, sourceRevision: manifest.sourceRevision,
      runtimeEpoch: manifest.runtimeEpoch, commandId: commandId ?? `gateway-payload-${randomUUID()}`,
      previousSelection: prior,
      ...debugProvenance,
      candidateIdentity: {
        version: manifest.version, gatewayVersion: manifest.gatewayVersion,
        sourceRevision: manifest.sourceRevision, runtimeEpoch: manifest.runtimeEpoch,
        payloadFingerprint: manifest.payloadFingerprint,
      },
    };
    await writeState(paths, { ...stateBase, state: "prepared" });
    const unchanged = prior?.version === version && prior.payloadFingerprint === manifest.payloadFingerprint;

    let published = candidateAlreadyPublished;
    let oldProcessGone = false;
    let restartRequestedAt;
    try {
      if (!unchanged) {
        await writePendingAttempt(paths, target, prior);
        await publishSelection(paths, target);
        published = true;
      }
      await writeState(paths, { ...stateBase, state: deploymentTransition("prepared", "published") });
      restartRequestedAt = new Date().toISOString();
      await requestRestart({ host, port, token, timeoutMs, commandId: stateBase.commandId });
      await writeState(paths, { ...stateBase, state: "draining" });
      await writeProgress(paths, "draining", stateBase.commandId);
      const ready = await waitForDrainedReplacement({
        oldProcess,
        replacement: replacementBoundary,
        expected: manifest,
        oldEpoch: before.runtimeEpoch,
        relaunchLimitMs: timeoutMs,
        startupLimitMs: STARTUP_LIMIT_MS,
        onDrainComplete: () => {
          oldProcessGone = true;
          paths.timeline?.mark("deploy.old-process-exited", "Previous Gateway process exited after draining");
        },
        onExitStalled: ({ pid, releasedForMs }) => paths.timeline?.mark(
          "deploy.old-process-stalled",
          `Previous Gateway pid ${pid} was still alive ${releasedForMs} ms after releasing its listener; killing that exact process`,
          "warning",
          { pid, releasedForMs },
        ),
      });
      const confirmed = requireAuthenticatedRuntimeInfo(
        await authenticatedRequest({ host, port, token, timeoutMs, method: "system.info" }), channel,
      );
      const confirmedListener = await replacementBoundary.readListener();
      if (!sameProcess(ready.process, confirmedListener)
        || !healthMatchesCandidate(confirmed, manifest, before.runtimeEpoch, true)) {
        throw new Error("authenticated system.info does not prove the selected candidate listener");
      }
      await requireSelectedPayload(paths, target);
      if (prior) {
        await commitPendingAttempt(paths, target);
        await clearPendingAttempt(paths, target, true);
      }
      await writeState(paths, { ...stateBase, state: "ready" });
      return { state: "ready", manifest, health: confirmed };
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught));
      if (restartRequestedAt !== undefined) {
        const cause = await candidateStartupFailure(paths.home, manifest, restartRequestedAt).catch(() => undefined);
        if (cause) error.message = `${cause}. ${error.message}`;
      }
      if (published) {
        try {
          await writeState(paths, { ...stateBase, state: deploymentTransition("published", "failed"), error: String(error?.message ?? error) });
          if (!recoveryManifest) throw new Error("validated recovery payload is unavailable");
          const restore = () => unchanged
            ? rollbackSelectionAndClearAttempt(paths)
            : restoreSelectionStateAndClearAttempt(paths, priorState);
          const validateRecovery = () => recoveryUsesBundledFallback
            ? requireBundledPayload(paths, recoveryManifest)
            : requireSelectedPayload(paths, recoverySelectionValue);
          if (!oldProcessGone) {
            await restore();
            await validateRecovery();
            throw new Error("supervisor recovery withheld until the exact old Gateway identity disappears");
          }
          await restoreAndVerifyReplacement({
            restore,
            validateRestored: validateRecovery,
            beforeLaunch: () => writeState(paths, {
              ...stateBase, state: deploymentTransition("failed", "rollbackRequested"),
            }),
            replacement: replacementBoundary,
            expected: recoveryManifest,
            oldEpoch: before.runtimeEpoch,
            relaunchLimitMs: timeoutMs,
            startupLimitMs: STARTUP_LIMIT_MS,
            replaceableProcess: error.observedProcess,
          });
          await writeState(paths, { ...stateBase, state: deploymentTransition("rollback-requested", "rolledBack") });
          if (error && typeof error === "object") error.automaticRollbackCompleted = true;
        } catch (caughtRecovery) {
          const recoveryError = caughtRecovery instanceof Error
            ? caughtRecovery
            : new Error(String(caughtRecovery));
          error.message += `; deployment recovery failed: ${recoveryError.message}`;
          if (channel === "dev") error.message += "; Debug recovery belongs to its supervisor: scripts/tron dev start brings Debug back";
          await writeState(paths, {
            ...stateBase,
            state: "failed",
            error: error.message,
          }).catch(() => {});
        }
      } else {
        await rm(paths.pending ?? join(paths.channelRoot, "pending-attempt.json"), { force: true }).catch(() => {});
      }
      throw error;
    }
  });
}

export async function selectInitialDevCandidate({ home, version, expectedFingerprint }) {
  const paths = store(resolve(home), "dev");
  return withStoreLock(paths, async () => {
    const prior = await currentSelection(paths);
    if (prior && process.env.TRON_DEV_STOPPED !== "1") throw new Error("changing a selected dev payload requires authenticated promote or a proven stopped supervisor");
    const root = join(paths.versionsRoot, version);
    const manifest = await validatePayload(root, { channel: "dev", version, payloadFingerprint: expectedFingerprint }, true);
    if (prior) await atomicJson(paths.previous, prior);
    await atomicJson(paths.current, {
      schema: SCHEMA, kind: SELECTION_KIND, channel: "dev",
      version: manifest.version, payloadFingerprint: manifest.payloadFingerprint,
    });
    await writeState(paths, {
      state: "ready", channel: "dev", version: manifest.version,
      payloadFingerprint: manifest.payloadFingerprint, sourceRevision: manifest.sourceRevision,
      runtimeEpoch: manifest.runtimeEpoch,
    });
    return manifest;
  });
}

export function validateDebugCandidateState(value, candidateManifest) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.candidateOrigin !== "debug") {
    throw new Error("Debug candidate provenance is missing");
  }
  const candidate = value.candidateIdentity;
  const origin = value.debugOriginIdentity;
  const candidateFields = ["version", "gatewayVersion", "sourceRevision", "runtimeEpoch", "payloadFingerprint"];
  const originFields = ["version", "payloadFingerprint", "testedPayloadFingerprint", "sourceRevision", "testedRuntimeEpoch", "candidateRuntimeEpoch"];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)
    || Object.keys(candidate).some((key) => !candidateFields.includes(key))
    || candidate.version !== candidateManifest.version
    || candidate.gatewayVersion !== candidateManifest.gatewayVersion
    || candidate.sourceRevision !== candidateManifest.sourceRevision
    || candidate.runtimeEpoch !== candidateManifest.runtimeEpoch
    || candidate.payloadFingerprint !== candidateManifest.payloadFingerprint
    || !origin || typeof origin !== "object" || Array.isArray(origin)
    || Object.keys(origin).some((key) => !originFields.includes(key))
    || origin.version !== candidateManifest.version
    || origin.payloadFingerprint !== candidateManifest.payloadFingerprint
    || !fingerprint(origin.testedPayloadFingerprint)
    || origin.sourceRevision !== candidateManifest.sourceRevision
    || !validComponent(origin.testedRuntimeEpoch, 128)
    || origin.candidateRuntimeEpoch !== candidateManifest.runtimeEpoch) {
    throw new Error("Debug candidate provenance does not match the verified candidate");
  }
  return true;
}

export async function stagedCandidate(paths, requestedVersion, expectedFingerprint) {
  const stateValue = await readOptional(paths.state);
  const raw = stateValue && typeof stateValue === "object" && !Array.isArray(stateValue) ? stateValue : undefined;
  const declaresDebugOrigin = raw?.candidateOrigin === "debug";
  if (raw?.candidateOrigin !== undefined && !declaresDebugOrigin) throw new Error("candidate origin is invalid");

  let candidate = requestedVersion;
  if (candidate === undefined) {
    if (declaresDebugOrigin) return undefined;
    candidate = raw?.candidateIdentity && typeof raw.candidateIdentity === "object"
      ? raw.candidateIdentity.version : raw?.candidateVersion;
  }
  if (!validComponent(candidate, 128)) return undefined;
  try {
    const manifest = await validatePayload(join(paths.versionsRoot, candidate), {
      channel: paths.channel, version: candidate,
      ...(expectedFingerprint === undefined ? {} : { payloadFingerprint: expectedFingerprint }),
    }, true);
    if (declaresDebugOrigin) {
      if (requestedVersion === undefined || !fingerprint(expectedFingerprint)) {
        throw new Error("Debug candidate promotion requires an exact version and fingerprint");
      }
      validateDebugCandidateState(raw, manifest);
    }
    return candidate;
  } catch (error) {
    if (declaresDebugOrigin) throw error;
    return undefined;
  }
}

async function bundledPayload(bundledCandidatesOverride) {
  const bundledCandidates = bundledCandidatesOverride ?? [
    resolve(scriptDirectory, "..", ".."),
    resolve(scriptDirectory, "../packages/mac-app/Sources/Resources/Gateway"),
  ];
  for (const bundledRoot of bundledCandidates) {
    try {
      const manifest = await validatePayload(bundledRoot, {}, true);
      return { root: bundledRoot, manifest };
    } catch { }
  }
  throw new Error("source update requires an active or bundled validated Gateway payload");
}

async function currentPayload(paths, bundledCandidatesOverride) {
  try {
    const selected = await currentSelection(paths);
    if (selected) {
      const root = join(paths.versionsRoot, selected.version);
      const manifest = await validatePayload(root, {
        channel: paths.channel, version: selected.version, payloadFingerprint: selected.payloadFingerprint,
      }, true);
      return { root, manifest };
    }
  } catch { }
  return bundledPayload(bundledCandidatesOverride);
}

function sourceRuntimeBaseCandidates(config, environment) {
  const candidates = [];
  const append = (value) => {
    if (typeof value !== "string" || !isAbsolute(value) || /[\u0000-\u001f\u007f]/u.test(value)) return;
    const candidate = resolve(value);
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };
  append(config.artifactRoot);
  append(environment.TRON_GATEWAY_BUNDLED_PAYLOAD_ROOT);
  append(join(config.sourceRoot, "packages", "mac-app", "Sources", "Resources", "Gateway"));
  return candidates;
}

export async function resolveSourcePayloadBase(paths, config, environment = process.env) {
  try {
    return await currentPayload(paths, sourceRuntimeBaseCandidates(config, environment));
  } catch {
    throw new Error("source update requires a validated Gateway runtime base; prepare the bundled payload or reinstall Tron");
  }
}

export async function copyValidatedPayloadBase(base, destination, copyPayload = copyPayloadTree) {
  try {
    await lstat(destination);
    throw new Error(`payload copy destination already exists: ${destination}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    await copyPayload(base.root, destination);
    await validatePayload(destination, {
      channel: base.manifest.channel,
      version: base.manifest.version,
      payloadFingerprint: base.manifest.payloadFingerprint,
    }, true);
  } catch (error) {
    await makeMutable(destination).catch(() => {});
    await rm(destination, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function stageConfiguredArtifact(paths, config, requestedVersion) {
  if (!config.artifactRoot) return undefined;
  const sourceManifest = await validatePayload(config.artifactRoot, {}, true);
  const version = requestedVersion ?? sourceManifest.version;
  const result = await stagePayload({
    home: paths.home, channel: paths.channel, source: config.artifactRoot, version,
    sourceRevision: sourceManifest.sourceRevision,
  });
  return result.manifest.version;
}

async function removeStaleSourcePayloadStaging(paths) {
  const entries = await readdir(paths.channelRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.name.startsWith(".source-staging-") || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    const stalePath = join(paths.channelRoot, entry.name);
    await makeMutable(stalePath);
    await rm(stalePath, { recursive: true, force: true });
  }
}

export const SOURCE_PAYLOAD_WRITER_PROTOCOL = 1;

export async function buildSourcePayload({ paths, config, candidateVersion, timeoutMs = 120_000, runCommand = runBounded, environment = process.env, copyPayload = copyPayloadTree }) {
  const active = await resolveSourcePayloadBase(paths, config, environment);
  const gatewayRoot = join(config.sourceRoot, "packages", "gateway");
  const compilerOutput = await mkdtemp(join(tmpdir(), "tron-gateway-source-build-"));
  try {
    let source;
    let sourceRevision;
    let sourceInputFingerprint;
    await withGatewaySourceBuildLock(config.sourceRoot, async () => {
      sourceRevision = await gitRevision(config.sourceRoot);
      const installVerifierPath = join(config.sourceRoot, "scripts", "gateway-install-inputs.mjs");
      const { gatewayBuildInputFingerprint, ensureGatewayInstallInputs } = await import(pathToFileURL(installVerifierPath).href);
      sourceInputFingerprint = await gatewayBuildInputFingerprint(config.sourceRoot);
      source = await captureReusableSourcePackage(active.root, gatewayRoot);
      const startedAt = Date.now();
      const install = await ensureGatewayInstallInputs(gatewayRoot, {
        runtimeBin: join(active.root, "runtime", `bin-${process.arch}`),
        onRepair: ({ drift }) => paths.timeline?.mark("deploy.source-install-repair",
          "Source checkout install drifted from package-lock; running npm ci", "warning", { drift }),
      });
      if (install.repaired) {
        paths.timeline?.mark("deploy.source-install-repaired", "Source checkout install restored with npm ci", "info", {
          durationMs: Date.now() - startedAt,
        });
      }
      await runCommand(process.execPath, [
        join(gatewayRoot, "node_modules", "typescript", "bin", "tsc"),
        "-p", join(gatewayRoot, "tsconfig.json"), "--outDir", compilerOutput,
      ], { cwd: gatewayRoot, timeoutMs });
      if (await gitRevision(config.sourceRoot) !== sourceRevision
        || await gatewayBuildInputFingerprint(config.sourceRoot) !== sourceInputFingerprint) {
        throw new Error("Gateway source inputs changed during rebuild; retry from the current checkout");
      }
    });
    const activePushConfiguration = await validatePayloadPushConfiguration(active.root, paths.channel);
    const version = candidateVersion ?? `${source.sourcePackage.version}-source-${Date.now()}`;
    if (!validComponent(version, 128)) throw new Error("source build produced an invalid candidate version");
    const target = join(paths.versionsRoot, version);
    return await withSourcePayloadBuildLock(paths, async () => {
      await removeStaleSourcePayloadStaging(paths);
      const stagingParent = await mkdtemp(join(paths.channelRoot, ".source-staging-"));
      const temporary = join(stagingParent, "payload");
      try {
        await copyValidatedPayloadBase(active, temporary, copyPayload);
        await makeMutable(temporary);
        await rm(join(temporary, "app", "dist"), { recursive: true, force: true });
        await verifiedSourceCompilerOutput(compilerOutput);
        await cp(compilerOutput, join(temporary, "app", "dist"), { recursive: true, errorOnExist: true, force: false });
        await writeFile(join(temporary, "app", "package.json"), source.packageBytes);
        await writeFile(join(temporary, "app", "package-lock.json"), source.lockBytes);
        const patchDeclaration = await readFile(join(gatewayRoot, "pi-coding-agent-patch.json")).catch((error) => {
          if (error?.code === "ENOENT") return undefined;
          throw error;
        });
        if (patchDeclaration) await writeFile(join(temporary, "app", "pi-coding-agent-patch.json"), patchDeclaration);
        if (await validatePayloadPushConfiguration(temporary, paths.channel) !== activePushConfiguration) {
          throw new Error("source update changed the active product PushService.xcconfig");
        }
        await copyTrustedSourceScripts(config.sourceRoot, temporary);
        if (await gitRevision(config.sourceRoot) !== sourceRevision) {
          throw new Error("Gateway source revision changed during rebuild; retry from the current checkout");
        }
        const { writeGatewayBuildInputReceipt } = await import(pathToFileURL(join(config.sourceRoot, "scripts", "gateway-install-inputs.mjs")).href);
        await writeGatewayBuildInputReceipt(config.sourceRoot, join(temporary, "app"), sourceRevision, sourceInputFingerprint);
        const fingerprint = await payloadFingerprint(temporary);
        const manifest = {
          ...active.manifest,
          schema: SCHEMA, kind: KIND, channel: paths.channel, version,
          gatewayVersion: source.sourcePackage.version, sourceRevision,
          runtimeEpoch: randomUUID(), payloadFingerprint: fingerprint,
        };
        payloadManifest(manifest, { channel: paths.channel, version });
        await atomicJson(join(temporary, "manifest.json"), manifest);
        await validatePayload(temporary, { channel: paths.channel, version, payloadFingerprint: fingerprint }, false);
        return await withStoreLock(paths, async () => {
          try {
            await access(target);
            throw new Error(`version ${version} already exists`);
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
          await mkdir(paths.versionsRoot, { recursive: true, mode: 0o700 });
          try { await publishImmutablePayload(temporary, target); } catch (error) {
            if (error?.code === "EEXIST") throw new Error(`version ${version} already exists`);
            throw error;
          }
          await writeState(paths, {
            state: "prepared", channel: paths.channel, version, payloadFingerprint: fingerprint,
            sourceRevision: manifest.sourceRevision, runtimeEpoch: manifest.runtimeEpoch,
            candidateIdentity: {
              version, gatewayVersion: manifest.gatewayVersion, sourceRevision: manifest.sourceRevision,
              runtimeEpoch: manifest.runtimeEpoch, payloadFingerprint: fingerprint,
            },
          });
          await cleanupPayloadVersionsUnlocked(paths);
          return { root: target, manifest };
        });
      } finally {
        await makeMutable(stagingParent).catch(() => {});
        await rm(stagingParent, { recursive: true, force: true });
      }
    });
  } finally {
    await rm(compilerOutput, { recursive: true, force: true });
  }
}

function authenticatedIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.gatewayChannel !== "dev"
    || !fingerprint(value.buildFingerprint)
    || typeof value.sourceRevision !== "string" || Buffer.byteLength(value.sourceRevision) === 0
    || Buffer.byteLength(value.sourceRevision) > 256 || /[\u0000-\u001f\u007f]/u.test(value.sourceRevision)
    || !validComponent(value.runtimeEpoch, 128)) {
    throw new Error("authenticated Debug system.info identity is incomplete or has the wrong channel");
  }
  return {
    payloadFingerprint: value.buildFingerprint,
    sourceRevision: value.sourceRevision,
    runtimeEpoch: value.runtimeEpoch,
  };
}

export function proveDebugHandoffIdentity(before, after, manifest) {
  const first = authenticatedIdentity(before);
  const second = authenticatedIdentity(after);
  if (first.payloadFingerprint !== manifest.payloadFingerprint
    || first.sourceRevision !== manifest.sourceRevision
    || first.runtimeEpoch !== manifest.runtimeEpoch) {
    throw new Error("running Debug identity does not match the selected immutable payload");
  }
  if (second.payloadFingerprint !== first.payloadFingerprint
    || second.sourceRevision !== first.sourceRevision
    || second.runtimeEpoch !== first.runtimeEpoch) {
    throw new Error("Debug Gateway changed while its candidate was copied");
  }
  return first;
}

export async function handoffDebugCandidate({
  devHome, stableHome, stableBundledRoot, version, expectedFingerprint, host, port = 9848, token,
  timeoutMs = 10_000, requestInfo, preflight = preflightPayload,
}) {
  if (!isAbsolute(stableBundledRoot ?? "")) throw new Error("Debug handoff requires the installed Stable bundled payload root");
  const devPaths = store(resolve(devHome), "dev");
  const stablePaths = store(resolve(stableHome), "stable");
  return withOperationLock(devPaths, () => withOperationLock(stablePaths, async () => {
    const selected = await currentSelection(devPaths);
    if (!selected) throw new Error("Debug handoff requires a selected immutable dev payload");
    if (selected.version !== version || selected.payloadFingerprint !== expectedFingerprint) {
      throw new Error(`Debug selection changed to ${selected.version} after handoff admitted ${version}; run scripts/tron dev handoff again`);
    }
    const devRoot = join(devPaths.versionsRoot, selected.version);
    const devManifest = await validatePayload(devRoot, {
      channel: "dev", version: selected.version, payloadFingerprint: selected.payloadFingerprint,
    }, true);
    await preflight(devRoot);
    const readInfo = requestInfo ?? (() => authenticatedRequest({ host, port, token, timeoutMs, method: "system.info" }));
    const beforeRaw = await readInfo();
    const testedIdentity = proveDebugHandoffIdentity(beforeRaw, beforeRaw, devManifest);
    const stableActive = await currentPayload(stablePaths, [resolve(stableBundledRoot)]);
    if (stableActive.manifest.nodeVersion !== devManifest.nodeVersion
      || await payloadSubtreeFingerprint(stableActive.root, "runtime") !== await payloadSubtreeFingerprint(devRoot, "runtime")) {
      throw new Error("Debug Node runtime differs from the installed Stable runtime; replace Tron.app manually before promotion");
    }
    try {
      const staged = await stagePayload({
        home: stablePaths.home, channel: "stable", source: devRoot,
        version: devManifest.version, sourceRevision: devManifest.sourceRevision,
        markCandidate: false,
      });
      const afterRaw = await readInfo();
      proveDebugHandoffIdentity(beforeRaw, afterRaw, devManifest);
      await withStoreLock(stablePaths, async () => {
        await validatePayload(staged.root, {
          channel: "stable", version: staged.manifest.version,
          payloadFingerprint: staged.manifest.payloadFingerprint,
        }, true);
        await writeState(stablePaths, {
          state: "prepared", channel: "stable", candidateOrigin: "debug",
          version: staged.manifest.version, payloadFingerprint: staged.manifest.payloadFingerprint,
          sourceRevision: staged.manifest.sourceRevision, runtimeEpoch: staged.manifest.runtimeEpoch,
          debugOriginIdentity: {
            version: staged.manifest.version,
            payloadFingerprint: staged.manifest.payloadFingerprint,
            testedPayloadFingerprint: testedIdentity.payloadFingerprint,
            sourceRevision: testedIdentity.sourceRevision,
            testedRuntimeEpoch: testedIdentity.runtimeEpoch,
            candidateRuntimeEpoch: staged.manifest.runtimeEpoch,
          },
          candidateIdentity: {
            version: staged.manifest.version, gatewayVersion: staged.manifest.gatewayVersion,
            sourceRevision: staged.manifest.sourceRevision, runtimeEpoch: staged.manifest.runtimeEpoch,
            payloadFingerprint: staged.manifest.payloadFingerprint,
          },
        });
        await cleanupPayloadVersionsUnlocked(stablePaths);
      });
      return {
        version: staged.manifest.version, payloadFingerprint: staged.manifest.payloadFingerprint,
        sourceRevision: staged.manifest.sourceRevision,
        debugOriginIdentity: {
          version: staged.manifest.version,
          payloadFingerprint: staged.manifest.payloadFingerprint,
          testedPayloadFingerprint: testedIdentity.payloadFingerprint,
          sourceRevision: testedIdentity.sourceRevision,
          testedRuntimeEpoch: testedIdentity.runtimeEpoch,
          candidateRuntimeEpoch: staged.manifest.runtimeEpoch,
        },
      };
    } catch (error) {
      throw error;
    }
  }));
}

export function deploymentTimeoutMs(environment = process.env) {
  const timeoutMs = Number(environment.TRON_GATEWAY_UPDATE_TIMEOUT_MS ?? String(RELAUNCH_LIMIT_MS));
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 2_000 || timeoutMs > 300_000) {
    throw new Error("invalid update timeout");
  }
  return timeoutMs;
}

export function commandTimeoutMs(raw) {
  const timeoutMs = Number(raw ?? "60000");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 2_000 || timeoutMs > 300_000) {
    throw new Error("invalid timeout");
  }
  return timeoutMs;
}

async function applyPayloadInternal(value, paths) {
  const home = paths.home;
  let version = value.mode === "source" ? undefined : await stagedCandidate(paths, value.candidateVersion, value.candidateFingerprint);
  let selectedMode = "artifact";
  const config = version === undefined || value.mode === "source" ? await readUpdateConfig(paths) : undefined;
  if (!version && value.mode !== "source") {
    try {
      version = await stageConfiguredArtifact(paths, config, value.candidateVersion);
    } catch (error) {
      if (value.mode !== "auto") throw error;
    }
  }
  if (!version && value.mode !== "artifact") {
    selectedMode = "source";
    await writeProgress(paths, "building", value.commandId);
    let built;
    try {
      const scriptsRoot = await noSymlinkDirectory(join(config.sourceRoot, "scripts"));
      const sourceUpdaterPath = join(scriptsRoot, "gateway-payload-deploy.mjs");
      const sourceUpdater = await import(pathToFileURL(sourceUpdaterPath).href);
      if (typeof sourceUpdater.buildSourcePayload !== "function") {
        throw new Error("trusted source updater does not export buildSourcePayload");
      }
      if (paths.channel === "stable" && process.platform === "darwin" && sourceUpdater.SOURCE_PAYLOAD_WRITER_PROTOCOL !== SOURCE_PAYLOAD_WRITER_PROTOCOL) {
        throw new Error("trusted source updater does not support the Stable writer lease protocol");
      }
      paths.timeline?.mark("deploy.source-builder", "Building with the trusted checkout updater", "info", {
        builderSha256: createHash("sha256").update(await readFile(sourceUpdaterPath)).digest("hex"),
      });
      built = await sourceUpdater.buildSourcePayload({ paths, config, candidateVersion: value.candidateVersion, copyPayload: copyPayloadTree });
      payloadManifest(built?.manifest, { channel: value.channel, version: value.candidateVersion });
    } catch (error) {
      await writeProgress(paths, "failure", value.commandId, error?.message ?? error).catch(() => {});
      throw error;
    }
    await writeProgress(paths, "staging", value.commandId);
    version = built.manifest.version;
  }
  if (!version) throw new Error("artifact update requires an available staged candidate version");
  const requestedHost = process.env.TRON_GATEWAY_HEALTH_HOST ?? process.env.TRON_GATEWAY_HOST ?? "tailscale";
  const host = resolveDeploymentHost(requestedHost);
  const port = Number(process.env.TRON_GATEWAY_PORT ?? (value.channel === "dev" ? "9848" : "9847"));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("invalid Gateway port");
  const timeoutMs = deploymentTimeoutMs();
  const token = await readLocalCredential(join(home, "state", "local-auth.json"));
  await writeProgress(paths, "promoting", value.commandId);
  let result;
  try {
    result = await promote({
      paths, channel: value.channel, version, expectedFingerprint: value.candidateFingerprint,
      host, port, token, timeoutMs, commandId: value.commandId,
    });
  } catch (error) {
    if (error?.automaticRollbackCompleted === true) {
      await writeProgress(paths, "rolled-back", value.commandId, error?.message ?? error).catch(() => {});
    } else {
      await writeProgress(paths, "rollback", value.commandId, error?.message ?? error).catch(() => {});
    }
    throw error;
  }
  await writeProgress(paths, result.state, value.commandId);
  return { accepted: true, channel: value.channel, mode: selectedMode === "source" ? "source" : value.mode, commandId: value.commandId, state: result.state, version };
}

export async function applyPayload(request) {
  const value = validateApplyRequest(request);
  if (process.env.TRON_GATEWAY_SUPERVISED !== "1") {
    throw new Error("Gateway updates require the supervised LaunchAgent runtime");
  }
  const runtimeChannel = process.env.TRON_GATEWAY_CHANNEL;
  if (runtimeChannel !== value.channel) throw new Error(`Gateway ${runtimeChannel ?? "unknown"} runtime cannot update ${value.channel}`);
  const home = homeForChannel(value.channel, process.env.TRON_DATA_DIR);
  const paths = store(home, value.channel);
  return withOperationLock(paths, async () => {
    const timeline = attachDeployTimeline(paths, value.commandId);
    await writeProgress(paths, "starting", value.commandId);
    try {
      return await applyPayloadInternal(value, paths);
    } catch (error) {
      if (error?.automaticRollbackCompleted !== true) {
        await writeProgress(paths, "failure", value.commandId, error?.message ?? error).catch(() => {});
      }
      timeline.finish("failure", error);
      throw error;
    }
  });
}

export async function loadRollbackTarget(paths) {
  const priorState = await captureSelectionState(paths);
  if (priorState.previous === undefined) throw new Error("no previous Gateway selection is available for rollback");
  const priorSelection = selection(JSON.parse(priorState.previous), paths.channel);
  const manifest = await validatePayload(join(paths.versionsRoot, priorSelection.version), {
    channel: paths.channel, version: priorSelection.version, payloadFingerprint: priorSelection.payloadFingerprint,
  }, true);
  const currentSelectionValue = priorState.current === undefined ? undefined : selection(JSON.parse(priorState.current), paths.channel);
  const currentManifest = currentSelectionValue === undefined ? undefined : await validatePayload(
    join(paths.versionsRoot, currentSelectionValue.version),
    { channel: paths.channel, version: currentSelectionValue.version, payloadFingerprint: currentSelectionValue.payloadFingerprint }, true,
  );
  return { priorState, priorSelection, manifest, currentSelectionValue, currentManifest };
}

async function rollback({ paths, host, port, token, timeoutMs, commandId, replacement }) {
  return withStoreLock(paths, async () => {
    const { priorState, manifest: target, currentSelectionValue, currentManifest } = await loadRollbackTarget(paths);
    const boundary = await captureAuthenticatedRestartBoundary({
      host, port, token, timeoutMs, channel: paths.channel,
    });
    const before = boundary.info;
    const oldProcess = boundary.process;
    const replacementBoundary = replacement ?? productionReplacementDependencies({
      channel: paths.channel, host, port, token, timeoutMs,
    });
    let switched = false;
    let oldProcessGone = false;
    const restartCommandId = commandId ?? `gateway-payload-rollback-${randomUUID()}`;
    try {
      await rollbackSelectionAndClearAttempt(paths);
      switched = true;
      await requestRestart({ host, port, token, timeoutMs, commandId: restartCommandId });
      const ready = await waitForDrainedReplacement({
        oldProcess,
        replacement: replacementBoundary,
        expected: target,
        oldEpoch: before.runtimeEpoch,
        relaunchLimitMs: timeoutMs,
        startupLimitMs: STARTUP_LIMIT_MS,
        onDrainComplete: () => { oldProcessGone = true; },
        onExitStalled: ({ pid, releasedForMs }) => paths.timeline?.mark(
          "deploy.old-process-stalled",
          `Previous Gateway pid ${pid} was still alive ${releasedForMs} ms after releasing its listener; killing that exact process`,
          "warning",
          { pid, releasedForMs },
        ),
      });
      await writeState(paths, {
        state: "rolled-back", channel: paths.channel, version: target.version,
        payloadFingerprint: target.payloadFingerprint, sourceRevision: target.sourceRevision, runtimeEpoch: target.runtimeEpoch,
        commandId: restartCommandId,
      });
      return { state: "rolled-back", manifest: target, health: ready.health };
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught));
      if (switched) {
        try {
          if (currentManifest && currentSelectionValue) {
            const restore = () => restoreSelectionStateAndClearAttempt(paths, priorState);
            if (!oldProcessGone) {
              await restore();
              await requireSelectedPayload(paths, currentSelectionValue);
              throw new Error("rollback compensation withheld until the exact old Gateway identity disappears");
            }
            await restoreAndVerifyReplacement({
              restore,
              validateRestored: () => requireSelectedPayload(paths, currentSelectionValue),
              replacement: replacementBoundary,
              expected: currentManifest,
              oldEpoch: before.runtimeEpoch,
              relaunchLimitMs: timeoutMs,
              startupLimitMs: STARTUP_LIMIT_MS,
              replaceableProcess: error.observedProcess,
            });
          } else {
            await restoreSelectionStateAndClearAttempt(paths, priorState);
          }
        } catch (caughtRestore) {
          const restoreError = caughtRestore instanceof Error
            ? caughtRestore
            : new Error(String(caughtRestore));
          error.message += `; rollback compensation failed: ${restoreError.message}`;
          if (paths.channel === "dev") error.message += "; Debug recovery belongs to its supervisor: scripts/tron dev start brings Debug back";
          const selectedManifest = currentManifest ?? target;
          await writeState(paths, {
            state: "failed",
            channel: paths.channel,
            version: selectedManifest.version,
            payloadFingerprint: selectedManifest.payloadFingerprint,
            sourceRevision: selectedManifest.sourceRevision,
            runtimeEpoch: selectedManifest.runtimeEpoch,
            commandId: restartCommandId,
            error: error.message,
          }).catch(() => {});
        }
      }
      throw error;
    }
  });
}

async function main() {
  const { command, channel, home, paths } = args();
  if (command === "apply") {
    const request = applyArguments();
    const result = await applyPayload(request);
    console.log(JSON.stringify({ command, channel: request.channel, home: homeForChannel(request.channel, process.env.TRON_DATA_DIR), ...result }));
    return;
  }
  if (command === "stage") {
    const source = argument("--source") ?? resolve(dirname(fileURLToPath(import.meta.url)), "../packages/mac-app/Sources/Resources/Gateway");
    const stage = () => stagePayload({
      home, channel, source, version: argument("--version"), sourceRevision: argument("--source-revision"),
      runtimeSource: argument("--runtime-source"),
    });
    const result = channel === "stable" ? await withOperationLock(paths, stage) : await stage();
    console.log(JSON.stringify({ command, channel, home, ...result }));
    return;
  }
  if (command === "select-dev") {
    if (channel !== "dev") throw new Error("select-dev requires --channel dev");
    const version = argument("--version");
    const expectedFingerprint = argument("--fingerprint");
    if (!validComponent(version, 128) || !fingerprint(expectedFingerprint)) throw new Error("select-dev requires exact --version and --fingerprint");
    const result = await selectInitialDevCandidate({ home, version, expectedFingerprint });
    console.log(JSON.stringify({ command, channel, home, version: result.version, payloadFingerprint: result.payloadFingerprint }));
    return;
  }
  if (command === "handoff-debug") {
    const devHome = resolve(argument("--dev-home") ?? join(homedir(), ".tron-dev"));
    const stableHome = resolve(argument("--stable-home") ?? join(homedir(), ".tron"));
    const stableBundledRoot = resolve(argument("--stable-bundled-root") ?? "/Applications/Tron.app/Contents/Resources/Gateway");
    const requested = argument("--host") ?? "127.0.0.1";
    const host = resolveDeploymentHost(requested);
    const token = await readLocalCredential(join(devHome, "state", "local-auth.json"));
    const result = await handoffDebugCandidate({
      devHome, stableHome, stableBundledRoot, host, token,
      version: argument("--version"), expectedFingerprint: argument("--fingerprint"),
    });
    console.log(JSON.stringify({ command, ...result }));
    return;
  }
  const requestedHost = argument("--host") ?? process.env.TRON_GATEWAY_HEALTH_HOST ?? process.env.TRON_GATEWAY_HOST ?? "tailscale";
  const host = resolveDeploymentHost(requestedHost);
  const port = Number(argument("--port") ?? process.env.TRON_GATEWAY_PORT ?? (channel === "dev" ? "9848" : "9847"));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("invalid Gateway port");
  const timeoutMs = commandTimeoutMs(argument("--timeout-ms"));
  const tokenPath = join(home, "state", "local-auth.json");
  const token = await readLocalCredential(tokenPath);
  const callerCommandId = argument("--command-id");
  if (callerCommandId !== undefined && !validCommandId(callerCommandId)) throw new Error("--command-id must contain 8–160 safe characters");
  const options = { paths, channel, host, port, token, timeoutMs };
  let result;
  if (command === "promote") {
    const version = argument("--version");
    if (!version || !validComponent(version, 128)) throw new Error("promote requires a valid --version");
    if (process.env.TRON_GATEWAY_SUPERVISED === "1" && process.env.TRON_GATEWAY_CHANNEL !== channel) {
      throw new Error(`Gateway ${process.env.TRON_GATEWAY_CHANNEL ?? "unknown"} runtime cannot promote ${channel}`);
    }
    result = await withOperationLock(paths, () => promote({ ...options, version, expectedFingerprint: argument("--fingerprint"), commandId: callerCommandId }));
  } else if (command === "rollback") {
    if (!callerCommandId) throw new Error("rollback requires --command-id");
    if (process.env.TRON_GATEWAY_SUPERVISED === "1" && process.env.TRON_GATEWAY_CHANNEL !== channel) {
      throw new Error(`Gateway ${process.env.TRON_GATEWAY_CHANNEL ?? "unknown"} runtime cannot roll back ${channel}`);
    }
    result = await withOperationLock(paths, async () => {
      attachDeployTimeline(paths, callerCommandId, "rollback");
      await writeProgress(paths, "rollback", callerCommandId);
      try {
        const settled = await rollback({ ...options, commandId: callerCommandId });
        await writeProgress(paths, "rolled-back", callerCommandId);
        return settled;
      } catch (error) {
        await writeProgress(paths, "failure", callerCommandId, error?.message ?? error).catch(() => {});
        throw error;
      }
    });
  } else {
    throw new Error("usage: gateway-payload-deploy.mjs stage|select-dev|promote|rollback|handoff-debug [options]");
  }
  console.log(JSON.stringify({ command, channel, home, ...result }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`Gateway payload deployment failed: ${error.message}`); process.exitCode = 1; });
}
