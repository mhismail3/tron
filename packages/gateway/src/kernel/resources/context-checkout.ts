import { execFile } from "node:child_process";
import { mkdir, readlink, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { GatewayError } from "../../errors.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { runGit } from "../../util/git-inspection.js";

const run = promisify(execFile);

async function remove(path: string): Promise<void> {
  await run("/bin/chmod", ["-R", "u+w", path]);
  await rm(path, { recursive: true, force: true });
}

export class ContextCheckouts {
  private readonly lock = new AsyncMutex();
  private readonly users = new Map<string, number>();
  private initialized = false;

  constructor(private readonly tronHome: string, private readonly agentDir: string) {}

  acquire(sha: string) {
    return this.checkout(sha).catch((error: unknown) => {
      if (error instanceof GatewayError) throw error;
      const failure = new GatewayError("conflict", "Tron couldn’t load the instructions saved for this chat.");
      failure.cause = error;
      throw failure;
    });
  }

  private async checkout(sha: string) {
    const context = tronHomePath(this.tronHome, "context");
    const cache = tronHomePath(this.tronHome, "cache/context-pins");
    const root = join(cache, sha);
    const linked = async (name: string) => {
      const path = join(this.agentDir, name);
      const target = await readlink(path).catch(error => {
        if (error.code !== "ENOENT" && error.code !== "EINVAL") throw error;
      });
      return target && resolve(this.agentDir, target) === join(context, name) ? join(root, name) : undefined;
    };
    const [rules, skills, prompts] = await Promise.all(["AGENTS.md", "skills", "prompts"].map(linked));
    if (!rules && !skills && !prompts) return undefined;
    await this.lock.run(async () => {
      if (!this.initialized) {
        await mkdir(cache, { recursive: true, mode: 0o700 });
        await remove(cache);
        this.initialized = true;
      }
      const count = this.users.get(sha) ?? 0;
      if (!count) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        const archive = join(cache, `${sha}.tar`);
        try {
          const tree = await runGit(context, ["ls-tree", "-rz", sha, "--", "AGENTS.md", "skills", "prompts"]);
          const files = tree.stdout.toString().split("\0").filter(Boolean);
          if (files.some(file => !file.startsWith("100"))) throw new Error("Pinned guidance must contain only regular files");
          const paths = new Set(files.map(file => file.slice(file.indexOf("\t") + 1).split("/")[0]!));
          if (paths.size) {
            await runGit(context, ["archive", "--format=tar", "-o", archive, sha, "--", ...paths]);
            await run("/usr/bin/tar", ["-xf", archive, "-C", root]);
          }
          await run("/bin/chmod", ["-R", "a-w", root]);
        } catch (error) {
          await remove(root);
          throw error;
        } finally {
          await rm(archive, { force: true });
        }
      }
      this.users.set(sha, count + 1);
    });
    let released = false;
    return { root, rules, skills, prompts, release: () => this.lock.run(async () => {
      if (released) return;
      released = true;
      const count = this.users.get(sha)!;
      if (count > 1) this.users.set(sha, count - 1);
      else {
        this.users.delete(sha);
        await remove(root);
      }
    }) };
  }
}

export type ContextCheckout = Awaited<ReturnType<ContextCheckouts["acquire"]>>;
