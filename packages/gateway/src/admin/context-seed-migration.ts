import { copyFile, lstat, mkdir, open, readFile, rename, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import seed from "./context-seed.json" with { type: "json" };
import guidance from "./context-guidance.json" with { type: "json" };
import maintainerPatterns from "./decision-patterns-context.json" with { type: "json" };
import { durableAtomicWriteJson, durableAtomicWriteText, durableRemove, isDurablePublicationUncertain, syncDurably } from "../foundation/durable-json.js";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { runGit } from "../util/git-inspection.js";
import { pinApprovals } from "../kernel/resources/approvals-pin.js";

const MOVED = [["state/home/rules.md", "home/rules.md"], ["state/home/task.md", "home/task.md"]] as const;
const CORE = ["core.md", "workspace.md", "workspace-unavailable.md"] as const;
const TOOLS = Object.keys(seed).filter(file => file.startsWith("tools/")) as Array<keyof typeof seed>;
const LINKED = ["skills", "prompts", "AGENTS.md"] as const;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await syncDurably(handle); } finally { await handle.close(); }
}

const GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "user.name=Tron", "-c", "user.email=tron@localhost"];

async function git(cwd: string, args: string[]): Promise<void> {
  await runGit(cwd, [...GIT_CONFIG, ...args], { timeoutMs: 30_000 });
}

export function contextSeedBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "context-seed"); }

export async function migrateContextSeed(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = contextSeedBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const context = tronHomePath(tronHome, "context");
  const files = join(backup, "files");
  const agent = tronHomePath(tronHome, "agent");
  const guidanceManifest = join(contextGuidanceBackup(tronHome), "manifest.json");
  const exists = (path: string) => lstat(path).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; });
  const unlink = LINKED.map(name => `{ if [ "$(readlink ${quote(join(agent, name))})" = ${quote(`../context/${name}`)} ]; then rm ${quote(join(agent, name))}; fi; }`);
  const restore = [...unlink, `rm -f ${quote(guidanceManifest)}`, `ditto ${quote(files)} ${quote(tronHome)}`, `rm -rf ${quote(context)}`, `rm -f ${quote(manifest)}`].join(" && ");
  if (await stat(context).then(() => true, (error: unknown) => { if (missing(error)) return false; throw error; })) {
    throw new Error(`${context} exists but the context-seed migration has not finished; if an earlier start was interrupted, run: ${restore}; otherwise move it aside; then restart`);
  }
  const read = (path: string) => readFile(join(tronHome, path)).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  const live = new Map<string, Buffer>();
  const texts: string[] = [];
  for (const [from, to] of MOVED) {
    const bytes = await read(from);
    if (bytes) live.set(from, bytes);
    try { texts.push(bytes ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : seed[to]); }
    catch { throw new Error(`${join(tronHome, from)} is not UTF-8; fix it, then restart`); }
  }
  let fresh = live.size === 0 && !(await exists(guidanceManifest));
  for (const name of LINKED) if (await exists(join(agent, name))) fresh = false;
  const staged = join(backup, "context");
  await rm(files, { recursive: true, force: true });
  await rm(staged, { recursive: true, force: true });
  await mkdir(files, { recursive: true, mode: 0o700 });
  for (const [path, bytes] of live) {
    const copy = join(files, path);
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    await copyFile(join(tronHome, path), copy);
    if (!(await readFile(copy)).equals(bytes)) throw new Error(`${join(tronHome, path)} changed while it was backed up`);
    await syncPath(copy);
  }
  for (let directory = files; directory !== dirname(dirname(backup)); directory = dirname(directory)) await syncPath(directory);
  const reverted: string[] = [];
  let renamed = false;
  let manifestReached = false;
  try {
    for (const [index, [, to]] of MOVED.entries()) await durableAtomicWriteText(join(staged, to), texts[index]!);
    for (const file of CORE) await durableAtomicWriteText(join(staged, file), seed[file]);
    if (fresh) {
      await durableAtomicWriteText(join(staged, ".gitignore"), "node_modules/\n__pycache__/\n");
      await durableAtomicWriteText(join(staged, "AGENTS.md"), guidance["AGENTS.md"]);
      for (const [file, text] of Object.entries(seed)) if (file === "APPROVALS.md" || file.startsWith("skills/") || file.startsWith("tools/") || file.startsWith("decisions/")) await durableAtomicWriteText(join(staged, file), text);
      await mkdir(join(staged, "prompts"), { mode: 0o700 });
    }
    await git(staged, ["init", "-q"]);
    await git(staged, ["add", "-A"]);
    await git(staged, ["commit", "-q", "-m", "seed"]);
    await rename(staged, context);
    renamed = true;
    await syncPath(tronHome);
    if (fresh) {
      await mkdir(agent, { recursive: true, mode: 0o700 });
      for (const name of LINKED) await symlink(`../context/${name}`, join(agent, name));
      await syncPath(agent);
      await durableAtomicWriteJson(guidanceManifest, { version: 1, files: [], moved: [], restore: `rm -f ${quote(guidanceManifest)}` });
    }
    for (const [from] of live) {
      reverted.push(from);
      await durableRemove(join(tronHome, from));
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: [...live.keys()], restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    for (const path of reverted) { await copyFile(join(files, path), join(tronHome, path)); await syncPath(join(tronHome, path)); }
    if (fresh) for (const path of [...LINKED.map(name => join(agent, name)), guidanceManifest]) await rm(path, { force: true });
    await rm(renamed ? context : staged, { recursive: true, force: true });
    throw error;
  }
  return { backup, files: live.size, restore };
}

export function contextCoreBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "context-core"); }
export function contextToolsBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "context-tools"); }
export function decisionPatternsContextBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "decision-patterns-context"); }
const seeded = (files: ReadonlyArray<keyof typeof seed>) => Object.fromEntries(files.map(file => [file, seed[file]]));
export const migrateContextCore = (tronHome: string) => addSeeded(contextCoreBackup(tronHome), tronHome, seeded(CORE), "core");
export const migrateContextTools = (tronHome: string) => addSeeded(contextToolsBackup(tronHome), tronHome, seeded(TOOLS), "tools");
export const migrateDecisionPatternsContext = (tronHome: string) => addSeeded(decisionPatternsContextBackup(tronHome), tronHome,
  { "decisions/patterns.json": `${JSON.stringify(maintainerPatterns, null, 2)}\n` }, "decision patterns");

async function addSeeded(backup: string, tronHome: string, texts: Readonly<Record<string, string>>, message: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const context = tronHomePath(tronHome, "context");
  const info = await stat(context).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  if (!info?.isDirectory()) throw new Error(`${context} is missing or not a directory; restore it, then restart`);
  const added: string[] = [];
  for (const file of Object.keys(texts)) await stat(join(context, file)).catch((error: unknown) => { if (!missing(error)) throw error; added.push(file); });
  const paths = added.map(quote).join(" ");
  const restore = added.length ? `cd ${quote(context)} && rm -f -- ${paths} && git ${GIT_CONFIG.join(" ")} commit -q -m restore -- ${paths} && rm -f ${quote(manifest)}` : `rm -f ${quote(manifest)}`;
  let committed = false;
  let manifestReached = false;
  try {
    if (added.length) {
      for (const file of added) await durableAtomicWriteText(join(context, file), texts[file]!);
      await git(context, ["add", "--", ...added]);
      await git(context, ["commit", "-q", "-m", message, "--", ...added]);
      committed = true;
    }
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: added.map(file => `context/${file}`), restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    for (const file of added) await rm(join(context, file), { force: true });
    if (committed) await git(context, ["commit", "-q", "-m", "restore", "--", ...added]);
    else await git(context, ["reset", "-q", "--", ...added]);
    throw error;
  }
  return added.length ? { backup, files: added.length, restore } : undefined;
}

export function contextGuidanceBackup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "context-guidance"); }

export async function migrateContextGuidance(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> {
  const backup = contextGuidanceBackup(tronHome);
  const manifest = join(backup, "manifest.json");
  try { await readFile(manifest); return undefined; } catch (error) { if (!missing(error)) throw error; }
  const context = tronHomePath(tronHome, "context");
  const agent = tronHomePath(tronHome, "agent");
  if (!(await stat(join(context, ".git")).catch(() => undefined))?.isDirectory()) throw new Error(`${context} is not a git repository; restore it, then restart`);
  const kind = (path: string) => lstat(path).then(info => info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "file", (error: unknown) => { if (missing(error)) return undefined; throw error; });
  const interrupted = await kind(join(backup, "restore")) ? `if an earlier start was interrupted, run: sh ${quote(join(backup, "restore"))}; otherwise ` : "";
  const moved: Array<"skills" | "prompts" | "AGENTS.md"> = [];
  for (const name of ["skills", "prompts", "AGENTS.md"] as const) {
    const found = await kind(join(agent, name));
    if (found === "link") throw new Error(`${join(agent, name)} is already a link but the context-guidance migration has not finished; ${interrupted}restore it, then restart`);
    if (found === (name === "AGENTS.md" ? "directory" : "file")) throw new Error(`${join(agent, name)} has an unexpected type; fix it, then restart`);
    if (await kind(join(context, name))) throw new Error(`${join(context, name)} already exists; ${interrupted}move it aside, then restart`);
    if (found) moved.push(name);
  }
  for (const file of ["APPROVALS.md", ".gitignore"]) if (await kind(join(context, file))) throw new Error(`${join(context, file)} already exists; ${interrupted}move it aside, then restart`);
  const utf8 = (bytes: Buffer, path: string) => {
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Error(`${path} is not UTF-8; fix it, then restart`); }
  };
  const changed = new Map<string, Buffer>();
  const texts = new Map<string, string>();
  let approvals: string | undefined;
  if (moved.includes("AGENTS.md")) {
    const bytes = await readFile(join(agent, "AGENTS.md"));
    changed.set("agent/AGENTS.md", bytes);
    const lines = utf8(bytes, join(agent, "AGENTS.md")).split("\n");
    const start = lines.indexOf("## Approvals");
    if (start < 0) texts.set("AGENTS.md", `${lines.join("\n").replace(/\n*$/u, "\n\n")}${guidance["AGENTS.md"].trimEnd()}\n`);
    else {
      const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
      const end = next < 0 ? lines.length : next;
      approvals = `${lines.slice(start, end).join("\n").trimEnd()}\n`;
      const before = `${lines.slice(0, start).join("\n").trimEnd()}\n\n`;
      texts.set("AGENTS.md", next < 0 ? `${before}${guidance["AGENTS.md"].trimEnd()}\n` : `${before}${guidance["AGENTS.md"]}${lines.slice(end).join("\n")}`);
    }
  }
  for (const file of ["core.md", "home/rules.md"] as const) {
    const bytes = await readFile(join(context, file)).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
    const text = bytes && utf8(bytes, join(context, file));
    const [before, after] = guidance[file] as [string, string];
    if (text === undefined || text.includes(after)) continue;
    if (text.split(before).length !== 2) throw new Error(`${join(context, file)} no longer holds the sentence this migration replaces; restore it from git, then restart`);
    changed.set(`context/${file}`, bytes!);
    texts.set(file, text.replace(before, after));
  }
  const lessons = await readFile(tronHomePath(tronHome, "state/home", "lessons.json")).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  if (lessons) changed.set("state/home/lessons.json", lessons);
  const files = join(backup, "files");
  await rm(files, { recursive: true, force: true });
  await mkdir(files, { recursive: true, mode: 0o700 });
  for (const [path, bytes] of changed) {
    const copy = join(files, path);
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    await copyFile(join(tronHome, path), copy);
    if (!(await readFile(copy)).equals(bytes)) throw new Error(`${join(tronHome, path)} changed while it was backed up`);
    await syncPath(copy);
  }
  for (let directory = files; directory !== dirname(dirname(backup)); directory = dirname(directory)) await syncPath(directory);
  const added = [".gitignore", ...(approvals === undefined ? [] : ["APPROVALS.md"])];
  const paths = [...added, ...moved, ...[...texts.keys()].filter(file => file !== "AGENTS.md")];
  const restore = [
    ...moved.map(name => {
      const [from, to] = [quote(join(agent, name)), quote(join(context, name))];
      return `{ if [ -L ${from} ]; then rm ${from}; fi${name === "AGENTS.md" ? "" : `; if [ ! -e ${from} ] && [ -e ${to} ]; then mv ${to} ${from}; fi`}; }`;
    }),
    `rm -f ${[...added, "AGENTS.md"].map(file => quote(join(context, file))).join(" ")} ${quote(tronHomePath(tronHome, "state/context-approvals.json"))}`,
    ...(changed.size ? [`ditto ${quote(files)} ${quote(tronHome)}`] : []),
    `cd ${quote(context)}`, `git ${GIT_CONFIG.join(" ")} add -A`,
    `{ git diff --cached --quiet || git ${GIT_CONFIG.join(" ")} commit -q -m restore; }`, `rm -f ${quote(manifest)}`,
  ].join(" && ");
  await durableAtomicWriteText(join(backup, "restore"), `${restore}\n`);
  const head = (await runGit(context, ["rev-parse", "HEAD"], { timeoutMs: 30_000 })).stdout.toString().trim();
  const done: string[] = [];
  let committed = false;
  let manifestReached = false;
  try {
    await durableAtomicWriteText(join(context, ".gitignore"), "node_modules/\n__pycache__/\n");
    if (approvals !== undefined) await durableAtomicWriteText(join(context, "APPROVALS.md"), approvals);
    for (const [file, text] of texts) await durableAtomicWriteText(join(context, file), text, 0o600);
    for (const name of moved) {
      if (name === "AGENTS.md") await durableRemove(join(agent, name));
      else await rename(join(agent, name), join(context, name));
      done.push(name);
      await symlink(`../context/${name}`, join(agent, name));
    }
    if (moved.length) await syncPath(agent);
    await syncPath(context);
    await git(context, ["add", "-A", "--", ...paths]);
    await git(context, ["commit", "-q", "-m", "Move global guidance and the Approvals list into context", "--", ...paths]);
    committed = true;
    if (approvals !== undefined) await pinApprovals(tronHome, approvals, { by: "migration", id: "context-guidance" });
    if (lessons) await durableRemove(tronHomePath(tronHome, "state/home", "lessons.json"));
    manifestReached = true;
    await durableAtomicWriteJson(manifest, { version: 1, files: [...changed.keys()], moved, restore });
  } catch (error) {
    if (manifestReached && isDurablePublicationUncertain(error)) throw error;
    if (committed) await git(context, ["reset", "-q", head]);
    else await git(context, ["reset", "-q", "--", ...paths]).catch(() => {});
    for (const name of moved) {
      if ((await kind(join(agent, name))) === "link") await rm(join(agent, name));
      if (done.includes(name) && name !== "AGENTS.md") await rename(join(context, name), join(agent, name));
    }
    for (const file of [...added, "AGENTS.md"]) await rm(join(context, file), { force: true });
    await rm(tronHomePath(tronHome, "state/context-approvals.json"), { force: true });
    for (const path of changed.keys()) { await copyFile(join(files, path), join(tronHome, path)); await syncPath(join(tronHome, path)); }
    throw error;
  }
  return { backup, files: changed.size + moved.length, restore };
}
