import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, accessSync, constants, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import nativeBrowser from "pi-agent-browser-native/dist/extensions/agent-browser/index.js";
import type { ExtensionFactory } from "../pi/coding-agent.js";

const OWNED_BROWSER_REFUSAL = "owned_browser_required: Tron's browser uses only its own profile under the agent directory. "
  + "Other profiles and browsers (--profile, --executable-path, --engine, --extension), running browsers (--auto-connect, --cdp, "
  + "connect), saved-state imports, providers, plugins, MCP, streaming, engine maintenance, other agents' sessions and "
  + "debug-port relaunch guidance are unavailable.";

const IDLE_TIMEOUT_MS = 3_600_000;
const KEPT_ENVIRONMENT = new Set(["AGENT_BROWSER_EXECUTABLE_PATH", "AGENT_BROWSER_ARGS", "AGENT_BROWSER_SOCKET_DIR"]);
const REFUSED_FLAGS = new Set(["profile", "cdp", "cdp-headers", "auto-connect", "provider", "config", "executable-path", "extension"]);
const ALLOWED_COMMANDS = new Set(("open goto navigate back forward bringtofront reload read click dblclick fill type hover focus check "
  + "uncheck select drag upload download press key keydown keyup keyboard scroll scrollintoview scrollinto wait screenshot pdf snapshot "
  + "eval close quit exit auth confirm deny get is find mouse set network storage cookies tab window frame dialog trace profiler record "
  + "console errors highlight clipboard state tap swipe device diff batch react vitals web-vitals a11y pushstate removeinitscript "
  + "session skills webmcp flow").split(" "));
const DENIED_COMMANDS = new Set("inspect connect stream mcp doctor install upgrade profiles profile dashboard plugin plugins chat".split(" "));
const ALLOWED_SUBCOMMANDS = new Map([["state", new Set(["save", "list", "show", "clean", "clear", "rename"])],
  ["flow", new Set(["steps", "save", "list"])]]);

function flagName(token: string): string | undefined {
  if (/^-p(?!-)/u.test(token)) return "provider";
  return token.startsWith("--") ? token.slice(2).split("=")[0] : undefined;
}

function commandCandidates(args: readonly string[]): number[] {
  const found: number[] = [];
  for (const [index, token] of args.entries()) {
    if (token.startsWith("-")) continue;
    found.push(index);
    if (index === 0 || !args[index - 1]!.startsWith("-")) break;
  }
  return found;
}

function batchItems(rest: readonly string[], stdin: string | undefined): string[][] | undefined {
  const split = (item: string): string[] => item.replace(/["'\\]/gu, "").split(/\s+/u).filter(Boolean);
  const items = rest.map(split);
  if (stdin === undefined) return items;
  let parsed: unknown;
  try { parsed = JSON.parse(stdin); } catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;
  for (const item of parsed) {
    if (typeof item === "string") items.push(split(item));
    else if (Array.isArray(item) && item.every(token => typeof token === "string")) items.push(item as string[]);
    else return undefined;
  }
  return items;
}

function refusesBrowserCall(args: readonly string[], stdin: string | undefined, nested = false): boolean {
  const candidates = commandCandidates(args);
  for (const [index, token] of args.entries()) {
    const name = flagName(token);
    if (!name) continue;
    const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : args[index + 1];
    if (REFUSED_FLAGS.has(name)) return true;
    if (name === "engine" && value !== "chrome") return true;
    if (name === "state" && !candidates.some(at => at < index && args[at] === "wait")) return true;
    if (name === "args" && /user-data-dir|profile-directory|remote-debugging/u.test(value ?? "")) return true;
    if ((name === "session" || name === "namespace") && (value ?? "").startsWith("pi-")) return true;
  }
  if (candidates.length > 0 && !candidates.some(at => ALLOWED_COMMANDS.has(args[at]!))) return true;
  const authenticationRef = args.some((token, index) => /authentication/u.test(token) && (args[index - 1] === "--ref" || token.startsWith("--ref=")));
  for (const at of candidates) {
    const command = args[at]!;
    if (DENIED_COMMANDS.has(command)) return true;
    const subcommands = ALLOWED_SUBCOMMANDS.get(command);
    if (subcommands && !subcommands.has(args.slice(at + 1).find(token => !token.startsWith("-")) ?? "")) return true;
    if (["close", "quit", "exit"].includes(command) && args.includes("--all")) return true;
    if (command === "skills" && (args.includes("electron") || args.includes("--all")
      || (args.includes("core") && (args.includes("--full") || authenticationRef)))) return true;
    if (command !== "batch") continue;
    const items = batchItems(args.slice(at + 1), stdin);
    if (nested || items === undefined || items.some(item => refusesBrowserCall(item, undefined, true))) return true;
  }
  return false;
}

function pinnedEngine(gateway: string): string {
  const pin = JSON.parse(readFileSync(join(gateway, "agent-browser-patch.json"), "utf8")) as { version: string; artifact: { path: string; integrity: string } };
  const integrity = `sha512-${createHash("sha512").update(readFileSync(join(gateway, pin.artifact.path))).digest("base64")}`;
  if (integrity !== pin.artifact.integrity) throw new Error("Managed browser artifact agent-browser integrity mismatch");
  const lock = JSON.parse(readFileSync(join(gateway, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
  };
  const dependency = lock.packages["node_modules/agent-browser"];
  if (dependency?.version !== pin.version || dependency.resolved !== `file:${pin.artifact.path}`
    || dependency.integrity !== pin.artifact.integrity) throw new Error("Managed browser lock for agent-browser does not match its artifact pin");
  const engine = createRequire(import.meta.url).resolve("agent-browser/package.json");
  const metadata = JSON.parse(readFileSync(engine, "utf8")) as { version: string };
  if (metadata.version !== pin.version) throw new Error("Managed browser dependency agent-browser does not match its artifact pin");
  const executable = join(dirname(engine), "bin", `agent-browser-darwin-${process.arch}`);
  accessSync(executable, constants.X_OK);
  return executable;
}

export function browserExtension(agentDir: string): ExtensionFactory {
  const engine = pinnedEngine(fileURLToPath(new URL("../../..", import.meta.url)));
  const browserRoot = join(agentDir, "browser");
  const config = join(browserRoot, "tron-config.json");
  mkdirSync(join(browserRoot, "home"), { recursive: true, mode: 0o700 });
  const staged = `${config}.${process.pid}.tmp`;
  writeFileSync(staged, `${JSON.stringify({ browser: { idleTimeoutMs: IDLE_TIMEOUT_MS, sharedProfileDir: join(browserRoot, "profile") }, webSearch: { enabled: false } })}\n`, { mode: 0o600 });
  renameSync(staged, config);
  return (pi) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(browserRoot, "home"), PI_AGENT_BROWSER_BIN: engine,
      PI_AGENT_BROWSER_PROFILE_ROOT: browserRoot, PI_AGENT_BROWSER_GLOBAL_CONFIG: config, PI_AGENT_BROWSER_CONFIG: config, PI_AGENT_BROWSER_MODE: "shared" };
    for (const key of Object.keys(env)) if (key.startsWith("AGENT_BROWSER_") && !KEPT_ENVIRONMENT.has(key)) delete env[key];
    pi.on("tool_call", (event) => {
      if (event.toolName !== "agent_browser") return;
      const input = event.input as { args?: unknown; stdin?: unknown };
      const args = Array.isArray(input.args) ? input.args.filter((token): token is string => typeof token === "string") : [];
      if (refusesBrowserCall(args, typeof input.stdin === "string" ? input.stdin : undefined)) {
        return { block: true, reason: OWNED_BROWSER_REFUSAL };
      }
    });
    nativeBrowser(pi, { env });
  };
}
