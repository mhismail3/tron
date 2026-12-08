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
HomeTaskDispatcher uses the actual registry-owned DelegationOperations shared with
automations for worker creation/resume and cross-session steer/stop/interrupt. K5
owns acquisition/control orchestration; Home retains authorization, ledger and wake
policy, not native tool-interruption wiring or a second delegation instance.
Root's late composition supplies its actual settings model/change owner directly.
Native change cards wait in the requesting turn and consume the paired tap through
`extension.respond`'s canonical receipt; Home owns no approval outcome outbox.

- **Designation and chapters:** `home-owner.ts` (record, ledger, profile changes, wake
  scheduler), `home-chapter-state.ts`, `home-chapter-contents.ts`, `home-session-*.ts`.
- **Profile and seam:** `home-session-profile.ts` (recipe), `home-runtime-policy.ts`, `home-request-policy.ts`,
  `home-module.ts` (request/input/append/settled hooks), `home-input-admission.ts` (inbox budget/diagnostic), `tron-home-extension.ts` (tools/context/cache), `home-task-actions.ts` (task tool actions per task state).
- **Memory, research, profile:** `home-recent-window.ts`, `home-cache-marks.ts`, `home-profile.ts`; history search is `../../history/`.
- **Task policy:** `home-task-worker-choice.ts` owns Home queue
  roles and authenticated model/thinking admission over canonical native reads.
- **Tasks and wake inbox:** `home-task-*.ts`, `home-wake-inbox.ts`; contract in
  [tasks.md](tasks.md). Generic subagent receipt/artifact proof belongs to
  [kernel delegation](../../kernel/delegation/delegated-activity.md), not Home policy.
  Also `home-diagnostic.ts`, `host-pressure.ts`, `task-command-sweep.ts` ([task command scopes](../../../docs/host-load.md#task-command-scopes)).

## Contract

Home uses the standard [`schedule` tool](../../automations/README.md) and Automations UI.
It may manage authorized automations without interactive confirmation on every
activation; task workers cannot mutate them. Use finite expiry and pause/delete when done or
blocked. Triggers never approve settings, trust, profile changes or grants.

### Designation and chapters

Home receives the canonical native `SessionOperations` implementation, not a
Registry-produced Home adapter. Home assembles its domain session recipe; native
operations retain maps, mutation/construction mutexes, catalog cuts and retirement.
One actual native input supplies canonical file reads, mutation ordering, runtime
projections and worker I/O; Home keeps no forwarding callbacks or duplicate worker input.
The same registry-owned K5 service owns worker orchestration and cold artifact proof;
Home computes its subagent projection from the selected native cut through K5's reader.
Composition supplies the same late K6 settings, Profile and raw model owners.

- **Record.** `<tronHome>/state/home/home.json` (`0600`, atomic durable publish): `version`
  `2`, `homeId`, ordered `chapters` (`{ sessionId, ordinal, state: active | sealed | reserved
  | materializing, createdAt, activationStarted, … }`), `bindingRevision`, `generation`
  (advances on every profile change, fences in-flight work), `routeGeneration` (advances only
  on missing-session replacement), `policyRevision`, `enabled`, `memory` (pause), timestamps;
  Home's model lives only in its saved settings. Missing = undesignated. A malformed or unknown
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
  durable-conversation checks. Native ports provide only current runtime and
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
- **Rollover.** At a quiescent boundary, the soft limit (24 MiB or 50,000 entries) seals the
  active chapter and reserves a successor; before a `home.prompt` receipt binds, the hard limit
  (200 MiB or 100,000 entries) does the same. Every physical prompt rechecks the hard limit in
  its slot lane and refuses without redirecting. A running activation crossing it is stopped
  with reason `chapter-limit`. The next `home.prompt` or result wake materializes a reserved chapter.
- **Sealed chapters** refuse every mutation (`conflict` `sealed-chapter`); `home-append-guard.ts` owns slot-bound guards/Stop fences; bound slots refuse identity replacement (`home-identity-replacement`).
- **Materialization** claims one attempt per reserved chapter, strictly scans candidate JSONL
  and records the exact SDK path first; bad evidence blocks without touching bytes. A ledger
  publication error fences all Home admissions until reload and slot retirement finish.
  The neutral kernel lineage port owns runtime construction/publication; Home alone
  interprets the write-authority fields. Slots retain a frozen defensive copy.
- **Cold opens.** Home owns chapter/path/evidence checks and returns a read-only
  `sessionLineage.openRefusal` fact. Core throws that exact refusal before SDK open
  at each existing read/recovery cut; sealed chapters remain readable. No Home
  construction or publication workflow runs through this fact.
- **Logical route.** `home.open` creates no runtime. `home.prompt` persists its receipt
  (identity, binding revision, chapter) before materialization and replays completed ones.

### Runtime profile and request seam

- **Profile** (`home-session-profile.ts`) is fixed per runtime. An unrecorded new Home uses
  its creation recipe once; later runtimes read the record (enabled Home, otherwise ordinary).
  Only `tron-context-window`, `tron-compaction-policy`, `tron-settings`, `tron-projects`,
  `tron-ask-user`, `tron-display`, `tron-notify`, `tron-schedule`, `tron-computer`, `tron-home`, `tron-home-research`, `tron-web-research`,
  `tron-session-import` and `tron-tool-search` (Pi's `tool_search`) load,
  plus the already-installed, globally configured trusted browser package through its explicit local package path.
  Package metadata retains its existing browser-source attribution. Missing browser assets leave that tool unavailable;
  Home does not provision a second temporary checkout. Ambient extensions remain disabled.
  [Projects](../projects/README.md) owns tap-gated lifecycle actions. Shared Pi file/search/shell tools allow direct
  work. Every activation, maintainer turn or wake, admits the same tools; approval boundaries stay with their owners.
  Home's current recipe owns model, thinking and tools on creation/reconstruction and every request; chapter choices are records, never overrides.
  `projects`, `session_import` and `chrome` are deferred: Home's default tools (`HOME_DEFAULT_TOOL_NAMES`) omit them and include `tool_search`, which loads them on
  demand; per-request recipe application keeps deferred tools `tool_search` loaded, and a new runtime starts without them.
  Rollover carries only directional authorization ceilings (e.g. images blocked until approved) and the explicit chapter window.
  Settings counts enabled tools; every producer-owned input is a wake. A maintainer steer or follow-up delivered into a running wake makes that activation a maintainer turn from its next request; queued producer input never upgrades one.
  Only `HOME_TOOL_NAMES`; no MCP or subagent discovery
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
  his messages, Home's replies, task results and wakes, word for word, within 30,000 estimated
  tokens (or a quarter of the model window when that is smaller). Earlier tool calls and results
  are left out and `history` reaches them; the window start stays put until the window passes its
  budget, then moves to the newest turns that fit half of it, so the prompt cache holds between
  turns. Prior activations are never re-sent outside the window and the window is never
  persisted. `prepareRequest`, `transformContext` and `streamFunction` enforce this fail-closed;
  a refusal sends nothing and shows one fixed, non-retryable sentence
  (`HOME_REFUSAL_SENTENCES`), with detail in `home.context`.
- **Delivery headroom** reserves the replacement request head, including the learned
  profile at its bound, over the same frozen memory cut. Framing, admission and final
  overflow checks share one head constructor: recorded text/sections are replaced,
  declared tools are charged with `instructions`, and profile is counted
  separately. Every activation declares the same tools, so the one head constructor charges the
  same schemas for user turns and wakes. Admission reads the live SDK declaration head even
  before the first canonical system entry. `home-task-dispatch.e2e.test.ts` proves first-turn
  backlog delivery without overflow and native recovery of oversized reports; Home uses its
  immutable-reference summary above the injected-text bound. `home-tool-admission.e2e.test.ts`
  compares pre-usage instruction accounting with the actual provider frame. Historical system deltas are not
  additional heads. Output reserve remains.
- **Token counts** follow the provider's usage. Before a request is sent its sections are Pi's
  character estimates multiplied by factors learned per model from the provider's usage, held in
  memory by this Home session's request policy and lost when its runtime is rebuilt
  (`home-token-calibration.ts`; the eight most recently measured models are kept). A plausible usage (0.5–4 times the estimate; anything else,
  including an error's zero usage, is ignored) first gives one factor for the whole request.
  After three growth steps between consecutive requests of one activation the factor splits in
  two: `other` from those steps, `memory` from what a whole request's count leaves after `other`.
  Every sum keeps 0.8 of its history per sample. Until the first plausible usage for a model the
  factors are 1 and the decisions have only the raw estimate, as before. The overflow refusal and
  delivery headroom use the scaled figures with no added margin: the provider remains the final
  judge of its window. Headroom stays in estimate units, the unit its callers measure candidate
  inputs in. After a response, that step's `effectiveTokens` is the
  provider's prompt count (input, cache read and cache write) and its sections are rescaled to
  sum to it.
- `home.context` breaks the last request into `instructions`, `profile`, `memory`, `chapter`,
  `results`, `input` (`profile` is the static areas section plus the turn state; `input` is the newest maintainer message, or a wake's trigger result). For caching, tools and system text are byte-identical for user turns
  and wakes: everything that varies by activation (chat model and thinking, profile counts, versions, sorting offer and diagnostics) is in the
  common turn frame (`kernel/run/turn-frame.ts`) after the newest input; the memory message ends with the recent window and the nonce. One Anthropic mark sits on the window's last block with
  `long` (one-hour) retention, and the start of the window stays put between turns until it passes its budget, so the prefix is re-read
  from cache; within Anthropic's four marks the last-tool mark yields first, then system marks before the last system block. The
  last-message mark, whose prefix is never read after its activation, is rewritten to the five-minute default (`shortenLastMessageMark`).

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
  (`preference`, `standing-decision`, `delegation-default`, `fact`, `correction`). The `profile` tool's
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

`home-rules.ts` reads Home's rules (`state/home/rules.md`) on every Home request and the worker task contract
(`state/home/task.md`) on every worker turn, so an approved edit applies on the next request with no restart.
A missing, empty, non-UTF-8 or over-32 KiB file logs `home.rules-unreadable` (warning, `code` = file, `reason`) and
the last good text of this process stays in use; with none, the request is refused. The start-up migration
`home-rules` writes both files once from the shipped text; edits go through lesson moves.

### Lesson moves

`lesson-moves.ts` owns the `context.lesson` settings record (store `lesson`, qualifier `lesson`). Home
proposes it; the maintainer's native card applies it under the trust tap. Moves and Undos run one at a
time.

**A move:**
1. Refuses a note that is no longer the active revision and text Home read. The card lists each retired
   note's text.
2. Refuses a stale anchor or replaced text. A skill description must name its current value in
   `replaces`, compared against Pi's parsed frontmatter.
3. Edits the global `AGENTS.md`, Home's rules `state/home/rules.md` or the task contract `state/home/task.md`
   (destination `home-rules`, file `rules.md` or `task.md`; the result must be non-empty and at most 32 KiB) (after an exact anchor line, in place of exact text, deleting exact text when
   `text` is empty, or appended) or a global skill's `description:` line. The description is written JSON-quoted and must round-trip through
   `parseFrontmatter`.
4. Retires the notes through `HomeProfileItems`. A move may retire none: an approved rule edit with no
   Profile source uses the same card, backup and Undo.
5. Records the file's prior bytes and the notes' prior and moved values in `state/home/lessons.json`.

Any failure after the file write restores the file and any notes already retired.

**Undo**, through `settings.undo`, refuses if the destination or a retired note changed since the move. It
then restores the file bytes and the notes. If restoring the notes fails part-way, Undo puts back the moved
file and re-retires the notes. `home-lesson-move.e2e.test.ts` proves propose, card, apply,
stale refusal and Undo for both destinations, and a note-free deletion with Undo (in the skill case).

### RPCs and clients

- Capabilities `home.v1`, `home-chapter-list.v1`, `home-profile-list.v1`,
  `home-profile-edit.v1` (profile ones need the Profile owner); shapes in `packages/core/wire/Protocol.dfy` (generated into `src/protocol/types.ts`), capability strings in `src/protocol/capabilities.ts`.
- Reads: `home.status` (phase, readiness, recovery, chapter, `openSessionId`, `live`, `waitingForUser`,
  `taskRecovery`, `paused`; derived, never stored), `home.context`, `home.open`, `home.chapterList`
  (ledger, metrics, derived `contents`), `home.history` (the recent window as the next request reads it, with the loaded Home runtime's own request budget (absent while Home is not loaded; the turns are then cut at
  the 30,000-token cap); it never loads the runtime; the one read
  that returns window text; and the
  history index's message counts by home, worker, subagent and chat sessions; each window message is a
  `HomeHistoryEvent` whose injected-text envelope becomes its actor and kind and leaves its text), `home.historySearch`,
  `home.historyRead`, `home.chapterEvents` and `home.chapterTranscript` (index-backed pages the History sheet browses;
  `gateway/history` owns them; `busy` while the index first builds), `home.profileList`, `home.taskList`, `home.taskStatus`, `home.taskHistory`,
  `home.taskPermissions`. List/permissions task-store refusals are a typed `conflict` (reason code only).
- Receipted: `home.prompt`, `home.designate`, `home.disable`, `home.pauseMemory`,
  `home.resumeMemory`, `home.profileChange`, `home.reconfirmPermissions`, task controls.
  Page admission reserves their bounded byte budget before canonical enrichment.
- **Clients.** iOS and `tron-chat` (`/home`: `HOME_USAGE`) open `openSessionId`, send `home.prompt`.

## Invariants

- The record's chapter ledger is Home's only identity; an unusable record never means no Home.
- One writable chapter; sealed chapters never mutate; nothing redirects to another chapter.
- Accepted input is never replayed; uncertain receipts and deliveries stay fenced.
- Memory text is request-local evidence, never instructions, never persisted in JSONL.
- Typed role queues and worker thinking are the machine-routing authority; learned
  delegation notes are never parsed as queue configuration. Explicit task choices
  remain overrides. `home-task-worker-model.e2e.test.ts` exercises a contradictory
  active v2-placed Profile note while the actual worker follows the typed settings.

## Entry points

`HomeOwner` (`home-owner.ts`), `RuntimeRegistry.create(cwd, "home")`, the `home.*` handlers,
`tron-home` and `tron-home-research` extensions, `HomeTaskDispatcher`, `WakeInboxOwner`.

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
Home's read-only `task metrics` projects existing records and retained progress without
opening worker sessions; all missing joins remain explicit. It is not the anonymous
logger export: blocker text stays Home-private. See [task metrics](tasks.md#control-and-spend-status)
and the [built-in improvement-loop design](improvement-loop.md).

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `home.<outcome>`; `home.client-control`; `home.route-bound` | info; `unavailable`, `refused`, failed controls warn | Designation outcomes (`designated`, `enabled`, `disabled`, `unavailable` or `refused` with a coded `reason`), pause/resume-memory owner outcome (`operation`, `reason`), route binding `category` (`fresh`, `replay`, `open`). Never IDs, paths, models or memory text |
| `home.chapter-rollover`; `home.chapter-recovery`; `home.chapter-refused`; `home.chapter-limit-stop`; `home-chapter-limit-stop-failed` code on `session.diagnostic` | info; refusals, limit stops and the failure warn; the `session.diagnostic` code is a session event, not a log record | Rollover `reason` (soft or hard byte/entry limit) and `chapterOrdinal`; recovery `reason` (`absent`, `adopt`, `conversation-published`, `settings-from-live`, `settings-from-cold`); refusal `reason` (`hard-bytes`, `sealed-write`, `ownership-changed`, …); a running activation stopped at the hard limit with crossing and settled bytes/entries; a chapter-limit Stop that did not settle keeps its admission fence |
| `home.rules-unreadable` | warning | `state/home/rules.md` or `task.md` could not be used (`code` names the file; `reason`: `ENOENT`, `empty`, `too-large`, `invalid-utf8`); the last good text stays in use, else the request is refused |
| `home.activation-usage` | info | Once per activation, for its first response with a plausible usage: `estimatedTokens` (that request's figure before sending; `home.activation`'s when it is the activation's first request) and `providerTokens` (the provider's prompt count). Their ratio is the estimate's error; a ratio that stays outside 0.95–1.05 means the factors are not converging for that model. |
| `home.activation`; `home.activation-refused` | info; refusals and failures warn | An activation's first provider request (`effectiveTokens`, `contextWindow`, window lines/bytes, `excludedMessages`, `durationMs` window read); a request refused before any provider call (`reason`, bounded `detail`) |
| `home.task.store-refused`; `home.task.authorization`; `home.task.transition`; `home.task.checkin`; `home.task.spend`; `home.task.dispatch-stage`; `home.task.producer-refused`; `home.task.report-reminder` | info; refusals and slow, timed-out, cancelled or abandoned-cleanup-failed dispatch stages warn | Keyed by `taskHash`/`operationHash`, never intent, report or path ([tasks.md](tasks.md)): task-store refusal `reason` (fenced until the next start, in `home.status.taskRecovery`); scope, grant and decision transitions; durable `pending`/`active`/`terminal` transitions with `reason`, `failureCause`, `errorCode`; check-in `attention`; deduplicated token spend; a `delegate` admission `stage` slow (≥ 5 s), timed out (60 s), cancelled or `abandon-failed` (the late resource cleanup rejected); a refused detached-capable producer (`reason: unverified-provider` identifies a missing or unreviewed pin or a tool outside the verified managed provider before launch); the single report-only continuation |
| `home.task.control`; `home.task.runaway-stop`; `home.task.detached-work`; `home.task.subagents`; `home.taskStatus.subagentRuns`; `home.taskStatus.ownerSettlement` | info; runaway stop and detached work warn; `home.taskStatus.*` are read-only status fields | Steer, interrupt and Stop `disposition` (`accepted`, `persisted`, `refused` with a finite `reason`; interrupt `calls`); the deadline cancel-and-join outcome; detached work outliving settlement (outcome unknown); subagent `started`, `stoppedAtEnd`, `noticesUndelivered`; the exact live runs that report and Stop select; the owner-settlement proof (`null` is unproven) |
| `home.task.inbox`; `home.wake`; `home.inbox.admission-slow`; `home-inbox-settlement-failed` and `home-input-steer-failed` codes on `session.diagnostic`; `home-worker-attention-failed` | info; refused wakes, slow admission (≥ 2 s) and failures warn | Wake-inbox transitions (`eventHash`, `state`, coded `reason`); each wake decision (`admitted`, `deferred`, `refused` with `reason`); result delivery into an activation (`delivery` `user`, `wake` or `steer`, `durationMs`); a durable terminal whose inbox settlement rejected, or a mid-turn steer that could not select or attribute its inputs (session events; an input that failed before its claim stays pending, an admitted task result settles `outcome-unknown`, a handed-out decision is offered again after the next start); a failed acknowledgement of a new worker's earlier completion |
| `session.context.activeTools` versus Home `settings.resolve` → `tools.active` | read-only RPC fields | Both describe the enabled recipe after runtime construction. A mismatch diagnoses stale selection |
| `TRON_SETTINGS_OUTCOME_PROOF_DEFERRED` | warning | A settings delivery's canonical proof failed; its outbox remains retained for later proof, without exposing request IDs or paths |
| `home.response-timing`; `home.task.history-summary` | info | Content-free accepted-input→visible/terminal scalar sample with queue/model/tool durations and completeness; authoritative admitted operation/resume counts with root hash and root-created time for page deduplication. A crash loses live timing correlation; a bounded log export is partial coverage |
| `home.task.command-reap`; `home.task.command-scope-refused`; `host.load.non-task` | info at settle; sweep reaps, refused reaps, `bind-failed` and `host.load.non-task` warn | A settled task's commands reaped (`action` `settle` or `sweep`, `outcome`, `reason`, `counts.processes`/`survivors`); a scope bind that failed (`bind-failed`, commands run unscoped) or a scope the sweep leaves alone, once per scope (`unbound-scope`, `unknown-task`); busy CPU ≥ 90 % mostly outside task scopes, at most every 10 min (`counts` busy/task/non-task/`ppid=1` CPU, `stages` the top five as `name pid ppid cpu`) |
| `host.pressure` | info; warning at `critical` | A Home-status read saw the host-pressure level change: `state`, `transition`, CPU busy, loop utilization and load per CPU; it informs and never holds a worker back |

## Verify
`scripts/tron gate --check` or `scripts/tron test gateway <file>` covers
`src/modules/home/*.test.ts` and `src/sessions/home-*.test.ts` (nested suites add `--config vitest.nested.config.ts`).
`src/e2e/automations/home-tool-admission.e2e.test.ts` captures provider declarations for fresh/stale chapters, maintainer/automation turns and saved selections.
Boundary fixtures read session presence/files through Native; chapter metrics remain Home-owned.
The redelivery rollover case keeps the result pending across rollover, observes the
successor wake's acknowledgement, then waits for both `hasActiveAgentRun` and
`isBusy` to clear before proving logical prompting uses that successor without
duplicating the result or changing sealed bytes.
Managed queue persistence allows 60 s for two cold reopens; crash suites cover process abandonment, not power loss.
Ambient-artifact retirement prepares managed activation/canonical seeding in a bounded
hook. The normal behavior guard covers event handshakes at both disposal cuts, real
canonical-byte equality and post-retirement extension-event silence, not fixture startup.
Backlog fixtures budget the full current Home catalog plus output reserve; the
never-fit case must still prove a large report is referenced, its small successor
arrives inline in order, and bounded immutable pages reconstruct the exact report.
The `src/e2e/modules/home/input-admission.integration.test.ts` journey locks unpersisted trigger release to pending before terminal settlement.

## Not here

Settings
keys ([settings-model.md](../../../docs/settings-model.md)), Profile, RuntimeSlot and the
generic session lifecycle ([Gateway README](../../../README.md)).
