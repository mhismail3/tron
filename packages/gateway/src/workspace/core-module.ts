import { attributeExtensions } from "../extensions/owner-attribution.js";
import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import { createTronCoreExtension, tronContext } from "./tron-core-extension.js";
import { tronCore } from "../kernel/host/tron-context.js";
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
      return { hooks: {
        operatingContext: tronContext,
        commonCore: tronCore,
        extensionAdmission: (base, browserLiveView) => attributeExtensions(base, browserLiveView, { requireTronAskUser: true }),
      }, extension: () => {
        const owners = services();
        return createTronCoreExtension(workspace, owners.connections);
      } };
    },
  };
}
