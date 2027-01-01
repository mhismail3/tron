import { open, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionFactory, SessionEntry, SessionManager } from "../../kernel/pi/coding-agent.js";
import { syncDurably } from "../../foundation/durable-json.js";

type Refusal = "not-current" | "file-sync-failed" | "directory-sync-failed" | "changed";
type Chapter = Pick<SessionManager, "getBranch" | "getSessionFile">;

const admittedNested = new WeakMap<object, Set<string>>();

const calls = (entry: SessionEntry | undefined): string[] => {
  if (entry?.type !== "message" || entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) return [];
  return entry.message.content.flatMap(part => part.type === "toolCall" && typeof part.id === "string" ? [part.id] : []);
};

const currentAssistant = (manager: Chapter): SessionEntry | undefined =>
  manager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant");

async function sync(path: string): Promise<{ dev: number; ino: number }> {
  const handle = await open(path, "r");
  try {
    const { dev, ino } = await handle.stat();
    await syncDurably(handle);
    return { dev, ino };
  } finally { await handle.close(); }
}

export async function toolCallRefusal(manager: Chapter, toolCallId: string, parentToolCallId?: string): Promise<Refusal | undefined> {
  const owner = currentAssistant(manager);
  const path = manager.getSessionFile();
  if (!owner || !path) return "not-current";
  const held = calls(owner);
  if (parentToolCallId === undefined ? !held.includes(toolCallId) : !held.includes(parentToolCallId) && !admittedNested.get(owner)?.has(parentToolCallId)) return "not-current";
  const file = await sync(path).catch(() => undefined);
  if (!file) return "file-sync-failed";
  if (process.platform !== "win32" && !await sync(dirname(path)).then(() => true, () => false)) return "directory-sync-failed";
  const now = await stat(path).catch(() => undefined);
  if (currentAssistant(manager) !== owner || manager.getSessionFile() !== path || now?.dev !== file.dev || now.ino !== file.ino) return "changed";
  if (parentToolCallId !== undefined) admittedNested.set(owner, (admittedNested.get(owner) ?? new Set<string>()).add(toolCallId));
  return undefined;
}

export function homeEffectDurability(refused: (reason: string) => void): ExtensionFactory {
  return pi => {
    pi.on("tool_call", async (event, context) => {
      const refusal = await toolCallRefusal(context.sessionManager, event.toolCallId, event.parentToolCallId);
      if (!refusal) return undefined;
      refused(`${refusal}: session ${context.sessionManager.getSessionId()}, call ${event.toolCallId}, file ${context.sessionManager.getSessionFile() ?? "none"}`);
      return { block: true, reason: `Home could not confirm that tool call ${event.toolCallId} is saved (${refusal}), so it did not run.` };
    });
  };
}
