# gateway/home

Profile reading/sorting mechanics belong to `home-profile-tool.ts`, and task inspection/control mechanics to the task description in
`tron-home-extension.ts`. Home's role text keeps purpose, authority and safety limits;
these tool descriptions carry their parameters and operational steps.

## Purpose

Tron Home: one opt-in persistent conversation per Gateway installation (`~/.tron` and
`~/.tron-dev` each own one), split into physical chapters, with its own runtime profile,
request seam, recent-conversation window, learned profile and delegated tasks. Ordinary sessions are
unaffected by every rule here.

## Owns

Home composes K5's `TaskWorkerControl`, `TaskControlRefusalReason` and
`TaskWorkerDiagnostic` contracts. Its broader diagnostic union retains authorization,
store, transition, inbox and pressure policy records; native frames use only K5 records.
The task record and operation core is [`gateway/tasks`](../../kernel/tasks/README.md), owner `home`;
its `TaskOperations` uses the registry-owned DelegationOperations shared with
automations for worker creation/resume and cross-session steer/stop/interrupt. K5
owns acquisition/control orchestration; Home retains authorization, ledger and wake
policy, not native tool-interruption wiring or a second delegation instance.
Native change cards wait in the requesting turn and consume the paired tap through
`extension.respond`'s canonical receipt; Home owns no approval outcome outbox.

`home-task-worker-choice.ts` owns Home queue roles and authenticated model/thinking admission over
canonical native reads. Tasks and the wake inbox: [tasks.md](tasks.md). Host load:
[task command scopes](../../../docs/host-load.md#task-command-scopes).

## Contract

Home uses the standard [`schedule` tool](../../automations/README.md) and Automations UI.
It may manage authorized automations without interactive confirmation on every
activation; task workers cannot mutate them. Use finite expiry and pause/delete when done or
blocked. Triggers never approve settings, trust, profile changes or grants.

### Designation and chapters

Home receives the canonical native `SessionOperations` implementation, not a
Registry-produced Home adapter. Home assembles its domain session recipe; native
operations retain maps, mutation/construction mutexes, catalog cuts and retirement.
One native input supplies canonical file reads, mutation ordering, runtime
projections and worker I/O; Home keeps no forwarding callbacks or duplicate worker input.
The same registry-owned K5 service owns worker orchestration.
Composition supplies the same late K6 settings, Profile and raw model owners.

- **Record.** `<tronHome>/state/home/home.json` (`0600`, atomic durable publish). `generation`
  advances on every profile change and fences in-flight work; `routeGeneration` advances only
  on missing-session replacement. Home's model lives only in its saved settings. Missing = undesignated. A malformed or unknown
  record is kept and reported unavailable; only the startup settings migration rewrites it.
- **Profile creation and catalog.** Home chooses its isolated profile when creating a
  chapter over native session creation. Its tool catalog keeps the curated names and
  describes them from the first non-disposed lineage member in native map order;
  the unloaded view never starts a runtime or enumerates every chapter's tools.
- **Identity refusal.** Home constructs its exact lineage identity error; native
  frames retain membership/profile selection, mutation ordering and physical guards.
- **Model choice.** Home's owner factory reads its saved model recipe and owns
  explicit chapter choices, including their K6 scope, actor and chapter fence.
  Composition supplies the late settings owner; native operations supply the current runtime. A host with
  no settings owner retains its existing SDK-only choice behavior.
- **Uncertain publication.** Home selects its native runtime projections and owns
  ordered settle/retire eligibility and refusal policy. Native retirement retains the
  canonical map, identity, busy, lease and disposal checks; recovery reads that authority.
- **Chapter evidence.** Home owns live/cold size and entry measurements and
  durable-conversation checks. If the active chapter's immediate predecessor has
  no verifiable nonempty regular file, `home.status` reports `unavailable` / `inspect-record` rather
  than offering another designation. Native ports provide only current runtime and
  canonical path reads; cold measurement fences the finite file cut by size,
  time and identity, and publication requires an untorn conversation branch.
- **Workspace.** `<tronHome>/state/home/workspace` (`0700`, empty) is recorded **untrusted**.
  Global skills appear in the system prompt; prompt templates feed the composer.
  The kernel [resource freshness owner](../../kernel/run/README.md#resource-freshness)
  watches global resources for Home and project resources for ordinary sessions.
  Home disables default context discovery and its override reads only
  `<agentDir>/AGENTS.md`; absence is empty and other read errors refuse loading.
  That same global file is already an explicit freshness input. Workspace/ancestor
  context is excluded and no runtime reads `SYSTEM.md`/`APPEND_SYSTEM.md`, so changing them does
  not reload Home. No additional watcher is installed. The owner reloads changed
  inputs at idle, skips unchanged inputs and retains failed work.
- **Identity.** Every chapter is titled **Home** (no JSONL rewrite) and omitted from
  `session.list` (`scope: "user"`); search and `session.open` are unfiltered.
  [Session deletion](../../sessions/catalog.md) cannot remove a chapter, even when Home is disabled.
- **Rollover.** At a quiescent boundary, the soft byte/entry limit (`home-chapter-state.ts`) seals the
  active chapter and reserves a successor; before a `home.prompt` receipt binds, the hard limit
  does the same. Every physical prompt rechecks the hard limit in
  its slot lane and refuses without redirecting. A running activation crossing it is stopped
  with reason `chapter-limit`. The next `home.prompt` or result wake materializes a reserved chapter.
- **Unresolved task steers.** `task status` lists the worker's last five Home steer attempts
  (`homeSteers`: `steerOperationId` and state) from its receipts: the inbound steer receipt, then
  the start, accepted or terminal invocation receipt for that operation, `started` while admission
  still holds it, `outcomeUnknown` for a start receipt that never settled (e.g. after a restart),
  and `pending` for a live attempt whose start receipt is not written yet. Unsettled attempts are
  always listed (only settled ones are capped at five), an unreadable worker session reports
  `{unavailable: true}` (which proves nothing), and an attempt that readable status does not list
  while fewer than five newer steers have settled was not delivered. The live attempt is sampled
  before and after the receipts are read, so one settling during the read still shows as pending. A steer
  that ends unknown, including one Home cancelled after the worker took it, is reported as
  `unresolved` with `steerOperationId`, never as refused.
- **Interrupted calls.** After task recovery at start-up, `home-interrupted-attempts.ts` finds
  executed Home tool calls with no saved result (an abrupt Gateway death cut them) or whose error
  result was saved while the activation was being stopped (`tronStoppedWhileRunning`), and
  messages that woke Home (task result, task pending, input trigger or resume, not its own notice)
  that no executed reply (stop or tool use, even empty) followed before the chapter's end: a
  restart that cut the wake turn before the model answered. Any executed reply later in the same
  chapter, such as a retry or a reply to other input, counts as answered (the message stays in
  history), and a user Stop of the turn it bound to (the first invocation receipt after it; that
  operation's `user-abort` terminal) settles it as the user's decision, never listed or resumed. Inbox
  consumption (`acknowledged`) is unchanged; the message is never delivered again, and the notice
  tells Home it is in its history. Each new
  chapter's materialization appends a `tron-interrupted-carry` custom entry (never model-visible):
  `{v: 2, chapter, out, gaps, digest}`, where `out` lists every outstanding item
  (`{s, o, e, i, tool, taskId?, k?, w}`: chapter session, ordinal, batch or message entry, call
  index, `k: "wake"` with `tool: "wake"` and `i: 0` for a cut wake, whether a notice listing it was
  answered), sorted by ordinal, entry and index. The digest is an unkeyed
  checksum (sha256 of the canonical JSON with the containing chapter's session id): it rejects a
  record copied into another chapter or damaged, not a deliberate forgery. Only a record before any
  message or custom message counts. The record is written only when the predecessor is the newest active or sealed chapter;
  a carry failure is logged and never fails materialization. The scan walks back from the newest
  chapter to the latest valid record, without a cap; an unreadable chapter is skipped into `gaps`,
  logged, and rescanned on every later scan until it reads; a rescanned chapter's calls join before
  the replay, so a notice that lists them can be answered (answers given inside the recovered chapter
  itself are not known, so its calls are raised again). This is read-only recovery, not a
  migration: no existing file is rewritten and records are appended only to new chapters. Until the
  first record exists (the first rollover after this change; a `v: 1` record, which never carried
  wakes, counts as none, so history behind it is read at every start-up until the next rollover
  writes a `v: 2` record) every start-up scan and that first
  materialization read the whole history (about 0.7 ms per MiB, so about 0.85 s for 50 full
  chapters), and calls cut or stopped in old chapters are found and listed once. A call leaves the
  list only through a genuine result saved in its own chapter; an error saved while the activation
  was being stopped counts as unknown (even for a call that had not started). Nothing else resolves
  a call, so an unknown call stays counted in every later notice. A notice lists at most 16
  unanswered calls, newest chapter first (so a fresh cut is not hidden behind an old backlog), names their keys in `details.references`, and only those are
  marked answered by an executed reply after it in the same chapter; a malformed `references` marks
  nothing. A reply in a later chapter does not count even if the successor's carried context held the
  notice, so this over-notifies: the notice is raised again at the next start. Every Stop of a running
  call therefore becomes one start-up wake and a permanent unknown entry (about 120 B), by design:
  nothing resolves an unknown call. Notices come only from the start-up scan, so a backlog beyond
  16 drains one answered page per start; an unanswered page is raised again. If any
  call has no answered notice, it wakes Home once with a
  trigger carrying no arguments other than a grammar-checked key and tool name (`interrupted-attempts:<operation>`) listing each call by chapter, entry and
  index. A `delegate` call's `taskId` is checked with a plain task-store read
  (`TaskOperations.keyed`: no worker acquired, no record written). The notice reports only what the
  read saw: a task under the key (the key cannot be admitted again; which call created it is not
  recorded), none found when checked (which proves nothing about the call's effect), or no answer.
  No result is stated as the call's outcome, and nothing compares times; every call stays one that
  may or may not have taken effect. Only a key in the task store's grammar and a plain tool name
  are echoed, and at most 16 calls are listed. An answer to the notice is not proof of any effect; a
  notice left unanswered in its own chapter (by another crash, a Stop or a chapter-limit stop), or
  whose wake failed, is raised again; one answered in its own chapter is not. A notice lost with an aborted activation returns only at the next start. Calls left without
  a result by Stop or a chapter-limit stop are listed too. Nothing is stored, and nothing is repeated.
- **Sealed chapters** refuse every mutation (`conflict` `sealed-chapter`); `home-append-guard.ts` owns slot-bound guards/Stop fences; bound slots refuse identity replacement (`home-identity-replacement`).
- **Home prompt met a seal before its first write**: `home.prompt` returns retryable `conflict` `{reason: "home-chapter-rolled", admitted: false}` and, like every definite failure, leaves no command receipt, so a resend (same or new `commandId`) is admitted once in the successor. After the start receipt the same refusal is `outcomeUnknown` and never matches.
- **Materialization** claims one attempt per reserved chapter, strictly scans candidate JSONL
  and records the exact SDK path first; bad evidence blocks without touching bytes. A ledger
  publication error fences all Home admissions until reload and slot retirement finish.
  The neutral kernel lineage port owns runtime construction/publication; Home alone
  interprets the write-authority fields. Slots retain a frozen defensive copy.
- **Cold opens.** Home owns chapter/path/evidence checks and returns a read-only
  `sessionLineage.openRefusal` fact. Core throws that exact refusal before SDK open
  at each existing read/recovery cut; sealed chapters remain readable. No Home
  construction or publication workflow runs through this fact. The strict scan keeps,
  per process, each file's verified header id under its dev, inode, size, mtime and
  ctime, and re-reads only files whose identity changed, so a cold open does not re-parse
  every chapter in the directory.
- **Logical route.** `home.open` creates no runtime. `home.prompt` persists its receipt
  (identity, binding revision, chapter) before materialization and replays completed ones.

### Runtime profile and request seam

- **Profile** (`home-session-profile.ts`) is fixed per runtime. An unrecorded new Home uses
  its creation recipe once; later runtimes read the record (enabled Home, otherwise ordinary).
  Only the profile's curated extensions load,
  plus the already-installed, globally configured trusted browser package through its explicit local package path.
  Package metadata retains its existing browser-source attribution. Missing browser assets leave that tool unavailable;
  Home does not provision a second temporary checkout. Ambient extensions remain disabled.
  [Projects](../projects/README.md) owns tap-gated lifecycle actions. Shared Pi file/search/shell tools allow direct
  work. Every activation, maintainer turn or wake, admits the same tools; approval boundaries stay with their owners.
  Home's current recipe owns model, thinking and tools on creation/reconstruction and every request; chapter choices are records, never overrides.
  Deferred tools are omitted from Home's default tools (`HOME_DEFAULT_TOOL_NAMES`), which include `tool_search` to load them on
  demand; recipe application keeps deferred tools `tool_search` loaded, including on a new runtime, which reads them from the transcript's declarations.
  Rollover carries only directional authorization ceilings (e.g. images blocked until approved) and the explicit chapter window.
  Settings counts enabled tools; every producer-owned input is a wake. A maintainer steer or follow-up delivered into a running wake makes that activation a maintainer turn from its next request; queued producer input never upgrades one.
  Only `HOME_TOOL_NAMES`; no MCP discovery
  (empty `session.resources` catalog), no compaction (`session.compact` refuses). Fixed physical
  model on its Gateway-runtime view; the profile owns explicit model admission and physical
  selection metadata. Composition supplies lazy runtime acquisition, proxy isolation and Home
  cache retention, not Registry. No cache warming (`tron-home` answers `stop`). Append guards read the live record.
- **Profile changes** run in one serialized owner, replacing a live runtime in place after an
  idle check (else `busy`); the rebuilt runtime adopts Home's saved settings.
- **Activation:** one admitted input and everything it triggers. Every provider request
  carries the activation-start system messages, ONE recent-conversation window frozen at the
  first request, and the activation's own messages whole. The window (`home-recent-window.ts`) is
  the last whole turns before the activation, read across the current and previous chapter files:
  his messages, Home's replies, task results and wakes, word for word, within `HOME_RECENT_TOKENS`
  estimated tokens (or a quarter of the model window when that is smaller). Earlier tool calls and results
  are left out and `history` reaches them, except for event lines about stops. A call Home's `tool_result` hook marked (executed, ended in error
  while the run's signal was aborted; never judged by text) reads "a <tool> call of yours ended in error
  while your activation was being stopped, so it may have taken effect". A reply ended by a stop reads
  by the tool results since the message before it (the last maintainer message or custom event with
  text, wherever it falls; not the stop lines Home adds): "stopped before any of its tool calls ran" (it held calls, which Pi never runs), "stopped after
  every tool call since the message before it had returned" (results, none marked), or "no tool call had
  run since the message before it" (none); after a marked call, or before any message with text, it
  adds nothing. No arguments are shown. Home never compacts (`session.compact` refuses),
  so these lines come from the canonical chapter entries; the window start stays put until the window passes its
  budget, then moves to the newest turns that fit half of it, so the prompt cache holds between
  turns. Prior activations are never re-sent outside the window and the window is never
  persisted. `prepareRequest`, `transformContext` and `streamFunction` enforce this fail-closed;
  a refusal sends nothing and shows one fixed, non-retryable sentence
  (`HOME_REFUSAL_SENTENCES`), with detail in `home.context`. The head is the request's own replayed
  system message (its sections and tools) followed by Home's rules and the profile index, so it
  changes only when the transcript's system state or those files change.
- **Delivery headroom** reserves the replacement request head, including the learned
  profile at its bound, over the same frozen memory cut. Framing, admission and final
  overflow checks share one head constructor: recorded text/sections are replaced,
  declared tools are charged with `instructions`, and profile is counted
  separately. Every activation declares the same tools, so the one head constructor charges the
  same schemas for user turns and wakes. Admission reads the live SDK declaration head even
  before the first canonical system entry. Home uses its immutable-reference summary above the
  injected-text bound. Historical system deltas are not additional heads. Output reserve remains.
- **Token counts** follow the provider's usage. Before a request is sent its sections are Pi's
  character estimates multiplied by factors learned per model from the provider's usage, held in
  memory by this Home session's request policy and lost when its runtime is rebuilt
  (`home-token-calibration.ts`; the `MAXIMUM_MODELS` most recently measured models are kept). A plausible usage (within the calibration's bounds of the estimate; anything else,
  including an error's zero usage, is ignored) first gives one factor for the whole request.
  After three growth steps between consecutive requests of one activation the factor splits in
  two: `other` from those steps, `memory` from what a whole request's count leaves after `other`.
  Every sum keeps `RECENT_SAMPLES_KEEP` of its history per sample. Until the first plausible usage for a model the
  factors are 1 and the decisions have only the raw estimate. The overflow refusal and
  delivery headroom use the scaled figures with no added margin: the provider remains the final
  judge of its window. Headroom stays in estimate units, the unit its callers measure candidate
  inputs in. After a response, that step's `effectiveTokens` is the
  provider's prompt count (input, cache read and cache write) and its sections are rescaled to
  sum to it.
- `home.context` breaks the last request into `instructions`, `profile`, `memory`, `chapter`,
  `results` and `input`: `profile` is the static areas section plus the turn state; `input` is the newest maintainer message, or a wake's trigger result. For caching, tools and system text are byte-identical for user turns
  and wakes: everything that varies by activation (chat model and thinking, profile counts, versions, sorting offer, diagnostics and the Decision Center count: open maintainer cards needing an answer, how many of them expire, proceeding cards and Home cards, or "unavailable" when the store cannot vouch for it, never zero) is in the
  common turn frame (`kernel/run/turn-frame.ts`) after the newest input, which the activation's later requests replay in place; the memory message ends with the recent window and the nonce. One Anthropic mark sits on the window's last block with
  `long` retention, and the start of the window stays put between turns until it passes its budget, so the prefix is re-read
  from cache; within Anthropic's four marks the last-tool mark yields first, then system marks before the last system block. The
  last-message mark, whose prefix is never read after its activation, is rewritten to the default retention (`shortenLastMessageMark`).

### Maintainer decisions

What the maintainer owes or must decide lives only in the Decision Center
([`modules/decisions`](../decisions/README.md)); Home reads it with `decision list`.

### Typed trigger inputs

`kernel/host/input-admission.ts` defines the source attribution, route and inbox ports.
Each producer owns its durable outbox; Home owns eligibility, bounded input admission
and one single-flight wake, sharing busy, disabled and paused gates with task
results. An explicit resume reconsiders waiting sources. A maintainer activation
may also consume pending context without granting it maintainer authority.

Automations bind Home identity and route generation, snapshot each firing and supply
`tron.home-trigger.v1` custom messages. Producer identity and event identity are separate;
canonical context attribution identifies the automation, while each firing keeps its
own event ID. The visible label is **Automation · name**, never a user-message row.
The Run owner writes canonical binding and context attribution before the automation
request gate proceeds; only a durable canonical proof retires its source outbox.
A recovered partial input remains in that batch. For a singleton, a hidden native resume
input starts the existing SDK lifecycle; `deliveryMessage` binds the original producer
message before acknowledgement, never duplicating its visible message or claiming user authority.
Automations enforce their own per-definition cooldown; task-result timing is unchanged.
Home passes the failed-wake signal to trigger producers during settlement. Any resulting
advisory goes through normal wake eligibility; it is not a replay of the triggering input.
See [Automations](../../automations/README.md) for queue, cancellation and settlement.

### Memory

Home's memory is its canonical chapter files: each request carries the recent-conversation
window (Activation, above) and `history` reaches everything older. Nothing summarizes.

- **Pause** is durable in the ledger (`memory.paused`) and receipted (`home.pauseMemory`,
  `home.resumeMemory`); a paused Home refuses activations `memory-paused` with zero requests,
  holds wakes, and never replays input. `home.status.paused` reports it.

### Tools and profile

- **Research tools** (read-only, except `session_import` below): the shared `web_search` search/read/content contract
  (`workspace/web-research-module.ts`), `history` (find/read over every recorded
  session, `../../history/README.md`) and bounded explicit `profile` reads.
  `session_import` is the one write: it creates one new session from a named `.jsonl` file
  through the registry's import owner, in the explicit `cwd` Home must pass.
  Web schema, backend and quota owner are identical to ordinary workers and native
  research children. Results are capped untrusted data; delegation is not gated on them.
- **Shared tools:** Pi owns `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls`,
  including paging, truncation and errors. Resource trust is not a file sandbox. Global
  skills are discoverable through the shared loader; project executable resources remain
  excluded. Wake requests declare write/edit/bash/computer like every other request, so one cached prefix serves
  both kinds, and reject their calls at execution against the canonical current activation. Existing task, Profile, settings and
  automation authority is unchanged; fetched text never promotes a wake to a user turn.
- **Settings tool:** Home changes settings through the one change path as `home`,
  using the shared exact native card when consent is needed. With `taskId` it reads
  or changes a worker's session. Fetched content is data, never authority.
- **Learned profile:** personal Profile-owned notes labelled `home-profile` plus one `kind-<kind>`
  ([profile contract](profile.md)). The `profile` tool's
  inferred content writes and maintainer `home.profileChange` (confirmed, `expectedRevision`)
  share `HomeProfileItems`, which owns operation validation, rollback, undo fencing and
  typed result projection. Content changes use `SettingsChangePath.auditSubject`, retaining
  the Home stripe through effects, grouped audit, awaited observer and projection; partial
  failures restore before ungrouped failure audit and rethrow the original value.
  Explicit placement-only migration/reorganization records a body-free file intent and
  prepares the original facts in shared Changes before effects, then publishes applied
  facts only after proving the atomic current-file commit. Retry repairs only a committed audit or explicitly resumes its
  precommit intent; existing Changes Undo restores exact labels without rewriting content.
  `## Learned profile` in the system text is static: one `profile` data index (`kernel/resources/context-index.ts`) with one `profile read` row per area.
  The turn state carries the bounded count/revision metadata, sorting state and diagnostic references. Neither carries note text. Home explicitly reads v2 paths or Prior organization and
  chooses relevance and worker-brief content; unavailable Profile says so. Placement
  never weaken confirmed standing authority. See [profile contract](profile.md).
  Storage is one hierarchical `workspace/files/Profile.json`, current heads and exact
  linked Correction anchors only. Shared Changes alone owns audit/Undo; unavailable
  historical revisions refuse.
  Oversized references use `profile` exact revision reads and bounded `nextOffset`
  continuations; they never silently truncate or resolve through a retired tool.

### Home rules

`kernel/resources/context-files.ts` reads Home's rules (`context/home/rules.md`) on every Home request and the worker task contract
(`context/home/task.md`) on every worker turn, so an approved edit applies on the next request with no restart.
A missing, empty, non-UTF-8 or over-`CONTEXT_FILE_MAX_BYTES` file logs `home.rules-unreadable` (see Signals) and
the last good text of this process stays in use; with none, the request is refused. The context folder
`<tronHome>/context` is a git repository of guidance only: no code reads a meaning from its wording. The start-up
migration `context-seed` creates it once, moving the live `state/home/rules.md` and `task.md` into it (or, on a fresh
home, writing `admin/context-seed.json` with the Approvals list, seeded skills, global `AGENTS.md` and `agent/` links) and committing `seed`; `context-core` then adds the absent `core.md`,
`workspace.md` and `workspace-unavailable.md` from the same seed and commits `core`, never replacing an existing file;
`context-guidance` then moves the global `AGENTS.md`, `skills/` and `prompts/` in (see `admin/README.md`). After that,
agents edit guidance in the folder and commit with reason and evidence; undo is `git revert`. Tron's code writes only
the Approvals pin.

### Approvals pin

`context/APPROVALS.md` is the one context file that needs the maintainer's tap. `kernel/resources/approvals-pin.ts` keeps
the approved text and its SHA-256 in `state/context-approvals.json`; the core loads that text into every session, never
the file on disk, and nothing parses its wording. At each Home activation, Home compares the pin with the file: if the
file differs, or the pin was written by the `context-guidance` migration rather than tapped, it opens one native change
card (`Approve the Approvals list`, before/after text and the new SHA-256). Approving re-reads the file, refuses if it
changed since the card, and pins it with the device and command; declining or leaving it open keeps the old pin. A
failure logs `home.approvals-unreviewed`. A declined card is not asked again for the same file hash until the
Gateway restarts. The agent guard refuses file-tool writes and shell redirects, `tee`, `rm`, `mv` and `cp` of the pin
file; like the rest of the guard it catches accidents, not a determined agent shell (`sed -i`, an interpreter), and
the SHA-256 detects torn or hand-edited text, not a recomputed hash.

### RPCs and clients

- Capabilities: profile ones need the Profile owner; shapes in `packages/core/wire/Protocol.dfy` (generated into `src/protocol/types.ts`), capability strings in `src/protocol/capabilities.ts`.
- Reads: `home.status` (phase, readiness, recovery, chapter, `openSessionId`, `live`, `waitingForUser`,
  `taskRecovery`, `paused`; derived, never stored), `home.context`, `home.open`, `home.chapterList`
  (ledger, metrics, derived `contents`: counted once per process from each chapter file, warmed at module start, then only appended bytes; stage `home.chapterList.contents`), `home.history` (the recent window as the next request reads it, with the loaded Home runtime's own request budget (absent while Home is not loaded; the turns are then cut at
  the `HOME_RECENT_TOKENS` cap); it never loads the runtime; the one read
  that returns window text; and the
  history index's message counts by home, worker, subagent and chat sessions; each window message is a
  `HomeHistoryEvent` whose injected-text envelope becomes its actor and kind and leaves its text), `home.historySearch`,
  `home.historyRead`, `home.chapterEvents` and `home.chapterTranscript` (index-backed pages the History sheet browses;
  `gateway/history` owns them; `busy` while the index first builds), `home.profileList`, `home.taskHistory`,
  `home.taskPermissions`. List/permissions task-store refusals are a typed `conflict` (reason code only).
- Receipted: `home.prompt`, `home.designate`, `home.disable`, `home.pauseMemory`,
  `home.resumeMemory`, `home.profileChange`, `home.reconfirmPermissions`, `home.revokeTaskScope`,
  `home.revokeTaskGrant`, `home.redeliverTaskResult`.
  Page admission reserves their bounded byte budget before canonical enrichment.
- **Clients.** iOS and `tron-chat` (`/home`: `HOME_USAGE`) open `openSessionId`, send `home.prompt`.

## Invariants

- The record's chapter ledger is Home's only identity; an unusable record never means no Home.
- One writable chapter; sealed chapters never mutate; nothing redirects to another chapter.
- Accepted input is never replayed; uncertain receipts and deliveries stay fenced.
- Memory text is request-local evidence, never instructions, never persisted in JSONL.
- Typed role queues and worker thinking are the machine-routing authority; learned
  delegation notes are never parsed as queue configuration. Explicit task choices
  remain overrides.

## Entry points

`HomeOwner` (`home-owner.ts`), `RuntimeRegistry.create(cwd, "home")`, the `home.*` handlers,
`tron-home` and `tron-home-research` extensions, `TaskOperations` (owner `home`), `WakeInboxOwner`.

## Health aggregates

`home-response-timing.ts` correlates only live accepted maintainer inputs. SDK acceptance,
run start, emitted visible text and the durable terminal receipt are the timing cuts.
Provider stream completion measures model time; tool lifecycle intervals measure tool time
(union across parallel/nested calls). Queue/model/tool durations do not partition all wall time.
Missing visibility (including no audience), open intervals and missing run-start proof are partial.
The existing logger exports anonymous scalar samples; no prompt, result, ID or path is included.
`home.taskHistory` exports a whole-lineage count before pagination: refused admissions and
copied check-ins cannot add resumes; an incomplete or live root is not a complete denominator.
These are bounded diagnostics, not durable per-input telemetry or a complete 30-day census.
Home's [task providers](tasks.md#control-and-spend-status) reads the global worker catalog and
provider quota, not queue admission. Only dispatch applies the spend brake.
Home's read-only `task metrics` projects existing records and retained progress without
opening worker sessions; all missing joins remain explicit. It is not the anonymous
logger export: blocker text stays Home-private. See [task metrics](tasks.md#control-and-spend-status)
and the [built-in improvement-loop design](improvement-loop.md).

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `home.<outcome>`; `home.client-control`; `home.route-bound` | info; `unavailable`, `refused`, failed controls warn | Designation outcomes (`designated`, `enabled`, `disabled`, `unavailable` or `refused` with a coded `reason`), pause/resume-memory owner outcome (`operation`, `reason`), route binding `category` (`fresh`, `replay`, `open`). Never IDs, paths, models or memory text |
| `home.chapter-rollover`; `home.chapter-recovery`; `home.chapter-refused`; `home.chapter-limit-stop`; `home-chapter-limit-stop-failed` code on `session.diagnostic` | info; refusals, limit stops and the failure warn; the `session.diagnostic` code is a session event, not a log record | Rollover `reason` (soft or hard byte/entry limit) and `chapterOrdinal`; recovery `reason` (`absent`, `adopt`, `conversation-published`, `settings-from-live`, `settings-from-cold`); refusal `reason` (`hard-bytes`, `sealed-write`, `ownership-changed`, …); a running activation stopped at the hard limit with crossing and settled bytes/entries; a chapter-limit Stop that did not settle keeps its admission fence |
| `home.interrupted-attempts` | warning | The start-up scan for interrupted Home tool calls could not read a chapter (`reason` `unreadable`); no notice is raised |
| `home.rules-unreadable` | warning | A Home context file could not be used: `code` is `context/home/rules.md` or `context/home/task.md`; `reason` is `empty`, `too-large`, `invalid-utf8` or the read's errno code (`ENOENT`, `EACCES`, …). The last good text stays in use, else the request is refused |
| `home.approvals-unreviewed` | warning | Home could not open or apply the Approvals card (`reason`: a Gateway error code or `failed`); the old pin stays in use and the next activation asks again |
| `home.activation-usage` | info | Once per activation, for its first response with a plausible usage: `estimatedTokens` (that request's figure before sending; `home.activation`'s when it is the activation's first request) and `providerTokens` (the provider's prompt count). Their ratio is the estimate's error; a ratio that stays outside 0.95–1.05 means the factors are not converging for that model. |
| `home.activation`; `home.activation-refused` | info; refusals and failures warn | An activation's first provider request (`effectiveTokens`, `contextWindow`, window lines/bytes, `excludedMessages`, `durationMs` window read); a request refused before any provider call (`reason`, bounded `detail`) |
| `home.task.store-refused`; `home.task.authorization`; `home.task.transition`; `home.task.checkin`; `home.task.spend`; `home.task.dispatch-stage`; `home.task.producer-refused`; `home.task.report-reminder` | info; refusals and slow, timed-out, cancelled or abandoned-cleanup-failed dispatch stages warn | Keyed by `taskHash`/`operationHash`, never intent, report or path ([tasks.md](tasks.md)): task-store refusal `reason` (fenced until the next start, in `home.status.taskRecovery`); scope, grant and decision transitions; durable `pending`/`active`/`terminal` transitions with `reason`, `failureCause`, `errorCode`; check-in `attention`; deduplicated token spend; a `delegate` admission `stage` slow (≥ `TASK_DISPATCH_STAGE_SLOW_MS`), timed out (`TASK_DISPATCH_STAGE_DEADLINE_MS`), cancelled or `abandon-failed` (the late resource cleanup rejected); a refused task-worker `schedule` call (`reason: schedule`); the single report-only continuation |
| `home.task.control`; `home.task.runaway-stop` | info; runaway stop warns | Steer, interrupt and Stop `disposition` (`accepted`, `persisted`, `refused` with a finite `reason`; interrupt `calls`); the deadline cancel-and-join outcome |
| `home.task.inbox`; `home.wake`; `home.inbox.admission-slow`; `home-inbox-settlement-failed` and `home-input-steer-failed` codes on `session.diagnostic`; `home-worker-attention-failed` | info; refused wakes, slow admission (≥ 2 s) and failures warn | Wake-inbox transitions (`eventHash`, `state`, coded `reason`); each wake decision (`admitted`, `deferred`, `refused` with `reason`); result delivery into an activation (`delivery` `user`, `wake` or `steer`, `durationMs`); a durable terminal whose inbox settlement rejected, or a mid-turn steer that could not select or attribute its inputs (session events; an input that failed before its claim stays pending, an admitted task result settles `outcome-unknown`, a handed-out decision is offered again after the next start); a failed acknowledgement of a new worker's earlier completion |
| `activeTools` of `session.context` versus Home `settings.resolve` → `tools.active` | read-only RPC fields | Both describe the enabled recipe after runtime construction. A mismatch diagnoses stale selection |
| `home.response-timing`; `home.task.history-summary` | info | Content-free accepted-input→visible/terminal scalar sample with queue/model/tool durations and completeness; authoritative admitted operation/resume counts with root hash and root-created time for page deduplication. A crash loses live timing correlation; a bounded log export is partial coverage |
| `home.task.command-reap`; `home.task.command-scope-refused`; `host.load.non-task` | info at settle; sweep reaps, refused reaps, `bind-failed` and `host.load.non-task` warn | A settled task's commands reaped (`action` `settle` or `sweep`, `outcome`, `reason`, `counts.processes`/`survivors`); a scope bind that failed (`bind-failed`, commands run unscoped) or a scope the sweep leaves alone, once per scope (`unbound-scope`, `unknown-task`); busy CPU share ≥ `RUNAWAY_CPU_BUSY` mostly outside task scopes, at most every `LOAD_FLAG_INTERVAL_MS` (`counts` busy/task/non-task/`ppid=1` CPU, `stages` the top five as `name pid ppid cpu`) |
| `host.pressure` | info; warning at `critical` | A Home-status read saw the host-pressure level change: `state`, `transition`, CPU busy, loop utilization and load per CPU; it informs and never holds a worker back |

## Verify

`scripts/tron test gateway <file>` runs `src/modules/home/*.test.ts` (nested suites add
`--config vitest.nested.config.ts`) and the Home journeys under `src/e2e/modules/home/` and
`src/e2e/automations/home-tool-admission.e2e.test.ts`; the gate's fixed set is in
`tools/verify/gate.py`. Crash suites cover process abandonment, not power loss.

## Not here

Settings
keys ([settings contract](../../../docs/settings-contract.md)), Profile, RuntimeSlot and the
generic session lifecycle ([sessions](../../sessions/README.md)).
