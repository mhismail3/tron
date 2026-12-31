import { constants } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { GatewayError } from "../errors.js";

const LOCK_NAME = ".tron-gateway-runtime.lock";
const DARWIN_O_EXLOCK = 0x20;

export async function acquireAgentRuntimeLock(agentDir: string): Promise<() => Promise<void>> {
  const directory = resolve(agentDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, LOCK_NAME);
  let fence: FileHandle | undefined;
  let unlock: () => Promise<void>;
  try {
    if (process.platform === "darwin") {
      fence = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | DARWIN_O_EXLOCK);
    }
    unlock = await lockfile.lock(path, {
      realpath: false,
      retries: 0,
      stale: 60_000,
      update: 10_000,
    });
  } catch (error) {
    if (process.platform === "darwin" && !fence && (error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
    await fence?.close();
    throw new GatewayError(
      "conflict",
      "Another Tron Gateway already owns a canonical session directory; use a separate agent directory for another runtime.",
      false,
    );
  }
  let release: Promise<void> | undefined;
  return (): Promise<void> => {
    release ??= unlock().finally(() => fence?.close());
    return release;
  };
}
