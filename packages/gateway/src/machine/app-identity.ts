import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Identify = (pid: number, signal: AbortSignal) => Promise<{ identifier: string; schemes: string[]; team?: string }>;

export const BROWSERS = /^(com\.google\.chrome|org\.chromium|com\.apple\.safari|com\.apple\.safaritechnologypreview|org\.mozilla|com\.microsoft\.edge|com\.brave|company\.thebrowser|com\.operasoftware|com\.vivaldi|com\.kagi|com\.duckduckgo|org\.torproject|app\.zen-browser|com\.openai\.atlas)/iu;

export const identifyProcess: Identify = async (pid, signal) => {
  const options = { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } };
  const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", String(pid)], options);
  await run("/usr/bin/codesign", ["--verify", "-R=anchor apple generic", String(pid)], options);
  const field = (name: string) => new RegExp(`^${name}=(.+)$`, "mu").exec(stderr)?.[1];
  const executable = field("Executable"), identifier = field("Identifier");
  const bundle = executable && /^(.+?\.app)\/Contents\/MacOS\/[^/]+$/u.exec(executable)?.[1];
  if (!bundle || !identifier) throw new Error("That window's app has no verifiable bundle identity; nothing was offered");
  const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", `${bundle}/Contents/Info.plist`], options);
  const info = JSON.parse(stdout) as { CFBundleIdentifier?: unknown; CFBundleURLTypes?: Array<{ CFBundleURLSchemes?: unknown }> };
  const schemes = (Array.isArray(info.CFBundleURLTypes) ? info.CFBundleURLTypes : []).flatMap(type => Array.isArray(type.CFBundleURLSchemes) ? type.CFBundleURLSchemes : [])
    .filter((scheme): scheme is string => typeof scheme === "string").map(scheme => scheme.toLowerCase());
  if (info.CFBundleIdentifier !== identifier) throw new Error("That window's app has no verifiable bundle identity; nothing was offered");
  const team = field("TeamIdentifier");
  return { identifier, schemes, ...(team && team !== "not set" ? { team } : {}) };
};
