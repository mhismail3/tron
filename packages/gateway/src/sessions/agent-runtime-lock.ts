import { constants } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { GatewayError } from "../errors.js";

const LOCK_NAME = ".tron-gateway-runtime.lock";
const DARWIN_O_EXLOCK = 0x20;
const WITNESS = Buffer.from("tron-agent-runtime-lock-v1\n");

function occupied(): GatewayError {
  return new GatewayError(
    "conflict",
    "Another Tron Gateway already owns a canonical session directory; use a separate agent directory for another runtime.",
    false,
  );
}

async function hasWitness(directory: string, path: string, fence: FileHandle): Promise<boolean> {
  const witness = `${path}.lock`;
  const info = await lstat(witness, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info || info.isDirectory()) return false;
  const invalid = () => new GatewayError("conflict", "Invalid runtime ownership witness; preserve the agent directory for offline inspection.", false);
  if (!info.isFile() || (info.mode & 0o7777n) !== 0o600n || Number(info.uid) !== process.getuid?.()
      || info.nlink !== 1n || info.size !== BigInt(WITNESS.length)) throw invalid();
  const root = await lstat(directory, { bigint: true });
  const held = await fence.stat({ bigint: true });
  if (root.dev !== held.dev || root.ino !== held.ino) throw invalid();
  const file = await open(witness, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat({ bigint: true });
    const same = (entry: typeof info) => entry.dev === info.dev && entry.ino === info.ino && entry.ctimeNs === info.ctimeNs;
    if (!same(current)) throw invalid();
    const bytes = Buffer.alloc(WITNESS.length);
    await file.read(bytes, 0, bytes.length, 0);
    if (!bytes.equals(WITNESS) || !same(await lstat(witness, { bigint: true }))) throw invalid();
    return true;
  } finally {
    await file.close();
  }
}

export async function acquireAgentRuntimeLock(agentDir: string): Promise<() => Promise<void>> {
  const directory = resolve(agentDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, LOCK_NAME);
  const fence = process.platform === "darwin"
    ? await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | DARWIN_O_EXLOCK)
      .catch((error: NodeJS.ErrnoException) => { throw error.code === "EAGAIN" ? occupied() : error; })
    : undefined;
  let unlock: (() => Promise<void>) | undefined;
  try {
    if (!fence || !await hasWitness(directory, path, fence)) {
      unlock = await lockfile.lock(path, {
        realpath: false,
        retries: 0,
        stale: 60_000,
        update: 10_000,
      }).catch(() => { throw occupied(); });
    }
  } catch (error) {
    await fence?.close();
    throw error;
  }
  let release: Promise<void> | undefined;
  return (): Promise<void> => {
    release ??= unlock ? unlock().finally(() => fence?.close()) : fence!.close();
    return release;
  };
}
