import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import { createTronSettingsExtension } from "./tron-settings-extension.js";
import { createAgentGuard } from "./agent-guard.js";
import { settingsGuidePath } from "../kernel/settings/settings-guide.js";

export const settingsModule: ModuleDescriptor = {
  name: "tron-settings",
  purpose: "Lets the agent read and change settings through the one logged change path, marks a run that read web content, and refuses accidental lifecycle, kill, stash, workspace-deletion, settings-file and browser-via-computer calls.",
  tools: ["settings"],
  commands: [],
  start: host => ({ extension: (session) => pi => {
    createAgentGuard(host.tronHome)(pi);
    createTronSettingsExtension(() => session.settings(), session.requestChange, settingsGuidePath(host.tronHome))(pi);
  } }),
};
