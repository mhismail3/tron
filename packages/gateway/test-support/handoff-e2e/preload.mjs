import { readFile, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { register } from "node:module";

if (process.env.TRON_E2E_HANDOFF_TEST_ONLY !== "1" || process.env.TRON_MACHINE_GROUP_ID !== "tron-ios-e2e") {
  throw new Error("handoff E2E preload runs only in the isolated iOS E2E Gateway with its explicit test-only flag");
}
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const originalExecFile = childProcess.execFile;
const originalSpawn = childProcess.spawn;
const root = dirname(fileURLToPath(import.meta.url));
register(join(root, "native-transport-loader.mjs"), import.meta.url);
const driver = join(root, "synthetic-cua-driver.mjs");
const agentDir = process.env.PI_CODING_AGENT_DIR;
const finderPid = Number(childProcess.execFileSync("/usr/bin/pgrep", ["-x", "Finder"], { encoding: "utf8" }).trim().split(/\s+/u)[0]);
if (!Number.isSafeInteger(finderPid) || finderPid < 1 || !agentDir) throw new Error("handoff E2E requires Finder identity and an isolated agent directory");

const settingsPath = join(agentDir, "settings.json");
const settings = JSON.parse(await readFile(settingsPath, "utf8"));
settings.defaultTools = [...new Set([...(settings.defaultTools ?? []), "+computer"] )];
await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
const extension = join(agentDir, "extensions", "tron-e2e.ts");
let source = await readFile(extension, "utf8");
const marker = "const scripted = (context, options, state, model) => {";
if (!source.includes(marker)) throw new Error("could not install handoff script in isolated E2E provider");
const injected = `const scripted = (context, options, state, model) => {\n  if (JSON.stringify(context.messages ?? []).includes("COMPUTER-HANDOFF-E2E")) {\n    globalThis.__handoffStep ??= 0;\n    const step = globalThis.__handoffStep++;\n    if (step === 0) return fauxAssistantMessage([fauxToolCall("computer", { tool: "get_window_state", arguments: { pid: ${finderPid}, window_id: 3012 } }, { id: "handoff-observe" })], { stopReason: "toolUse" });\n    if (step === 1) return fauxAssistantMessage([fauxToolCall("computer", { tool: "handoff", arguments: { pid: ${finderPid}, window_id: 3012 } }, { id: "handoff-offer" })], { stopReason: "toolUse" });\n    if (step === 2) return fauxAssistantMessage([fauxToolCall("computer", { tool: "get_window_state", arguments: { pid: ${finderPid}, window_id: 3012 } }, { id: "handoff-resume-observe" })], { stopReason: "toolUse" });\n    return fauxAssistantMessage("Synthetic handoff returned; fresh observation completed.");\n  }`;
await writeFile(extension, source.replace(marker, injected));

const nativeDriver = "/Applications/Tron.app/Contents/Library/Native/cua-driver";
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
const patchedExecFile = function (file, args, options, callback) {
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
  if (file === nativeDriver) return runSynthetic(args, options ?? {});
  if (file === "/usr/bin/osascript" && args.some(value => String(value).includes("CGSessionCopyCurrentDictionary"))) return Promise.resolve({ stdout: JSON.stringify({ locked: false, asleep: false }), stderr: "" });
  return promisify(originalExecFile)(file, args, options);
};
childProcess.execFile = patchedExecFile;
childProcess.spawn = (file, args, options) => file === "/usr/bin/osascript"
  ? originalSpawn(process.execPath, ["-e", "process.stdin.resume()"], options)
  : originalSpawn(file, args, options);
syncBuiltinESMExports();
