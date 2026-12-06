import { readFileSync, statSync } from "node:fs";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { validateToolViewTemplate, type ToolViewResolvers, type ToolViewTemplate } from "./tool-view.js";

const OVERRIDE_BYTES = 64 * 1024;
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;

const file = (verb: string): ToolViewTemplate => ({
  title: "{args.path|basename}{args.file_path|basename}",
  summary: `${verb} · {args.path|dirname}{args.file_path|dirname}`,
  body: [],
});

const BUILT_IN: Readonly<Record<string, ToolViewTemplate>> = {
  read: { ...file("Read"), body: [
    { kind: "keyValue", rows: [{ label: "From line", value: "{args.offset}" }, { label: "Lines", value: "{args.limit}" }] },
    { kind: "code", title: "Contents", text: "{output}" },
  ] },
  write: { ...file("Written"), body: [{ kind: "code", title: "Contents", text: "{args.content}" }] },
  edit: { ...file("Edited"), body: [{ kind: "diff", path: "{args.path}", patch: "{details.patch}" }] },
  bash: { summary: "{args.timeout}s timeout", body: [{ kind: "terminal", command: "{args.command}", output: "{output}" }] },
  grep: { title: "{args.pattern}", summary: "Search in {args.path}", body: [
    { kind: "keyValue", rows: [{ label: "Files", value: "{args.glob}" }, { label: "Ignore case", value: "{args.ignoreCase}" }] },
    { kind: "code", title: "Matches", text: "{output}" },
  ] },
  find: { title: "{args.pattern}", summary: "Find in {args.path}", body: [{ kind: "code", title: "Files", text: "{output}" }] },
  ls: { title: "{args.path|basename}", summary: "{args.path|dirname}", body: [{ kind: "code", title: "Entries", text: "{output}" }] },
  web_search: { title: "{args.query}{args.url}", summary: "Web {args.op}", body: [
    { kind: "list", title: "Sources", items: "result.sources", item: { title: "{item.title}", detail: "{item.snippet}", url: "{item.url}" } },
    { kind: "markdown", title: "Page", text: "{result.sources[0].content}" },
    { kind: "link", title: "Address", url: "{args.url}" },
  ] },
  "inbound.decision-answered": { title: "{args.question}", summary: "{args.title} · answered by {args.by|humanize}", body: [
    { kind: "markdown", title: "Answer", text: "**{args.choice.label}**\n\n{args.text}" },
  ] },
  "inbound.task-result": { title: "{args.title}", summary: "Worker finished · {args.durationMs|duration}", body: [
    { kind: "markdown", title: "Report", text: "{args.excerpt}" },
    { kind: "keyValue", rows: [
      { label: "Outcome", value: "{args.outcome|humanize}" }, { label: "Settled because", value: "{args.reason|humanize}" },
      { label: "Subagents started", value: "{args.subagentsStarted}" },
    ] },
  ] },
};

for (const template of Object.values(BUILT_IN)) validateToolViewTemplate(template);

class ToolViewOverrides {
  private readonly cache = new Map<string, { stamp: string; template: ToolViewTemplate | undefined }>();

  constructor(private readonly directory: string) {}

  template(name: string): ToolViewTemplate | undefined {
    if (!NAME.test(name)) return undefined;
    const path = `${this.directory}/${name}.json`;
    let stamp: string;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > OVERRIDE_BYTES) return undefined;
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.cache.delete(name);
      return undefined;
    }
    const cached = this.cache.get(name);
    if (cached?.stamp === stamp) return cached.template;
    let template: ToolViewTemplate | undefined;
    try { template = validateToolViewTemplate(JSON.parse(readFileSync(path, "utf8"))); } catch { template = undefined; }
    this.cache.set(name, { stamp, template });
    return template;
  }
}

let overrides: ToolViewOverrides | undefined;

export function configureToolViewOverrides(tronHome: string): void {
  overrides = new ToolViewOverrides(tronHomePath(tronHome, "state/tool-views"));
}

export function toolViewResolvers(directory?: string): ToolViewResolvers {
  const source = directory === undefined ? overrides : new ToolViewOverrides(directory);
  return {
    declared: name => Object.hasOwn(BUILT_IN, name) ? BUILT_IN[name] : undefined,
    override: name => source?.template(name),
  };
}
