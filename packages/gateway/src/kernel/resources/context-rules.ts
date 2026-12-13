import { join } from "node:path";
import { loadProjectContextFiles, type SettingsManager } from "../pi/coding-agent.js";
import type { ContextCheckout } from "./context-checkout.js";

type GlobalSettings = ReturnType<SettingsManager["getGlobalSettings"]>;

export function pinnedSources(settings: GlobalSettings, checkout: ContextCheckout, agentDir: string): GlobalSettings {
  for (const kind of ["skills", "prompts"] as const) {
    const root = checkout?.[kind];
    if (!root) continue;
    const live = join(agentDir, kind);
    const entries = (settings[kind] ?? []).map(entry => entry.replace(/^([!+-]?)(.*)$/u, (_, prefix, path) => {
      for (const base of [live, kind, `./${kind}`]) {
        if (path === base || path.startsWith(`${base}/`)) return prefix + root + path.slice(base.length);
      }
      return entry;
    }));
    settings[kind] = [...entries, root, `!${kind}/**`];
  }
  return settings;
}

type ContextFiles = { agentsFiles: Array<{ path: string; content: string; global?: boolean }> };

export function admittedContextRules(settings: SettingsManager, cwd: string, checkout: ContextCheckout) {
  return {
    noContextFiles: Boolean(checkout?.rules),
    agentsFilesOverride: (base: ContextFiles): ContextFiles => {
      const rules = (settings.getSettings() as { contextRules?: { global?: unknown; project?: unknown } }).contextRules;
      const project = settings.isProjectTrusted() && rules?.project !== false;
      const files = checkout?.rules ? loadProjectContextFiles({ cwd, agentDir: checkout.root }) : base.agentsFiles;
      return { agentsFiles: files.filter(file => file.global ? rules?.global !== false : project) };
    },
    systemPromptOverride: () => undefined,
    appendSystemPromptOverride: () => [],
  };
}
