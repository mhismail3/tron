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
- `child-tasks.ts`: `ChildTasks`, one `TaskOperations` per parent session. `start` blocks until the
  child settles and returns its last assistant message (outcome `final`, reason `last-message`, no
  report). A child cannot start children; at most 8 run at once per parent (`TaskPolicy.runningLimit`);
  its folder must sit inside the parent's trusted project; it runs the parent's model and thinking;
  `tools` is `read-only` (`read`, `grep`, `find`, `ls`) or `inherit` (the parent's active tools minus
  `subagent`, `subagent_supervisor`, `bg_wait`, `checkin`, `report`), set as its tool list and refused
  at call time otherwise. `spend` sums the children's canonical usage; `stopChildren` and the start
  signal stop them. A parent's first child start creates its namespace and, as Home's first task
  does, writes one standing `all-trusted-projects` scope into that namespace's `authorization.json`;
  the child policy's `canonicalTarget` refuses any folder outside the parent's trusted project, so
  the scope reaches only what the parent itself may touch. Child owners run no command or stall
  sweep timer (settlement still reaps the child's commands) and record no Home worker attribution or
  attention. Nothing outside tests constructs it yet: no tool, RPC or wake reaches it.
- `host-pressure.ts`, `task-command-sweep.ts`: host load level and per-task command scopes.

## Not here

Worker binding and control (`gateway/delegation`), session runtime (`gateway/run`), Home's wake
inbox, row actions, metrics and tool text (`gateway/home`). Child wake-on-result, `wait`, resume and
restart recovery are not built; a child's result inbox publishes nothing. Home's persisted format is
unchanged by ownership.

## Verify

```bash
scripts/tron test gateway src/kernel/tasks/task-store.integration.test.ts src/kernel/tasks/task-store.lock.integration.test.ts
scripts/tron test --host mini gateway src/e2e/modules/home/home-task-dispatch.e2e.test.ts src/e2e/modules/home/home-task-continuity.e2e.test.ts src/e2e/modules/home/home-task-subagents-controls.e2e.test.ts
```
