import type { TronModuleSummary } from "../protocol/types.js";
import type { ModuleHost } from "../kernel/host/module-host.js";

export const ORDINARY_MODULE_NAMES: readonly string[] = [
  "tron-invocation-settlement",
  "tron-interrupted-calls",
  "tron-context-window",
  "tron-compaction-policy",
  "tron-core",
  "tron-web-research",
  "tron-settings",
  "tron-session-import",
  "tron-projects",
  "tron-ask-user",
  "tron-display",
  "tron-native-capture",
  "tron-computer",
  "tron-schedule",
  "tron-notify",
  "tron-iphone",
  "tron-decisions",
  "tron-child",
];

export function tronModuleSummaries(modules?: ModuleHost): TronModuleSummary[] {
  return modules?.summaries(modules.runtimeOrder) ?? [];
}
