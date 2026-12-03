import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { DecisionStore } from "./decision-store.js";
import type { DecisionPostInput } from "./decision-admission.js";

const preload = fileURLToPath(new URL("../../../test-support/source-ts-resolver-preload.mjs", import.meta.url));
const storeModule = fileURLToPath(new URL("./decision-store.ts", import.meta.url));
const poster = { sessionId: "worker-1", taskId: "task-1", toolCallId: "call-1", home: false };

function post(key: string, extra: Partial<DecisionPostInput> = {}): DecisionPostInput {
  return { key, kind: "choice", audience: "maintainer", category: "scope", pattern: "scope-split", title: "Split the slice?",
    question: "Land S2 alone or with S3?", context: "S2 is green; S3 is half done.", evidence: [],
    options: [{ id: "alone", label: "Land alone", consequence: "S3 follows tomorrow" }, { id: "together", label: "Wait", consequence: "One landing" }],
    recommended: "alone", why: "Smaller reviews", blocks: { text: "The S2 landing" }, sources: [], ...extra };
}

async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tron-decisions-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("two answers racing on one revision: exactly one wins, the loser is refused and a retried command id replays its receipt", async () => {
  const root = await home();
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const { decision } = await store.post(poster, post("race"), []);
  const answers = await Promise.allSettled([
    store.answer({ by: "maintainer", deviceId: "phone", commandId: "command-a" }, decision.id, 1, "alone", undefined),
    store.answer({ by: "maintainer", deviceId: "mac", commandId: "command-b" }, decision.id, 1, "together", undefined),
  ]);
  expect(answers.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  const won = answers.findIndex(result => result.status === "fulfilled");
  expect((answers[1 - won] as PromiseRejectedResult).reason.message).toMatch(/is answered|changed/u);
  const stored = store.get(decision.id);
  expect(stored).toMatchObject({ state: "answered", revision: 2, delivery: { state: "pending" }, answer: { commandId: won === 0 ? "command-a" : "command-b" } });
  await expect(store.answer({ by: "maintainer", deviceId: "phone", commandId: stored.answer!.commandId }, decision.id, 1, "alone", undefined))
    .resolves.toEqual({ state: "answered", revision: 2 });
  const reopened = new DecisionStore(root);
  await reopened.initialize();
  onTestFinished(() => reopened.dispose());
  expect(reopened.get(decision.id)).toEqual(stored);
});

async function crashAt(root: string, cut: "answer-staged" | "supersede-half" | "supersede-fails" | "uncertain"): Promise<{ id: string }> {
  const program = join(root, "crash-child.mjs");
  await writeFile(program, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const [home, cut] = process.argv.slice(2);
const park = () => { process.stdout.write('parked\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
let armed = false, renames = 0;
const rename = fs.rename, open = fs.open;
fs.open = async function (path, flags, ...rest) {
  if (armed && cut === 'uncertain' && flags === 'r') throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
  return open.call(this, path, flags, ...rest);
};
fs.rename = async function (from, to) {
  if (armed && cut === 'answer-staged') park();
  if (armed && cut === 'supersede-fails' && ++renames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const result = await rename.call(this, from, to);
  if (armed && cut === 'supersede-half' && ++renames === 1) park();
  return result;
};
syncBuiltinESMExports();
const { DecisionStore } = await import(${JSON.stringify(pathToFileURL(storeModule).href)});
const input = ${JSON.stringify(post("crash"))};
const store = new DecisionStore(home);
await store.initialize();
const caller = { sessionId: 'worker-1', taskId: 'task-1', toolCallId: 'call-1', home: false };
const { decision } = await store.post(caller, input, []);
process.stdout.write(JSON.stringify({ id: decision.id }) + '\\n');
armed = true;
if (cut === 'uncertain') {
  const first = await store.post(caller, { ...input, key: 'second' }, []).then(() => 'posted', error => error.message);
  armed = false;
  const retry = await store.post(caller, { ...input, key: 'second' }, []).then(() => 'posted', error => error.message);
  process.stdout.write(JSON.stringify({ first, retry }) + '\\nparked\\n'); park();
}
else if (cut === 'answer-staged') await store.answer({ by: 'maintainer', deviceId: 'phone', commandId: 'command-a' }, decision.id, 1, 'alone', undefined);
else {
  const failed = await store.supersede({ ...caller, toolCallId: 'call-2' }, decision.id, { ...input, title: 'Split the slice now?' }, []).then(() => false, () => true);
  if (cut === 'supersede-fails') { process.stdout.write(JSON.stringify({ failed, open: store.list({ state: 'open', limit: 50 }).items.map(item => item.id) }) + '\\nparked\\n'); park(); }
}
`);
  const child = spawn(process.execPath, ["--experimental-transform-types", "--import", pathToFileURL(preload).href, program, root, cut], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  onTestFinished(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const deadline = Date.now() + 12_000;
  while (!output.includes("parked")) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`crash child did not reach ${cut}: ${output}${errors}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  const lines = output.split("\n");
  const { id } = JSON.parse(lines[0]!) as { id: string };
  if (cut === "supersede-fails") expect(JSON.parse(lines[1]!)).toEqual({ failed: true, open: [id] });
  if (cut === "uncertain") expect(JSON.parse(lines[1]!)).toEqual({ first: "directory sync failed", retry: expect.stringMatching(/outcome is uncertain/u) });
  return { id };
}

it("a crash with an answer staged but not renamed restores the last committed record and removes the staged file", async () => {
  const root = await home();
  const { id } = await crashAt(root, "answer-staged");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  expect(store.get(id)).toMatchObject({ state: "open", revision: 1 });
  expect(store.get(id).answer).toBeUndefined();
  expect((await readdir(join(root, "state", "decisions"))).filter(name => name.endsWith(".tmp"))).toEqual([]);
  await expect(store.answer({ by: "maintainer", deviceId: "phone", commandId: "command-a" }, id, 1, "alone", undefined)).resolves.toEqual({ state: "answered", revision: 2 });
});

it("a crash between a supersede's two writes leaves exactly one open item: start closes the replaced one", async () => {
  const root = await home();
  const { id } = await crashAt(root, "supersede-half");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  const open = store.list({ state: "open", limit: 50 }).items;
  expect(open).toHaveLength(1);
  expect(open[0]).toMatchObject({ supersedes: id, title: "Split the slice now?", state: "open" });
  expect(store.get(id)).toMatchObject({ state: "superseded", reason: `superseded by ${open[0]!.id}` });
});

it("a supersede whose second write fails rolls the first back: the old item stays the only open one, in memory and after restart", async () => {
  const root = await home();
  const { id } = await crashAt(root, "supersede-fails");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  expect(store.list({ state: "open", limit: 50 }).items.map(item => [item.id, item.revision, item.title])).toEqual([[id, 1, "Split the slice?"]]);
  expect(store.all()).toHaveLength(1);
});

it("a write whose publication is uncertain stops the store: the retry is refused, and the restart finds the item once", async () => {
  const root = await home();
  await crashAt(root, "uncertain");
  const store = new DecisionStore(root);
  await store.initialize();
  onTestFinished(() => store.dispose());
  expect(store.list({ state: "open", limit: 50 }).items.map(item => item.key).sort()).toEqual(["crash", "second"]);
});
