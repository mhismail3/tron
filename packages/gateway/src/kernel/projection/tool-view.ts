import type { JsonValue, ToolView, ToolViewBlock, ToolViewRow, ToolViewSource } from "../../protocol/types.js";
import { boundedUtf8Prefix, TRUNCATION_MARKER } from "../../util/bounded-text.js";

export const TOOL_VIEW_LIMITS = { blocks: 12, rows: 24, items: 50, columns: 6, textBytes: 8_192, formatBytes: 1_024, viewBytes: 32_768 } as const;

type Format = string;
type Path = string;

export type ToolViewTemplateBlock =
  | { kind: "keyValue"; title?: Format; rows: { label: Format; value: Format }[] }
  | { kind: "markdown"; title?: Format; text: Format }
  | { kind: "code"; title?: Format; language?: Format; text: Format }
  | { kind: "diff"; title?: Format; path?: Format; patch: Format }
  | { kind: "terminal"; title?: Format; command?: Format; output: Format; exitCode?: Path }
  | { kind: "list"; title?: Format; items: Path; item: { title: Format; detail?: Format; url?: Format } }
  | { kind: "table"; title?: Format; rows: Path; columns: { label: Format; value: Format }[] }
  | { kind: "link"; title?: Format; url: Format; detail?: Format }
  | { kind: "json"; title?: Format; value: Path };

export interface ToolViewTemplate {
  title?: Format;
  summary?: Format;
  body: ToolViewTemplateBlock[];
}

export interface ToolViewInput {
  toolName: string;
  label?: string;
  args: JsonValue;
  output: string;
  details?: JsonValue;
  isError: boolean;
  images: readonly { blobId: string; mimeType: string }[];
  structuredContent?: JsonValue;
}

export interface ToolViewResolvers {
  declared(toolName: string): ToolViewTemplate | undefined;
  override(toolName: string): ToolViewTemplate | undefined;
}

const ROOTS = ["args", "details", "output", "result", "item"] as const;
const PATH = /^(args|details|output|result|item)(\.[A-Za-z0-9_$-]+|\[\d{1,4}\])*$/u;
const PLACEHOLDER = /\{([^{}]*)\}/gu;
const FILTERS = {
  basename: (text: string) => text.replace(/\/+$/u, "").split("/").pop() ?? text,
  dirname: (text: string) => text.includes("/") ? text.replace(/\/+$/u, "").split("/").slice(0, -1).join("/") || "/" : "",
  humanize: (text: string) => {
    const spaced = text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").trim().toLowerCase();
    return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : "";
  },
  duration: (text: string) => {
    const ms = Number(text);
    if (!Number.isFinite(ms) || ms < 0) return "";
    const seconds = Math.round(ms / 1000);
    const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : ms < 1000 ? `${ms}ms` : `${s}s`;
  },
} as const;

export class ToolViewTemplateError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid tool view template: ${problems.join("; ")}`);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateToolViewTemplate(value: unknown): ToolViewTemplate {
  const problems: string[] = [];
  const keys = (at: string, object: Record<string, unknown>, allowed: readonly string[], required: readonly string[]) => {
    for (const key of Object.keys(object)) if (!allowed.includes(key)) problems.push(`${at}.${key}: unknown field`);
    for (const key of required) if (!Object.hasOwn(object, key)) problems.push(`${at}.${key}: required`);
  };
  const path = (at: string, candidate: unknown, item: boolean) => {
    if (typeof candidate !== "string" || !PATH.test(candidate)) { problems.push(`${at}: not a field path`); return; }
    if (!item && candidate.startsWith("item")) problems.push(`${at}: item is only valid inside list items and table columns`);
  };
  const format = (at: string, candidate: unknown, item = false) => {
    if (candidate === undefined) return;
    if (typeof candidate !== "string") { problems.push(`${at}: not a string`); return; }
    if (Buffer.byteLength(candidate) > TOOL_VIEW_LIMITS.formatBytes) problems.push(`${at}: longer than ${TOOL_VIEW_LIMITS.formatBytes} bytes`);
    for (const match of candidate.matchAll(PLACEHOLDER)) {
      const [field, ...filters] = match[1]!.split("|");
      path(`${at}{${match[1]}}`, field, item);
      for (const filter of filters) if (!Object.hasOwn(FILTERS, filter)) problems.push(`${at}{${match[1]}}: unknown filter ${JSON.stringify(filter)}`);
    }
  };
  const fields = (at: string, candidate: unknown, names: Record<string, boolean>, item: boolean) => {
    if (!record(candidate)) { problems.push(`${at}: not an object`); return; }
    keys(at, candidate, Object.keys(names), Object.entries(names).filter(([, required]) => required).map(([name]) => name));
    for (const name of Object.keys(names)) format(`${at}.${name}`, candidate[name], item);
  };
  if (!record(value)) throw new ToolViewTemplateError(["template: not an object"]);
  keys("template", value, ["title", "summary", "body"], ["body"]);
  format("template.title", value.title);
  format("template.summary", value.summary);
  const body = Array.isArray(value.body) ? value.body : [];
  if (!Array.isArray(value.body)) problems.push("template.body: not an array");
  if (body.length === 0 || body.length > TOOL_VIEW_LIMITS.blocks) problems.push(`template.body: needs 1 to ${TOOL_VIEW_LIMITS.blocks} blocks`);
  body.forEach((block, index) => {
    const at = `template.body[${index}]`;
    if (!record(block)) { problems.push(`${at}: not an object`); return; }
    switch (block.kind) {
      case "keyValue":
        keys(at, block, ["kind", "title", "rows"], ["rows"]);
        format(`${at}.title`, block.title);
        if (!Array.isArray(block.rows) || block.rows.length === 0 || block.rows.length > TOOL_VIEW_LIMITS.rows) problems.push(`${at}.rows: needs 1 to ${TOOL_VIEW_LIMITS.rows} rows`);
        else block.rows.forEach((row, rowIndex) => fields(`${at}.rows[${rowIndex}]`, row, { label: true, value: true }, false));
        break;
      case "markdown": keys(at, block, ["kind", "title", "text"], ["text"]); format(`${at}.title`, block.title); format(`${at}.text`, block.text); break;
      case "code": keys(at, block, ["kind", "title", "language", "text"], ["text"]); for (const name of ["title", "language", "text"]) format(`${at}.${name}`, block[name]); break;
      case "diff": keys(at, block, ["kind", "title", "path", "patch"], ["patch"]); for (const name of ["title", "path", "patch"]) format(`${at}.${name}`, block[name]); break;
      case "terminal":
        keys(at, block, ["kind", "title", "command", "output", "exitCode"], ["output"]);
        for (const name of ["title", "command", "output"]) format(`${at}.${name}`, block[name]);
        if (block.exitCode !== undefined) path(`${at}.exitCode`, block.exitCode, false);
        break;
      case "list":
        keys(at, block, ["kind", "title", "items", "item"], ["items", "item"]);
        format(`${at}.title`, block.title);
        path(`${at}.items`, block.items, false);
        fields(`${at}.item`, block.item, { title: true, detail: false, url: false }, true);
        break;
      case "table":
        keys(at, block, ["kind", "title", "rows", "columns"], ["rows", "columns"]);
        format(`${at}.title`, block.title);
        path(`${at}.rows`, block.rows, false);
        if (!Array.isArray(block.columns) || block.columns.length === 0 || block.columns.length > TOOL_VIEW_LIMITS.columns) problems.push(`${at}.columns: needs 1 to ${TOOL_VIEW_LIMITS.columns} columns`);
        else block.columns.forEach((column, columnIndex) => fields(`${at}.columns[${columnIndex}]`, column, { label: true, value: true }, true));
        break;
      case "link": keys(at, block, ["kind", "title", "url", "detail"], ["url"]); for (const name of ["title", "url", "detail"]) format(`${at}.${name}`, block[name]); break;
      case "json": keys(at, block, ["kind", "title", "value"], ["value"]); format(`${at}.title`, block.title); path(`${at}.value`, block.value, false); break;
      default: problems.push(`${at}.kind: unknown block kind ${JSON.stringify(block.kind)}`);
    }
  });
  if (problems.length) throw new ToolViewTemplateError(problems);
  return value as unknown as ToolViewTemplate;
}

type Scope = Partial<Record<(typeof ROOTS)[number], JsonValue>>;

function lookup(scope: Scope, path: Path): JsonValue | undefined {
  const [root, ...rest] = path.split(/\.|(?=\[)/u);
  let value: JsonValue | undefined = scope[root as (typeof ROOTS)[number]];
  for (const segment of rest) {
    if (value === undefined || value === null) return undefined;
    const index = /^\[(\d+)\]$/u.exec(segment);
    value = index ? (Array.isArray(value) ? value[Number(index[1])] : undefined)
      : record(value) && Object.hasOwn(value, segment) ? (value as Record<string, JsonValue>)[segment] : undefined;
  }
  return value;
}

function bounded(text: string): string {
  const prefix = boundedUtf8Prefix(text, TOOL_VIEW_LIMITS.textBytes);
  return prefix === text ? text : `${prefix}${TRUNCATION_MARKER}`;
}

function scalarText(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
}

function render(format: Format | undefined, scope: Scope): string {
  if (format === undefined) return "";
  let placeholders = 0;
  let filled = 0;
  const text = format.replace(PLACEHOLDER, (_, placeholder: string) => {
    const [path, ...filters] = placeholder.split("|");
    const value = filters.reduce((value, filter) => FILTERS[filter as keyof typeof FILTERS](value), scalarText(lookup(scope, path!)));
    placeholders += 1;
    if (value) filled += 1;
    return value;
  });
  return placeholders > 0 && filled === 0 ? "" : bounded(text.replace(/\n+$/u, ""));
}

function optional<K extends string>(key: K, value: string): { [P in K]?: string } {
  return (value ? { [key]: value } : {}) as { [P in K]?: string };
}

function applyBlock(block: ToolViewTemplateBlock, scope: Scope): ToolViewBlock | undefined {
  const title = optional("title", render(block.title, scope));
  switch (block.kind) {
    case "keyValue": {
      const rows = block.rows.map(row => ({ label: render(row.label, scope), value: render(row.value, scope) })).filter(row => row.label && row.value);
      return rows.length ? { kind: "keyValue", ...title, rows } : undefined;
    }
    case "markdown": { const text = render(block.text, scope); return text ? { kind: "markdown", ...title, text } : undefined; }
    case "code": { const text = render(block.text, scope); return text ? { kind: "code", ...title, ...optional("language", render(block.language, scope)), text } : undefined; }
    case "diff": { const patch = render(block.patch, scope); return patch ? { kind: "diff", ...title, ...optional("path", render(block.path, scope)), patch } : undefined; }
    case "terminal": {
      const output = render(block.output, scope);
      const command = render(block.command, scope);
      if (!output && !command) return undefined;
      const exit = block.exitCode === undefined ? undefined : lookup(scope, block.exitCode);
      return { kind: "terminal", ...title, ...optional("command", command), output, ...(typeof exit === "number" && Number.isSafeInteger(exit) ? { exitCode: exit } : {}) };
    }
    case "list": {
      const source = lookup(scope, block.items);
      const items = (Array.isArray(source) ? source : []).slice(0, TOOL_VIEW_LIMITS.items).map(item => {
        const inner = { ...scope, item };
        return { title: render(block.item.title, inner), ...optional("detail", render(block.item.detail, inner)), ...optional("url", render(block.item.url, inner)) };
      }).filter(item => item.title);
      return items.length ? { kind: "list", ...title, items } : undefined;
    }
    case "table": {
      const source = lookup(scope, block.rows);
      const cells = (Array.isArray(source) ? source : []).slice(0, TOOL_VIEW_LIMITS.items)
        .map(item => block.columns.map(column => render(column.value, { ...scope, item })));
      return cells.length ? { kind: "table", ...title, columns: block.columns.map(column => render(column.label, scope)), cells } : undefined;
    }
    case "link": { const url = render(block.url, scope); return url ? { kind: "link", ...title, url, ...optional("detail", render(block.detail, scope)) } : undefined; }
    case "json": { const value = lookup(scope, block.value); return value === undefined || value === null ? undefined : { kind: "json", ...title, value }; }
  }
}

function humanized(name: string): string {
  const spaced = name.replace(/^mcp__/u, "").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_.:/-]+/gu, " ").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : "Tool";
}

function scalarRows(value: JsonValue | undefined): ToolViewRow[] {
  if (!record(value)) return [];
  return Object.entries(value as Record<string, JsonValue>)
    .filter(([, field]) => field !== null && typeof field !== "object" && scalarText(field) !== "")
    .slice(0, TOOL_VIEW_LIMITS.rows)
    .map(([key, field]) => ({ label: humanized(key), value: bounded(scalarText(field)) }));
}

function inferredBlocks(value: JsonValue | undefined, title?: string): ToolViewBlock[] {
  const heading = title ? { title } : {};
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.trim() ? [{ kind: "markdown", ...heading, text: bounded(value.replace(/\n+$/u, "")) }] : [];
  if (Array.isArray(value)) {
    const objects = value.filter(record) as Record<string, JsonValue>[];
    if (objects.length && objects.length === value.length) {
      const named = ["title", "name", "label"].find(key => objects.every(item => typeof item[key] === "string"));
      if (named) {
        const url = ["url", "uri", "link"].find(key => objects.every(item => typeof item[key] === "string"));
        const detail = ["snippet", "description", "summary", "detail", "text"].find(key => objects.some(item => typeof item[key] === "string"));
        const facts = (item: Record<string, JsonValue>) => Object.entries(item)
          .filter(([key, field]) => key !== named && key !== url && field !== null && typeof field !== "object" && scalarText(field) !== "")
          .map(([, field]) => scalarText(field)).join(" · ");
        return [{ kind: "list", ...heading, items: objects.slice(0, TOOL_VIEW_LIMITS.items).map(item => ({
          title: bounded(scalarText(item[named])),
          ...optional("detail", bounded(detail ? scalarText(item[detail]) : facts(item))),
          ...optional("url", url ? scalarText(item[url]) : ""),
        })) }];
      }
      const columns = [...new Set(objects.flatMap(item => Object.keys(item).filter(key => item[key] === null || typeof item[key] !== "object")))].slice(0, TOOL_VIEW_LIMITS.columns);
      if (columns.length) return [{ kind: "table", ...heading, columns: columns.map(humanized), cells: objects.slice(0, TOOL_VIEW_LIMITS.items).map(item => columns.map(key => bounded(scalarText(item[key])))) }];
    }
    return [{ kind: "json", ...heading, value }];
  }
  if (typeof value !== "object") return [{ kind: "keyValue", ...heading, rows: [{ label: "Value", value: scalarText(value) }] }];
  const rows = scalarRows(value);
  const nested = Object.entries(value).filter(([, field]) => field !== null && typeof field === "object");
  const blocks: ToolViewBlock[] = rows.length ? [{ kind: "keyValue", ...heading, rows }] : [];
  for (const [key, field] of nested.slice(0, TOOL_VIEW_LIMITS.blocks - 1)) blocks.push(...inferredBlocks(field, humanized(key)));
  return blocks;
}

function parsedJson(text: string): JsonValue | undefined {
  const trimmed = text.trim();
  if (!/^[[{]/u.test(trimmed)) return undefined;
  try { return JSON.parse(trimmed) as JsonValue; } catch { return undefined; }
}

function mcpBlocks(input: ToolViewInput): ToolViewBlock[] | undefined {
  if (!input.toolName.startsWith("mcp__") && input.structuredContent === undefined) return undefined;
  const blocks: ToolViewBlock[] = input.structuredContent === undefined ? [] : inferredBlocks(input.structuredContent);
  if (!blocks.length && input.output.trim()) {
    const json = parsedJson(input.output);
    blocks.push(...(json === undefined ? [{ kind: "markdown" as const, text: bounded(input.output.replace(/\n+$/u, "")) }] : inferredBlocks(json)));
  }
  blocks.push(...input.images.map(image => ({ kind: "image" as const, blobId: image.blobId, mimeType: image.mimeType, altText: `${humanized(input.toolName)} image` })));
  return blocks;
}

function fitted(view: ToolView): ToolView {
  const body = view.body.slice(0, TOOL_VIEW_LIMITS.blocks);
  while (body.length > 1 && Buffer.byteLength(JSON.stringify({ ...view, body })) > TOOL_VIEW_LIMITS.viewBytes) body.pop();
  return { ...view, body };
}

export function resolveInboundView(inbound: JsonValue, resolvers: ToolViewResolvers): ToolView | undefined {
  if (!record(inbound) || typeof inbound.kind !== "string") return undefined;
  const name = `inbound.${inbound.kind}`;
  const scope: Scope = { args: inbound, details: null, output: "", result: null };
  for (const [source, template] of [["template", resolvers.declared(name)], ["override", resolvers.override(name)]] as const) {
    if (!template) continue;
    const body = template.body.map(block => applyBlock(block, scope)).filter((block): block is ToolViewBlock => block !== undefined);
    const title = render(template.title, scope);
    if (body.length && title) return fitted({ schema: "tron.toolview.v1", source, title, ...optional("summary", render(template.summary, scope)), body });
  }
  return undefined;
}

export function resolveToolView(input: ToolViewInput, resolvers: ToolViewResolvers): ToolView {
  const scope: Scope = { args: input.args, details: input.details ?? null, output: input.output, result: parsedJson(input.output) ?? null };
  const view = (source: ToolViewSource, body: ToolViewBlock[], template?: ToolViewTemplate): ToolView => fitted({
    schema: "tron.toolview.v1", source,
    ...optional("title", render(template?.title, scope)),
    ...optional("summary", render(template?.summary, scope)),
    body,
  });
  if (input.isError) {
    const failure: ToolViewBlock[] = input.output.trim() ? [{ kind: "code", title: "Error", text: bounded(input.output.replace(/\n+$/u, "")) }] : [];
    return view("inferred", [...inferredBlocks(input.args, "Input"), ...failure]);
  }
  for (const [source, template] of [["template", input.toolName && resolvers.declared(input.toolName)], ["override", resolvers.override(input.toolName)]] as const) {
    if (!template) continue;
    const body = template.body.map(block => applyBlock(block, scope)).filter((block): block is ToolViewBlock => block !== undefined);
    if (body.length) return view(source, body, template);
  }
  const mcp = mcpBlocks(input);
  if (mcp?.length) return view("mcp", mcp);
  const result = inferredBlocks(input.details, "Result");
  const json = parsedJson(input.output);
  const output = json === undefined
    ? input.output.trim() ? [{ kind: "code" as const, title: "Output", text: bounded(input.output.replace(/\n+$/u, "")) }] : []
    : result.length ? [] : inferredBlocks(json, "Result");
  return view("inferred", [...inferredBlocks(input.args, "Input"), ...result, ...output]);
}
