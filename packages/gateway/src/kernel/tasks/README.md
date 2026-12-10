# gateway/tasks

## Purpose

The task record and operation core: durable task records, admission, worker bind, settlement,
liveness and transcript projection for delegated worker sessions, keyed by an owner ID. Home is
owner `home`; its policy (chapters, wake routing, the `task` tool vocabulary) stays in
[gateway/home](../../modules/home/README.md), whose [tasks.md](../../modules/home/tasks.md) states
the full task contract.

## Owns

- `task-store.ts`: `TaskStore(tronHome, workspace, owner)`, the record and authorization files of
  one owner's namespace (`home`: `state/home/tasks/`, feature marker `home-tasks`), strict
  validation, revisions and durable publication; `TaskRecord`, `TaskWakeEvent` and the result and
  stall wake values the record carries (`taskResultWake`, `taskStallWake`).
- `task-authorization.ts`: standing scopes and one-use grants over that namespace.
- `task-operations.ts`: `TaskOperations`, create, authorize, bind, prompt, settle, reconcile at
  start, resume in place, steer/interrupt/stop, waits, stall sweep, status, list and control rows.
  The owner supplies `TaskPolicy` (target, host memory, model queues, worker choice) and a
  `TaskResultInbox` (where a settled or stalled task is published).
- `task-spend.ts`, `task-lineage.ts`, `task-history.ts`: spend from canonical usage, resume
  lineages and the read-only history page.
- `task-transcript-projection.ts`: the untrusted worker transcript text.
- `host-pressure.ts`, `task-command-sweep.ts`: host load level and per-task command scopes.

## Not here

Worker binding and control (`gateway/delegation`), session runtime (`gateway/run`), Home's wake
inbox, row actions, metrics and tool text (`gateway/home`). No owner other than `home` exists yet;
an owner adds its namespace to `task-store.ts`. The persisted format is unchanged by ownership.

## Verify

```bash
scripts/tron test gateway src/kernel/tasks/task-store.integration.test.ts src/kernel/tasks/task-store.lock.integration.test.ts
scripts/tron test --host mini gateway src/e2e/modules/home/home-task-dispatch.e2e.test.ts src/e2e/modules/home/home-task-continuity.e2e.test.ts src/e2e/modules/home/home-task-subagents-controls.e2e.test.ts
```
