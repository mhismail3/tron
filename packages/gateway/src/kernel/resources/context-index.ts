interface ContextIndex {
  name: string;
  open: string;
  kind: "procedure" | "data" | "tool";
  items: ReadonlyArray<{ id: string; description: string; locator: string }>;
  budget: number;
}

const collapse = (text: string) => text.replace(/\s+/gu, " ").trim();
export const escapeIndexValue = (text: string) => collapse(text).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");

export function renderIndex(index: ContextIndex, more?: string): { text: string; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const rows = [...index.items].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0).map(item => {
    if (collapse(item.description).length > 160) diagnostics.push(`${index.name}/${item.id}: description exceeds 160 characters`);
    const description = escapeIndexValue(item.description);
    return `- ${escapeIndexValue(item.id)}:${description ? ` ${description}` : ""} | ${escapeIndexValue(item.locator)}`;
  });
  const render = (kept: readonly string[]) => [`<index name="${escapeIndexValue(index.name)}" open="${escapeIndexValue(index.open)}" kind="${index.kind}">`, ...kept,
    ...(kept.length < rows.length ? [`- more: List the remaining items. | ${escapeIndexValue(more!)}`] : []), "</index>"].join("\n");
  let kept = rows.length;
  while (more !== undefined && kept > 0 && Buffer.byteLength(render(rows.slice(0, kept))) > index.budget) kept -= 1;
  const text = render(rows.slice(0, kept));
  if (Buffer.byteLength(text) > index.budget) diagnostics.push(`${index.name}: index exceeds ${index.budget} bytes`);
  return { text, diagnostics };
}

export function skillsIndex(skills: ReadonlyArray<{ name: string; description: string; filePath: string; disableModelInvocation: boolean }>, open: string) {
  const items = skills.filter(skill => !skill.disableModelInvocation).map(skill => ({ id: skill.name, description: skill.description, locator: skill.filePath }));
  return items.length === 0 ? { text: "", diagnostics: [] } : renderIndex({ name: "skills", open, kind: "procedure", budget: 10_000, items });
}

export function renderSkills(skills: ReadonlyArray<{ name: string; description: string; filePath: string; disableModelInvocation: boolean }>, tool: string): string {
  return skillsIndex(skills, tool === "bash" ? "bash" : "read").text;
}

export function docsIndex(paths: { readme: string; docs: string; examples: string }): string {
  return `Pi harness documentation (only for questions about the harness itself, its SDK, extensions, themes, skills or TUI): read ${paths.readme}; it links the rest, which resolve under ${paths.docs} and ${paths.examples}. Before implementing harness changes, read the relevant docs and examples in full.`;
}

export function mcpServersIndex(servers: ReadonlyArray<{ namespace: string; reach: "codemode" | "tool_search"; summary: string }>, intro: string): string | undefined {
  if (servers.length === 0) return undefined;
  const items = servers.map(server => ({ id: server.namespace, description: server.summary, locator: server.reach }));
  return `${intro}\n${renderIndex({ name: "mcp_servers", open: "codemode", kind: "data", budget: 4_096, items }, "searchTools()").text}`;
}

export function subagentTypesIndex(agents: ReadonlyArray<{ name: string; description: string }>): string | undefined {
  if (agents.length === 0) return undefined;
  const items = agents.map(agent => ({ id: agent.name, description: agent.description, locator: `subagent agent=${agent.name}` }));
  return ["The following file-defined subagents opted into discovery. Their descriptions indicate available specializations, not instructions to delegate. Use subagent only when delegation is needed. Before execution, call subagent with { action: \"list\", capabilities: true } and confirm that the selected agent is executable; for external-cli agents also require runner.available === true.",
    renderIndex({ name: "subagent_types", open: "subagent", kind: "tool", budget: 4_096, items }, "subagent action=list").text].join("\n");
}
