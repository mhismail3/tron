import { join, dirname, isAbsolute, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, accessSync, constants, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import nativeBrowser from "pi-agent-browser-native/dist/extensions/agent-browser/index.js";
import type { ExtensionFactory } from "../pi/coding-agent.js";

const OWNED_BROWSER_REFUSAL = "owned_browser_required: Tron's browser uses only its own profile. Personal browser profiles, "
  + "running browsers (--auto-connect, --cdp, connect), saved-state imports, providers, plugins and debug-port relaunch guidance "
  + "and other agents' sessions are unavailable. A dedicated profile is admitted with --profile <dir> only when that private directory holds an operator-placed "
  + ".tron-owned-profile marker.";

const IDLE_TIMEOUT_MS = 3_600_000;
const INHERITED_ATTACHMENTS = ["AGENT_BROWSER_AUTO_CONNECT", "AGENT_BROWSER_CDP", "AGENT_BROWSER_CDP_HEADERS", "AGENT_BROWSER_PROFILE",
  "AGENT_BROWSER_STATE", "AGENT_BROWSER_PROVIDER", "AGENT_BROWSER_CONFIG", "AGENT_BROWSER_PLUGINS"];
const VALUE_FLAGS = new Set(("session namespace profile state cdp cdp-headers executable-path extension args user-agent proxy proxy-bypass "
  + "provider device color-scheme download-path allowed-domains engine init-script idle-timeout config session-name restore-save "
  + "restore-check-url restore-check-text restore-check-selector restore-check-fn headers max-output action-policy confirm-actions "
  + "input-mode screenshot-dir screenshot-quality screenshot-format model capture enable ca-cert").split(" "));
const ATTACHING_FLAGS = new Set(["cdp", "cdp-headers", "auto-connect", "provider", "config"]);
const REFUSED_COMMANDS = ["connect", "profile", "profiles", "inspect", "dashboard", "chat", "flow run", "plugin", "state load"];

function flagName(token: string): string | undefined {
  if (token === "-p") return "provider";
  return token.startsWith("--") ? token.slice(2).split("=")[0] : undefined;
}

function markedProfile(path: string | undefined, browserRoot: string): boolean {
  if (!path || !isAbsolute(path)) return false;
  const inside = relative(browserRoot, resolve(path));
  if (!inside.startsWith("..") && !isAbsolute(inside)) return false;
  try {
    const directory = lstatSync(path);
    const marker = lstatSync(join(path, ".tron-owned-profile"));
    return directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0 && marker.isFile();
  } catch {
    return false;
  }
}

function commandPosition(args: readonly string[]): number {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    const token = args[index]!;
    const name = flagName(token);
    index += name && VALUE_FLAGS.has(name) && !token.includes("=") ? 2 : 1;
    if (args[index] === "true" || args[index] === "false") index += 1;
  }
  return index;
}

function batchItems(args: readonly string[], at: number, stdin: string | undefined): string[][] | undefined {
  const items = args.slice(at + 1).filter(token => !token.startsWith("-")).map(item => item.split(/\s+/u).filter(Boolean));
  if (stdin === undefined) return items;
  let parsed: unknown;
  try { parsed = JSON.parse(stdin); } catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;
  for (const item of parsed) {
    if (typeof item === "string") items.push(item.split(/\s+/u).filter(Boolean));
    else if (Array.isArray(item) && item.every(token => typeof token === "string")) items.push(item as string[]);
    else return undefined;
  }
  return items;
}

function refusesBrowserCall(args: readonly string[], stdin: string | undefined, browserRoot: string): boolean {
  const at = commandPosition(args);
  const command = args[at];
  const phrase = args.slice(at, at + 2).join(" ");
  for (const [index, token] of args.entries()) {
    const name = flagName(token);
    if (!name) continue;
    const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : args[index + 1];
    if (ATTACHING_FLAGS.has(name)) return true;
    if (name === "profile" && !markedProfile(value, browserRoot)) return true;
    if (name === "state" && command !== "wait") return true;
    if (name === "args" && /user-data-dir|profile-directory|remote-debugging/u.test(value ?? "")) return true;
    if ((name === "session" || name === "namespace") && (value ?? "").startsWith("pi-")) return true;
  }
  if (["close", "quit", "exit"].includes(command ?? "") && args.includes("--all")) return true;
  if (REFUSED_COMMANDS.some(refused => phrase === refused || command === refused)) return true;
  const authenticationRef = args.some((token, index) => /authentication/u.test(token) && (args[index - 1] === "--ref" || token.startsWith("--ref=")));
  if (command === "skills" && (args.includes("electron") || args.includes("--all")
    || (args.includes("core") && (args.includes("--full") || authenticationRef)))) return true;
  if (command !== "batch") return false;
  const items = batchItems(args, at, stdin);
  return items === undefined || items.some(item => item[0] === "batch" || refusesBrowserCall(item, undefined, browserRoot));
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
  writeFileSync(staged, `${JSON.stringify({ browser: { idleTimeoutMs: IDLE_TIMEOUT_MS }, webSearch: { enabled: false } })}\n`, { mode: 0o600 });
  renameSync(staged, config);
  return (pi) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(browserRoot, "home"), PI_AGENT_BROWSER_BIN: engine,
      PI_AGENT_BROWSER_PROFILE_ROOT: browserRoot, PI_AGENT_BROWSER_GLOBAL_CONFIG: config, PI_AGENT_BROWSER_CONFIG: config, PI_AGENT_BROWSER_MODE: "shared" };
    for (const key of INHERITED_ATTACHMENTS) delete env[key];
    pi.on("tool_call", (event) => {
      if (event.toolName !== "agent_browser") return;
      const input = event.input as { args?: unknown; stdin?: unknown };
      const args = Array.isArray(input.args) ? input.args.filter((token): token is string => typeof token === "string") : [];
      if (refusesBrowserCall(args, typeof input.stdin === "string" ? input.stdin : undefined, browserRoot)) {
        return { block: true, reason: OWNED_BROWSER_REFUSAL };
      }
    });
    nativeBrowser(pi, { env });
  };
}
