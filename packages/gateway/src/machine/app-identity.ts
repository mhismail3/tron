import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Identify = (pid: number, signal: AbortSignal) => Promise<{ identifier: string; schemes: string[] }>;
export type VerifyChrome = (pid: number, signal: AbortSignal) => Promise<void>;

const CHROME = `anchor apple generic and (${["", ".beta", ".dev", ".canary"].map(channel => `identifier "com.google.Chrome${channel}"`).join(" or ")}) and certificate leaf[subject.OU] = "EQHXZ8M8AV"`;

export const verifyChrome: VerifyChrome = async (pid, signal) => {
  await run("/usr/bin/codesign", ["--verify", `-R=${CHROME}`, String(pid)], { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
};

export const identifyProcess: Identify = async (pid, signal) => {
  const options = { signal, timeout: 10_000, env: { PATH: "/usr/bin:/bin" } };
  const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", String(pid)], options);
  const field = (name: string) => new RegExp(`^${name}=(.+)$`, "mu").exec(stderr)?.[1];
  const executable = field("Executable"), identifier = field("Identifier");
  const bundle = executable && /^(.+?\.app)\/Contents\/MacOS\/[^/]+$/u.exec(executable)?.[1];
  if (!bundle || !identifier || !/^[A-Za-z0-9._-]+$/u.test(identifier)) throw new Error("That window's app has no verifiable bundle identity; nothing was offered");
  await run("/usr/bin/codesign", ["--verify", `-R=anchor apple generic and identifier "${identifier}"`, String(pid)], options);
  const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", `${bundle}/Contents/Info.plist`], options);
  const info = JSON.parse(stdout) as { CFBundleIdentifier?: unknown; CFBundleURLTypes?: Array<{ CFBundleURLSchemes?: unknown }> };
  const schemes = (Array.isArray(info.CFBundleURLTypes) ? info.CFBundleURLTypes : []).flatMap(type => Array.isArray(type.CFBundleURLSchemes) ? type.CFBundleURLSchemes : [])
    .filter((scheme): scheme is string => typeof scheme === "string").map(scheme => scheme.toLowerCase());
  if (info.CFBundleIdentifier !== identifier) throw new Error("That window's app has no verifiable bundle identity; nothing was offered");
  return { identifier, schemes };
};
