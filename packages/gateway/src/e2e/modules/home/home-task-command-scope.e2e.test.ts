import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { dispatch, disposeFixtures, fixture, reportCall } from "../../../../test-support/home-task-fixture.js";
import { homeOwnerOf } from "../../../../test-support/gateway-registry.js";
import { waitFor } from "../../../../test-support/wait-for.js";
import { bindTaskCommandScope, readProcessTable, reapTaskCommandScope, recordTaskCommandGroup, settleTaskCommandScope, taskCommandProcesses, taskCommandRoot, taskCommandScopeState } from "../../../kernel/run/task-command-scope.js";

function processTerminal(pid: number): boolean {
  const state = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 2_000 }).stdout.trim();
  return state === "" || state.startsWith("Z");
}

const started: number[] = [];
afterEach(async () => {
  for (const pid of started.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { } }
  await disposeFixtures();
});

describe("Home task command scope", () => {
  it("lets a current binding override a stale settled marker when reporting unconfirmed cleanup", async () => {
    const root = join(tmpdir(), `tron-scope-state-${process.pid}`);
    await rm(root, { recursive: true, force: true });
    try {
      const scope = bindTaskCommandScope("session-a", "task-a", root);
      expect(settleTaskCommandScope(scope, "task-a")).toBe(true);
      expect(taskCommandScopeState("session-a", root)).toEqual({ present: true, settled: "task-a" });
      bindTaskCommandScope("session-a", "task-b", root);
      expect(taskCommandScopeState("session-a", root), "a resumed binding is not confirmed by the earlier settlement").toEqual({ present: true });
      await rm(scope.directory, { recursive: true });
      expect(taskCommandScopeState("session-a", root)).toEqual({ present: false });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("keeps a linked Home finish open while a settled task's commands are not confirmed stopped", async () => {
    const f = await fixture();
    const owner = homeOwnerOf(f.registry);
    const home = await f.registry.acquire(f.home.sessionId);
    f.faux.setResponses([fauxAssistantMessage("Ready")]);
    await home.prompt("Ready?");
    await waitFor(() => !home.isBusy, "Home idle");
    const count = join(f.cwd, "count"), go = join(f.cwd, "go"), shim = join(f.cwd, "shim");
    await mkdir(shim);
    await writeFile(join(shim, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const path = process.env.PATH;
    const restorePath = () => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; };
    process.env.PATH = `${shim}:${path}`;
    try {
      const start = await owner.taskTool(home.id, { action: "outcome", disposition: "direct", finish: "Append once", text: "Run" }) as { outcomeRef: string };
      f.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: `printf x >> count; (while [ ! -e go ]; do sleep 0.05; done; printf y >> count) >/dev/null 2>&1 &` }, { id: "leave" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("report", { resultId: "appended", outcome: "final", text: "Appended", evidence: ["exit 0"], findings: [] })], { stopReason: "toolUse" }),
      ]);
      const run = await owner.handoff(home.id, start.outcomeRef, undefined, () => dispatch(f));
      expect((await run.completion).terminalEvidence).toMatchObject({ outcome: "final" });
      expect(f.signals).toContainEqual(expect.objectContaining({ event: "home.task.command-reap", action: "settle", outcome: "refused", reason: "process-table-unreadable" }));
      const close = { action: "outcome", disposition: "done", outcomeRef: run.outcomeRef!, text: "Appended" } as const;
      await expect(owner.taskTool(home.id, close)).rejects.toThrow(`${run.sessionId}#~`);
      const registry = await f.restart();
      const cold = homeOwnerOf(registry);
      await registry.acquire(home.id);
      await expect(cold.taskTool(home.id, close), "the open cleanup survives a restart").rejects.toThrow(`${run.sessionId}#~`);
      expect(await readFile(count, "utf8")).toBe("x");
      const moved = await cold.taskTool(home.id, { action: "outcome", disposition: "direct", outcomeRef: run.outcomeRef!, text: "Wait for cleanup" }) as { outcomeRef: string };
      const scopeDirectory = join(taskCommandRoot(), run.sessionId);
      await chmod(scopeDirectory, 0o000);
      try {
        await expect(cold.taskTool(home.id, { ...close, outcomeRef: moved.outcomeRef }), "an unreadable scope keeps the carried finding").rejects.toThrow(`${run.sessionId}#~`);
      } finally { await chmod(scopeDirectory, 0o700); }
      restorePath();
      await writeFile(go, "");
      await waitFor(async () => await readFile(count, "utf8") === "xy" || undefined, "the surviving writer finished");
      await (cold as unknown as { tasks: { commands: { sweep(): Promise<void> } } }).tasks.commands.sweep();
      expect(existsSync(join(taskCommandRoot(), run.sessionId))).toBe(false);
      await expect(cold.taskTool(home.id, { ...close, outcomeRef: moved.outcomeRef }), "confirmed cleanup releases the carried finish").resolves.toMatchObject({ disposition: "done" });
    } finally {
      restorePath();
      await writeFile(go, "").catch(() => {});
      await waitFor(async () => (await readFile(count, "utf8").catch(() => "y")).includes("y") || undefined, "the writer released");
    }
  });
  it("settling a task kills the detached descendants its commands left and removes their temp files (#2209)", async () => {
    const f = await fixture();
    const backgroundPid = join(f.cwd, "background.pid");
    const escapedPid = join(f.cwd, "escaped.pid");
    const temporary = join(f.cwd, "temporary.path");
    const command = [
      `mktemp -d "$TMPDIR/probe.XXXXXX" > ${JSON.stringify(temporary)}`,
      `sleep 300 >/dev/null 2>&1 & echo $! > ${JSON.stringify(backgroundPid)}`,
      `perl -MPOSIX -e 'fork and exit; POSIX::setsid(); fork and exit; open(my $f, ">", $ARGV[0]) or die; print $f $$; close $f; open(STDIN, "<", "/dev/null"); open(STDOUT, ">", "/dev/null"); open(STDERR, ">", "/dev/null"); exec "sleep", "300"' ${JSON.stringify(escapedPid)}`,
      `while [ ! -s ${JSON.stringify(escapedPid)} ]; do sleep 0.05; done`,
    ].join("; ");
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command }, { id: "leave-work" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([reportCall()], { stopReason: "toolUse" }),
    ]);
    const run = await dispatch(f);
    const result = await run.completion;
    expect(result.terminalEvidence).toMatchObject({ reason: "explicit-report" });

    const pids = [Number(await readFile(backgroundPid, "utf8")), Number(await readFile(escapedPid, "utf8"))];
    started.push(...pids);
    const temporaryPath = (await readFile(temporary, "utf8")).trim();
    expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 1)).toBe(true);
    expect(temporaryPath).not.toBe("");
    expect(pids.map(pid => processTerminal(pid))).toEqual([true, true]);
    expect(existsSync(temporaryPath)).toBe(false);
    expect(existsSync(join(taskCommandRoot(), run.sessionId))).toBe(false);
    expect(f.signals).toContainEqual(expect.objectContaining({ event: "home.task.command-reap", action: "settle", outcome: "reaped",
      counts: expect.objectContaining({ survivors: 0 }) }));
    const reap = f.signals.find(record => record.event === "home.task.command-reap") as { counts: { processes: number } };
    expect(reap.counts.processes).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("never reaps a process whose group ID only matches a stale record", async () => {
    await fixture();
    const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    started.push(unrelated.pid!);
    const scope = bindTaskCommandScope("stale-session", "stale-task");
    recordTaskCommandGroup(scope, unrelated.pid!, Date.now() - 60_000);
    expect(settleTaskCommandScope(scope, "stale-task")).toBe(true);
    expect(await reapTaskCommandScope(scope, "stale-task")).toEqual({ outcome: "reaped", processes: 0, survivors: 0 });
    expect(processTerminal(unrelated.pid!)).toBe(false);
    expect(existsSync(join(taskCommandRoot(), "stale-session"))).toBe(false);
  });

  it("gives a worker's commands a short TMPDIR that the reap removes (#2260)", async () => {
    await fixture();
    const sessionId = "01a1a5a6-4d9f-708a-85fa-e01383b0117b";
    const scope = bindTaskCommandScope(sessionId, "short-task");
    expect(scope.tmp.length - tmpdir().length).toBeLessThanOrEqual(20);
    expect(existsSync(scope.tmp)).toBe(true);
    expect(settleTaskCommandScope(scope, "short-task")).toBe(true);
    expect(await reapTaskCommandScope(scope, "short-task")).toEqual({ outcome: "reaped", processes: 0, survivors: 0 });
    expect(existsSync(scope.tmp)).toBe(false);
    expect(existsSync(join(taskCommandRoot(), sessionId))).toBe(false);
  });

  it("reaps read-only fixture directories without changing symlink targets outside its tmp (#2527)", async () => {
    const f = await fixture();
    const scope = bindTaskCommandScope("readonly-session", "readonly-task");
    const locked = join(scope.tmp, "invalid-fixture");
    const nested = join(locked, "nested");
    const outside = join(f.cwd, "outside");
    const sentinel = join(outside, "sentinel");
    await mkdir(nested, { recursive: true });
    await mkdir(outside);
    await writeFile(join(nested, "fixture"), "fixture");
    await writeFile(sentinel, "untouched", { mode: 0o400 });
    await symlink(outside, join(locked, "outside-directory"));
    await symlink(sentinel, join(locked, "outside-file"));
    await symlink(scope.tmp, join(locked, "cycle"));
    await symlink(join(f.cwd, "missing"), join(locked, "dangling"));
    await chmod(outside, 0o500);
    await chmod(nested, 0o400);
    await chmod(locked, 0o500);
    try {
      expect(settleTaskCommandScope(scope, "readonly-task")).toBe(true);
      expect(await reapTaskCommandScope(scope, "readonly-task")).toEqual({ outcome: "reaped", processes: 0, survivors: 0 });
      expect(existsSync(scope.tmp)).toBe(false);
      expect(existsSync(scope.directory)).toBe(false);
      expect((await stat(outside)).mode & 0o777).toBe(0o500);
      expect((await stat(sentinel)).mode & 0o777).toBe(0o400);
      expect(await readFile(sentinel, "utf8")).toBe("untouched");
    } finally {
      if (existsSync(locked)) await chmod(locked, 0o700);
      if (existsSync(nested)) await chmod(nested, 0o700);
      await chmod(outside, 0o700);
      await rm(scope.tmp, { recursive: true, force: true });
    }
  });

  it("keeps a group recorded after the process table it prunes against", async () => {
    await fixture();
    const scope = bindTaskCommandScope("fresh-session", "fresh-task");
    const table = (await readProcessTable())!;
    const shell = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    started.push(shell.pid!);
    recordTaskCommandGroup(scope, shell.pid!);
    expect(table.has(shell.pid!)).toBe(false);
    await taskCommandProcesses(scope, table);
    expect(readFileSync(scope.groups, "utf8")).toContain(`${shell.pid} `);
    expect(settleTaskCommandScope(scope, "fresh-task")).toBe(true);
    expect(await reapTaskCommandScope(scope, "fresh-task")).toMatchObject({ outcome: "reaped", processes: 1 });
    expect(processTerminal(shell.pid!)).toBe(true);
  });
});
