import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import { createTronAskUserExtension } from "./tron-ask-user-extension.js";

export const askUserModule: ModuleDescriptor = {
  name: "tron-ask-user",
  purpose: "Lets the agent ask you one bounded decision question.",
  tools: ["ask_user"],
  commands: [],
  start: () => ({ extension: session => createTronAskUserExtension(() => session.profile().chapter ? session.presence("ask_user") : "present") }),
};
