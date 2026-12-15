import type { DisplayProjection } from "../../modules/display/contract.js";
import { decodeToolViewMessage, type JsonValue, type ToolView, type ToolViewBlock, type ToolViewListItem, type ToolViewMessage, type ToolViewRow, type ToolViewSource } from "../../protocol/types.js";
import { boundedUtf8Prefix, TRUNCATION_MARKER } from "../../util/bounded-text.js";

export const TOOL_VIEW_LIMITS = { blocks: 12, rows: 24, items: 50, columns: 6, textBytes: 8_192, formatBytes: 1_024, viewBytes: 32_768 } as const;

type Format = string;
type Path = string;

export type ToolViewTemplateBlock =
  | { kind: "keyValue"; title?: Format; rows: { label: Format; value: Format }[] }
  | { kind: "markdown"; title?: Format; text: Format }
  | { kind: "code"; title?: Format; text: Format }
  | { kind: "diff"; title?: Format; patch: Format }
  | { kind: "terminal"; title?: Format; command?: Format; output: Format; exitCode?: Path }
  | { kind: "list"; title?: Format; items: Path; item: { title: Format; detail?: Format; url?: Format }; empty?: Format }
  | { kind: "table"; title?: Format; rows: Path; columns: { label: Format; value: Format }[] }
  | { kind: "link"; title?: Format; url: Format; detail?: Format }
  | { kind: "json"; title?: Format; value: Path }
  | { kind: "messages"; title?: Format; items: Path; highlight?: Format; empty?: Format; note?: Format };

export interface ToolViewTemplate {
  title?: Format;
  summary?: Format;
  body: ToolViewTemplateBlock[];
}

export interface ToolViewInput {
  toolName: string;
  args: JsonValue;
  output: string;
  details?: JsonValue;
  isError: boolean;
  calls?: JsonValue;
  images: readonly string[];
  displays: readonly DisplayProjection[];
  structuredContent?: JsonValue;
}

export interface ToolViewResolvers {
  declared(toolName: string): ToolViewTemplate | undefined;
  override(toolName: string): ToolViewTemplate | undefined;
}

const ROOTS = ["args", "details", "output", "result", "calls", "item"] as const;
const PATH = /^(args|details|output|result|calls|item)(\.[A-Za-z0-9_$-]+|\[-?\d{1,4}\])*$/u;
const PLACEHOLDER = /\{([^{}]*)\}/gu;
const FILTERS = {
  basename: (text: string) => text.replace(/\/+$/u, "").split("/").pop() ?? text,
  dirname: (text: string) => text.includes("/") ? text.replace(/\/+$/u, "").split("/").slice(0, -1).join("/") || "/" : "",
  join: (text: string) => {
    try {
      const value = JSON.parse(text) as unknown;
      return Array.isArray(value) && value.every(item => item === null || typeof item !== "object") ? value.join(", ") : text;
    } catch { return text; }
  },
  yes: (text: string) => text === "true" ? "Yes" : "",
  short: (text: string) => text.slice(0, 7),
  plus: (text: string) => text === "true" ? "+" : "",
  humanize: (text: string) => {
    const spaced = text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").trim().toLowerCase();
    return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : "";
  },
  duration: (text: string) => {
    if (!text.trim()) return "";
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
      case "code": keys(at, block, ["kind", "title", "text"], ["text"]); for (const name of ["title", "text"]) format(`${at}.${name}`, block[name]); break;
      case "diff": keys(at, block, ["kind", "title", "patch"], ["patch"]); for (const name of ["title", "patch"]) format(`${at}.${name}`, block[name]); break;
      case "terminal":
        keys(at, block, ["kind", "title", "command", "output", "exitCode"], ["output"]);
        for (const name of ["title", "command", "output"]) format(`${at}.${name}`, block[name]);
        if (block.exitCode !== undefined) path(`${at}.exitCode`, block.exitCode, false);
        break;
      case "list":
        keys(at, block, ["kind", "title", "items", "item", "empty"], ["items", "item"]);
        for (const name of ["title", "empty"]) format(`${at}.${name}`, block[name]);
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
      case "messages":
        keys(at, block, ["kind", "title", "items", "highlight", "empty", "note"], ["items"]);
        for (const name of ["title", "highlight", "empty", "note"]) format(`${at}.${name}`, block[name]);
        path(`${at}.items`, block.items, false);
        break;
      default: problems.push(`${at}.kind: unknown block kind ${JSON.stringify(block.kind)}`);
    }
  });
  if (problems.length) throw new ToolViewTemplateError(problems);
  return value as unknown as ToolViewTemplate;
}

type Scope = Partial<Record<(typeof ROOTS)[number], JsonValue>>;

function entries(value: JsonValue | undefined): JsonValue[] {
  if (Array.isArray(value)) return value;
  return record(value) ? Object.entries(value as Record<string, JsonValue>).map(([key, field]) => ({ key, value: field })) : [];
}

function lookup(scope: Scope, path: Path): JsonValue | undefined {
  const [root, ...rest] = path.split(/\.|(?=\[)/u);
  let value: JsonValue | undefined = scope[root as (typeof ROOTS)[number]];
  for (const segment of rest) {
    if (value === undefined || value === null) return undefined;
    const index = /^\[(-?\d+)\]$/u.exec(segment);
    value = index ? (Array.isArray(value) ? value.at(Number(index[1])) : undefined)
      : record(value) && Object.hasOwn(value, segment) ? (value as Record<string, JsonValue>)[segment] : undefined;
  }
  return value;
}

const MESSAGE_BYTES = 160;

class Budget {
  private remaining = TOOL_VIEW_LIMITS.viewBytes - 2_048;

  get spent(): boolean { return this.remaining <= 0; }

  share(count: number, overhead: number): number {
    return Math.max(0, Math.floor(this.remaining / count) - overhead);
  }

  take(text: string, cap: number = TOOL_VIEW_LIMITS.textBytes, overhead = 14): string {
    if (!text || this.spent) return "";
    const limit = Math.min(cap, this.remaining);
    const prefix = boundedUtf8Prefix(text, limit);
    const clipped = prefix === text ? text : `${boundedUtf8Prefix(text, Math.max(0, limit - 3))}${TRUNCATION_MARKER}`;
    this.remaining -= Buffer.byteLength(JSON.stringify(clipped)) + overhead;
    return clipped;
  }

  json(value: JsonValue, title: { title?: string }): ToolViewBlock | undefined {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) + 16 <= this.remaining) {
      this.remaining -= Buffer.byteLength(text) + 16;
      return { kind: "json", ...title, value };
    }
    const clipped = this.take(JSON.stringify(value, null, 2));
    return clipped ? { kind: "code", ...title, text: clipped } : undefined;
  }
}

function scalarText(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
}

function factText(value: JsonValue | undefined): string {
  return typeof value === "boolean" ? (value ? "Yes" : "No") : scalarText(value);
}

function trimmed(text: string): string {
  return text.replace(/\n+$/u, "");
}

function render(format: Format | undefined, scope: Scope, budget: Budget): string {
  if (format === undefined || budget.spent) return "";
  let placeholders = 0;
  let filled = 0;
  const text = format.replace(PLACEHOLDER, (_, placeholder: string) => {
    const [path, ...filters] = placeholder.split("|");
    const value = filters.reduce((value, filter) => FILTERS[filter as keyof typeof FILTERS](value), scalarText(lookup(scope, path!)));
    placeholders += 1;
    if (value) filled += 1;
    return value;
  });
  if (placeholders > 0 && filled === 0) return "";
  return budget.take(filled < placeholders ? text.replace(/^[ \t·]+|[\s·]+$/gu, "") : trimmed(text));
}

function optional<K extends string>(key: K, value: string): { [P in K]?: string } {
  return (value ? { [key]: value } : {}) as { [P in K]?: string };
}

function applyBlock(block: ToolViewTemplateBlock, scope: Scope, budget: Budget): ToolViewBlock | undefined {
  const title = optional("title", render(block.title, scope, budget));
  switch (block.kind) {
    case "keyValue": {
      const rows: ToolViewRow[] = [];
      for (const row of block.rows) {
        const value = render(row.value, scope, budget);
        const label = value ? render(row.label, scope, budget) : "";
        if (label && value) rows.push({ label, value });
      }
      return rows.length ? { kind: "keyValue", ...title, rows } : undefined;
    }
    case "markdown": { const text = render(block.text, scope, budget); return text ? { kind: "markdown", ...title, text } : undefined; }
    case "code": { const text = render(block.text, scope, budget); return text ? { kind: "code", ...title, text } : undefined; }
    case "diff": { const patch = render(block.patch, scope, budget); return patch ? { kind: "diff", ...title, patch } : undefined; }
    case "terminal": {
      const command = render(block.command, scope, budget);
      const output = render(block.output, scope, budget);
      if (!output && !command) return undefined;
      const exit = block.exitCode === undefined ? undefined : lookup(scope, block.exitCode);
      return { kind: "terminal", ...title, ...optional("command", command), output, ...(typeof exit === "number" && Number.isSafeInteger(exit) ? { exitCode: exit } : {}) };
    }
    case "list": {
      const source = lookup(scope, block.items);
      const items: ToolViewListItem[] = [];
      for (const item of entries(source).slice(0, TOOL_VIEW_LIMITS.items)) {
        if (budget.spent) break;
        const inner = { ...scope, item };
        const itemTitle = render(block.item.title, inner, budget);
        if (itemTitle) items.push({ title: itemTitle, ...optional("detail", render(block.item.detail, inner, budget)), ...optional("url", render(block.item.url, inner, budget)) });
      }
      const empty = items.length ? "" : render(block.empty, scope, budget);
      if (empty) items.push({ title: empty });
      return items.length ? { kind: "list", ...title, items } : undefined;
    }
    case "table": {
      const source = lookup(scope, block.rows);
      const columns = block.columns.map(column => render(column.label, scope, budget));
      const cells: string[][] = [];
      for (const item of entries(source).slice(0, TOOL_VIEW_LIMITS.items)) {
        if (budget.spent) break;
        cells.push(block.columns.map(column => render(column.value, { ...scope, item }, budget)));
      }
      return cells.length ? { kind: "table", ...title, columns, cells } : undefined;
    }
    case "link": { const url = render(block.url, scope, budget); return url ? { kind: "link", ...title, url, ...optional("detail", render(block.detail, scope, budget)) } : undefined; }
    case "json": {
      const value = lookup(scope, block.value);
      const empty = value === undefined || value === null || (typeof value === "object" && Object.keys(value).length === 0);
      return empty ? undefined : budget.json(value, title);
    }
    case "messages": {
      const source = lookup(scope, block.items);
      if (!Array.isArray(source)) return undefined;
      let messages: ToolViewMessage[];
      try { messages = source.slice(0, TOOL_VIEW_LIMITS.items).map(item => decodeToolViewMessage(item)); } catch { return undefined; }
      const highlight = optional("highlight", render(block.highlight, scope, budget));
      const note = optional("note", render(block.note, scope, budget));
      const items = messages.map((message, index): ToolViewMessage => {
        const text = budget.take(message.text, Math.min(TOOL_VIEW_LIMITS.textBytes, budget.share(messages.length - index, MESSAGE_BYTES)), MESSAGE_BYTES);
        const omitted = (message.omitted ?? 0) + message.text.length - (text === message.text ? text.length : Math.max(0, text.length - TRUNCATION_MARKER.length));
        return { ...message, text, ...(omitted > 0 ? { omitted } : {}) };
      });
      const empty = items.length ? "" : render(block.empty, scope, budget);
      if (!items.length && !empty) return undefined;
      return { kind: "messages", ...title, ...highlight, ...optional("empty", empty), ...note, items };
    }
  }
}

function humanized(name: string): string {
  const spaced = name.replace(/^mcp__/u, "").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_.:/-]+/gu, " ").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : "Tool";
}

function inferredBlocks(value: JsonValue | undefined, budget: Budget, title?: string): ToolViewBlock[] {
  const heading = title ? { title } : {};
  if (value === undefined || value === null || budget.spent) return [];
  if (typeof value === "string") {
    const text = budget.take(trimmed(value).trim() ? trimmed(value) : "");
    return text ? [{ kind: "markdown", ...heading, text }] : [];
  }
  if (Array.isArray(value)) {
    if (value.every(item => item === null || typeof item !== "object")) {
      const items: ToolViewListItem[] = [];
      for (const item of value.slice(0, TOOL_VIEW_LIMITS.items)) {
        const text = budget.take(factText(item));
        if (text) items.push({ title: text });
      }
      return items.length ? [{ kind: "list", ...heading, items }] : [];
    }
    const objects = value.filter(record) as Record<string, JsonValue>[];
    if (objects.length && objects.length === value.length) {
      const named = ["title", "name", "label"].find(key => objects.every(item => typeof item[key] === "string"));
      if (named) {
        const url = ["url", "uri", "link"].find(key => objects.every(item => typeof item[key] === "string"));
        const detail = ["snippet", "description", "summary", "detail", "text"].find(key => objects.some(item => typeof item[key] === "string"));
        const facts = (item: Record<string, JsonValue>) => Object.entries(item)
          .filter(([key, field]) => key !== named && key !== url && field !== null && typeof field !== "object" && scalarText(field) !== "")
          .map(([, field]) => factText(field)).join(" · ");
        const items: ToolViewListItem[] = [];
        for (const item of objects.slice(0, TOOL_VIEW_LIMITS.items)) {
          if (budget.spent) break;
          items.push({ title: budget.take(scalarText(item[named])), ...optional("detail", budget.take(detail ? scalarText(item[detail]) : facts(item))), ...optional("url", url ? budget.take(scalarText(item[url])) : "") });
        }
        return items.length ? [{ kind: "list", ...heading, items }] : [];
      }
      const keys = [...new Set(objects.flatMap(item => Object.keys(item).filter(key => item[key] === null || typeof item[key] !== "object")))].slice(0, TOOL_VIEW_LIMITS.columns);
      if (keys.length) {
        const columns = keys.map(key => budget.take(humanized(key)));
        const cells: string[][] = [];
        for (const item of objects.slice(0, TOOL_VIEW_LIMITS.items)) {
          if (budget.spent) break;
          cells.push(keys.map(key => budget.take(factText(item[key]))));
        }
        return cells.length ? [{ kind: "table", ...heading, columns, cells }] : [];
      }
    }
    const block = budget.json(value, heading);
    return block ? [block] : [];
  }
  if (typeof value !== "object") return [{ kind: "keyValue", ...heading, rows: [{ label: "Value", value: budget.take(factText(value)) }] }];
  const rows: ToolViewRow[] = [];
  for (const [key, field] of Object.entries(value).slice(0, TOOL_VIEW_LIMITS.rows * 2)) {
    if (field === null || typeof field === "object" || rows.length === TOOL_VIEW_LIMITS.rows) continue;
    const text = budget.take(factText(field));
    if (text) rows.push({ label: humanized(key), value: text });
  }
  const blocks: ToolViewBlock[] = rows.length ? [{ kind: "keyValue", ...heading, rows }] : [];
  for (const [key, field] of Object.entries(value).filter(([, field]) => field !== null && typeof field === "object").slice(0, TOOL_VIEW_LIMITS.blocks - 1)) {
    blocks.push(...inferredBlocks(field, budget, humanized(key)));
  }
  return blocks;
}

function parsedJson(text: string): JsonValue | undefined {
  const candidate = text.trim();
  if (!/^[[{]/u.test(candidate)) return undefined;
  try { return JSON.parse(candidate) as JsonValue; } catch { return undefined; }
}

function mcpBlocks(input: ToolViewInput, budget: Budget): ToolViewBlock[] | undefined {
  if (!input.toolName.startsWith("mcp__") && input.structuredContent === undefined) return undefined;
  const blocks = input.structuredContent === undefined ? [] : inferredBlocks(input.structuredContent, budget);
  if (!blocks.length && input.output.trim()) {
    const json = parsedJson(input.output);
    blocks.push(...(json === undefined ? inferredBlocks(input.output, budget) : inferredBlocks(json, budget)));
  }
  return blocks;
}

function fitted(view: ToolView): ToolView {
  const body = view.body.slice(0, TOOL_VIEW_LIMITS.blocks);
  while (body.length > 0 && Buffer.byteLength(JSON.stringify({ ...view, body })) > TOOL_VIEW_LIMITS.viewBytes) body.pop();
  return { ...view, body };
}

function candidates(names: readonly string[], resolvers: ToolViewResolvers): [ToolViewSource, ToolViewTemplate][] {
  return names.flatMap(name => ([["template", resolvers.declared(name)], ["override", resolvers.override(name)]] as const)
    .flatMap(([source, template]) => template ? [[source, template] as [ToolViewSource, ToolViewTemplate]] : []));
}

export function resolveInboundView(inbound: JsonValue, message: string, resolvers: ToolViewResolvers): ToolView | undefined {
  if (!record(inbound) || typeof inbound.kind !== "string") return undefined;
  const name = `inbound.${inbound.kind}`;
  const scope: Scope = { args: inbound, details: null, output: message, result: null };
  for (const [source, template] of candidates([name], resolvers)) {
    const budget = new Budget();
    const title = render(template.title, scope, budget);
    const summary = optional("summary", render(template.summary, scope, budget));
    const body = template.body.map(block => applyBlock(block, scope, budget)).filter((block): block is ToolViewBlock => block !== undefined);
    if (title) return fitted({ schema: "tron.toolview.v1", source, title, ...summary, body });
  }
  return undefined;
}

export function resolveToolView(input: ToolViewInput, resolvers: ToolViewResolvers): ToolView {
  const scope: Scope = { args: input.args, details: input.details ?? null, output: input.output, result: parsedJson(input.output) ?? null, calls: input.calls ?? null };
  const images: ToolViewBlock[] = [
    ...input.displays.map(display => ({ kind: "display" as const, display })),
    ...input.images.map(blobId => ({ kind: "image" as const, blobId, altText: `${humanized(input.toolName)} image` })),
  ].slice(0, TOOL_VIEW_LIMITS.blocks);
  const view = (source: ToolViewSource, header: { title?: string; summary?: string }, body: ToolViewBlock[]): ToolView => fitted({
    schema: "tron.toolview.v1", source, ...header,
    body: [...body.slice(0, TOOL_VIEW_LIMITS.blocks - images.length), ...images],
  });
  const text = (value: string, budget: Budget) => budget.take(trimmed(value).trim() ? trimmed(value) : "");
  if (input.isError) {
    const budget = new Budget();
    const error = text(input.output, budget);
    return view("inferred", {}, [...(error ? [{ kind: "code" as const, title: "Error", text: error }] : []), ...inferredBlocks(input.args, budget, "Input")]);
  }
  const action = record(input.args) && typeof input.args.action === "string" ? input.args.action : undefined;
  for (const [source, template] of candidates([...(action ? [`${input.toolName}.${action}`] : []), input.toolName], resolvers)) {
    const budget = new Budget();
    const header = { ...optional("title", render(template.title, scope, budget)), ...optional("summary", render(template.summary, scope, budget)) };
    const body = template.body.map(block => applyBlock(block, scope, budget)).filter((block): block is ToolViewBlock => block !== undefined);
    if (body.length) return view(source, header, body);
  }
  const budget = new Budget();
  const mcp = mcpBlocks(input, budget);
  if (mcp?.length) return view("mcp", {}, mcp);
  const blocks = inferredBlocks(input.args, budget, "Input");
  const result = inferredBlocks(input.details, budget, "Result");
  const json = parsedJson(input.output);
  const output = json === undefined
    ? (() => { const value = text(input.output, budget); return value ? [{ kind: "code" as const, title: "Output", text: value }] : []; })()
    : result.length ? [] : inferredBlocks(json, budget, "Result");
  return view("inferred", {}, [...blocks, ...result, ...output]);
}
