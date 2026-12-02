import { createSettingsSchema } from "../kernel/settings/settings-schema.js";
import { HOME_DEFAULT_TOOL_NAMES } from "../modules/home/home-runtime-policy.js";
import { COMPACTION_POLICY_INSTRUCTION_LIMIT } from "../kernel/run/compaction-policy.js";
import { validateMacTerminalKey } from "../security/mac-terminal.js";
import { BILLED_USAGE_PROVIDERS } from "../providers/provider-usage.js";

export function createGatewaySettingsSchema() {
  return createSettingsSchema(HOME_DEFAULT_TOOL_NAMES, COMPACTION_POLICY_INSTRUCTION_LIMIT, validateMacTerminalKey, BILLED_USAGE_PROVIDERS);
}
