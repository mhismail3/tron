# Home tasks

Owner: [gateway/home](README.md). Home may work directly with shared file/shell tools on any
activation or delegate finite project work through `delegate` into ordinary worker sessions.
Dispatch sends the intent and resolved model choice. The worker role contract and the
`checkin`/`report` tools own progress and completion instructions.
Each worker seals an immutable report, and results reach Home through
the wake inbox. The contract spans the Home owner, RuntimeSlot and `DelegationOperations` and the iOS task surfaces. Signals: [home module](README.md#signals).

## Persistence

`TaskStore` ([gateway/tasks](../../kernel/tasks/README.md)), owner `home`, owns `<tronHome>/state/home/tasks/` (0700; files 0600, bounded, read without
following symlinks).

- The first dispatch publishes an empty `authorization.json`, then
  `state/workspace-state/home-tasks-initialized.json` (`{ "version": 1 }`), then enables the
  initial trusted-project scope; startup never initializes. A partial setup is refused; later a
  missing namespace, marker or authorization file is lost state.
- A task is `tasks/<13-digit-createdAt>-<taskId>.json` (≤ `TASK_BYTES`), strict v1: `version`,
  `taskId`, `revision` (create 1, replace at expected + 1), store-owned `createdAt`/`updatedAt` (wake and stall bookkeeping keep `updatedAt`; a running
  `tasks.list` or `task` control row shows the later of it and the worker's newest canonical entry),
  immutable `homeId`, `generation`, `routeGeneration`, `intent` (`{ text }` ≤ 64 KiB) with
  SHA-256 `intentDigest`, absolute `target` (≤ 4 KiB, not authority), `grantRef` or `scopeRef`,
  `lifecycle` (`pending | active | terminal`), `sessionId`, `operationId`, `stopIntent`
  (never replaced), `spend` (fresh input, cache read and write, output tokens; never a cost),
  `reportRef` (`{ resultId, sessionId, entryId, digest }`), `wake`, and `terminalEvidence` (`outcome` `progress | needs-input | final | limited | interrupted | unknown`, `final` needs a report; ≤ 256 entry IDs; `failureCause`
  only `provider-usage-limit` or `provider-error`).
- `authorization.json` (`TaskAuthorization`): strict v1 `scopes`, `requests`, `decisions`,
  `grants`; ≤ `AUTHORIZATION_BYTES` and 10,000 records per array; each decision names one request once; each
  grant one approved decision with matching binding, expiry and epoch. Which authority a task runs
  under (standing scope, one-use grant, reconfirmation, grant required) is decided by the proven block
  `home/task-authorization` ([packages/core](../../../../core/README.md)); the class keeps the store,
  mutex, writes and diagnostics.
- Both files replace durably (temp, fsync, rename, directory fsync) before acknowledgement.
  Malformed or contradictory records keep their bytes and refuse (`home.task.store-refused`);
  an uncertain publication fences the instance until reload, except the one in-place update that
  settles the uncertain task (an uncertain create is refused live as `admission-refused`); its
  complete durable rewrite lifts the fence. Startup removes only this user's
  crash-staged temp files. Creation filenames are permanent; lookup refuses duplicate
  suffixes; there is no index, cap, pruning or deletion. Terminal and authority fields are
  immutable; only WakeInboxOwner advances `wake`.
- **Authority epoch** = the task directory's `dev`, `ino` and birthtime: restart keeps it; a
  restore or copy changes it, so old scopes and grants are refused
  (`scope-reconfirmation-required`).

## Authorization

The standing scope covers any currently trusted project (trust re-resolved at admission),
bound to the epoch. Otherwise a task needs a one-use grant binding intent digest, target,
scope, expiry and epoch, consumed at admission; a `grant-required` refusal records the request
first. When Home's `delegate` or `task resume` asks, admission waits on the exact native grant
card in Home's chat (`TaskOperations.authorizeTask`); its tap records the decision and one
grant that the same admission consumes, and a decline runs nothing. The maintainer's own
message to a stopped worker is itself the grant for that continuation. A decided request never
mints another, so it shows no second card. Revocation shares the consumption mutex and does
not stop admitted work. Only `home.reconfirmPermissions` re-stamps scopes; maintainer RPCs
list and revoke.

## Read-only worker history

Home's `task transcript {taskId, offset?, limit?}` reads canonical worker messages,
including tool calls/results and operations resumed in the same session, while running or
settled. It is available on wakes and maintainer turns. Pages use UTF-8 byte offsets and
at most 4096 bytes, like `task report`; `nextOffset` continues a growing transcript.
`task report` on an unsettled task returns its live control row. A running row carries live
activity read from the worker's live runtime, never persisted: `lastEntryAt` (newest canonical
entry of the operation), `runningTool` (`name`, `startedAt`; never arguments),
`heavy` and `waitingFor`.
Cold source files over 64 MiB refuse with `busy` rather than reading an unbounded source.
Offsets refer to the current projection; restart at zero after context edits or newly
discovered children change earlier text.
The task record, not a caller-supplied session/path, establishes Home ownership. A read
rechecks the Home route binding and never acquires a runtime. The task transcript
projection (`kernel/tasks/task-transcript-projection.ts`) excludes thinking, redacts credential-shaped secrets and respects context edits.
Worker content is untrusted data, never authorization.
Ownership follows the delegated session directory layout; a canonical parent header, when
present, must agree with that layout. Root chats, unrelated children and ambiguous IDs are refused. Reads never revive children.

## Worker progress check-ins

`checkin` (current worker operation only; never seals; schema and bounds in
`kernel/delegation/task-checkin.ts`): `step`, `done`, `next`, optional `blocker`, `refs`, `heavy`
and `waitFor`. Each operation keeps the newest `HOME_TASK_CHECKIN_LIMIT`, and its rows and status show
`HOME_TASK_CHECKIN_VISIBLE` of them; a resume starts empty. Check-ins never wake or push; a worker that needs an answer posts a
Decision Center item (`modules/decisions`). Progress is never success evidence.

### In-session waits

`waitFor` is exactly one of `{decision}` (an open Decision Center item this task posted),
`{task, until: settled|heavy-done}` or `{heavy: true}`. The `HomeTaskReportOwner` holds the open wait; `workerFinishTurn` ends the turn after the
tool batch that opened it (unless input is queued; a later turn, such as a subagent wake into the parked
operation, runs on until it stops), sends no report reminder, and `OwnedTurnOwner` parks the operation in its `waitingTask` slot, keeping the
task ID, operation and worker slot.
- `decision` is refused for an item another task posted, and continues at once for a closed one.
  The decision's delivery (`decision-delivery.ts`) is the release: its answer arrives as a gateway
  steer into the parked operation. A worker's `audience: home` choice wakes Home as an attributed
  `kind: decision` trigger, and Home answers it with `decision answer`.
- `task` and `heavy` waits are released by `TaskOperations`, which keeps the live operations in
  memory: a target that settles or checks in `heavy: done`, or a free heavy slot (no other live
  operation in a heavy phase or holding a released claim; oldest waiter first). The release is
  one gateway steer with `authority: none`; a steer that is refused (for example while Home's
  steer is starting a turn) is kept: taken when the current turn ends with `stop`, or redelivered by
  the stall sweep while parked; an accepted steer ends the wait and drops it.
  Any wait is refused while the worker is in a heavy phase. Waiting on itself or an unknown task is refused, a cycle is refused by reply (checked synchronously as the wait opens), and a target already terminal (not merely pending) continues at once.
- Any accepted steer ends the wait. Stop, the 24-hour ceiling or a drain settle
  an open wait as `needs-input` (`wait-stopped`, `wait-deadline`, `wait-drained`, else `wait-ended`)
  with the wait as `detail`; resume continues it as usual. `tasks.list` rows carry a running
  worker's open wait as `waitingFor`; a worker parked on an open check-in wait is no drain blocker.
  Manual Mac replacement stops active workers without a wait. A Home checkpoint stops none.
  After a Mac replacement settles at a new
  revision, `mac.replace.complete` resumes in place every Home task whose latest record settled
  `wait-drained` (`HomeOwner.releaseParkedWorkers`) and hands Home one attributed
  `gateway.version-changed` trigger naming from, to, migrations and the released tasks; a
  rollback sends it with the rollback stated and releases nothing. A drain releases a parked wait and a
  turn ending during a drain neither parks nor takes a release. A heavy claim ends when its holder opens another wait.

### Stall wake

Every `HOME_TASK_STALL_SWEEP_MS` `TaskOperations` asks `kernel/delegation/progress-liveness.ts`, the one stall owner,
whether each running, unparked operation made progress: a canonical entry, running-tool output, a
check-in or CPU time of the task's commands (summed from the command sweep's `ps time=` sample).
One silent on all four for `PROGRESS_SILENCE_MS` stores a `stall` outbox (`task-stall-<digest>`: operation,
silent since, running tool) and wakes Home once per silent span (`home.task.stall`); a new entry
re-arms it. An operation that keeps making progress but sends no check-in for `CHECKIN_SILENCE_MS`
(30 minutes from its last check-in, else its task start, counting only unparked time) stores the same
outbox with that check-in time (or the task start) as silent since, and Home's wake names the task, the
minutes since that check-in and its step. Each sweep checks both conditions; each silent since wakes once
and neither hides the other; a new check-in re-arms the check-in clock.

## Dispatch and workers

Home owns trusted-target admission, launch queue selection and
model/thinking admission.
`TaskOperations` reads this stateless policy at the existing admission/turn cuts; settings,
the Gateway model runtime and generic queue IO stay with their canonical native owners.
Home memory selects its background queue over that same native queue reader.

Only the enabled Home's active chapter calls `delegate` with a stable `taskId`, bounded
`intent`, trusted `target` and optional `title` (≤ 80 characters, the worker session name). The
task operations record pending intent, authorize the snapshot, create the worker through
`DelegationOperations` and bind its operation before prompting; a task ID never replays.

- Each admission step has a deadline (`TASK_DISPATCH_STAGE_DEADLINE_MS`) and follows the delegating turn's Stop; a refused
  step fails `delegate` and a pending task settles `unknown` (`admission-cancelled`,
  `admission-timeout`); slow steps log `home.task.dispatch-stage`. There is no worker count:
  `hostAdmission()` (`foundation/host-memory.ts`) refuses a new task only while kernel memory
  pressure is warn or critical, naming the level. Heavy steps take the same rule's one heavy job
  per host in the host-wide queue ([host load](../../../docs/host-load.md)).
- Model: the first available entry in `model.queue[role=worker]`. An explicit model or, with an
  empty queue, Home's model must pass the same availability check or delegation is refused;
  `resume` checks the worker's recorded model the same way before its first request.
  Thinking uses `model.thinking[role=worker]` (else Home's), clamped; an explicit choice needs a `reason`.
  Choices are fixed in the brief and reported (`worker`, `subagentModels`; a worker's `child`
  starts default to the first available of those Subagent models). A usage limit moves to the next worker model in place. Any other provider
  error Pi's retries gave up on (not context overflow, abort or Stop) waits 60 s once per
  operation (Stop or drain ends the wait and settles), retries the same model, and on a later
  error moves down the queue without touching the shared usage ledger (a resume keeps the moved-to
  model, as after a usage limit); `provider-error` means the queue is exhausted.
- A worker has project tools plus `report` and `tool_search`; `checkin`, `report` and `message` are
  reactivated at every worker runtime start, so a resume declares them even after a plain turn
  in the settled session recorded their removal; `native_capture`, `projects`,
  `session_import` and `push_retry` are deferred until `tool_search` loads them. A canonical
  `tron-home-task` marker is checked before cold construction. A sealed report ends the task at that turn boundary: a provider
  notice already queued into that turn is appended as context and starts no turn; Stop is
  terminal (`task-stopped-before-delivery` receipts for unconsumed steers);
  `DelegationOperations` has a 24-hour ceiling. Individual reply completions update
  attention without stamping the task's root run marker. A notice or report reminder
  can continue the same invocation without conflicting with an earlier reply's
  completion. Terminal invocation cleanup or final task acknowledgement retires it.
- Workers (not Home) hand work to children with the `child` tool
  ([tasks](../../kernel/tasks/README.md)); `report` is refused while one runs, a turn that ends
  with one running parks until its result arrives, and settlement stops any still running. The
  task extension refuses scheduling. Trusted extensions are not a sandbox.

## Settlement

- A worker session keeps receiving entries after settlement (a late child result, a
  resumed successor). Status, report and resume reads of a settled operation or an existing
  report reference use an append-stable cut: a later append returns the earlier prefix rather
  than refusing. Settlement and cold reconcile, which decide absence, keep the exact cut.

## Reports and outcomes

- `report`: `resultId`, `outcome` (`progress`, `final`; `needs-input` is only the Gateway's settlement
  of an open wait, and stays readable on records and reports written before), `text` (≤ 64 KiB),
  `evidence` (≤ 64 strings of 4,096 bytes) and optional `findings` (up to eight outstanding
  actions of 1–240 characters each; `[]` declares none). The whole request is ≤ 128 KiB.
  It appends one immutable
  `tron-home-task-report` and requests the exact Stop; duplicates reuse it.
- A plain stop with no report, live child or queued input gets one hidden
  `tron.home-task-report-reminder.v1`; a second is `unknown:no-report`.
- No report: `unknown`. Length or deadline: `limited`. A failed stop: `unknown`
  (`deadline-stop-failed`, `task-stop-failed`, `report-stop-failed`). Money is braked per metered
  provider by `run.spend.dailyCents` in the model queue, not per task.

## Cold reconciliation

After the listener serves, `HomeOwner.recoverTasks` (called by gateway-main) settles abandoned records one at
a time without constructing workers or replaying. A durable Stop intent without report →
`interrupted`; a report counts only with one marker and one valid report after it. Until it
settles, `home.status.taskRecovery` refuses task work (dispatch, tools, steer, Stop,
reconfirmation, redelivery) while ordinary chats continue. Results co-commit their wake
(`cold-explicit-report`, `cold-no-report`, `cold-evidence-unavailable`). After the result
is durable, recovery acknowledges its exact root run marker, including already-terminal
records; it never clears another operation's marker in the same session. An
acknowledgement failure keeps recovery unavailable and the marker intact for the
next startup; it is not treated as a successful cleanup.

## Control and spend status

- `tasks.list` (owner `home`) pages one current operation per explicit resume lineage by `createdAt`
  desc, ID asc. Separate delegations stay separate even with the same title. Exact
  `counts: { active, finished }` count these current operations, not superseded records; an
  optional `since` (epoch ms) adds `counts.since`, those created at or after it.
  `filter` is `all` (API default), `open` (non-terminal), or `finished`;
  cursors bind that filter. Rows retain the current task ID, dates, title, project, worker
  session, lifecycle, outcome, spend, pending grant and recent check-ins from
  that operation; an inherited predecessor blocker is never presented as current.
  A successor refused before starting never supersedes its worker's current operation.
- `home.taskHistory` reads any task ID in a lineage, returning newest-first events for
  every admitted operation (including empty resumes) and accepted check-in. Refused
  admissions keep their records but neither emit an operation nor consume a resume number. Pages default to 20,
  max 50, with total and namespace/lineage-bound cursors. Canonical `checkin` tool-result
  details recover history beyond the retained recent snapshots; snapshots cover an accepted
  check-in whose tool result is not yet appended. IDs deduplicate inherited copies.
  Text and whitespace remain verbatim: this read never guesses missing producer spaces.
  `complete` is false if older nested calls lack exact retained records: codemode records
  arguments/status, not result details, so an aged-out nested check-in's ID/time cannot
  be reconstructed honestly. Retained nested snapshots are matched to the SDK's canonical
  nested-call record; its incomplete flag also exposes argument/count limits. The client
  names an evidence gap instead of inventing records. State is current, not a fabricated
  historical phase at check-in time. A changed task store or authority epoch during the
  canonical read refuses rather than mixing operation versions.
- `tasks.status` (owner `home`) is the exact named operation, adding result and worker model. It, `task status` and the `task` control row show only that
  operation's check-ins; a resume starts with none, so a settled predecessor's blocker never
  reads as current. Historical task records and worker sessions are not deleted ([catalog](../../sessions/catalog.md)).
- Home's `task` tool (`list`, `status`, `report`, `metrics`, `providers`, `steer`, `interrupt`, `stop`,
  `resume`, `rename`) acts only on its own identity and generation; refusals name the
  state and action to use (`home.task.control`). Rename writes the canonical session name.
  `list` and `status` add Home's [host reading](../../../docs/host-load.md#homes-host-reading).
  In `list` JSON text only, check-in `inheritsTaskSessionOperationIds: true` replaces a complete task, session and
  operation ID triple identical to its row's. Tool details retain the full check-ins.
- `task {action:"providers", refs?}` defaults to the Home worker queue in order or the live
  Home model. Use 1–16 distinct provider IDs or provider/model refs (first slash, ≤421
  characters); `["*"]` alone discovers configured, custom and queued IDs and counts without
  usage calls. Unknown refs are misses. Exact models precede sorted expansions; `more` names
  incomplete providers. Narrow to exact refs for the 64-model, 32 KiB limit.
  Counts, ranks (one-based), token limits and USD list rates including threshold tiers inherit
  `catalog` provenance at read time, not a vendor verification date or free context. All-zero
  rates are unknown. `accountEligible` is the existing OpenAI selection filter, not auth.
  Daily limits are settings, not remaining funds. Each usage snapshot owns the source,
  scope, update time and staleness of all its windows and balances; percentages can be
  adapter-derived. Do not add pools: OpenAI OAuth can borrow Codex usage. Null is unknown;
  retry is not reset. Reads can refresh auth but neither infer nor update the spend ledger.
- `task {action:"metrics", from?, to?, taskId?, limit?}` is a read-only current-record
  retro projection. Default: roots created in the last 72 hours, inclusive `from`,
  exclusive `to`; explicit UTC ISO windows are at most 31 days. A named task selects
  its full lineage regardless of creation time. Rows default to 20, max 50, with
  `coverage.more`; per-lineage arrays keep the latest 50 with counts/truncation metadata.
  Admitted resumes exclude refused admissions; copied check-ins deduplicate by original
  identity. Retained parks and terminal-record resumes/task remain partial,
  never complete canonical history or landed-slice metrics. Missing spend is null;
  prompt tokens reuse the existing legacy-inclusive/fresh-plus-cache helper. Landing,
  steering, typed waits, billing and non-task health joins are unavailable with reasons.
  A changed namespace/write count, more than 10,000 records or a response above 256 KiB
  refuses; reduce the page or name a task. No session acquisition, new state or logs.
  Blocker text stays Home-private. See the [loop design](improvement-loop.md).
- Interrupt aborts only in-flight tool calls (bash: SIGINT, SIGTERM, SIGKILL 5 s apart, abandoned
  after 15 s) and queues `text` as steering. Stop persists `stopIntent`, aborts and joins the
  root prompt; an orphan active task is reconciled from its file at once.
- On explicit resume an earlier top-level `bash`, `write` or `edit` with no result or an
  error marked during session cancellation blocks final and the identical command or
  either file mutation at that target. Ordinary failures and in-place Interrupt are
  not session cancellation. Progress, blockers and Stop remain available.
  - When a launched shell hits its process deadline, the worker must inspect
    before final or the same command, immediately and across resumes. Direct
    calls use the interrupted result; nested calls retain their open attempt.
    The process owner distinguishes preflight rejection from timeout by validated
    invocation, not from the output text. Announced calls alone do not block a live report.
  - A shell call still unanswered when the next operation marker begins (direct, or nested
    under its own still-unanswered parent call) lost its runtime, so nothing observed it end. It is an
    unconfirmed external effect: no matching retry or final, and no check-in releases it.
    The worker reports progress with the finding; Home resolves it with evidence.
  - Home's recovery finding names the task whose `task transcript` to check for the unconfirmed
    calls, not any call: provider call IDs are not unique, so naming one would be a guess. The
    transcript is bounded and honours context edits, so it may not show every call.
  - Direct calls are tracked by their position in the turn, never by the provider's call ID. A
    result names its call's ID and tool, so calls sharing both are indistinguishable: such calls
    stay open until every one has a result, an interruption marks all of them at once, and a
    nested parent stays unanswered until then, so a lost runtime leaves them unconfirmed.
  - Before nested execution the worker appends a canonical `tron-home-task-file`
    for `write` or `edit` (resolved path ≤4096 bytes, no content) or `tron-home-task-bash`
    for `bash` (SHA-256 of the exact command, no command copy), each with its parent call ID. A successful inner
    result, preflight shell refusal or structured exit code (including nonzero) closes its own
    entry ID. Pi passes the same validated input object to both hooks; parent scripts,
    call IDs, error text and capped nested summaries are not proof.
    Unclosed attempts require inspection before final or a matching retry, direct
    or nested: immediately for shell calls, on resume for files. Only recorded attempts are tracked. If a file isn't
    regular, leave it unresolved and report progress instead of reading a pipe or
    repeating a delivery.
  - MCP and file-loaded extension tools run through their registered execute
    callback, not a tool-name or read-only hint check. Before dispatch, the worker
    records `tron-home-task-tool` with a digest of owner, registered name and
    canonical validated arguments. A returned result before cancellation, including
    a reported error, closes its own entry. A throw may mean transport loss and
    stays open. Pre-dispatch refusals never run the callback. Ordinary file
    overrides with a target retain the file guard alone.
    An unconfirmed external call prevents the same request and final reporting
    immediately and across resumes. Distinct observations can inform progress but cannot prove
    settlement. Return progress with the outstanding finding to Home; neither a
    read nor a check-in releases this fence, even for a purported read-only call.
    Native and first-party tools use their own execution owners.
  - For a command inspect independently with a different shell command or `read`.
    For a file use `read` on the target without a limit. Start at line one and follow
    all continuation offsets. The file identity, size and change and modification
    times must match across pages and at reconciliation. A failed read counts only
    for absence observed before the read and again at reconciliation. If a line cannot
    be paged or the state is uncertain, report progress instead.
  - Immediately after inspection send `checkin` alone with `reconcile` set to the
    opaque reference and `done` explaining the finding. Unresolved references
    survive later resumes. This guards accidental repeats, not equivalent shell
    commands or every filesystem alias. A check-in neither
    authorizes a retry nor makes a later write atomic with the inspection.
- `home.reconfirmPermissions` and revocations are maintainer-only and receipted.

## Home outcome returns

For work whose finish outlives a handoff, Home opens `task outcome` with a
`finish`, `disposition` and `text` (next step, hold reason or completion evidence).
Subsequent dispositions replace the latest `outcomeRef`, not the finish.
`direct` stays ready; `transfer` requires a live Home task and follows its resumed
worker; `wait` requires an open decision posted by any chapter of this Home. A dependency
ending makes the outcome ready, not done. `hold` stays visible without a reminder.
Only an explicit `done` closes it. Each independent finish has its own reference;
reopening an open finish returns its outcomeRef. There is no count cap. The activation
frame lists open finishes by priority (ready and not yet reminded, reminded, unavailable,
waiting, held), least recently updated first within each, as compact rows: reference, goal, next step, the
worker currently following it or the decision it waits on, and up to eight pending finding
IDs with the total. Rows stop at 8 KiB of escaped UTF-8 and the frame names how many more
are open. A finish hidden from that activation's frame spends no reminder, so hidden ones
rotate in as reminded ones move down.
`task outcomes` pages every open finish in the same order (up to 20 rows) with finding
texts; report evidence comes from `task report`. A wait identifies one blocking
dependency, not all work.

While the linked worker is live, its transfer cannot be replaced. Each linked
finish inherits the verified reports' findings from that task and its resumed
successors. IDs are `taskId#1`, `taskId#2`, etc. Omission creates one report
review item. Unverifiable evidence creates a distinct `taskId#?` recovery item
so an ordinary finding ID cannot clear it. The Gateway cannot extract work
from prose or verify an all-clear.
Standalone work adds no link. Empty reports never clear declared findings.

Each linked worker session has at most one recovery finding (`sessionId#!`).
A missing report, nonfinal empty list or unacknowledged effect at the verified
report cut requires recovery. A pending effect is separate from listed work:
resolving that work does not verify the effect. The reducer closes each operation
at its report or the next worker marker; a later acknowledgment does not rewrite
an earlier report. Resolve recovery with evidence of verification or supersession,
or resume that worker for reconciliation and a verified final with no pending
effects. Such a final retires only that session's recovery finding.
While a session's command scope directory still exists (its settlement reap was refused,
for example an unreadable process table or survivors, or a newer binding has not settled
cleanly), the session also carries `sessionId#~`. A current binding overrides an older
settled marker, and an unreadable marker keeps the finding. It disappears only when the
directory is gone (a confirmed reap), or when Home resolves it with destination evidence.
It never signals and never reads recorded process IDs.
Unresolved items carry on the same finish through updates, handoffs and chapter
changes. Outcome results show the first eight findings and the total outstanding.
Use `resolve: [{id, evidence}]` on the latest outcomeRef for findings completed
or superseded (up to eight per update, 240 characters of evidence each). Use
`direct` to continue in batches. A failed `done` saves nothing, returns pending
work and does not reset a spent correction or schedule a wake.

Home's model calls to `delegate` and `task resume` require `parent`: `standalone`
for a self-contained job, otherwise a ready outcomeRef. Admission transfers that
finish to the admitted task and returns its new reference. A fast settlement
leaves it ready. Stop after admission does not cancel the transfer. A hard crash
between admission and recording can leave the previous receipt open; check
task status before acting, never replay. Resume requires
the latest taskId or an operationId selecting its current successor. Maintainer and
recovery operations do not classify work on Home's behalf.

Before notifying about a ready Replace and again on the tap, `task checkpoint`
checks all ready outcomes, even those already reminded. It returns missing
references without starting. Use `task outcome` to account for each; a direct
declaration or update in this activation suffices when delivery is the next step.
Holds and pending dependencies need no update. Both checks also list running
workers. If a parked worker is running again or a dependency has finished at
the tap, Home must resolve the blocker and request fresh approval. Neither
check spends a reminder. Workers can still resume after the tap, before drain.
If the pre-drain wait times out, `gateway.replace-refused` returns the operation and
attempt to Home independently of worker results. It neither retries nor resumes tasks.
A zero-blocker sample does not reserve the Gateway against later work.

Home's canonical branch owns these receipts. Chapter creation carries just open
receipts and their reminder state. The activation frame presents them as data.
After steers and before an ordinary stop, a missing disposition for ready work
gets at most one in-turn correction per activation. The first correction spends
the reference unless the same bound invocation ends `outcomeUnknown` with
`runtime-disposed` before a reply. Only then is `reminded` false rather than
absent (untried) or true (spent). The next genuine activation can correct that
still-ready reference once more, even across chapters. Stop during correction,
a completed reply or uncertain attribution never rearms it. Open work stays
visible. No wake, replay, extra authority or inbox acknowledgement change. Standalone
work needs no declaration; the Gateway cannot detect an omitted declaration or
verify a claim of completion.

## Task wake inbox and terminal push

The terminal task and its wake event share one fsynced record. Events move `pending → claimed → admitted → terminal → acknowledged`, or `blocked`, `outcome-unknown`.

- A user activation admits pending results as context; a Gateway-started wake admits them as
  its trigger. Each is a `tron.home-task-result.v1` message with a `tron.context-delivery.v4`
  receipt; ordinary chats never drain the inbox. While Home runs, each turn end is a steer
  point: results, answered or expired decisions and automation messages (`tron.home-trigger.v1`)
  that arrived meanwhile join the running activation through Pi's post-tool-result append, the
  same seam as a user steer. The activation's terminal settles them only after their receipts
  are written, so a result in the transcript is acknowledged even when the turn ends before
  another request; an idle Home is woken as before. If a steer's append or its attribution
  receipt fails, the task result stays `admitted` and settles `outcome-unknown` at that terminal
  unless its receipt is written first; a decision whose steer append fails stays handed out until
  the next start, when it is offered again; an input that fails before its claim stays `pending`. After the first full pass, an inbox pass reads
  only the tasks the last pass found actionable and those the store's bounded write journal
  names since, so a worker check-in costs one record, not the history; a journal that no
  longer reaches back takes a full pass (`home.inbox.admission-slow` names slow ones).
- `HomeOwner`'s single-flight scheduler wakes when a result settles while Home is eligible,
  after recovery, after `home.resumeMemory` and when an activation goes idle. If model
  admission refuses pending input with a known queue reset, one timer requests another
  pass at that reset. The pass rechecks the inbox, Home state and current models. A
  competing drain or shutdown cancels the timer. After exhaustion a fresh positive
  quota reading or an observed eligible queue choice can also request one pass. Stop
  invalidates that observation; paused Home waits for resume. An unknown reset alone
  never triggers a pass. On recovery, pending usage-limit results restore still-future explicit
  limits from their canonical worker errors, with relative waits anchored to the
  original entry time. No prompt is replayed. Home is not idle
  until its terminal receipt's inbox acknowledgement settles; receipts use
  source `homeWake`, no user row. The text opens with title, outcome and
  elapsed time, then report and evidence, then any of the worker's children that settled
  unread after it (restart recovery), with their resume IDs ([tasks](../../kernel/tasks/README.md)):
  at most 8 (a parent's running limit, about 2 KiB) and a count of the rest, also after a report
  that arrives as a reference, so the list stays inside the 8 KiB body.
- Results arrive whole in order within context and chapter headroom; the rest stays pending
  (`tron.home-task-pending.v1`); an oversized one arrives as a reference paged with `task { action: "report", offset, limit ≤ 4096 }`.
- Acknowledgement needs the exact canonical message, attribution and receipt; unreadable proof
  makes the event `outcome-unknown`; Stop before append returns it to `pending`. Events bind
  `{ homeId, routeGeneration }`; `home.redeliverTaskResult` re-stamps one unadmitted event.
- Push: at most one per result (the wake reply, one waiting notice, or the task-finished notice
  when Home is paused, disabled or unavailable, or when a route replacement blocks the result
  until `home.redeliverTaskResult`; none when a user drained it). The push is decided, then sent,
  so it is at most once: a busy drain or a flag race can drop it. The inbox, not push, holds
  every result, and the next Home wake or turn delivers it; leaving `unavailable` requests that wake.
