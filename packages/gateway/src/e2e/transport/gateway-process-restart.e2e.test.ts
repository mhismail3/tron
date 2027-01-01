import { lstat, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { acquireAgentRuntimeLock } from "../../sessions/agent-runtime-lock.js";
import { startGatewayProcess, type GatewayProcess } from "../../../test-support/gateway-process.js";

const gateways: GatewayProcess[] = [];
afterAll(async () => {
  const failures = (await Promise.allSettled(gateways.map((gateway) => gateway.dispose())))
    .flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "Gateway process disposal failed");
});

it.runIf(process.platform === "darwin")("a paused Gateway excludes aliases after its heartbeat expires", async () => {
  const gateway = await startGatewayProcess();
  gateways.push(gateway);
  const alias = join(gateway.root, "alias");
  await symlink(gateway.agentDir, alias);
  process.kill(gateway.pid(), "SIGSTOP");
  try {
    await utimes(join(alias, ".tron-gateway-runtime.lock.lock"), 0, 0);
    await expect(acquireAgentRuntimeLock(alias)).rejects.toMatchObject({ code: "conflict" });
  } finally {
    process.kill(gateway.pid(), "SIGKILL");
  }
});

it.runIf(process.platform === "darwin")("an exact witness keeps a paused owner exclusive and admits its crash successor", async () => {
  const gateway = await startGatewayProcess();
  gateways.push(gateway);
  const witness = join(gateway.agentDir, ".tron-gateway-runtime.lock.lock");
  const marker = "tron-agent-runtime-lock-v1\n";
  const workspaceWitness = join(gateway.tronHome, "state", "workspace-state.lock");
  await gateway.restart({ whileStopped: async () => {
    await writeFile(witness, marker, { flag: "wx", mode: 0o600 });
    await writeFile(workspaceWitness, "tron-workspace-lock-v1\n", { flag: "wx", mode: 0o600 });
  } });
  const inode = (await lstat(witness)).ino;
  const alias = join(gateway.root, "marked-alias");
  await symlink(gateway.agentDir, alias);
  process.kill(gateway.pid(), "SIGSTOP");
  try {
    await expect(acquireAgentRuntimeLock(alias)).rejects.toThrow("Another Tron Gateway already owns");
  } finally {
    process.kill(gateway.pid(), "SIGKILL");
  }
  await gateway.restart();
  expect(await readFile(witness, "utf8")).toBe(marker);
  expect((await lstat(witness)).ino).toBe(inode);

  const pending = "tron-agent-runtime-lock-??\n";
  await expect(gateway.restart({ whileStopped: () => writeFile(witness, pending) }))
    .rejects.toThrow("Invalid runtime ownership witness");
  expect(await readFile(witness, "utf8")).toBe(pending);
});
