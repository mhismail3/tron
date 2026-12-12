import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import { webResearchTool } from "./web-research-contract.js";
import { WebResearch, type WebResearchTransport } from "./web-research.js";

export function createWebResearchModule(transport: () => WebResearchTransport | undefined): ModuleDescriptor {
  return { name: "tron-web-research", purpose: "One bounded keyless public-web capability for Home, workers and children.",
    tools: ["web_search"], commands: [], start: async () => {
      const service = new WebResearch(transport);
      const stop = async () => { await service.stop(); };
      return { stop, hooks: {
        kernelLifecycle: () => ({ initialize: async () => {}, started: () => {}, closing: () => {}, dispose: stop }),
      }, extension: session => pi => {
        pi.registerTool(webResearchTool((request, signal) => service.execute(session.sessionId(), request, signal)));
      } };
    } };
}
