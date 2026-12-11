# gateway/tasks

## Purpose

The task record and operation core: durable task records, admission, worker bind, settlement,
liveness and transcript projection for delegated worker sessions, keyed by an owner ID. Home is
owner `home`; its policy (chapters, wake routing, the `task` tool vocabulary) stays in
[gateway/home](../../modules/home/README.md), whose [tasks.md](../../modules/home/tasks.md) states
the full task contract.

## Owns

- `task-store.ts`: `TaskStore(tronHome, workspace, owner)`, the record and authorization files of
  one owner's namespace, strict validation, revisions and durable publication; `TaskRecord`,
  `TaskWakeEvent` and the result and stall wake values the record carries (`taskResultWake`,
  `taskStallWake`). The owner names the namespace:

  | Owner | Files | Feature marker | Parent fields |
  | --- | --- | --- | --- |
  | `home` | `state/home/tasks/authorization.json`, `state/home/tasks/<13-digit createdAt>-<taskId>.json` | `state/workspace-state/home-tasks-initialized.json` | `homeId`, `generation`, `routeGeneration` |
  | `session:<parentSessionId>` | `state/session-tasks/<parentSessionId>/tasks/` with the same two file kinds | `state/workspace-state/session-tasks-<parentSessionId>-initialized.json` | `parent: { sessionId }` |

  Directories are 0700 and files 0600; a marker holds `{"version":1}`. A session namespace is
  created on that parent's first child start, never before. A session record's wake route
  generation is 1, and its worker marker carries `parentSessionId` in place of `homeId` and
  `generation`.
- `task-authorization.ts`: standing scopes and one-use grants over that namespace.
- `task-operations.ts`: `TaskOperations`, create, authorize, bind, prompt, settle, reconcile at
  start, resume in place, steer/interrupt/stop, waits, stall sweep, status, list and control rows.
  The owner supplies `TaskPolicy` (target, host memory, model queues, worker choice) and a
  `TaskResultInbox` (where a settled or stalled task is published).
- `task-spend.ts`, `task-lineage.ts`, `task-history.ts`: spend from canonical usage, resume
  lineages and the read-only history page.
- `task-transcript-projection.ts`: the untrusted worker transcript text.
- `child-tasks.ts`: `ChildTasks`, one `TaskOperations` per parent session. A child's result is its
  last assistant message (outcome `final`, reason `last-message`); children skip the task contract,
  `report` and `checkin` on purpose, and a child that needs an answer ends with the question and is
  resumed. `start` and `resume` either block until the child settles and return its result, or with
  `wake: true` return at once and wake the parent with the result. `wait` takes child IDs or `all`
  (every running child and every unread result) and returns their results; `steer` (authority
  `task`, from `worker`) and `stop` act on one child. A child cannot start children; at most 8 run
  at once per parent (`TaskPolicy.runningLimit`); its folder must sit inside the parent's trusted
  project; it runs the parent's model and thinking; `tools` is `read-only` (`read`, `grep`, `find`,
  `ls`) or `inherit` (the parent's active tools minus `subagent`, `subagent_supervisor`, `bg_wait`,
  `checkin`, `report`), set as its tool list and refused at call time otherwise; a resumed child
  keeps its list. `spend` sums the children's canonical usage; `stopChildren` and the start signal
  stop them. A parent's first child start creates its namespace and, as Home's first task does,
  writes one standing `all-trusted-projects` scope into that namespace's `authorization.json`; the
  child policy's `canonicalTarget` refuses any folder outside the parent's trusted project, so the
  scope reaches only what the parent itself may touch. Child owners record no Home worker
  attribution or attention and run no stall or command sweep timer: a stall wake is Home's
  attention signal, settlement reaps a child's commands, and `recover` reaps the scopes of children
  that settled while the Gateway was down. Home's command sweep reads only Home's records, so it
  skips a running child's command scope: a child's commands are not reaped mid-run and its CPU
  counts as non-task in the host-load flag. `hostMemory` is the composition's sampler, as Home's is.

  A child record's `wake` says whether its parent has read the result; it uses only Home's states:

  | State | Meaning | Next |
  | --- | --- | --- |
  | `pending` | Settled, unread | `acknowledged` when a blocking `start`, `resume` or `wait` returns it, or the parent resumes it; `claimed` when the parent is idle and nothing holds the child |
  | `claimed` | A wake prompt `child-result-<sha256(taskId)[0..32]>` is being admitted to the parent | `acknowledged` once admitted; `pending` (delivery cleared) if admission failed or, at recovery, the parent has no start receipt for that operation |
  | `acknowledged` | The parent has the result | none |

  `delivery` names the parent session, that operation, generation 1 and the digest of the wake text;
  a result a blocking `start`, `resume` or `wait` returned names operation
  `child-wait-<sha256(taskId)[0..32]>` and the digest of the returned text (an empty text for a
  resumed result). `wait` holds a child before reading it and the inbox checks the hold again after
  reading the result text, so only a parent turn starting between that check and the claim can see a
  result both ways;
  `push` stays `pending` (children send no push). So a result wakes its parent at most once, across
  restarts too.

  Restart recovery: at Gateway start `ChildTasks.recover` opens every parent under
  `state/session-tasks/`; a child still running is settled from its canonical evidence (no replay)
  and its parent is woken with that settlement and the `resume` IDs, so the parent decides whether to
  resume it. Nothing outside tests starts a child yet: no tool or RPC reaches `ChildTasks`, so
  `start`, `resume`, `wait`, `steer`, `stop`, `spend` and `stopChildren` are unwired until slice 4.
- `host-pressure.ts`, `task-command-sweep.ts`: host load level and per-task command scopes.

## Not here

Worker binding and control (`gateway/delegation`), session runtime (`gateway/run`), Home's wake
inbox, row actions, metrics and tool text (`gateway/home`). Home's persisted format is
unchanged by ownership.

## Verify

```bash
scripts/tron test gateway src/kernel/tasks/task-store.integration.test.ts src/kernel/tasks/task-store.lock.integration.test.ts
scripts/tron test --host mini gateway src/e2e/modules/home/home-task-dispatch.e2e.test.ts src/e2e/modules/home/home-task-continuity.e2e.test.ts src/e2e/modules/home/home-task-subagents-controls.e2e.test.ts
```
