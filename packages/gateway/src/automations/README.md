# gateway/automations

## Purpose

The Gateway is the sole scheduler and canonical owner of durable automations:
definitions, triggers, the run ledger, dispatch into sessions and settlement. Pi
extensions and subagents may run inside a scheduled turn but own no timer,
definition, retry or ledger. iOS and the first-party `schedule` tool (including Home) are clients.

## Owns

`automation-service.ts`, `automation-scheduler.ts`, `automation-executor.ts`,
`automation-store.ts`, `automation-home-trigger.ts`, `schedule.ts`,
`schedule-module.ts` (optional-owner descriptor), `tron-schedule-extension.ts` and `zone-table.ts` (a timezone's
UTC offsets around an instant, from Intl: the trusted input of proof block `schedule/calendar`; a table covers the
UTC day of the instant asked about plus `ZONE_TABLE_REACH_MS` either side, so it is a pure function of the timezone
and the day, and recently built tables are kept). A calendar time that is not a finite instant is refused as
`Schedule boundary is invalid`. `schedule.ts` decides occurrences by
calling proof blocks `schedule/occurrence` (once and interval triggers) and `schedule/calendar` (calendar triggers)
([`gateway/core`](../core/schedule), generated from `packages/core`): it converts timestamps to milliseconds and
back and holds no copy of that arithmetic. Store: `state/automations/`, strict schema-version-2
owner-only documents, each with one definition, one ordinary nonterminal run or a
Home message outbox (`currentRun` plus `pendingHomeRuns`), and `MAXIMUM_AUTOMATION_HISTORY` retained terminal runs. Older shapes are not admitted, migrated or projected. Writes
sync the file and its directory before acknowledgement.

## Contract

Persisted UUID and `automation:<UUID>` codecs belong to the stateless L1
[`gateway/automations-contract`](../modules/automations/README.md) owner. Scheduling,
action/trigger admission and durable-record validation stay here; the validator
uses those same identity codecs as the scheduler, executor and cold catalog.

- **Triggers** (`automations.v2`): one-time, anchored interval, and IANA-timezone
  daily/weekly. Calendar gaps advance to the first valid minute; repeated minutes take
  the earlier instant; a civil date the timezone skips entirely (or whose remaining
  minutes it skips) has no occurrence and is skipped. Misfire `latest`|`skip`; overlap `skip`|one `queueLatest`.
  Recurrence advances from schedule time, not completion; clock movement never
  recreates a recorded occurrence. A schedule-tool interval whose resolved target is Home (created or updated) is
  anchored at the next 10-minute boundary, so Home's repeating checks share wake slots
  (one batched activation) while each keeps its cadence. Catch-up, history, batches, timers, prompts,
  storage and concurrency are bounded.
- **Targets**: one existing persisted user session (prompts and notifications), or one
  Gateway-canonical workspace with `newPerRun` sessions (prompts only, intervals of at
  least 24 hours, since generated sessions are never auto-deleted). Workspaces must
  exist and have a resolved trust decision; Automations create no directories,
  worktrees or branches. A Home target binds `homeId` and `routeGeneration`; it accepts
  plain prompt text only, with no resource invocation or notification action.
- **Home messages.** Each firing snapshots its name, message and route in the automation
  ledger. Home owns the typed trigger admission and its existing single-flight wake;
  Automations own the outbox and its durable acknowledgement. Busy, disabled, memory-paused,
  blocked or cooling Home retains the individual firings. Eligible messages batch into one
  wake; cooldown is 60 seconds per automation, never global. Pausing a definition stops new
  scheduled firings and holds queued automatic messages until enabled; an explicit
  manual Run Now remains eligible while paused; an uncertain blocked definition needs resolution. Pending messages prevent deletion or retargeting;
  explicit run cancellation addresses an exact unclaimed firing. Claimed delivery refuses
  cancellation until its owner settles. Stale Home routes never redirect to a new Home.
  Canonical `tron.home-trigger.v1` messages render **Automation · name** and have no
  maintainer authority. A run succeeds after its canonical message and attribution are
  durable, not after Home finishes replying. The service recovers producer claims before
  exposing its trigger source: absent canonical messages release the whole operation's
  unpersisted claims, even while Home is paused. Recovery repairs attribution only through
  the original route and chapter, or acknowledges existing durable proof, without appending
  the same firing again. A stale partial message stays with its original chapter and cannot
  block admission on the current Home route: it becomes `outcomeUnknown` and uses the existing
  receipt-backed run-resolution decision. That decision preserves the original message and
  route; it never silently declares delivery successful or replays it. Current-route partial
  inputs join one recovery batch. A singleton uses a hidden native resume input, bound to
  the existing canonical message before acknowledging it, rather than appending it twice.
  The execution chapter and operation bind only at actual admission, not while queued.
- **Failure notice.** For a live scheduled wake with attributed firings and a proven agent
  error, Home can receive one separate gateway notice. It names the count and up to four
  automation/run ID pairs, never names, prompt text, replies or errors. It grants no authority,
  verifies no effect and does not requeue work. It is a single in-memory slot for the original
  Home, enable generation, route generation and chapter. A memory pause holds the notice;
  disabling Home invalidates it even if re-enabled in the same chapter. Attempted admission
  consumes it. Restart, rollover, cancellation or insufficient headroom can lose this hint.
  User turns, Stop, missing terminal evidence and inputs steered into a running turn
  (including a notice) never create notices.
- **Expiry and pause.** Optional `provenance.expiresAt` applies to every automation;
  create definitions and `schedule create` accept `expiresAt`. Existing provenance
  loads unchanged. Expired definitions are shown as expired, contribute no
  definition-count slots, and cannot run manually or automatically.
  The generic interval minimum is 60 seconds; no Home-only interval, lifetime or count limit exists.
  Paused definitions resume only through explicit enable, not run resolution or scheduler state writes.
  The canonical record validator fences all publication and disk admission, including internal mutations.
  Physical byte bounds still protect storage; expiry does not delete retained history.
- **Dispatch.** Ordinary runs snapshot their target and concrete session ID before dispatch
  (workspace runs get a predetermined UUID created through
  `RuntimeRegistry`/`RuntimeSlot`). Existing-session leases, prompt admission and canonical
  recovery/marker reads use those native owners directly. Shared K5 `DelegationOperations`
  orders durable acknowledgement before lease release; it has no forwarding admission
  or evidence facade. Scheduled prompts never
  steer or enqueue into an active turn; a busy target waits durably. Resource actions
  revalidate the typed skill or prompt inside the slot and carry automation
  provenance. Extension commands, attachments, shell, webhooks, deployment and Gateway
  lifecycle are not automation capabilities; RuntimeSlot rejects scheduled text that
  resolves to an extension command before any effect or retained operation ownership.
  Recognition uses the original action text carried by admission, not the rendered
  provenance envelope. The rejection signal is `agent-admission-rejected`; the owning
  runtime-registry integration case also proves that no marker, lease or work survives.
  This effect-free ordering describes automation runs; Home task briefs keep their
  earlier binding marker before refusal, as documented by the Run owner.
- **Host admission.** There is no automation count. Each scan starts every due run while
  `hostAdmission()` (`foundation/host-memory.ts`) admits; under warn or critical kernel memory
  pressure due runs stay `waiting` with reason `memory-pressure` and the next scan (at most 60 s)
  takes a fresh reading. `MAXIMUM_DISPATCHES_PER_SCAN` bounds one scan's work.
- **Settlement.** Occurrences and runs are durable before dispatch. Pre-admission
  transient failures retry with bounded backoff (five attempts); a `busy` refusal waits exactly
  its `retryAfterMs` (else about 5 s) without spending an attempt; accepted agent failures do not.
  Accepted work without exact terminal evidence becomes `outcomeUnknown`, blocks
  future occurrences and needs an explicit receipt-backed resolution (refused until
  its process-local owner retires). Successful completion stays marked until the
  terminal record is durable, so recovery finishes settlement without replaying.
  Three consecutive definitive failures open a circuit breaker. Running work has an
  exact operation-fenced cancellation and deadline, not a pause.
- **RPCs.** Reads: `automation.status`, `.list` (no action bodies; paged under an
  opaque catalog lease), `.get`, `.schedule.preview {trigger, after?, limit 1–20}`
  (never writes), `.run.list`, `.run.get`. Receipt-backed:
  `automation.create`, `.update`, `.enable`, `.pause`, `.delete`, `.runNow`,
  `.run.cancel`, `.run.resolve`. Definitions use revision fences; scheduler state has
  its own revision. `automation.changed` is only an invalidation hint.
- **`schedule` tool** targets its own persisted session, a new session in its
  workspace, or `home` for an attributed Home message, and dedupes by tool-call identity. A session lists, shows and
  manages the automations it created or that target it; the current Home route's session manages every automation,
  as paired clients do, and `list` names each one's owning session (creator, else target session, else the current
  Home for a current-route Home target), 50 per page from `offset`, with the remaining count and next offset in its text. Results carry readable `when`, `status`, `runsIn` and `expires` facts in `details`, a snapshot at call time for the iPhone sheet only; the model text is unchanged. An `update` `target` always resolves from the calling session, so
  Home can move another session's automation only onto its own session, workspace or Home. Revision fences still apply. One tool authority check uses live session profile
  and delegated-worker facts: Home mutates without confirmation, delegated workers
  (including their subagents) cannot mutate, and ordinary sessions need a UI
  confirmation on every turn, automation-originated included, and are refused without a UI. A trigger grants no approval authority. Paired credentials are machine-administrator
  credentials, so any paired client may manage any automation. In Home, `show` with only
  `automationId` lists scheduled times and run IDs for retained Home firings, newest recorded
  first. It uses the firing’s target, not the current definition, and adds no action text or
  inferred outcome. History holds at most 64 terminal runs and can shrink under the record
  byte limit. Read-only `show` with
  `automationId` and `runId` returns the immutable run snapshot’s prompt or notification
  text as model-visible JSON pages (`offset`/`limit` in UTF-8 bytes, maximum 4096;
  follow `nextOffset` until null). This uses the same session-ownership check as `show`
  and the shared host byte pager used by task reports; it never reads the current mutable
  definition in place of the firing snapshot. Home’s canonical trigger text remains whole.
  For a Home firing only, each page includes `home.delivery` (`attributed` for durable receipt-backed
  success, otherwise `unconfirmed`), `home.turn` and `home.effects` (`unverified`). The turn belongs
  to the original chapter and operation, shared by a batch. Its invocation terminal can prove
  `failed` or `interrupted`; a completed terminal also needs an assistant stop (`completed`) or
  length limit (`limited`) after the input and binding, before that terminal. Missing, unresolved
  or ambiguous evidence is `unknown`. This read exposes no Home response, never replays work and
  does not change the delivery ledger, list or RPCs.
  Composition supplies the canonical receipt owner's existing mutation operation;
  this tool owns no receipt lane or completion policy. `update`, `delete`, `runNow` and
  `resolve` require `expectedRevision`; `pause` and `enable` apply at the current revision when
  it is omitted, and keep the check when it is given. A required revision that is missing, or
  any stale revision, is refused with the current revision in the text and in the tool
  result's `details.currentRevision`. `update` patches supplied name, trigger, action or target fields, and
  preserves omitted fields, activation and expiry. Trigger replacements use the same
  exclusive forms as create; action replacements supply either prompt or notification.
  Revision conflicts reject the update without writing. Diagnostics use the shared
  module log port, not a transport logger dependency.

## Invariants

- A crash before canonical invocation or marker evidence may requeue the same run; a
  run never creates a second session or writes Pi's JSONL.
- Startup reconciles targets and runs before dispatch opens; a malformed record stays
  untouched and disables dispatch for that evidence.
- Shutdown and drain close the scheduler synchronously, cancel pending admissions
  and join dispatch through terminal acknowledgement; an expired wait reports a
  blocker, never successful retirement.
- Timer arming derives from one catalog snapshot, never shared across writes.

## Entry points

`AutomationService` (RPCs), `AutomationScheduler` (timers, catch-up),
`GatewayAutomationExecutor` (ordinary dispatch), `AutomationHomeTrigger` (Home outbox),
`tron-schedule-extension.ts` (the tool).

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `stale-home-delivery` | run state | `automation.run.get`: `outcomeUnknown` preserves the original `executionSessionId` and operation; inspect that chapter before the explicit receipt-backed resolution. No redirect or replay. |
| `agent-admission-rejected` | run failure reason | A scheduled literal extension command is refused using its original action text. The runtime-registry refusal journey checks absent command effects, work, protection and marker; an explicit user command still executes. |
| `automation.dispatch-failed` | warning | Dispatch, recovery or settlement failed (`automation-diagnostic.ts`): `referenceHash` (automation ID, or `scheduler` for a scan) and optional `operationHash` (run ID), 16 hex characters of SHA-256 |
| `automation.recovery-step` | info | One part of recovery finished: `step` (`store`, `reconcile-targets`, `scheduler-recover`), `durationMs`; target count and slowest target kind in the message |
| `automation.recovery-deferred` | warning | Initialization ran before the catalog could prove a target or a run's recovery evidence, so recovery waits: `reason=catalog_not_ready` |
| `automation.recovery-resumed`; `automation.recovery-resume-failed` | info; warning | The next reconciled catalog cut reran deferred recovery and started the scheduler, or that rerun failed for a reason other than `catalog_not_ready` (which stays deferred) |

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/e2e/automations/automation-home.e2e.test.ts
```

Behavior lock: `src/e2e/automations/automations.owned-run.lock.integration.test.ts`
(a session and a workspace prompt run now through the owned-session boundary on the real
Gateway: provider requests, JSONL, frames, records and command receipts).
`src/e2e/automations/tests/automation-rpc.lock.integration.test.ts` adds real-socket schedule preview,
list, stale-write refusal and records persisted across a Gateway restart.
Its disposable trace is `test-results/automation-rpc/trace.json`.

## Not here

Session lanes and owned dispatch: [gateway/run](../sessions/README.md). The iOS
Automations UI: `packages/ios-app`.
