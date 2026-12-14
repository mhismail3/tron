import { Type } from "../kernel/pi/ai.js";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { contextPin } from "../kernel/resources/context-files.js";
import type { ResourceRoot, TronWorkspaceDescriptor } from "../kernel/resources/resource-root.js";
import type { ConnectionAccess } from "../modules/integrations/contract.js";

const CONNECTIONS_TOOL_PARAMETERS = Type.Object({ action: Type.Literal("list") }, { additionalProperties: false });

export function tronContext(workspace: TronWorkspaceDescriptor, cwd: string, tools: readonly string[]): string {
  const lines = [
    `Current execution working directory: ${JSON.stringify(cwd)}. Project paths and instructions belong to this directory; do not change it to use the internal workspace.`,
    `Tron internal workspace: ${JSON.stringify(workspace.root)} (${workspace.available ? "available" : "unavailable"}). This separate, per-installation root is for deliberately retained cross-session information, not a copy of projects or sessions.`,
  ];
  if (tools.includes("display")) lines.push("Use display for useful visual/document results. source.kind=internal_file resolves relative to the internal workspace's files/ directory; source.kind=path remains relative to this session directory.");
  if (tools.includes("computer") || tools.includes("agent_browser")) lines.push(`Do on-screen work yourself, including OAuth consent${tools.includes("computer") ? ", permission dialogs and Keychain storage without echoing secrets" : ""}; verify each effect by re-observing, and never hand the user on-screen steps. Before consenting, confirm the signed-in account, app and scopes match the authorized task. File each gap no tool can do on the gap-tracking issue, if one is set.`);
  if (tools.includes("computer")) lines.push("Do web pages, including signed-in sites, with agent_browser; computer is for native apps and system dialogs.");
  return lines.join("\n");
}

export function createTronCoreExtension(workspace: Pick<ResourceRoot, "describe">, core: (workspace: TronWorkspaceDescriptor, sha?: string) => Promise<string>, connections?: Pick<ConnectionAccess, "snapshot">): ExtensionFactory {
  return async (pi) => {
    if (connections) {
      pi.registerTool({
        name: "connections",
        annotations: { openWorldHint: false },
        label: "Connections",
        description: "Inspect Tron-managed provider connection definitions, account instances, capability availability, and setup status. MCP servers are configured separately through Pi's agent-directory mcp.json. This read-only projection contains no credential values or references; setup and policy changes remain exact owner-typed Gateway commands.",
        promptSnippet: "Inspect connection status before using a provider capability. A configured account is not automatically admitted into this session.",
        parameters: CONNECTIONS_TOOL_PARAMETERS,
        executionMode: "sequential",
        execute: async () => {
          const snapshot = await connections.snapshot();
          return { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot };
        },
      });
    }
    pi.on("before_agent_start", async (event, ctx) => {
      const descriptor = await workspace.describe();
      event.systemPromptOptions.preamble = await core(descriptor, contextPin(ctx.sessionManager.getEntries()));
      event.systemPromptOptions.sections.tron = tronContext(descriptor, ctx.cwd, pi.getActiveTools());
    });
  };
}
