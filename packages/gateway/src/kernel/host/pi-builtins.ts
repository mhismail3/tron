import { join } from "node:path";
import { browserExtension } from "./managed-browser.js";
import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  serversSectionIntro,
  type ExtensionFactory,
  type McpElicitation,
} from "../pi/coding-agent.js";
import { mcpServersIndex } from "../resources/context-index.js";
import { managedBrowserEnabled } from "../pi/packages.js";

export function managedBrowserExtensions(agentDir: string, settings: Parameters<typeof managedBrowserEnabled>[0]): Array<{ name: string; factory: ExtensionFactory; builtin: true; replaceable: false }> {
  if (!managedBrowserEnabled(settings)) return [];
  return [{ name: "agent-browser", builtin: true, replaceable: false, factory: browserExtension(agentDir) }];
}

export function toolSearchExtension(): { name: string; factory: ExtensionFactory; builtin: true; replaceable: true } {
  const register = createToolSearchExtension();
  return { name: "tool-search", builtin: true, replaceable: true, factory: (pi) => {
    register(pi);
    pi.on("session_start", () => {
      const tools = pi.getActiveTools();
      if (!tools.includes("tool_search")) pi.setActiveTools([...tools, "tool_search"]);
    });
  } };
}

export function piBuiltinExtensions(
  agentDir: string,
  openMcpUrl?: (url: string) => void,
  elicitation?: McpElicitation,
): Array<{ name: string; factory: ExtensionFactory; builtin: true; replaceable: true }> {
  return [
    { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
    toolSearchExtension(),
    {
      name: "mcp",
      factory: createMcpExtension({
        logPath: join(agentDir, "mcp.log"),
        openUrl: openMcpUrl ?? (() => { throw new Error("MCP sign-in requires an active Tron authorization operation"); }),
        renderServers: servers => mcpServersIndex(servers, serversSectionIntro(new Set(servers.map(server => server.reach)))),
        ...(elicitation ? { elicitation } : {}),
      }),
      builtin: true,
      replaceable: true,
    },
  ];
}
