import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { GatewayError } from "../../errors.js";
import type { ModuleDescriptor } from "../../kernel/host/module-host.js";
import { readTailscaleStatus, runBoundedCommand } from "../../platform/tailscale-status.js";
import { rejectUnknownFields } from "../../util/validation.js";
import { workspaceModule } from "../../workspace/workspace-module.js";

const SLUG = "[A-Za-z0-9][A-Za-z0-9._-]{0,120}";
const TOOL_NAME = new RegExp(`^${SLUG}$`, "u");
const REPORT_NAME = new RegExp(`^\\d{4}-\\d{2}-\\d{2}_${SLUG}$`, "u");
const SHARE_HOST_PORT = 8443;
const STABLE_WORKSPACE = join(homedir(), ".tron", "workspace");
const MAXIMUM_LISTED = 500;
const TITLE_BYTES = 16_384;
const BATCH = 32;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

interface Page { path: string; name: string; title: string; updated: number; day: string }

function order(a: Page, b: Page): number {
  return b.day.localeCompare(a.day) || b.updated - a.updated || a.name.localeCompare(b.name);
}

async function tailnetName(): Promise<string | undefined> {
  const read = await readTailscaleStatus(runBoundedCommand, 5_000);
  return read.ok ? read.status.selfDNSName?.replace(/\.$/u, "") : undefined;
}

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (entity, body: string) => {
    if (body[0] !== "#") return ENTITIES[body.toLowerCase()] ?? entity;
    const code = Number.parseInt(body.slice(body[1] === "x" || body[1] === "X" ? 2 : 1), body[1] === "x" || body[1] === "X" ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

async function prefix(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!handle) return "";
  try {
    const buffer = Buffer.alloc(TITLE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TITLE_BYTES, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally { await handle.close(); }
}

async function batched<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += BATCH) results.push(...await Promise.all(items.slice(start, start + BATCH).map(read)));
  return results;
}

async function pages(workspace: string, folder: "artifacts" | "reports"): Promise<Page[]> {
  const root = join(workspace, folder);
  const pattern = folder === "reports" ? REPORT_NAME : TOOL_NAME;
  const info = await lstat(root).catch(() => undefined);
  if (!info?.isDirectory()) return [];
  const names = (await readdir(root)).filter(name => name !== "shared" && pattern.test(name));
  const found = (await batched(names, async (name): Promise<Page | undefined> => {
    const [directory, index] = await Promise.all([lstat(join(root, name)), lstat(join(root, name, "index.html"))].map(entry => entry.catch(() => undefined)));
    if (!directory?.isDirectory() || !index?.isFile()) return undefined;
    const day = folder === "reports" ? name.slice(0, 10) : "";
    return { path: `${folder}/${name}`, name, title: name, updated: Math.max(directory.mtimeMs, index.mtimeMs), day };
  })).filter((page): page is Page => !!page).sort(order);
  return batched(folder === "reports" ? found.slice(0, MAXIMUM_LISTED) : found, async page => {
    const html = await prefix(join(root, page.name, "index.html"));
    const title = /<title[^>]*>([^<]*)<\/title>/iu.exec(html)?.[1];
    const day = /^\s*<!-- report-day: ((?!0000)\d{4}-\d{2}-\d{2}) -->/u.exec(html)?.[1];
    if (!page.day && day && new Date(day).toJSON()?.slice(0, 10) === day) page.day = day;
    if (title) page.title = decode(title).replace(/\s+/gu, " ").trim().slice(0, 200) || page.name;
    return page;
  });
}

async function publicLinks(sourceRoot: string | undefined): Promise<Record<string, string>> {
  if (!sourceRoot) return {};
  const read = await runBoundedCommand(join(sourceRoot, "scripts", "tron-ios-device"), ["report-share", "list", "--json"], 5_000);
  try {
    const links: unknown = read.code === 0 ? JSON.parse(read.output) : {};
    return Object.fromEntries(Object.entries(links ?? {}).filter((link): link is [string, string] =>
      typeof link[1] === "string" && link[1].startsWith("https://")));
  } catch { return {}; }
}

export function createArtifactsModule(sourceRoot: () => Promise<string | undefined>,
  host: () => Promise<string | undefined> = tailnetName): ModuleDescriptor {
  return {
    name: "tron-artifacts",
    purpose: "Lists the internal workspace's tools by last update and dated reports newest first, with their tailnet URLs.",
    tools: [],
    commands: [],
    dependsOn: [workspaceModule],
    start: (gateway) => {
      const workspace = gateway.contract(workspaceModule);
      return { rpc: { "artifacts.list": { kind: "read", handle: async (params) => {
        rejectUnknownFields(params, [], "artifacts.list");
        const described = await workspace.describe();
        if (!described.available) throw new GatewayError("conflict", "Tron internal workspace is unavailable");
        const [artifacts, dated] = await Promise.all([pages(described.root, "artifacts"), pages(described.root, "reports")]);
        const tools = artifacts.filter(page => !page.day).slice(0, MAXIMUM_LISTED);
        const reports = dated.concat(artifacts.filter(page => page.day)).sort(order).slice(0, MAXIMUM_LISTED);
        const listed = tools.length || reports.length;
        const [name, links]: [string | undefined, Record<string, string>] = listed
          ? await Promise.all([host(), resolve(described.root) === STABLE_WORKSPACE ? sourceRoot().then(publicLinks) : {}]) : [undefined, {}];
        if (listed && !name) throw new GatewayError("conflict", "Artifacts are served on the tailnet; Tailscale is not connected on this Mac");
        const entry = (page: Page) => ({
          name: page.name, title: page.title, updatedAt: new Date(page.updated).toISOString(),
          url: `https://${name}:${SHARE_HOST_PORT}/${page.path}/`,
          ...links[page.path] ? { shareUrl: links[page.path] } : {},
        });
        return {
          tools: tools.map(entry),
          reports: reports.map(page => ({ ...entry(page), day: page.day })),
        };
      } } } };
    },
  };
}
