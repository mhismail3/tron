import type { RuntimeSlot } from "../../kernel/run/runtime-slot.js";

export const HOME_TOOL_NAMES: readonly string[] = [
  "ask_user", "display", "notify", "delegate", "task", "schedule", "profile", "decision",
  "web_search", "history", "session_import", "settings", "projects", "tool_search",
  "read", "write", "edit", "bash", "grep", "find", "ls", "computer", "chrome", "agent_browser",
];

export const HOME_DEFAULT_TOOL_NAMES: readonly string[] = HOME_TOOL_NAMES.filter(name => !["projects", "chrome", "session_import"].includes(name));

export function homeToolCatalog(
  runtimes: ReadonlyArray<readonly [string, Pick<RuntimeSlot, "isDisposed" | "settingsToolCatalog">]>,
  isLineageMember: (sessionId: string) => boolean,
): Array<{ name: string; description?: string; resource: Record<string, unknown> }> {
  const chapter = runtimes.find(([id, slot]) => !slot.isDisposed && isLineageMember(id))?.[1];
  const described = new Map((chapter?.settingsToolCatalog() ?? []).map(tool => [tool.name, tool.description]));
  return HOME_TOOL_NAMES.map(name => {
    const description = described.get(name);
    return { name, ...(description ? { description } : {}), resource: {} };
  });
}
