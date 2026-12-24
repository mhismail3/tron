import { readFile, writeFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { register } from "node:module";
import { startSyntheticChrome } from "./synthetic-chrome.mjs";
import { runCliShapedDriver, serveFakeCuaDaemon } from "../fake-cua-daemon.mjs";
import { CUA_DAEMON } from "../../src/machine/cua-daemon.ts";

if (process.env.TRON_E2E_HANDOFF_TEST_ONLY !== "1" || process.env.TRON_MACHINE_GROUP_ID !== "tron-ios-e2e") {
  throw new Error("handoff E2E preload runs only in the isolated iOS E2E Gateway with its explicit test-only flag");
}
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const originalExecFile = childProcess.execFile;
const originalSpawn = childProcess.spawn;
const root = dirname(fileURLToPath(import.meta.url));
const cuaParent = mkdtempSync("/tmp/tron-e2e-");
process.once("exit", () => rmSync(cuaParent, { recursive: true, force: true }));
const cuaSocket = join(cuaParent, `tron-cua-${randomUUID()}`, "s");
process.env.TRON_E2E_CUA_SOCKET = cuaSocket;
register(join(root, "native-transport-loader.mjs"), import.meta.url);
const driver = join(root, "synthetic-cua-driver.mjs");
const agentDir = process.env.PI_CODING_AGENT_DIR;
const finderPid = Number(childProcess.execFileSync("/usr/bin/pgrep", ["-x", "Finder"], { encoding: "utf8" }).trim().split(/\s+/u)[0]);
if (!Number.isSafeInteger(finderPid) || finderPid < 1 || !agentDir) throw new Error("handoff E2E requires Finder identity and an isolated agent directory");

const settingsPath = join(agentDir, "settings.json");
const settings = JSON.parse(await readFile(settingsPath, "utf8"));
settings.defaultTools = [...new Set([...(settings.defaultTools ?? []), "+computer", "+chrome"])];
await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
const extension = join(agentDir, "extensions", "tron-e2e.ts");
let source = await readFile(extension, "utf8");
const marker = "const scripted = (context, options, state, model) => {";
if (!source.includes(marker)) throw new Error("could not install handoff script in isolated E2E provider");
const workspace = join(process.env.HOME ?? "", "Workspace");
const turns = (await readFile(join(root, "scripted-turns.js"), "utf8")).replaceAll("__FINDER__", String(finderPid)).replaceAll("__WORKSPACE__", JSON.stringify(workspace));
const injected = `${marker}\n${turns}`;
await writeFile(extension, source.replace(marker, injected));

const nativeDriver = "/Applications/Tron.app/Contents/Library/Native/cua-driver";
const CHROME_PID = "424242";
const runSynthetic = (args, options) => {
  const child = originalSpawn(process.execPath, [driver, ...args], options);
  const promise = new Promise((resolve, reject) => {
    let stdout = "", stderr = "";
    child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve({ stdout, stderr }) : reject(Object.assign(new Error(stderr || `synthetic driver exited ${code}`), { code, stdout, stderr })));
  });
  promise.child = child;
  return promise;
};
const chromeRequirement = (file, args) => file === "/usr/bin/codesign" && args[2] === CHROME_PID && String(args[1]).startsWith('-R=anchor apple generic and (identifier "com.google.Chrome"');
const patchedExecFile = function (file, args, options, callback) {
  if (chromeRequirement(file, args)) {
    if (typeof callback === "function") { queueMicrotask(() => callback(null, "", "")); return undefined; }
    return Object.assign(Promise.resolve({ stdout: "", stderr: "" }), { child: undefined });
  }
  if (file === nativeDriver) {
    const promise = runSynthetic(args, options ?? {});
    if (typeof callback === "function") { promise.then(value => callback(null, value.stdout, value.stderr), callback); return promise.child; }
    return promise;
  }
  if (file === "/usr/bin/osascript" && args.some(value => String(value).includes("CGSessionCopyCurrentDictionary"))) {
    const result = { stdout: JSON.stringify({ locked: false, asleep: false }), stderr: "" };
    if (typeof callback === "function") { queueMicrotask(() => callback(null, result.stdout, result.stderr)); return undefined; }
    return Object.assign(Promise.resolve(result), { child: undefined });
  }
  return originalExecFile(file, args, options, callback);
};
patchedExecFile[promisify.custom] = (file, args, options) => {
  if (chromeRequirement(file, args)) return Promise.resolve({ stdout: "", stderr: "" });
  if (file === nativeDriver) return runSynthetic(args, options ?? {});
  if (file === "/usr/bin/osascript" && args.some(value => String(value).includes("CGSessionCopyCurrentDictionary"))) return Promise.resolve({ stdout: JSON.stringify({ locked: false, asleep: false }), stderr: "" });
  return promisify(originalExecFile)(file, args, options);
};
childProcess.execFile = patchedExecFile;
childProcess.spawn = (file, args, options) => file === "/usr/bin/osascript"
  ? originalSpawn(process.execPath, ["-e", "process.stdin.resume()"], options)
  : originalSpawn(file, args, options);
syncBuiltinESMExports();
await serveFakeCuaDaemon(cuaSocket, { metadata: CUA_DAEMON, pid: () => process.pid,
  run: (tool, input) => runCliShapedDriver(driver, tool, input) }).ready;
startSyntheticChrome(join(process.env.TRON_DATA_DIR ?? "", "state", "chrome-bridge"), originalSpawn);
