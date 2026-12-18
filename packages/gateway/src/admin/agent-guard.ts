import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { getAgentDir, type ExtensionFactory } from "../kernel/pi/coding-agent.js";

const execFileAsync = promisify(execFile);
const AGENT_CONFIG_FILES = ["settings.json", "mcp.json", "trust.json", "auth.json"];
const FILE_TOOLS = new Set(["read", "write", "edit"]);
const LIFECYCLE_VERBS = new Set(["kickstart", "bootout", "bootstrap", "enable", "disable", "kill", "stop", "start", "load", "unload", "remove", "submit"]);
const WRAPPERS = new Set(["sudo", "env", "command", "exec", "nohup", "time", "nice", "xcrun"]);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const OPERATOR = /^(?:&>>?|>>|>\||>&\d*-?|>|<<<|<<-?|<&\d*-?|<|\|\||\|&|\||&&|&|;;?|\(|\))/u;
const BROWSER_BUNDLE = /^(?:com\.google\.chrome(?:\.canary|\.for\.testing)?|com\.apple\.safari\w*|org\.mozilla\.firefox\w*|com\.microsoft\.edgemac\w*|com\.brave\.browser\w*|company\.thebrowser\.browser|org\.chromium\.chromium|com\.operasoftware\.opera\w*|com\.vivaldi\.vivaldi)$/iu;
const BROWSER_APP = /(?:^|\/)(?:Google Chrome(?: Canary| for Testing)?|Safari(?: Technology Preview)?|Firefox\w*|Microsoft Edge|Brave Browser|Arc|Chromium|Opera|Vivaldi)(?:\.app(?:\/|$)|$)/iu;
const REFUSAL = {
  config: "Agent configuration files (settings.json, mcp.json, trust.json, auth.json in the agent directory) and project .pi/ files change only through the settings tool; file tools and shell writes refuse them.",
  lifecycle: "Gateway and com.tron.* service lifecycle is the maintainer's: agents run only scripts/tron dev for the Debug Gateway, and prepare and report any other lifecycle command.",
  freeze: "Never OS-freeze a process (SIGSTOP); use its owner's soft interrupt or stop.",
  broad: "No broad kills: stop only the processes you started, by pid.",
  stash: "git stash is refused: commit on your own branch or worktree instead.",
  workspace: "Nothing is deleted or moved out of the internal workspace's artifacts/, reports/, files/ or state/ without the maintainer's approval: post a category delete decision with an option id delete labelled Delete, and deletes listing each workspace-relative path (files/…), each also a line of its summary; after he answers Delete, decision action delete removes exactly those paths, once.",
  approvals: "state/context-approvals.json (the Approvals pin) changes only through the maintainer's tap on its card; edit context/APPROVALS.md and Home's card asks them.",
  browser: "Web work uses agent_browser, or chrome for the user's own Chrome; computer never operates a browser.",
};

type Command = { words: string[]; writes: string[] };

function canonical(path: string): string {
  try { return realpathSync.native(path); }
  catch { return dirname(path) === path ? path : join(canonical(dirname(path)), basename(path)); }
}

export function piPath(raw: string): string {
  let path = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return /^file:\/\//u.test(path) ? fileURLToPath(path) : path;
}

function configFile(raw: string, cwd: string, readOnly: boolean): boolean {
  let target: string;
  try { target = resolve(cwd, piPath(raw)); } catch { return false; }
  if (!readOnly && target.split(sep).includes(".pi")) return true;
  const directory = canonical(getAgentDir());
  if (canonical(dirname(target)) === directory && AGENT_CONFIG_FILES.includes(basename(target).toLowerCase())) return true;
  const real = canonical(target);
  return AGENT_CONFIG_FILES.some(name => canonical(join(directory, name)) === real);
}

function substitution(script: string, index: number): number {
  if (script[index] === "`") return script.indexOf("`", index + 1) < 0 ? script.length : script.indexOf("`", index + 1) + 1;
  for (let depth = 0; index < script.length; index += 1) {
    if (script[index] === "(") depth += 1;
    else if (script[index] === ")" && --depth === 0) return index + 1;
  }
  return index;
}

function commands(script: string): Command[] {
  const list: Command[] = [{ words: [], writes: [] }];
  const heredocs: string[] = [];
  let word: string | undefined, target: "write" | "read" | "heredoc" | undefined, index = 0;
  const flush = () => {
    if (word !== undefined) {
      if (target === "heredoc") heredocs.push(word);
      else if (target === "write") list.at(-1)!.writes.push(word);
      else if (!target) list.at(-1)!.words.push(word);
      target = undefined;
    }
    word = undefined;
  };
  const split = () => { flush(); target = undefined; list.push({ words: [], writes: [] }); };
  while (index < script.length) {
    const char = script[index]!;
    if (char === "'" || char === "\"") {
      let end = index + 1, text = "";
      for (; end < script.length && script[end] !== char; end += 1) {
        if (char === "\"" && script[end] === "\\") end += 1;
        text += script[end] ?? "";
      }
      word = (word ?? "") + text; index = end + 1;
    } else if (char === "\\") {
      if (script[index + 1] !== "\n") word = (word ?? "") + (script[index + 1] ?? "");
      index += 2;
    } else if (script.startsWith("$(", index) || char === "`") {
      const end = substitution(script, index);
      word = (word ?? "") + script.slice(index, end); index = end;
    } else if (char === "\n") {
      split(); index += 1;
      for (const delimiter of heredocs.splice(0)) {
        while (index < script.length) {
          const end = script.indexOf("\n", index) < 0 ? script.length : script.indexOf("\n", index);
          const line = script.slice(index, end);
          index = end + 1;
          if (line.replace(/^\t+/u, "") === delimiter) break;
        }
      }
    } else if (char === " " || char === "\t") {
      flush(); index += 1;
    } else if (char === "#" && word === undefined) {
      index = script.indexOf("\n", index) < 0 ? script.length : script.indexOf("\n", index);
    } else {
      const operator = OPERATOR.exec(script.slice(index))?.[0];
      if (!operator) { word = (word ?? "") + char; index += 1; continue; }
      if (word !== undefined && /^\d+$/u.test(word) && /^[<>]/u.test(operator)) word = undefined;
      flush();
      if (/^(?:&>>?|>>|>\||>)$/u.test(operator)) target = "write";
      else if (operator === "<" || operator === "<<<") target = "read";
      else if (operator.startsWith("<<")) target = "heredoc";
      else if (!/^[<>]&/u.test(operator)) split();
      index += operator.length;
    }
  }
  flush();
  return list.filter(command => command.words.length || command.writes.length);
}

function program(words: string[]): [string, string[]] {
  let index = 0;
  for (let wrapped = false; index < words.length; index += 1) {
    const word = words[index]!;
    if (/^[A-Za-z_]\w*=/u.test(word) || (wrapped && word.startsWith("-"))) continue;
    if (!WRAPPERS.has(basename(word))) break;
    wrapped = true;
  }
  return [basename(words[index] ?? ""), words.slice(index + 1)];
}

function gitStash(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    if (GIT_VALUE_OPTIONS.has(args[index]!)) index += 1;
    else if (!args[index]!.startsWith("-")) return args[index] === "stash" && !["list", "show"].includes(args[index + 1] ?? "");
  }
  return false;
}

function operands(args: string[]): string[] {
  const end = args.indexOf("--");
  return end < 0 ? args.filter(arg => !arg.startsWith("-")) : [...args.slice(0, end).filter(arg => !arg.startsWith("-")), ...args.slice(end + 1)];
}

function shellWrites(name: string, args: string[]): string[] {
  if (["tee", "rm", "mv", "cp", "ln", "install"].includes(name)) return operands(args);
  if (name === "dd") return args.filter(arg => arg.startsWith("of=")).map(arg => arg.slice(3));
  if (name === "sed" && args.some(arg => /^(-[a-zA-Z]*[iI]|--in-place)/u.test(arg))) return operands(args);
  if (/^(?:python[\d.]*|node|ruby|perl)$/u.test(name) && args.some(arg => /^-(?:[a-z]*[ce]|-eval)/u.test(arg))) {
    return args.flatMap(arg => arg.split(/["'`]/u));
  }
  return [];
}

function within(path: string, roots: string[]): boolean {
  const glob = path.search(/[*?[]/u);
  const target = canonical(glob < 0 ? path : dirname(`${path.slice(0, glob)}x`));
  return roots.some(root => target === root || target.startsWith(root + sep) || root.startsWith(target.endsWith(sep) ? target : target + sep));
}

const pinFile = (raw: string, cwd: string, tronHome: string) => canonical(resolve(cwd, piPath(raw))) === canonical(tronHomePath(tronHome, "state/context-approvals.json"));

function shellRefusal(script: string, start: string, tronHome: string): string | undefined {
  const roots = (["workspace/artifacts", "workspace/reports", "workspace/files", "workspace/state"] as const).map(path => canonical(tronHomePath(tronHome, path)));
  let cwd = start;
  for (const command of commands(script)) {
    const expand = (word: string) => word.replace(/^~(?=\/|$)/u, homedir()).replace(/\$\{?HOME\}?(?=\/|$)/gu, homedir());
    const [name, args] = program(command.words.map(expand));
    const writes = [...command.writes.map(expand), ...shellWrites(name, args)];
    if (writes.some(path => configFile(path, cwd, false))) return REFUSAL.config;
    if (writes.some(path => pinFile(path, cwd, tronHome))) return REFUSAL.approvals;
    if (name === "cd") cwd = resolve(cwd, args[0] ?? homedir());
    if (name === "launchctl" && args.some(arg => LIFECYCLE_VERBS.has(arg)) && args.some(arg => /(?:^|\/)com\.tron\./u.test(arg))) return REFUSAL.lifecycle;
    if (name === "kill" || name === "pkill" || name === "killall") {
      if (args.some((arg, index) => /^-(?:SIG)?STOP$|^-17$/iu.test(arg) || (/^-(?:s|-signal)$/u.test(arg) && /^(?:SIG)?STOP$|^17$/iu.test(args[index + 1] ?? "")))) return REFUSAL.freeze;
      if (name === "kill" && args.some(arg => arg === String(process.pid) || arg === "$PPID")) return REFUSAL.lifecycle;
      if (name !== "kill" && args.includes("node")) return REFUSAL.broad;
    }
    if (name === "simctl" && args[0] === "shutdown" && args[1] === "all") return REFUSAL.broad;
    if (name === "git" && gitStash(args)) return REFUSAL.stash;
    if ((name === "rm" || name === "mv") && (name === "mv" ? operands(args).slice(0, -1) : operands(args)).some(path => within(resolve(cwd, path), roots))) return REFUSAL.workspace;
  }
  return undefined;
}

async function browserTarget(raw: unknown): Promise<boolean> {
  const args = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (typeof args.bundle_id === "string" && BROWSER_BUNDLE.test(args.bundle_id)) return true;
  if (typeof args.name === "string" && BROWSER_APP.test(args.name)) return true;
  if (Array.isArray(args.urls) && args.urls.some(url => typeof url === "string" && /^https?:/iu.test(url))) return true;
  const pid = String(args.pid ?? (args.target as { pid?: unknown } | undefined)?.pid ?? "");
  if (!/^\d+$/u.test(pid)) return false;
  return BROWSER_APP.test(await execFileAsync("/bin/ps", ["-o", "comm=", "-p", pid]).then(result => result.stdout.trim(), () => ""));
}

export function createAgentGuard(tronHome: string): ExtensionFactory {
  return pi => {
    pi.on("tool_call", async (event, context) => {
      const input = event.input as Record<string, unknown>;
      const reason = FILE_TOOLS.has(event.toolName)
        ? typeof input.path !== "string" ? undefined : configFile(input.path, context.cwd, event.toolName === "read") ? REFUSAL.config
          : event.toolName !== "read" && pinFile(input.path, context.cwd, tronHome) ? REFUSAL.approvals : undefined
        : event.toolName === "bash" && typeof input.command === "string" ? shellRefusal(input.command, context.cwd, tronHome)
          : event.toolName === "computer" && await browserTarget(input.arguments) ? REFUSAL.browser : undefined;
      return reason ? { block: true, reason } : undefined;
    });
  };
}
