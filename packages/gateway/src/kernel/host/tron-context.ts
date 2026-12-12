import type { ContextFiles } from "../resources/context-files.js";
import type { TronWorkspaceDescriptor } from "../resources/resource-root.js";

const workspacePath = (root: string): string => `Every tmp/, artifacts/, reports/, files/ and state/ path below is inside the internal workspace ${JSON.stringify(root)}, never the current directory.`;

export async function tronCore(workspace: TronWorkspaceDescriptor, context: Pick<ContextFiles, "read">): Promise<string> {
  const guidance = workspace.available ? `${workspacePath(workspace.root)} ${await context.read("workspace.md")}` : await context.read("workspace-unavailable.md");
  return `${await context.read("core.md")}\n\n${guidance}`;
}
