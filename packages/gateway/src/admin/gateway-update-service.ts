import { lstat, readFile, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { constants, lstatSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { GatewayError } from "../errors.js";
import { durableAtomicWriteText } from "../foundation/durable-json.js";
import type { JsonValue } from "../protocol/types.js";
import {
  COMMAND_ID,
  admitIsoTimestamp,
  admitTrustedDirectory,
  admitTronSourceRoot,
  admittedFailure,
  boundedFailureText,
  type FailureLine,
} from "./document-admission.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { CONTROL_CHARACTER } from "../foundation/control-characters.js";

const MAX_DOCUMENT_BYTES = 64 * 1_024;
const MAX_STRING_BYTES = 256;
const MAX_VERSION_BYTES = 128;
const MAX_PATH_BYTES = 4_096;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const UPDATE_CONFIG_SCHEMA = 1;
const UPDATE_CONFIG_KIND = "tron-gateway-update-config";
const COMPONENT = /^[A-Za-z0-9._-]+$/u;
const UPDATE_FAILURE: FailureLine = {
  maximum: 2_048,
  fallback: "Gateway update failed.",
  rejection: "Gateway update error is malformed",
};

type GatewayUpdateChannel = "stable" | "dev";
type GatewayUpdateMode = "source" | "artifact" | "auto";

interface GatewayUpdateRequest {
  channel: GatewayUpdateChannel;
  mode: GatewayUpdateMode;
  candidateVersion?: string;
  candidateFingerprint?: string;
  commandId?: string;
}

interface GatewayRollbackRequest {
  channel: GatewayUpdateChannel;
  commandId: string;
}

interface GatewayUpdateIdentity {
  version?: string;
  gatewayVersion?: string;
  sourceRevision?: string;
  runtimeEpoch?: string;
  payloadFingerprint?: string;
}

interface GatewayUpdateConfig {
  schema: 1;
  kind: typeof UPDATE_CONFIG_KIND;
  sourceRoot: string;
  artifactRoot?: string;
  updatedAt: string;
}

interface GatewayDebugCandidateProvenance {
  origin: "debug";
  version: string;
  payloadFingerprint: string;
  sourceRevision: string;
  testedRuntimeEpoch: string;
  candidateRuntimeEpoch: string;
}

interface GatewayUpdateStatus {
  state: string;
  channel: GatewayUpdateChannel;
  currentIdentity: GatewayUpdateIdentity | null;
  candidateIdentity: GatewayUpdateIdentity | null;
  candidateAvailable: boolean;
  error: string | null;
  updatedAt: string | null;
  commandId: string | null;
  rollbackAvailable: boolean;
  candidateOrigin: "debug" | null;
  candidateProvenance: GatewayDebugCandidateProvenance | null;
}

type GatewayUpdateCallback = (request: GatewayUpdateRequest | (GatewayRollbackRequest & { operation?: "rollback" })) => Promise<JsonValue>;
type RuntimeIdentityFallback = GatewayUpdateIdentity & { buildFingerprint?: string };

function normalizeRuntimeIdentity(value: RuntimeIdentityFallback | undefined): GatewayUpdateIdentity | null {
  if (!value) return null;
  const { buildFingerprint, payloadFingerprint, ...rest } = value;
  const fingerprint = payloadFingerprint ?? buildFingerprint;
  return {
    ...rest,
    ...(typeof fingerprint === "string" && FINGERPRINT.test(fingerprint) ? { payloadFingerprint: fingerprint } : {}),
  };
}

function gatewayUpdateHelperPath(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = environment.TRON_GATEWAY_UPDATE_HELPER;
  const payloadRoot = environment.TRON_GATEWAY_PAYLOAD_ROOT;
  if (environment.TRON_GATEWAY_SUPERVISED !== "1" || environment.TRON_DISTRIBUTION === "public" || !value || !payloadRoot
    || !isAbsolute(value) || !isAbsolute(payloadRoot)
    || CONTROL_CHARACTER.test(value) || CONTROL_CHARACTER.test(payloadRoot)) return undefined;
  try {
    const rootInfo = lstatSync(payloadRoot);
    const helperInfo = lstatSync(value);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !helperInfo.isFile() || helperInfo.isSymbolicLink()) return undefined;
    const root = realpathSync(payloadRoot);
    const helper = realpathSync(value);
    if (helper !== root && !helper.startsWith(`${root}/`)) return undefined;
    return value;
  } catch { return undefined; }
}

function gatewayRollbackHelperArgs(request: GatewayRollbackRequest): string[] {
  if (request.channel !== "stable" && request.channel !== "dev") {
    throw new GatewayError("invalid_request", "Gateway update channel must be stable or dev");
  }
  if (typeof request.commandId !== "string" || !COMMAND_ID.test(request.commandId)) {
    throw new GatewayError("invalid_request", "Gateway update command ID is invalid");
  }
  return ["rollback", "--channel", request.channel, "--command-id", request.commandId];
}

function gatewayUpdateHelperArgs(request: GatewayUpdateRequest): string[] {
  const normalized = validateGatewayUpdateRequest({
    channel: request.channel, mode: request.mode,
    ...(request.candidateVersion === undefined ? {} : { candidateVersion: request.candidateVersion }),
    ...(request.candidateFingerprint === undefined ? {} : { candidateFingerprint: request.candidateFingerprint }),
  });
  const commandId = request.commandId;
  if (typeof commandId !== "string" || !COMMAND_ID.test(commandId)) {
    throw new GatewayError("invalid_request", "Gateway update command ID is invalid");
  }
  return ["apply", "--channel", normalized.channel, "--mode", normalized.mode,
    ...(normalized.candidateVersion === undefined ? [] : ["--candidate-version", normalized.candidateVersion]),
    ...(normalized.candidateFingerprint === undefined ? [] : ["--candidate-fingerprint", normalized.candidateFingerprint]),
    "--command-id", commandId];
}

function failureText(error: unknown, maximum = UPDATE_FAILURE.maximum): string {
  return boundedFailureText(error, { ...UPDATE_FAILURE, maximum });
}

function updaterFailureMessage(error: unknown): string {
  return failureText(error);
}

function updaterFailureProgress(
  channel: GatewayUpdateChannel,
  commandId: string,
  error: unknown,
  updatedAt = new Date().toISOString(),
): Record<string, string | number> {
  return {
    schema: 1,
    kind: "tron-gateway-update-progress",
    channel,
    state: "failure",
    commandId,
    error: updaterFailureMessage(error),
    updatedAt,
  };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  try { await rename(temporary, path); } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function recordUpdaterFailure(tronHome: string, channel: GatewayUpdateChannel, commandId: string, error: unknown): Promise<void> {
  if (!isAbsolute(tronHome)) return;
  const directory = tronHomePath(tronHome, "state/payloads", channel);
  const home = resolve(tronHome);
  const root = parse(home).root;
  let cursor = root;
  for (const component of home.slice(root.length).split(/[\\/]+/u).filter(Boolean)) {
    cursor = join(cursor, component);
    const info = await lstat(cursor).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    const uid = process.getuid?.();
    if (cursor === home && uid !== undefined && info.uid !== uid) return;
  }
  const report = async () => {
    for (const component of relative(home, directory).split(/[\\/]+/u).filter(Boolean)) {
      cursor = join(cursor, component);
      await mkdir(cursor, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      const info = await lstat(cursor).catch(() => undefined);
      const uid = process.getuid?.();
      if (!info?.isDirectory() || info.isSymbolicLink() || uid !== undefined && info.uid !== uid) return;
    }
    await writeJsonAtomic(join(directory, "update-progress.json"), updaterFailureProgress(channel, commandId, error));
  };
  if (channel !== "stable" || process.platform !== "darwin") return report();
  const maintenance = join(dirname(home), ".tron-maintenance");
  await mkdir(maintenance, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  const rootInfo = await lstat(maintenance);
  if (!rootInfo.isDirectory() || rootInfo.uid !== process.getuid?.() || (rootInfo.mode & 0o077) !== 0) return;
  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  const lease = await open(join(maintenance, "lock"), O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | 0x20, 0o600);
  try {
    const info = await lease.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o077) !== 0) return;
    try { await lstat(join(maintenance, "active.json")); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await report();
  } finally { await lease.close(); }
}

function launchAgentUpdater(environment: NodeJS.ProcessEnv = process.env, tronHome = environment.TRON_DATA_DIR ?? ""): GatewayUpdateCallback | undefined {
  const helper = gatewayUpdateHelperPath(environment);
  if (!helper) return undefined;
  return async (request) => {
    const commandId = request.commandId ?? `gateway-update-${randomUUID()}`;
    const args = "operation" in request && request.operation === "rollback"
      ? gatewayRollbackHelperArgs({ channel: request.channel, commandId })
      : gatewayUpdateHelperArgs({ ...(request as GatewayUpdateRequest), commandId });
    try {
      const child = spawn(process.execPath, [helper, ...args], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", (error) => {
        void recordUpdaterFailure(tronHome, request.channel, commandId, error).catch(() => {});
      });
      child.unref();
    } catch (error) {
      await recordUpdaterFailure(tronHome, request.channel, commandId, error).catch(() => {});
      throw new GatewayError("conflict", `Gateway update helper could not be started: ${updaterFailureMessage(error).slice(0, 256)}`);
    }
    return { accepted: true, commandId, state: "update-requested" };
  };
}

function boundedString(value: unknown, name: string, maximum = MAX_STRING_BYTES): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || Buffer.byteLength(value) === 0 || Buffer.byteLength(value) > maximum
    || CONTROL_CHARACTER.test(value)) throw new GatewayError("conflict", `Gateway update ${name} is malformed`);
  return value;
}

function identity(value: unknown, name: string): GatewayUpdateIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GatewayError("conflict", `Gateway update ${name} identity is malformed`);
  const raw = value as Record<string, unknown>;
  const result: GatewayUpdateIdentity = {};
  const version = boundedString(raw.version, `${name}.version`, MAX_VERSION_BYTES);
  const gatewayVersion = boundedString(raw.gatewayVersion, `${name}.gatewayVersion`, MAX_VERSION_BYTES);
  const sourceRevision = boundedString(raw.sourceRevision, `${name}.sourceRevision`);
  const runtimeEpoch = boundedString(raw.runtimeEpoch, `${name}.runtimeEpoch`, MAX_VERSION_BYTES);
  const payloadFingerprint = boundedString(raw.payloadFingerprint, `${name}.payloadFingerprint`, 64);
  if (version !== undefined && !COMPONENT.test(version)) throw new GatewayError("conflict", `Gateway update ${name} version is malformed`);
  if (runtimeEpoch !== undefined && !COMPONENT.test(runtimeEpoch)) throw new GatewayError("conflict", `Gateway update ${name} runtime epoch is malformed`);
  if (payloadFingerprint !== undefined && !FINGERPRINT.test(payloadFingerprint)) throw new GatewayError("conflict", `Gateway update ${name} fingerprint is malformed`);
  if (version !== undefined) result.version = version;
  if (gatewayVersion !== undefined) result.gatewayVersion = gatewayVersion;
  if (sourceRevision !== undefined) result.sourceRevision = sourceRevision;
  if (runtimeEpoch !== undefined) result.runtimeEpoch = runtimeEpoch;
  if (payloadFingerprint !== undefined) result.payloadFingerprint = payloadFingerprint;
  return result;
}

async function readBounded(path: string): Promise<unknown | undefined> {
  let data: Buffer;
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.isSymbolicLink()) throw new GatewayError("conflict", "Gateway update state is malformed or oversized");
    data = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (data.length === 0 || data.length > MAX_DOCUMENT_BYTES) throw new GatewayError("conflict", "Gateway update state is malformed or oversized");
  try { return JSON.parse(data.toString("utf8")); }
  catch { throw new GatewayError("conflict", "Gateway update state is malformed or oversized"); }
}

function selection(value: unknown, channel: GatewayUpdateChannel): { version: string; payloadFingerprint: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GatewayError("conflict", "Gateway update selection is malformed");
  const raw = value as Record<string, unknown>;
  if (raw.schema !== 1 || raw.kind !== "tron-gateway-selection" || raw.channel !== channel
    || typeof raw.version !== "string" || !COMPONENT.test(raw.version) || Buffer.byteLength(raw.version) > MAX_VERSION_BYTES
    || typeof raw.payloadFingerprint !== "string" || !FINGERPRINT.test(raw.payloadFingerprint)) {
    throw new GatewayError("conflict", "Gateway update selection is malformed");
  }
  return { version: raw.version, payloadFingerprint: raw.payloadFingerprint };
}

function manifest(value: unknown, channel: GatewayUpdateChannel, selected: { version: string; payloadFingerprint: string }): GatewayUpdateIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GatewayError("conflict", "Gateway payload manifest is malformed");
  const raw = value as Record<string, unknown>;
  if (raw.schema !== 1 || raw.kind !== "tron-gateway-payload" || raw.channel !== channel
    || raw.version !== selected.version || raw.payloadFingerprint !== selected.payloadFingerprint
    || typeof raw.gatewayVersion !== "string" || typeof raw.nodeVersion !== "string"
    || raw.gatewayVersion.length === 0 || raw.gatewayVersion.length > MAX_VERSION_BYTES
    || raw.nodeVersion.length === 0 || raw.nodeVersion.length > MAX_VERSION_BYTES
    || typeof raw.sourceRevision !== "string" || raw.sourceRevision.length === 0
    || typeof raw.runtimeEpoch !== "string" || !COMPONENT.test(raw.runtimeEpoch)) {
    throw new GatewayError("conflict", "Gateway payload manifest is malformed");
  }
  return identity({
    version: raw.version,
    gatewayVersion: raw.gatewayVersion,
    sourceRevision: raw.sourceRevision,
    runtimeEpoch: raw.runtimeEpoch,
    payloadFingerprint: raw.payloadFingerprint,
  }, "payload");
}

function stateIdentity(raw: Record<string, unknown>, name: string): GatewayUpdateIdentity {
  return identity({
    version: raw.version,
    gatewayVersion: raw.gatewayVersion,
    sourceRevision: raw.sourceRevision,
    runtimeEpoch: raw.runtimeEpoch,
    payloadFingerprint: raw.payloadFingerprint,
  }, name);
}

function configDocument(value: unknown): GatewayUpdateConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GatewayError("conflict", "Gateway update config is malformed");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => !["schema", "kind", "sourceRoot", "artifactRoot", "updatedAt"].includes(key))
    || raw.schema !== UPDATE_CONFIG_SCHEMA || raw.kind !== UPDATE_CONFIG_KIND
    || typeof raw.sourceRoot !== "string" || !isAbsolute(raw.sourceRoot)
    || Buffer.byteLength(raw.sourceRoot) > MAX_PATH_BYTES || CONTROL_CHARACTER.test(raw.sourceRoot)
    || raw.artifactRoot !== undefined && (typeof raw.artifactRoot !== "string" || !isAbsolute(raw.artifactRoot) || Buffer.byteLength(raw.artifactRoot) > MAX_PATH_BYTES || CONTROL_CHARACTER.test(raw.artifactRoot))) {
    throw new GatewayError("conflict", "Gateway update config is malformed");
  }
  return {
    schema: 1, kind: UPDATE_CONFIG_KIND, sourceRoot: raw.sourceRoot,
    ...(raw.artifactRoot === undefined ? {} : { artifactRoot: raw.artifactRoot }),
    updatedAt: admitIsoTimestamp(raw.updatedAt, { rejection: "Gateway update config is malformed" }),
  };
}

export class GatewayUpdateService {
  private readonly updater: GatewayUpdateCallback | undefined;
  private readonly runtimeChannel: GatewayUpdateChannel;

  constructor(private readonly options: {
    tronHome: string;
    runtimeIdentity?: RuntimeIdentityFallback;
    updater?: GatewayUpdateCallback;
    runtimeChannel?: GatewayUpdateChannel;
    environment?: NodeJS.ProcessEnv;
  }) {
    const environment = options.environment ?? process.env;
    this.updater = options.updater ?? launchAgentUpdater(environment, options.tronHome);
    const configuredChannel = options.runtimeChannel ?? environment.TRON_GATEWAY_CHANNEL ?? "stable";
    if (configuredChannel !== "stable" && configuredChannel !== "dev") {
      throw new GatewayError("conflict", "Gateway runtime channel is invalid");
    }
    this.runtimeChannel = configuredChannel;
  }

  get isUsable(): boolean { return this.updater !== undefined; }
  get channel(): GatewayUpdateChannel { return this.runtimeChannel; }

  private configPath(): string { return tronHomePath(this.options.tronHome, "state/update-config.json"); }

  async configStatus(): Promise<GatewayUpdateConfig | null> {
    const path = this.configPath();
    const value = await readBounded(path);
    if (value === undefined) return null;
    const config = configDocument(value);
    await admitTronSourceRoot(config.sourceRoot);
    if (config.artifactRoot !== undefined) await admitTrustedDirectory(config.artifactRoot, { subject: "Gateway update artifactRoot" });
    return config;
  }

  async configure(value: { sourceRoot: unknown; artifactRoot?: unknown }): Promise<GatewayUpdateConfig> {
    const sourceRoot = await admitTronSourceRoot(value.sourceRoot);
    let artifactRoot: string | undefined;
    if (value.artifactRoot !== undefined && value.artifactRoot !== null) {
      artifactRoot = await admitTrustedDirectory(value.artifactRoot, { subject: "Gateway update artifactRoot" });
    }
    const config: GatewayUpdateConfig = {
      schema: 1, kind: UPDATE_CONFIG_KIND, sourceRoot,
      ...(artifactRoot === undefined ? {} : { artifactRoot }), updatedAt: new Date().toISOString(),
    };
    await durableAtomicWriteText(this.configPath(), `${JSON.stringify(config)}\n`);
    return config;
  }

  async status(channel: GatewayUpdateChannel = this.runtimeChannel): Promise<GatewayUpdateStatus> {
    if (channel !== "stable" && channel !== "dev") throw new GatewayError("invalid_request", "Gateway update channel is invalid");
    if (channel !== this.runtimeChannel) throw new GatewayError("invalid_request", `Gateway ${this.runtimeChannel} runtime cannot inspect ${channel} updates`);
    const root = tronHomePath(this.options.tronHome, "state/payloads", channel);
    const stateValue = await readBounded(join(root, "deployment-state.json"));
    const progressValue = await readBounded(join(root, "update-progress.json"));
    const currentSelectionValue = await readBounded(join(root, "current.json"));
    const previousSelectionValue = await readBounded(join(root, "previous.json"));
    let currentIdentity = normalizeRuntimeIdentity(this.options.runtimeIdentity);
    let candidateIdentity: GatewayUpdateIdentity | null = null;
    let candidateAvailable = false;
    let state = "unknown";
    let error: string | null = null;
    let updatedAt: string | null = null;
    let commandId: string | null = null;
    let candidateOrigin: "debug" | null = null;
    let candidateProvenance: GatewayDebugCandidateProvenance | null = null;
    let debugOriginValue: unknown;
    let declaresDebugOrigin = false;

    if (currentSelectionValue !== undefined) {
      const selected = selection(currentSelectionValue, channel);
      const selectedManifest = await readBounded(join(root, "versions", selected.version, "manifest.json"));
      if (selectedManifest === undefined) throw new GatewayError("conflict", "Gateway payload manifest is missing");
      void manifest(selectedManifest, channel, selected);
    }
    const rollbackAvailable = previousSelectionValue !== undefined;
    if (previousSelectionValue !== undefined) {
      const previous = selection(previousSelectionValue, channel);
      const previousManifest = await readBounded(join(root, "versions", previous.version, "manifest.json"));
      if (previousManifest === undefined) throw new GatewayError("conflict", "Gateway payload manifest is missing");
      void manifest(previousManifest, channel, previous);
    }
    if (stateValue !== undefined) {
      if (!stateValue || typeof stateValue !== "object" || Array.isArray(stateValue)) throw new GatewayError("conflict", "Gateway deployment state is malformed");
      const raw = stateValue as Record<string, unknown>;
      if (raw.schema !== 1 || raw.kind !== "tron-gateway-deployment" || raw.channel !== channel
        || typeof raw.state !== "string" || raw.state.length === 0 || raw.state.length > 64) {
        throw new GatewayError("conflict", "Gateway deployment state is malformed");
      }
      state = raw.state;
      updatedAt = admitIsoTimestamp(raw.updatedAt, {
        rejection: "Gateway deployment state is malformed",
        shapeRejection: "Gateway update updatedAt is malformed",
        allowOffset: true,
      });
      const stateCommandId = boundedString(raw.commandId, "commandId", 160);
      if (stateCommandId !== undefined && !COMMAND_ID.test(stateCommandId)) {
        throw new GatewayError("conflict", "Gateway deployment command ID is malformed");
      }
      commandId = stateCommandId ?? null;
      if (raw.error !== undefined) error = admittedFailure(raw.error, UPDATE_FAILURE);
      if (raw.candidateOrigin !== undefined) {
        if (raw.candidateOrigin !== "debug") throw new GatewayError("conflict", "Gateway candidate origin is malformed");
        declaresDebugOrigin = true;
        debugOriginValue = raw.debugOriginIdentity;
      }
      let candidateReference: GatewayUpdateIdentity | null = null;
      if (raw.candidateIdentity !== undefined) {
        candidateReference = stateIdentity(raw.candidateIdentity as Record<string, unknown>, "candidate");
      }
      if (candidateReference !== null) {
        try {
          if (!candidateReference.version || !candidateReference.payloadFingerprint) {
            throw new GatewayError("conflict", "Gateway update candidate identity is malformed");
          }
          const candidateSelection = {
            version: candidateReference.version,
            payloadFingerprint: candidateReference.payloadFingerprint,
          };
          const candidateManifest = await readBounded(join(root, "versions", candidateSelection.version, "manifest.json"));
          if (candidateManifest === undefined) throw new GatewayError("conflict", "Gateway candidate manifest is missing");
          const verifiedCandidate = manifest(candidateManifest, channel, candidateSelection);
          const isCurrent = currentIdentity?.payloadFingerprint === verifiedCandidate.payloadFingerprint
            && (currentIdentity?.version === undefined || currentIdentity?.version === verifiedCandidate.version);
          if (!isCurrent) {
            candidateIdentity = verifiedCandidate;
            candidateAvailable = true;
            if (declaresDebugOrigin) {
              if (!debugOriginValue || typeof debugOriginValue !== "object" || Array.isArray(debugOriginValue)) {
                throw new GatewayError("conflict", "Gateway Debug candidate provenance is malformed");
              }
              const origin = debugOriginValue as Record<string, unknown>;
              const fields = ["version", "payloadFingerprint", "testedPayloadFingerprint", "sourceRevision", "testedRuntimeEpoch", "candidateRuntimeEpoch"];
              if (Object.keys(origin).some((key) => !fields.includes(key))
                || typeof origin.version !== "string" || !COMPONENT.test(origin.version) || origin.version !== verifiedCandidate.version
                || typeof origin.payloadFingerprint !== "string" || !FINGERPRINT.test(origin.payloadFingerprint) || origin.payloadFingerprint !== verifiedCandidate.payloadFingerprint
                || typeof origin.testedPayloadFingerprint !== "string" || !FINGERPRINT.test(origin.testedPayloadFingerprint)
                || typeof origin.sourceRevision !== "string" || origin.sourceRevision !== verifiedCandidate.sourceRevision
                || typeof origin.testedRuntimeEpoch !== "string" || !COMPONENT.test(origin.testedRuntimeEpoch)
                || typeof origin.candidateRuntimeEpoch !== "string" || !COMPONENT.test(origin.candidateRuntimeEpoch)
                || origin.candidateRuntimeEpoch !== verifiedCandidate.runtimeEpoch) {
                throw new GatewayError("conflict", "Gateway Debug candidate provenance does not match the verified candidate");
              }
              candidateOrigin = "debug";
              candidateProvenance = {
                origin: "debug", version: origin.version, payloadFingerprint: origin.payloadFingerprint,
                sourceRevision: origin.sourceRevision, testedRuntimeEpoch: origin.testedRuntimeEpoch,
                candidateRuntimeEpoch: origin.candidateRuntimeEpoch,
              } as GatewayDebugCandidateProvenance;
            }
          }
        } catch (candidateError) {
          candidateIdentity = null;
          candidateAvailable = false;
          error = error ?? "Gateway candidate is unavailable or invalid";
          void candidateError;
        }
      }
    }
    if (progressValue !== undefined) {
      if (!progressValue || typeof progressValue !== "object" || Array.isArray(progressValue)) throw new GatewayError("conflict", "Gateway update progress is malformed");
      const raw = progressValue as Record<string, unknown>;
      if (raw.schema !== 1 || raw.kind !== "tron-gateway-update-progress" || raw.channel !== channel
        || typeof raw.state !== "string" || raw.state.length === 0 || raw.state.length > 64) {
        throw new GatewayError("conflict", "Gateway update progress is malformed");
      }
      const progressUpdatedAt = admitIsoTimestamp(raw.updatedAt, {
        rejection: "Gateway update progress is malformed",
        shapeRejection: "Gateway update updatedAt is malformed",
        allowOffset: true,
      });
      const progressCommandId = boundedString(raw.commandId, "commandId", 160);
      if (progressCommandId !== undefined && !COMMAND_ID.test(progressCommandId)) {
        throw new GatewayError("conflict", "Gateway update progress command ID is malformed");
      }
      if (updatedAt === null || Date.parse(progressUpdatedAt) >= Date.parse(updatedAt)) {
        state = raw.state;
        updatedAt = progressUpdatedAt;
        commandId = progressCommandId ?? null;
        if (raw.error !== undefined) error = admittedFailure(raw.error, UPDATE_FAILURE);
      }
    }
    if (!candidateAvailable) { candidateOrigin = null; candidateProvenance = null; }
    return { state, channel, currentIdentity, candidateIdentity, candidateAvailable, error, updatedAt, commandId, rollbackAvailable, candidateOrigin, candidateProvenance };
  }

  async rollback(request: GatewayRollbackRequest): Promise<JsonValue> {
    if (request.channel !== this.runtimeChannel) throw new GatewayError("invalid_request", `Gateway ${this.runtimeChannel} runtime cannot roll back ${request.channel}`);
    if (!this.updater) throw new GatewayError("unsupported", "Gateway updates require the LaunchAgent-owned update helper");
    return this.updater({ ...request, operation: "rollback" });
  }

  async update(request: GatewayUpdateRequest): Promise<JsonValue> {
    if (request.channel !== this.runtimeChannel) throw new GatewayError("invalid_request", `Gateway ${this.runtimeChannel} runtime cannot update ${request.channel}`);
    if (!this.updater) throw new GatewayError("unsupported", "Gateway updates require the LaunchAgent-owned update helper");
    return this.updater(request);
  }
}

export function validateGatewayUpdateRequest(value: Record<string, unknown>): GatewayUpdateRequest {
  const allowed = new Set(["commandId", "channel", "mode", "candidateVersion", "candidateFingerprint"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new GatewayError("invalid_request", "Gateway update parameters contain an unsupported field");
  const channel = value.channel === undefined ? "stable" : value.channel;
  const mode = value.mode === undefined ? "auto" : value.mode;
  if (channel !== "stable" && channel !== "dev") throw new GatewayError("invalid_request", "Gateway update channel must be stable or dev");
  if (mode !== "source" && mode !== "artifact" && mode !== "auto") throw new GatewayError("invalid_request", "Gateway update mode is invalid");
  const candidateVersion = value.candidateVersion === undefined ? undefined : boundedString(value.candidateVersion, "candidateVersion", MAX_VERSION_BYTES);
  if (candidateVersion !== undefined && !COMPONENT.test(candidateVersion)) throw new GatewayError("invalid_request", "Gateway update candidateVersion is invalid");
  const candidateFingerprint = value.candidateFingerprint === undefined ? undefined : boundedString(value.candidateFingerprint, "candidateFingerprint", 64);
  if (candidateFingerprint !== undefined && !FINGERPRINT.test(candidateFingerprint)) throw new GatewayError("invalid_request", "Gateway update candidateFingerprint is invalid");
  if (mode === "artifact" && (candidateVersion === undefined || candidateFingerprint === undefined)) {
    throw new GatewayError("invalid_request", "Artifact updates require exact candidateVersion and candidateFingerprint");
  }
  return { channel, mode, ...(candidateVersion === undefined ? {} : { candidateVersion }), ...(candidateFingerprint === undefined ? {} : { candidateFingerprint }) };
}
