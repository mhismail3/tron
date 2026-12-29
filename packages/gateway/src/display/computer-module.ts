import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import type { ConsoleGate } from "../machine/console-probe.js";
import { ComputerSettlement } from "../machine/computer-settlement.js";
import { ChromeBridge } from "../machine/chrome-bridge.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { type BeginComputerWork, ComputerExecution } from "./computer-execution.js";
import { ComputerHandoff } from "./computer-handoff.js";
import { HANDOFF_CAPABILITY, handoffRpc } from "./computer-handoff-rpc.js";
import { createTronComputerExtension, type Invite } from "./tron-computer-extension.js";

type Views = { shield(): () => void; onViewerRevoked(listener: (viewerId: string) => void): () => void };

export function createComputerModule(gate: ConsoleGate, begin: BeginComputerWork, views: () => Views | undefined, publish: (handoff: ComputerHandoff) => void, invite: Invite): ModuleDescriptor {
  const module: ModuleDescriptor = {
    name: "tron-computer",
    purpose: "Lets the agent inspect and operate the Mac desktop and the user's own Chrome.",
    tools: ["computer", "chrome"],
    commands: [],
    start: async (host) => {
      const settlement = new ComputerSettlement(tronHomePath(host.tronHome, "state/computer-execution"));
      const execution = new ComputerExecution(begin);
      let forget: (() => void) | undefined;
      const handoff: ComputerHandoff = new ComputerHandoff(execution, undefined, () => {
        forget ??= views()?.onViewerRevoked(deviceId => handoff.revoke(deviceId));
        const unshield = views()?.shield() ?? (() => {}), release = gate.holdPrivate();
        return () => { release(); unshield(); };
      });
      publish(handoff);
      let chrome: ChromeBridge | undefined;
      if (process.platform === "darwin") {
        try { chrome = await ChromeBridge.start(tronHomePath(host.tronHome, "state/chrome-bridge"), settlement, process.execPath, (level, message) => host.log.log(level, message)); }
        catch (error) { host.log.log("warning", "Chrome bridge unavailable; the chrome tool is disabled", { error: error instanceof Error ? error.message : String(error) }); }
      }
      module.tools = chrome ? ["computer", "chrome"] : ["computer"];
      return {
        ...(process.platform === "darwin" ? { rpc: handoffRpc(handoff, host.log), capabilities: [HANDOFF_CAPABILITY] } : {}),
        extension: (session) => {
          if (process.platform !== "darwin") return undefined;
          return createTronComputerExtension({ session, gate, execution, settlement, chrome, handoff, invite });
        },
        stop: async () => { forget?.(); try { await chrome?.close(); } finally { settlement.close(); } },
      };
    },
  };
  return module;
}
