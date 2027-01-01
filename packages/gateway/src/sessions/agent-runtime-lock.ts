import { constants } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { GatewayError } from "../errors.js";

const LOCK_NAME = ".tron-gateway-runtime.lock";
const DARWIN_O_EXLOCK = 0x20;
export const HEARTBEAT_STALE_MS = 60_000;
const HEARTBEAT_UPDATE_MS = 10_000;
const HEARTBEAT_POLL_MS = 1_000;
const RUNTIME = { witness: Buffer.from("tron-agent-runtime-lock-v1\n"), owner: "runtime" };

interface RootLock { witness: Buffer; owner: string }

function occupied(): GatewayError {
  return new GatewayError(
    "conflict",
    "Another Tron Gateway already owns a canonical session directory; use a separate agent directory for another runtime.",
    false, { occupied: true },
  );
}

async function hasWitness(directory: string, path: string, fence: FileHandle, kind: RootLock): Promise<boolean> {
  const witness = `${path}.lock`;
  const info = await lstat(witness, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info || info.isDirectory()) return false;
  const invalid = () => new GatewayError("conflict", `Invalid ${kind.owner} ownership witness; preserve the directory for offline inspection.`, false);
  if (!info.isFile() || (info.mode & 0o7777n) !== 0o600n || Number(info.uid) !== process.getuid?.()
      || info.nlink !== 1n || info.size !== BigInt(kind.witness.length)) throw invalid();
  const root = await lstat(directory, { bigint: true });
  const held = await fence.stat({ bigint: true });
  if (root.dev !== held.dev || root.ino !== held.ino) throw invalid();
  const file = await open(witness, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat({ bigint: true });
    const same = (entry: typeof info) => entry.dev === info.dev && entry.ino === info.ino && entry.ctimeNs === info.ctimeNs;
    if (!same(current)) throw invalid();
    const bytes = Buffer.alloc(kind.witness.length);
    await file.read(bytes, 0, bytes.length, 0);
    if (!bytes.equals(kind.witness) || !same(await lstat(witness, { bigint: true }))) throw invalid();
    return true;
  } finally {
    await file.close();
  }
}

export async function acquireAgentRuntimeLock(agentDir: string): Promise<() => Promise<void>> {
  const directory = resolve(agentDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return acquireRootLock(directory, join(directory, LOCK_NAME), RUNTIME);
}

export async function acquireRootLock(directory: string, path: string, kind: RootLock,
  options: { onCompromised?: (error: Error) => void; awaitCrashedHeartbeat?: AbortSignal } = {}): Promise<() => Promise<void>> {
  const { onCompromised, awaitCrashedHeartbeat: wait } = options;
  const fence = process.platform === "darwin"
    ? await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | DARWIN_O_EXLOCK)
      .catch((error: NodeJS.ErrnoException) => { throw error.code === "EAGAIN" ? occupied() : error; })
    : undefined;
  let closing: Promise<void> | undefined;
  const closeFence = () => closing ??= fence?.close() ?? Promise.resolve();
  let unlock: (() => Promise<void>) | undefined;
  try {
    if (!fence || !await hasWitness(directory, path, fence, kind)) {
      const take = () => lockfile.lock(path, {
        realpath: false,
        retries: 0,
        stale: HEARTBEAT_STALE_MS,
        update: HEARTBEAT_UPDATE_MS,
        ...(onCompromised ? { onCompromised: (error: Error) => { void closeFence().catch(() => {}); onCompromised(error); } } : {}),
      });
      for (let polls = 0; !unlock; polls++) {
        unlock = await take().catch(async (error: NodeJS.ErrnoException) => {
          if (!fence || !wait || wait.aborted || error.code !== "ELOCKED" || polls * HEARTBEAT_POLL_MS > HEARTBEAT_STALE_MS + HEARTBEAT_UPDATE_MS) throw occupied();
          await delay(HEARTBEAT_POLL_MS, undefined, { signal: wait }).catch(() => {});
          return undefined;
        });
      }
    }
  } catch (error) {
    await closeFence();
    throw error;
  }
  let release: Promise<void> | undefined;
  return (): Promise<void> => {
    release ??= unlock ? unlock().finally(closeFence) : closeFence();
    return release;
  };
}
