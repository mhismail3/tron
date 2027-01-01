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

  A record may carry an immutable one-line `title` (at most 80 characters): a child's `start` title. Display is the record's title, else the worker session's name,
  else the brief's first line. Directories are 0700 and files 0600; a marker holds `{"version":1}`. Every record read
  lstats the file; a validated record is remembered per path (process-wide, oldest dropped past 64 MiB of file bytes) and
  served as a copy only while its dev, inode, size, mtime and ctime are unchanged, so a write by any process, a replacement
  or a mode or owner change reads and validates the file again. A record is remembered only when its identity is the same
  before and after the read. Session records share the 64 MiB but are dropped before any Home record, and one is
  remembered only when read again at an identity already seen (a second parse) or when it replaces a remembered copy, so
  a one-pass read of every parent's children retains no record. The seen identities (path and identity only) are bounded
  by the same 64 MiB of the files they stand for, the most the remembered tiers could hold; past it the oldest are
  forgotten and those children parse on each read, as an evicted record would. A full scan hands each record its
  inspection validated to its own yield when the identity is unchanged, so it parses each child once; that handoff is
  bounded at 64 MiB of file bytes per running scan.
  The namespace checks run on every operation as before. A session namespace is
  created on that parent's first child start, never before. A session record's wake route
  generation is 1, and its worker marker carries `parentSessionId` in place of `homeId` and
  `generation`.
- `task-authorization.ts`: standing scopes and one-use grants over that namespace.
- `task-operations.ts`: `TaskOperations`, create, authorize, bind, prompt, settle, reconcile at
  start, resume in place, steer/interrupt/stop, waits, stall sweep, status, list and control rows;
  `resultText` (the report text, else the operation's last assistant message), `spendTotal` (canonical
  usage over every record) and `whenSettled` (resolves when a task is terminal).
  Before binding the worker, reserve its first prompt’s work and preflight together.
  Drain waits for that one brief; it does not admit a new dispatch, steering or replay.
  A failed bind or early prompt rejection releases the reservation. Stop still cancels the brief.
  The owner supplies `TaskPolicy` (target, host memory, model queues, worker choice) and a
  `TaskResultInbox` (where a settled or stalled task is published).
- `task-spend.ts`, `task-lineage.ts`, `task-history.ts`: spend from canonical usage, resume
  lineages and the read-only history page.
- `task-transcript-projection.ts`: the untrusted worker transcript text. A live worker pages its
  in-memory branch; an offline one is streamed twice per page (branch and context edits, then the
  page), holding only entry IDs (at most 200,000, 16 MiB of ID and parent text) and context edits (at
  most 4 MiB) rather than the
  file; past either bound, or with a missing or out-of-order parent, it refuses without a retry.
  Each page costs a full read; if the two reads' content digests differ, it refuses as a retryable
  conflict.
- `child(action: "review", intent: packet)` is a blocking text completion for a trusted, non-child
  caller. Supply the whole packet (1–65,536 characters); paths are text. Unlike `start` with
  `read-only` (a tool-name list, not a filesystem boundary), the model receives only a fixed
  instruction and the packet. No worker, tools, history, discovery, wake, task ID or resume.
  An optional `model` (provider/id) is the whole queue for that review: if it is unavailable the
  review fails rather than falling back. Otherwise the parent's fixed subagent queue wins over
  global; empty uses its current model, subject to the same queue checks. The model usage ledger attributes the call to the parent. Stop cancels
  the request. Only complete text is returned, prefixed with `On <provider/id>:` naming the model that
  answered; thinking is omitted and tool calls are rejected.
  The packet and answer remain part of the calling conversation.
- `child-tasks.ts`: `ChildTasks`, one `TaskOperations` per parent session. A child's result is its
  last assistant message (outcome `final`, reason `last-message`); children skip the task contract,
  `report` and `checkin` on purpose, and a child that needs an answer ends with the question and is
  resumed. A child's session projects `background` (off the dashboard; its parent's Tasks opens it):
  the registry learns it at creation and from each parent's record recovery. `existing` returns a parent's `TaskOperations` only when its namespace already exists, so a
  read never creates one. `start` and `resume` either block until the child settles and return its result, or with
  `wake: true` return at once and wake the parent with the result. `wait` takes child IDs or `all`
  (every running child and every unread result) and returns their results. Every result (the tool's,
  `wait`'s and the wake) names the model the child last ran (` on provider/id`; `details.model`, `null`
  before any model change) and `details.durationMs` (record creation to last update), so a queue
  fallback shows without prompt text; `steer` (authority
  `task`, from `worker`) and `stop` act on one child. A child cannot start children; at most 8 run
  at once per parent (`TaskPolicy.runningLimit`); its folder must sit inside the parent's trusted
  project; it runs the requested model (refused unless available in the Subagent check), else the first available `model.queue[role=subagent]` model
  (the parent's fixed task queue when it has one, else the global queue; that queue becomes the child's
  own worker queue, so a usage limit moves it along), else the parent's model, with the parent's
  thinking; `tools` is `read-only` (`read`, `grep`, `find`, `ls`) or `inherit` (the parent's active
  tools minus `child`, `checkin`, `report`), set as its tool list and refused at call time otherwise; a resumed child
  keeps its list. `stopChildren` and the start signal stop them; stopping the parent session's agent
  operation (`RunAbortOwner.abort`, kind `agent`, through the registry's `stopChildren` hook) stops every
  running child of that parent once the abort succeeds: a user Stop, a chapter-limit or automation cancel
  alike, since each ends the parent's operation; a child still in admission is stopped once it binds. Once Gateway
  shutdown requests work cancellation, `stopChildren` stops nothing, so restart recovery wakes the parent. A refused (stale) abort
  stops nothing; a failed cascade is a `child-stop-failed` session diagnostic. A child settled by Stop
  (reason `task-stop`) is acknowledged without a wake, so a stopped parent is not prompted again. A parent's first child start creates its namespace and, as Home's first task does,
  writes one standing `all-trusted-projects` scope when that child namespace has none yet (a migrated namespace has none, so its first child start adds it) into that namespace's `authorization.json`; the
  child policy's `canonicalTarget` refuses any folder outside the parent's trusted project, so the
  scope reaches only what the parent itself may touch. Child owners record no Home worker
  attribution or attention and run no stall or command sweep timer: a stall wake is Home's
  attention signal, settlement reaps a child's commands, and a parent's completed record recovery
  reaps the scopes of children that settled while the Gateway was down. Home's command sweep reads only Home's records, so it
  skips a running child's command scope: a child's commands are not reaped mid-run and its CPU
  counts as non-task in the host-load flag. `hostMemory` is the composition's sampler, as Home's is.

  A child record's `wake` says whether its parent has read the result; it uses only Home's states:

  | State | Meaning | Next |
  | --- | --- | --- |
  | `pending` | Settled, unread | `acknowledged` when a blocking `start`, `resume` or `wait` returns it, or the parent resumes it; `claimed` when the parent is idle and nothing holds the child; stays `pending` while its parent is a settled Home task worker |
  | `claimed` | A wake prompt `child-result-<sha256(taskId)[0..32]>` is being admitted to the parent | `acknowledged` once admitted; `pending` (delivery cleared) if admission failed or, at recovery, the parent has no start receipt for that operation |
  | `acknowledged` | The parent has the result | none |

  `delivery` names the parent session, that operation, generation 1 and the digest of the wake text;
  a result a blocking `start`, `resume` or `wait` returned names operation
  `child-wait-<sha256(taskId)[0..32]>` and the digest of the returned text (an empty text for a
  resumed result). `wait` holds a child before reading it and the inbox checks the hold again after
  reading the result text, so only a parent turn starting between that check and the claim can see a
  result both ways. `push` stays `pending` (children send no push). So a result wakes its parent at most once, across
  restarts too.

  Restart recovery: at Gateway start `ChildTasks.recover` opens every parent under
  `state/session-tasks/`; a child still running is settled from its canonical evidence (no replay)
  and its parent is woken with that settlement and the `resume` IDs, so the parent decides whether to
  resume it. A parent that is a settled Home task worker cannot be woken: its child's wake stays
  `pending`, and `unread` (every settled child with a `pending` wake, except `task-stop` and
  `admission-*`) lists it in that worker's Home task result, with its outcome, reason and child
  session, so Home resumes the worker, which reads it with `child wait` or continues it with
  `child resume`. Home's result reads `unread` when it is admitted, after the child namespace's
  recovery, so startup order does not matter.

  A maintainer message to a settled child session resumes that child through its parent's
  `ChildTasks.resume` (its marker names the parent); the result waits in the parent's inbox. A parent
  that has ended (missing or a settled Home task worker) refuses the message and names the parent.

  A parent's snapshot projects `liveCount` as `runningChildTasks` (absent at zero); a child's start
  and settlement republish the parent's live snapshot, so the iPhone's Manage Session Tasks row and
  chat button follow it without a read.

  A parent that is a Home task worker: its `report` is refused while `liveCount` is above zero, a
  turn that ends with a running child parks the task like a `checkin waitFor`, a wake result is
  admitted as a wake (`subagentWake` ownership, which leaves the task's own `waitFor` in place) into
  the running or parked task turn (a stopping worker acknowledges it without a wake; a settled one
  leaves it for Home's result, as at restart), and settlement
  stops every child still running before the evidence cut (a failure is a `child-stop-failed`
  session diagnostic). A child stopped by `child stop` or a cascade is acknowledged without a wake;
  one stopped by another owner (the maintainer's `tasks.stop`) wakes a worker parent, so a parked
  turn never waits on a child that will not report.
- `child-tool.ts`: module `tron-child`, the model-visible `child` tool in every ordinary session
  (Home keeps `delegate` and `task`): `start` (blocking, or `wake: true`), `wait` (`taskIds` or
  `"all"`), `status`, `list`, `steer`, `stop` and `resume`, each scoped to the calling session's own
  namespace by its session ID; controls take only a `taskId` and read the operation from the record.
  Workflow scripts and parallel or chain modes do not exist. No session offers `subagent`, `subagent_supervisor` or `bg_wait`.

  Home's command sweep stays on Home's records on purpose: settlement and `recover` already reap a
  child's commands, so reading every parent namespace each minute would add a directory walk per
  parent to save only the host-load attribution of a running child's CPU.
- `task-owners.ts`: `TaskOwners`, the `tasks.*` RPCs keyed by `TaskOwnerId` (`home` or
  `session:<parentSessionId>`): `list`, `status`, `report`, `transcript`, `wait`, `spend` (reads) and
  `steer`, `stop`, `resume` (receipted mutations, from `maintainer`). An owner reaches only its own
  namespace: a session with no namespace lists nothing, spends nothing and answers `not_found` for any
  task, and an invalid owner is `invalid_request`. Home's owner goes through `HomeOwner.taskPort()`: its task
  recovery fence applies to every call and its resume policy to `resume`; `steer` is the maintainer's
  steering and `stop` joins the worker's settlement; a child resume is wake mode. `report` is the
  settled result text (Home's report text, or a child's last message); `wait` waits for 1 to 8 named
  tasks to settle (`TaskOperations.whenSettled`) without acknowledging a child's wake. iOS, the
  terminal chat client and `tron_mac_replace.py` read and control every owner's tasks through
  `tasks.*`. `home.taskHistory`, `home.taskPermissions`, `home.revokeTask*`,
  `home.reconfirmPermissions` and `home.redeliverTaskResult` stay Home's (route, check-ins,
  permissions). Interrupting a worker's in-flight tool calls is Home's `task` tool action only; no RPC
  interrupts a task.
- `host-pressure.ts`, `task-command-sweep.ts`: host load level and per-task command scopes.

## Not here

Worker binding and control (`gateway/delegation`), session runtime (`gateway/run`), Home's wake
inbox, row actions, metrics and tool text (`gateway/home`). Home's persisted format is
unchanged by ownership.

## Verify

```bash
scripts/tron test gateway src/kernel/tasks/task-store.integration.test.ts src/kernel/tasks/task-store.lock.integration.test.ts
scripts/tron test --host mini gateway src/e2e/modules/home/home-task-dispatch.e2e.test.ts src/e2e/modules/home/home-task-continuity.e2e.test.ts
```
