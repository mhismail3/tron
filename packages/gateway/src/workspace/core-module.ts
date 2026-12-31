import { attributeExtensions } from "../extensions/owner-attribution.js";
import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import { createTronCoreExtension, tronContext } from "./tron-core-extension.js";
import { tronCore } from "../kernel/host/tron-context.js";
import { ContextFiles } from "../kernel/resources/context-files.js";
import { pinnedApprovals } from "../kernel/resources/approvals-pin.js";
import type { TronWorkspaceDescriptor } from "../kernel/resources/resource-root.js";
import { workspaceModule } from "./workspace-module.js";
import type { ConnectionAccess } from "../modules/integrations/contract.js";

interface CoreModuleServices { connections: Pick<ConnectionAccess, "snapshot"> | undefined }

export function createCoreModule(services: () => CoreModuleServices): ModuleDescriptor {
  return {
    name: "tron-core",
    purpose: "Adds Tron's operating context and the connections tool.",
    tools: ["connections"], commands: [], dependsOn: [workspaceModule],
    start: host => {
      const workspace = host.contract(workspaceModule);
      const context = new ContextFiles(host.tronHome, (file, reason) => host.log.log("warning", "Tron context file is unreadable", {
        event: "context.unreadable", source: "workspace", code: file, reason,
      }));
      const approvals = async () => (await pinnedApprovals(host.tronHome, reason => host.log.log("warning", "Tron context file is unreadable", {
        event: "context.unreadable", source: "workspace", code: "state/context-approvals.json", reason,
      })))?.text;
      const core = (descriptor: TronWorkspaceDescriptor, sha?: string) => tronCore(descriptor, context, approvals, sha);
      return { hooks: {
        operatingContext: tronContext,
        commonCore: core,
        extensionAdmission: (base, browserLiveView, guidance, dispatch) => attributeExtensions(base, browserLiveView, { requireTronAskUser: true, guidance, dispatch }),
      }, extension: () => {
        const owners = services();
        return createTronCoreExtension(workspace, core, owners.connections);
      } };
    },
  };
}
