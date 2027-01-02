# Run execution

## Purpose

Gateway-owned execution primitives layered on Pi's session loop.

The K1 Registry (`../session/runtime-registry.ts`) implements `SessionOperations` directly: one
canonical map/construction/mutation authority, a shared synchronous `liveRuntime` read and a
mutex-ordered `orderedRuntime` read. Canonical sessions use the SDK's project-specific folders
under `<agentDir>/sessions`; no settings value redirects this root. Profile modules supply domain
recipes over those operations. The K2 frame is `runtime-slot.ts`.

For [post-swap verification](../../transport/protocol.md#hello-and-identity) the running Registry admits
an unpublished ordinary frame. It uses the same context pin, checkout owner and `RuntimeSlot.create`,
but an in-memory manager, temporary working and agent directories, isolated trust, settings and model
storage, and no publication hooks. It does not evict or acquire a user slot. Admission covers the check,
frame disposal and temporary directory removal; a disposal timeout cannot certify readiness.

K5 (delegation) owns worker binding and control, worker attribution, task-end waiters and bounded
joins (`WorkerSettlement`), report/reminder finish-turn policy, steering packets and Stop/Interrupt
identity fences, and the single live worker binding and live task state in `OwnedTurnOwner`. Native
admission, canonical receipt ordering, canonical terminal classification, SDK abort I/O and generic
per-tool interruption stay here. The Registry composes one K5 `DelegationOperations` shared by Home
and automations; its native interruption preserves K2 abort-reason identity and capture/steer/abort
ordering. Native catalog/attention batching keeps its publication/acknowledgement order and reads
K5's single attribution index. Native branch/disposal cuts call K5's reset/retirement operations at
their original ordering points. Canonical worker settlement reads K5's Stop selection
and the native work owner, then calls native canonical append. The Slot has no
task-cancellation forwarding route.

Failed project-trust compensation is cancellation, not a successful resource publication: the
Registry's acquired project fence closes the affected native frames, then its retirement authority
disposes them and releases project admission. An abort before acquisition is a no-op and never
interrupts unrelated active work. Ordinary extension registration reads the composition-configured
order on the K3 host; native frames do not select product modules or keep another list.

## Owns

- `../session/runtime-registry.ts`: K1 runtime membership, acquisition,
  mutation lanes, eviction and disposal; catalog parsing has its separate owner.
- `runtime-slot.ts`: the K2 Pi/native frame, extending `RunOperations`.
- `run-operations.ts`: shared run state, peer lifetimes, public admission/queue/Stop/
  compaction routes, configuration/idle admission gates and model/thinking/context/tools/bash algorithms.
- `run-events.ts`: agent, compaction and retry transitions, exact foreground/receipt
  settlement and successor fencing on the same run authority.
- `run-runtime.ts`: native frame contract and canonical SDK readers; settings provenance stays opaque.
  Selected-branch projections include the header; worker state and sealed task evidence remain file-wide.
- `bounded-tool-cancellation.ts`: per-call abort controllers, bounded cancellation
  settlement and rejection of late results.
- `direct-bash-process-owner.ts`: foreground shell process trees, timeout and abort
  cleanup, output settlement, private-environment filtering and the lowered agent-command
  niceness for the bash tool ([host load](../../../docs/host-load.md#agent-command-priority)).
- `task-command-scope.ts`: a bound Home task worker's command scope: each shell's recorded
  process group and an inherited anchor descriptor. Owned processes are recorded-group members started after recording, anchor holders and their descendants, so background
  and `setsid` children stay owned after re-parenting to launchd; the reap freezes, re-reads
  and kills them, then removes the scope and the commands' short `TMPDIR`. Before removing that temporary tree, the reaper restores
  owner write/search permission on its directories, skips symlinks and leaves their
  targets untouched. Permission or removal failures keep the existing `remove-failed`
  refusal. Interactive sessions have no scope.

- `context-delivery.ts`: canonical inbox delivery; Run owns terminal decisions and writes.
  Pure parsing/folding and encoded bounds live in [Receipts](../receipts/README.md).
  Only a persisted `homeWake` terminal of `failed` with `agent-error` signals a failed wake to
  input settlement. Stop, preflight errors, limited and uncertain outcomes do not.
  Settings wakes bind the admitted input and use `gateway:settings` attribution.
  Home selects outcomes through its bounded, cancellable input envelope for both user
  turns and wakes; the native before-agent-start hook selects only ordinary requesters.
  A wake captures its request-policy cancellation cell and epoch before
  asynchronous selection. Native Stop and retirement invalidate that same logical
  lifetime across physical frame replacement; lane and SDK-send cuts reject stale
  preparation. Ordinary sessions retain their physical cancellation lifetime.
  Task-result and typed wakes acknowledge delivery and acceptance from the same
  canonical-message callback; a pre-append refusal stays pending without an idle retry.
  Ordinary outcome acknowledgement requires the bounded canonical reader's durable
  file-and-directory proof; failed proof defers without refusing the prompt.
  Root supplies its settings instances directly to Home and installs the
  same owners in Registry. Root starts expiry after initialization/observer setup. Registry disposal joins
  that installed engine before releasing shared stores or Home's workspace.
- `run-markers.ts`: durable per-operation crash/interruption evidence.
- `run-persistence.ts`: sole pending-receipt join and durable-write fence, bounded
  retry/retention, conflicts and SDK stop/diagnostic cuts through the native frame.
  Its write and disposal windows are `StallTolerantDeadline`s: time the event loop
  spent blocked does not expire a write that completed meanwhile.
- `gateway-work-registry.ts`: bounded admission/drain tokens and joined settlement.
- `run-work-owner.ts`: exact per-operation handles, retirement and marker-before-token
  orphan repair, with live retained-owner rechecks after persistence.
- `compaction-policy.ts`: operation-bound settings budgets, signal-fenced summary
  generation, provider 413 classification and the `tron-compaction-policy` descriptor.
- `run-abort-owner.ts`: foreground cancellation intent, exact settlement and accepted
  Stop steering recovery, with live SDK/queue ownership rechecks across awaits.
- `run-queue-owner.ts`: SDK queue identities, reconciliation, pending admission and shared
  revision/ordinal clock, retaining exact work owners across Pi callback gaps.
- `queue-commands.ts`: serialized clear/replace, receipt settlement, resource validation
  and shared text/resource/queue bounds; public run ports return its promises directly.
- `held-prompt-queue.ts`: accepted compaction/Stop-time input and its ordered deferred
  admission, edit/removal and flush lifetime; `queue-input.ts` owns shared input types; `kernel/resources/prompt-bounds.ts` owns the attachment bound.
- `completion-facts.ts` / `run-attention.ts`: canonical completion evidence,
  runtime ownership lane, full settlement/reconciliation and rebind scope. While a failed
  completion still holds its run marker, the idle phase reads `interrupted`, whatever the
  order of the failure and a continuation run; every marker owner that clears it on a live
  slot (including automation and task-worker owners) calls `runAttention.markerCleared`.
- `run-terminal.ts`: operation observation and the bounded presentation latch,
  final-run notification and canonical terminal classification. K5 owns held task/wake dispatch.
  A waiting episode is claimed before notification admission suspends, so overlapping
  terminals share it; failed admission releases only its still-current episode.
- `run-invocations.ts`: live invocation/failure state, canonical terminal dedupe,
  exact Stop attribution, transferred joins and bounded origin-command handoff. Transcript
  pages share a page-local canonical projection memo for hidden-wake lookups; live invocations
  still take precedence, and fallback hydration remains in this owner.
- `manual-compaction.ts`: manual admission/claim, deferred receipt, lane handoff,
  SDK execution, automatic adoption and exact cancellation/settlement lifetime.
- `prompt-admission.ts` and `prompt-input.ts`: serialized ordinary admission,
  exact SDK disposition, resource/intent preparation and opaque caller fences.
  Live worker steering joins Pi’s ordered queue even during automatic compaction.
  An admission still pending after the slow threshold (Gateway: 30 s, `admissionSlowLog`) logs one
  `session.admission.slow` record, and one more (`settled` or `failed`) when it ends, with only
  `sessionId`, `step`, `outcome` and `elapsedMs`. `step` is the last phase admission reached
  (`lane`, `attention`, `worker-trust`, `settling`, `settings`, `auth`, `before-admission`,
  `receipts`, `sdk`, with `:compaction` while Pi compacts during `settling` or `sdk`); it does
  not change admission, and a failing reporter is ignored.
  A graceful session shutdown ends each prompt still in the runtime queue once the run stopped as
  `failed`/`not-delivered`: Pi drops a queued message from its queue when that user message starts,
  and the runtime queue mirrors Pi's in queue order. Pi tells starts apart only by text, steering
  first, so whenever the same text sits in both its steering and follow-up queues the operations
  holding it are ambiguous for the runtime's life (checked against Pi's own lists at every queue
  reconcile, which follows every push into Pi's queues, and after a queue replace rebuilds them). Every terminal an ambiguous
  operation gets (delivered, queue cleared, edited or replaced, stopped, not delivered, shutdown)
  is written `outcomeUnknown`/`delivery-ambiguous`, and the mark is dropped once that receipt is
  saved, so it lives only while the operation is open. Their queue display and bindings can still
  be swapped while they are open, so a queue clear or replace is refused (retryable `conflict`)
  while any listed item is ambiguous: Pi's clear acts on what it really holds, which may be another
  message than the one listed. A queued prompt, or a queue replace, that would put one text in both queues, or
  queue the text of the prompt still starting, is refused the same way before it is accepted; only
  texts an input hook or template prepares into one still become ambiguous. A steer the abort delivered keeps its own settlement unless it is
  ambiguous; a crash leaves queued prompts `accepted` with no terminal.
  Session shutdown waits for an admission inside Pi's preflight (`input` and `before_agent_start`
  hooks get no cancellation signal, so a hook that never returns keeps shutdown waiting); once
  shutdown began, the preflight result of a `session.prompt` start (not a Home wake start) revokes
  it, so the prompt fails retryably as `preflight-rejected` after its start receipt, without a
  user message or model request. Effects a hook or pre-run compaction made before that stay.
  A Home task steer (`DelegationOperations.steerHome`, only from Home's task tool) has one 5 s
  deadline (`HOME_STEER_DEADLINE_MS`; only a test composes a shorter `HomeOwnerOptions.steerDeadlineMs`), a timer Home starts when its task tool call begins (not the tool call's own signal):
  before it holds the worker's lane (store reads, acquire, the lane wait, whose waiter is removed
  on expiry or Home cancellation) it is definitely not sent (`busy`, or Home's abort reason); once
  it holds the lane it enters admission with a caller-chosen operation id (`promptHoldingLane`,
  admission's existing lane-owned path) and is never reported as refused after that (a definite
  admission error before its start receipt passes through as is): at the deadline Home gets an
  unresolved conflict naming `steerOperationId` and `phase` (`started` when its start receipt is
  written, else `preStart`) while admission keeps the lane until it settles. Nothing resends it.
  Home's other controls and every other prompt keep their semantics.
  Home cancellation before SDK handoff prevents submission; a queued admission is
  not delivery and is not revoked by later caller cancellation. Manual compaction
  and ordinary session holds keep their separate admission rules.
  Provenance-rendered owned inputs carry `originalText` for literal-command recognition;
  unrendered inputs use their submitted text. Automation, Home briefs, worker steering,
  Interrupt text and settings notices supply that original before enveloping. It is
  admission input, not display readback or an authority grant. Scheduled extension
  commands remain refused before prompt effects or retained operation ownership.
  Home briefs retain their earlier binding order: `HOME_TASK_MARKER` is written before
  command refusal and remains as task evidence; no user message or SDK prompt is admitted.
  That binding marker is not an automation invocation or retained operation.
- `prompt-attempt.ts`: each SDK prompt/command promise, admission finalization and
  no-agent/command settlement, preserving live successor ownership across receipt I/O.
  If a command settles before Pi emits `agent_start`, its projected turn inherits
  the unused drain admission once, only for that command’s invocation.
- `request-pipeline.ts`: per-runtime request settings scope and provider-option
  replacement, live conversion/preparation and ordered stream-policy composition.
  Its complete abort-aware AgentSession stream boundary handles synchronous/asynchronous
  setup and result-only streams for ordinary responses and summarization.
  `RuntimeSlot` composes task-worker policy at this boundary: admitted workers request
  one-hour Anthropic cache retention, including cold-resumed tasks. Ordinary interactive
  sessions retain Pi's default retention. Other providers
  are unchanged; this policy does not enable cache warming. For Anthropic the pipeline moves the system
  cache mark to the end of the sections every project of a role shares (core through user-scope
  skills) by splitting the marked system block there, so another project's first request
  reads that prefix; the mark count is unchanged. Before each provider request it awaits the one guard
  a module may register through `SessionContext.requestGuard`; a refusal ends that request with an error
  message before anything is sent. Home resolves its physical model at activation,
  before wake credential checks and input sizing. Request settings still clamp thinking,
  but do not reapply the recipe model over an in-flight fallback.
- `turn-frame.ts`: the `<turn-frame>` of an agent-turn request (none while Pi compacts or summarizes a
  branch), after the newest user input or tool results. It is written to the session JSONL as a hidden
  `tron.turn-frame.v1` custom message just before the request is sent, so every later request replays it
  in the same place and each reply keeps the exact prefix it was created under (Anthropic drops a
  replayed thinking block, and OpenAI a reasoning item, whose prefix changed). A frame identical to the
  newest frame already in context is not written or sent again. Transcripts, Home's recent window and
  the history index leave it out; compaction and branch summaries see it as a user line. It carries the Gateway host's local date and timezone, model and thinking, activation (`user`,
  `wake`, `automation`, `task`, `subagent`), tools
  declared since the runtime's previous framed request (a request that fails before its frame is written
  leaves its changes for the next framed request), context layers whose system sections or project
  files changed since then (none on a runtime's first request), skills and prompt templates the
  resource loader added or removed since then (name and path), load warnings and errors it newly reports
  for skills, prompts or extensions (path and message; all current ones on a runtime's first request,
  never again while unchanged), and facts modules supply through
  `SessionContext.turnFacts` (Home's profile facts; a task worker's choice and subagent models). Pi defers prompt-section changes from tools enabled mid-run to
  the next run, so the system text stays byte-identical within a run and new declarations follow the
  earlier ones.
- `request-record.ts`: one content-free record per provider request of a Gateway session,
  taken outside the abort-aware stream and after every Pi and Gateway payload hook, so its
  stop reason is the run's. The request is read as units in cache order: each `tools` item;
  the provider's separate system field (`system`, `instructions`, `systemInstruction`), one
  unit per array item; then the conversation (`messages`, `input`, `contents`), where an item
  with a `content` array is its other fields followed by each content block and any other
  item is one unit. A unit is serialized without `cache_control`. Each recorded prefix is the
  byte size and the first 16 hex digits of an HMAC-SHA-256 of the SHA-256 of all units up to and including one point: the end
  of tools, each system unit, each cache mark (with its lifetime) and the whole request.
  `params` is the same pair over every other top-level field, keys sorted. System text that
  an API carries inside the conversation is part of `request`, and `system` is empty. The key
  is held only in process memory. A failure to compute a record never fails the request. A provider adapter's own payload
  normalization (Kimi) runs below this boundary.

## Contract

The native registry retains runtime membership. `runtimeEntries()` supplies a disposable,
insertion-ordered read snapshot; domain catalogs select and format that view outside the
registry. It is not a second runtime owner or membership cache. `retireIdleRuntime`
keeps physical retirement and exact resource checks native; Home supplies its uncertain-
publication selection, eligibility and refusal policy over those operations.

`RuntimeSlot` extends the kernel's `RunOperations`: one runtime object that peer owners
read directly; no run state is copied into it. The native frame supplies SDK resources, physical publication and full Home policy/
identity effects. Explicit model changes ask the live profile’s constraint before SDK
publication; native admission reads its physical-selection metadata. No provider API marker
or Home-specific model refusal lives in the run engine. Per-attempt observer registration
retains its raw promises and one live queue-decision callback, never a rebuilt context.
`RuntimeSlot` installs bounded tool cancellation on its Pi session and owns one
`DirectBashProcessOwner`. The process owner exposes the existing bash definition,
active-process state and joined abort operation; it does not own prompt admission.
`compactionPolicyModule` retains its registration position. Its live SessionContext
compaction port checks Stop before capture and publishes synchronously; policy restore
runs at session start. Settings resolution is injected from the admin settings
I/O owner through K6 admission; compaction keeps operation capture, validation failures and budget
application, not an independent layer resolver. Pi remains canonical for files
and compaction execution.
Branch summaries bypass agent request preparation: native and extension navigation
resolve the branch reserve through K6 immediately before SDK summarization, without
reloading fixed resource/shell settings. The cancellation owner's epoch revokes that
preparation if Stop arrives before the SDK creates its abort controller. Cache-warming mode is captured at chat
construction; changing Global mode does not republish it to an existing SDK manager.
Ownership is declared by [`gateway/run`](../../run.module.json).

## Invariants

An aborted request's error is classified as aborted using the request signal,
never error-message matching; successful terminal results remain unchanged.
Abort signals and grace periods, tool text, output and environment filtering remain
identical to Pi-backed Gateway execution. Cleanup targets only the owned process tree.
Oversized-request classification retains non-overflow provider errors unchanged.
A delegated task's root run marker belongs to operation settlement, not to any
one successful reply. Attention still commits each reply, but never stamps that
root marker with a reply completion: notices and report reminders can continue
the same invocation. Terminal invocation cleanup or the task's final acknowledgement
retires the root marker. Cold task recovery acknowledges any remaining root marker
after the task result is durable, preserving other operations in that session.
Independently owned wake turns retain ordinary completion stamping.

### Bounded lifecycle conformance

`task-lifecycle.reference-model.ts` states quiescent task laws independently of
the run implementation. Its `src/e2e/kernel/run/task-lifecycle.conformance.integration.test.ts` journey
drives real Registry/Pi sessions, durable task/marker stores and a faux provider:
start, steering, tool-interrupt without executing tools, Stop, report, same-session
resume, terminal Stop and observation. Seeded
fast-check commands check each step; a controlled late notice delays the second
real completion stamp until after invocation settlement. The model checks terminal
run release, immutable predecessor result identity and one distinct durable result
wake per operation. It does not prove child-process joining, wake delivery, arbitrary
interleavings, trust, or queue FIFO. Replay generated traces with `TRON_MODEL_SEED`
and the reported `TRON_MODEL_PATH`;
artifacts are written to `packages/gateway/test-results/kernel-run-lifecycle.json`.

## Entry points

[`RuntimeSlot`](runtime-slot.ts), the native frame in this module, installs these
primitives.

## Resource freshness

`resource-freshness.ts` is the registry-owned freshness authority for all live
slots, including Home. Registry admission captures their initial inputs; retirement
removes their state and unused project watches; disposal closes watches and joins
in-flight refreshes. Global agent resources, `agent/npm`, `~/.agents/skills`, each
live project's `.pi`, SDK-selected context files (including new ancestor files),
and resolved external resource paths and symlink targets are watched. Only `.pi`
and enabled resource directories use recursive watches; context files use exact-name
parent watches. Discovery never broadens an ancestor or project root into a recursive
whole-tree watch. Events settle briefly; busy slots wait for their next idle edge. The
slot's work-settle observer is that edge: when the last session-bound work settles
(including an accepted settings mutation's token) and nothing else runs, a pending reload
redrives at once, so a reload refused as busy is never stranded.

The SDK package resolver runs read-only with missing sources explicitly skipped;
watching never installs a package. For pinned slots the digest uses the checkout instead of live context targets.
It supplies the same enabled resource paths as
the loader. SDK skill descriptors (excluding skill bodies), the loader's skill diagnostics (so a
skill that newly fails to load reloads and reaches the turn frame), prompt/context/extension
bytes, package sets/manifests and schema-declared effective `reload` settings
complete the input. `requestLayers` supplies the
shared process-keyed layer hash, not a separate hashing scheme. The effective Project trust and trusted MCP definitions join the digest for ordinary
slots. Global `agent/AGENTS.md` is always an explicit input, including Home;
Home's compiled core rules remain separate. Outside-change notifications invalidate
the same owner; they do not create another session-reload path. An identical input
skips runtime reload and keeps the provider prefix unchanged. Successful reloads
alone advance applied state; failures remain pending for another idle edge or
relevant file event. Retention leases do not block reload: native slot admission,
not the broader eviction-busy flag, decides whether runtime work is idle.
Public command, detail, context and resource reads serialize on the slot lane through
reload publication, so a newly loaded catalog cannot escape before its
`session.resourcesChanged` notice. Streaming turns do not hold this lane.
Trust transactions keep public settings reads fenced until commit or compensation.
Their snapshot refresh reads the session layer internally without re-entering that
public fence; application and compensation use the same reload owner. The registry
pauses and joins the freshness owner's in-flight reload before acquiring the slot
trust fence, retaining pending invalidations until commit or retirement resumes it.
This prevents an automatic reload from racing a trust undo as unrelated busy work.

## Signals

Existing aborted/timed-out command errors and bounded-tool cancellation results.
Tool completion exports one content-free count into the existing logger and the daily observation counts.
Compaction diagnostics remain with the
[session run owner](../../sessions/README.md#signals).

| Signal | Meaning / diagnosis |
|---|---|
| `logs/requests.jsonl` line (not a logger record) | One per provider request: `sessionId`, `kind` (`home`, `worker`, `ordinary`), provider, model, API, `hashKey`, `params`, `tools`, `system[]`, `marks[]` (`at`, `ttl`, `bytes`, `hash`), `sections[]` (each named system-prompt section's `name`, `bytes` and keyed `hash`), `request`, `usage`, `stop`, and `skillIndex` (the role had `read` and an advertised skill). To explain a cache miss, compare the line with the session's previous line under the same `hashKey`: the first prefix whose hash differs is the layer that changed, a changed `sections[]` hash names the system section within it (Home requests carry none: the Home frame is one unsectioned system message), and a changed `params` hash is a changed request option. With every earlier prefix and `params` equal and `cacheRead` 0, the cause is outside the request (lifetime expiry or provider eviction). Across Gateway runs only the sizes compare. |
| `logs/observations/<UTC day>.json` (not a logger record) | Content-free daily counts per request `kind` (`home`, `worker`, `ordinary`), owned by `transport/observation-counts.ts`: `requests`; `skillIndexRequests` (requests whose role had `read` and an advertised skill index); `gaps` between a session's consecutive requests in this Gateway process (`lt5m`, `lt1h`, `gte1h`; a session's first request after a start has none); `calls` per tool name, nested calls included; `skillOpens` per skill name for a successful direct `read` of an advertised skill file. Opens through `bash`, codemode or a non-advertised path are not counted, so a kind with `skillIndexRequests` 0 has no open evidence rather than zero opens. `since` marks the first observation of a day, so a day that started late is explicit; downtime later in a day is not marked. Restarts reload the day. A fourteen-day window is ready fourteen full days after the Gateway that writes it is running. |
| `capability.usage` | info: actual SDK completion count, registered capability name (otherwise `unknown`), execution `ok`/`error`, preparation `refused`, or unknown tool; execute-latency bucket only (`lt100ms`, `lt1s`, `lt10s`, `gte10s`, `unknown`). Preparation refusals have no execute duration. Includes nested calls; never records arguments, results, paths, queries or call/session IDs. |
| `runtime-prompt-failed` with repeated [`home.task.inbox`](../../modules/home/README.md#signals) `admission-aborted`/claim transitions | With zero provider calls and no intervening user activation, memory resume or new source event, diagnose premature pre-append wake acceptance. |
| Project-trust error details `failure` / `rollbackFailure` | Inspect both on a failed-compensation error. `Project trust is being reconfigured` from the reload itself indicates a public-read fence was re-entered by its transaction owner; the project-lifecycle successful-compensation case distinguishes this from an actual resource-loader failure. |
| `terminal-receipt-persistence-failed` | A completion ownership write failed. For a terminal Home task whose socket snapshot still says `running` without an operation, compare its canonical replies and task marker: a root task marker must not own an individual reply completion. |

`session.resources-reload` records `completed`, `unchanged`, `deferred`, `failed`,
`cwd-missing` or `watch-failed` with an optional session ID, never resource paths or content. A `failed` record carries
the `stage` that threw (`digest` reading inputs, or `reload`) and its error `code` or name (for
example `EACCES`), never its message. A refresh that fails while the session's working folder is no
longer a directory records `cwd-missing` once instead and stops refreshing that runtime's resources;
the folder is never recreated. `deferred`
means accepted work prevented reload; settling the last session-bound work must lead
to `completed` without another resource write. Failures warn; other outcomes are
informational.

## Verify

```bash
scripts/tron test gateway src/kernel/run/direct-bash-process-owner.integration.test.ts src/kernel/run/run-markers.lock.integration.test.ts
scripts/tron test gateway src/kernel/run/compaction-policy.integration.test.ts
scripts/tron test gateway src/e2e/kernel/run/task-lifecycle.conformance.integration.test.ts
scripts/tron gate --check
```

## Not here

Canonical Pi resource binding/publication and profiles remain with the concrete native
frame; delegated worker lifecycle is separate. Durable attention is owned by its store,
not by a second run-state authority.
