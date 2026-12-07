# Host load and independent workers

Home owns how heavy work is spread across this Mac and the Mac mini: what runs, when, where and in what
shape. Heavy work is a simulator test run, a large build, a full test suite or a load test. The Gateway
itself enforces one host-admission rule, `hostAdmission()` in `src/foundation/host-memory.ts`: a new
task starts only while kernel memory pressure (`kern.memorystatus_vm_pressure_level`) is normal, and a
heavy phase starts only while no other task holds the host's one heavy job. An unreadable level (another
OS, a failed `sysctl`) admits. There is no worker or automation count. Home plans each task's heavy phases in its brief and adjusts by steer, using
the `host-resources` skill (PLANNING.md). Host pressure is one of its inputs.

There is no CPU or load-average admission, no merge lock and no load guard. Do not add one. Earlier ones
were removed for cause (#1253), and worker-written load guards interrupted passing runs (the 2026-11-13
resource audit). Decisions belong to Home. Code keeps only that rule, exclusion and cleanup:

- Each simulator lane and physical device has an exclusive lease.
- Simulator jobs (`scripts/ios-test-lock.py --host-slot`) are admitted on the same kernel level, read
  in Python, plus no swap growth since the last admission; there is no job count, and one heavy task may
  run several. A job that is not admitted waits and names the reading and the holders.
- Each command cleans up its own processes and simulator. Settling a task reaps what its commands left
  (below). Do not kill another worker or Stable.

Workers follow the "Heavy work" paragraph of their brief, mark heavy phases with the check-in field
`heavy: "start" | "done"` (task rows show `heavy`), and read the host with the `host-resources` skill
before they start. A worker that must wait parks with `waitFor: {heavy: true}` or
`{task, until: "heavy-done"}`; the Gateway releases it (one heavy waiter at a time, oldest first).
Use ordinary Git/gh to inspect current branches, worktrees and issues. A parked claim is not proof of
live work.
See the [Git/gh skill](../../../.agents/skills/tron-work/SKILL.md).

## Agent command priority

The bash tool of every Gateway-hosted session (`DirectBashProcessOwner`: chats, Home and
task workers) execs its shell through `nice -n 10`, so the shell and every
descendant run below the Gateway, which keeps its own priority and wins the CPU for
interactive requests. Niceness, not background QoS: QoS confines work to efficiency
cores and throttles its I/O (an idle TypeScript check ran 4× slower). A user's own `!`
command keeps default priority. Subagent child processes are launched by the pinned
`pi-subagents` package, not this owner, and are not lowered.

## Task command scopes

Binding a Home task to its worker gives that session a command scope
(`kernel/run/task-command-scope.ts`): each foreground shell gets the scope's short
`TMPDIR` (`$TMPDIR/tron-tc/<session digest>`),
a recorded process group and an inherited anchor descriptor (fd 19). Settling the task
(report, Stop, deadline or failure) unbinds the session and reaps everything the scope
owns, including background children re-parented to launchd and `setsid` children that
kept the anchor, then removes its `TMPDIR`. `TaskCommandSweep` runs every 60 s (one `ps`,
one `lsof` per scope, one `ps` of running tasks' arguments, one `sysctl`): it reaps scopes
whose task settled without a completed reap (a refused reap or a restart), logs
`host.load.non-task` when busy CPU ≥ 90 % comes mostly from processes outside task scopes,
and records [Home's host reading](#homes-host-reading). It refuses rather than guess: a
task this store does not record for that worker, an unreadable process table or a survivor
leaves the scope on disk.
Detaching on purpose means `setsid` plus closing fd 19, as `scripts/tron dev start` does
for the shared Debug Gateway. Files written outside `$TMPDIR` are not reaped (macOS
`mktemp` without a template ignores `TMPDIR`).

**Synthetic load** (load tests, spinners, fsync loops) is bounded by a deadline, runs at
background QoS (`taskpolicy -b` or `nice -n 20`), cleans up with an `EXIT` trap, writes
only under `$TMPDIR`, and stays in the command's process group (no `setsid`, `nohup`
daemons or `disown`).

## Host-pressure signal

`HostPressure` (`packages/gateway/src/modules/home/host-pressure.ts`) owns the level. It reads
kernel CPU ticks from `os.cpus()` and event-loop utilisation, and derives one level
from the busy share of all CPUs and the event-loop utilisation:

| Level | Any of |
| --- | --- |
| `normal` | none below |
| `elevated` | busy CPU ≥ 0.7 of all CPUs, event-loop utilisation ≥ 0.7 |
| `critical` | busy CPU ≥ 0.95 of all CPUs, event-loop utilisation ≥ 0.95 |

- Busy CPU is the tick delta between two readings: user, nice, sys and irq over
  total ticks, summed across CPUs. Load average does not track busy CPUs on this Mac
  (#1096), so it is displayed only and never sets the level.
- Both measures are taken over windows of at least 2 s, and reads within 2 s reuse
  the last sample. A window of a few milliseconds is mostly the reading tick itself
  and reads about 0.95 on an idle process, so until the first full window after a
  start both parts read 0 (#1000).
- A window that cannot be measured reads busy CPU 0: the CPU count changed (hotplug),
  a tick counter went backwards (reset), or no tick advanced.
- `home.status.hostPressure: { level, load1PerCpu, eventLoopUtilization, sampledAt }`,
  shown in iOS's pinned Home row and Manage Home's shared status row alongside
  `workers.running` (#931). There is no queued-worker or test-admission count.
- `host.pressure` is logged on each level transition, with `state` (the new level),
  `transition` (the previous one), and `counts.loadPerCpuPercent`,
  `counts.cpuBusyPercent` and `counts.eventLoopUtilizationPercent`, so the history can
  be rebuilt from the Gateway log (#1103; before that, the writer kept only the log
  level). Host memory and swap are not in the level: they are in the stall and
  connection records (`swapUsedBytes`, `memoryPressure`).
- The level informs Home's plan. The Gateway does not hold workers back on it.

The Home task integration test injects monotonic sample time, kernel ticks and
idle event-loop utilisation before constructing the real sampler. It advances
sampling windows explicitly, then observes actual task completion and persisted
`host.pressure` records; shared-host load and timer delays are not its oracle.

## Home's host reading

Home's `task` tool adds `host` to `list` (and `status` without a task) and to `status {taskId}`,
so Home sees the Mac on every wake:

```json
{"sampledAt": "2026-11-13T08:28:31.301Z", "cpuBusyPercent": 20, "memoryFreePercent": 77,
 "simulatorsBooted": 3, "heavy": {"settings-slice": ["xcodebuild"], "docs-pass": []}}
```

- It is the last `TaskCommandSweep` record, at most about 60 s old (`sampledAt`); the tool
  call itself probes nothing. Before the first sweep after a start it is `"unavailable"`.
- `cpuBusyPercent`: busy share of all CPUs over the window since the previous sweep (the
  tick delta `HostPressure` uses).
- `memoryFreePercent`: `kern.memorystatus_level`, the number `memory_pressure` prints
  (`foundation/host-memory.ts`); not `os.freemem`, which counts only free pages.
- `simulatorsBooted`: `launchd_sim` processes in the sweep's process table, one per booted
  simulator, whoever booted it.
- `heavy`: each task Home has running now, mapped to the heavy kinds its command scope holds
  (`xcodebuild`, `xctest`, `simulator` for `simctl`/Simulator.app, `vitest`), named from each owned process's `ps` arguments, skipping
  launchers (`node`, `python`, shells, `env`, `xcrun`) and their flags. `[]` means none. A
  simulator's own processes run under launchd, outside every scope: they count in
  `simulatorsBooted`, never in a task's `heavy`.
- A value the sweep could not read is `"unavailable"`, never 0: an unmeasurable CPU window,
  no memory probe, an unreadable process table, a scope whose walk or argument read failed,
  or a task that started after the last sweep.
- It carries no level or threshold and decides nothing; Home reads it to plan.
