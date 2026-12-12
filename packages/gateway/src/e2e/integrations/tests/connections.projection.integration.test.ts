import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ConnectionOwner } from "../../../integrations/connection-owner.js";
import { createTronCoreExtension } from "../../../workspace/tron-core-extension.js";

it("projects retained connection state read-only and redacts credential references through the agent tool", async () => {
  const root = await mkdtemp(join(tmpdir(), "tron-connections-projection-"));
  try {
    const home = join(root, "tron");
    await mkdir(home, { mode: 0o700 });
    const empty = new ConnectionOwner(home);
    expect(await empty.snapshot()).toEqual({ definitions: [], instances: [], setupOperations: [], capabilities: [], stateRevision: 0 });
    await expect(stat(join(home, "state", "integrations"))).rejects.toMatchObject({ code: "ENOENT" });

    const credentialRef = "connector:raindrop:preserved-only-reference";
    const at = "2026-01-01T00:00:00.000Z";
    const policy = { enabled: true, allowWrites: false, paidAccessApproved: false, paidBudgetCents: 0, recurringApproved: false };
    const state = {
      schemaVersion: 1, stateRevision: 2,
      instances: { "retired-source": { id: "retired-source", definitionId: "knowledge.raindrop", implementation: "knowledge-connector", providerAccountId: "fixture-account", credentialRef, policy, health: "setup-required", createdAt: at, updatedAt: at, setupRevision: 1, credentialAvailability: "unknown", providerIdentity: "unknown" } },
      setupOperations: { "retired-operation": { operationId: "retired-operation", instanceId: "retired-source", definitionId: "knowledge.raindrop", method: "token", status: "completed", createdAt: at, updatedAt: at } },
      receipts: { "retired-complete": { operation: "setup.complete", requestHash: "fixture", createdAt: at, result: { id: "retired-source" } } },
    };
    const directory = join(home, "state", "integrations");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const path = join(directory, "connections.json");
    await writeFile(path, JSON.stringify(state), { mode: 0o600 });
    const before = await readFile(path, "utf8");

    let tool: { execute: () => Promise<{ content: Array<{ text: string }>; details: unknown }> } | undefined;
    await createTronCoreExtension({ describe: async () => ({ root, available: true }) } as never, async () => "", new ConnectionOwner(home))({
      registerTool: (definition: typeof tool) => { tool = definition; },
      on: () => {},
    } as never);
    const result = await tool!.execute();
    const { credentialRef: _credentialRef, ...projected } = state.instances["retired-source"];
    expect(result.details).toEqual({
      definitions: [], capabilities: [], stateRevision: 2,
      instances: [{ ...projected, credentialConfigured: true }],
      setupOperations: [state.setupOperations["retired-operation"]],
    });
    expect(result.content[0]!.text).toBe(JSON.stringify(result.details));
    expect(result.content[0]!.text).not.toContain(credentialRef);
    expect(await readFile(path, "utf8")).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

