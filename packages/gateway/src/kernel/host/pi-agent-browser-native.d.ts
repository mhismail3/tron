declare module "pi-agent-browser-native/dist/extensions/agent-browser/index.js" {
  import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
  export default function agentBrowserExtension(pi: ExtensionAPI, options?: { readonly env?: NodeJS.ProcessEnv }): void;
}
