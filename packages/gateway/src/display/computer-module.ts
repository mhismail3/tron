import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import type { ConsoleGate } from "../machine/console-probe.js";
import { ChromeBridge } from "../machine/chrome-bridge.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { createTronComputerExtension } from "./tron-computer-extension.js";

export function createComputerModule(gate: ConsoleGate): ModuleDescriptor {
  const module: ModuleDescriptor = {
    name: "tron-computer",
    purpose: "Lets the agent inspect and operate the Mac desktop and the user's own Chrome.",
    tools: ["computer", "chrome"],
    commands: [],
    start: async (host) => {
      let chrome: ChromeBridge | undefined;
      if (process.platform === "darwin") {
        try { chrome = await ChromeBridge.start(tronHomePath(host.tronHome, "state/chrome-bridge"), process.execPath, (level, message) => host.log.log(level, message)); }
        catch (error) { host.log.log("warning", "Chrome bridge unavailable; the chrome tool is disabled", { error: error instanceof Error ? error.message : String(error) }); }
      }
      module.tools = chrome ? ["computer", "chrome"] : ["computer"];
      return {
        extension: (session) => {
          if (process.platform !== "darwin") return undefined;
          return createTronComputerExtension({ sessionId: () => session.sessionId(), gate, chrome, requestChange: session.requestChange });
        },
        stop: async () => { await chrome?.close(); },
      };
    },
  };
  return module;
}
