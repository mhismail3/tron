# gateway/providers

## Purpose

Provider-facing policy on top of Pi's model runtime: account usage reads, first-party
OpenAI account eligibility, context-window policy, model fallback queues, recents and
release dates, virtual models and provider-specific request policy (Moonshot Kimi K3).

## Owns

`provider-usage.ts`, `model-usage-ledger.ts`, `openai-model-eligibility.ts` (`OpenAIModelEligibility`),
`context-window-policy.ts`, `model-queue.ts` and `model-queue-extension.ts`,
`recent-models.ts`, `model-release-date-catalog.ts` (+ JSON data), `virtual-model.ts`,
`kimi-k3-policy.ts`, `claude-code-identity.ts`, `anthropic-full-context.ts`,
`provider-runtime.ts`.

Queue roles, setting-key addresses and lexical model-reference parsing belong to
[the settings vocabulary](../kernel/settings/README.md), not provider queue execution.
Gateway composition constructs the provider queue with the shared usage/runtime,
projection path and lazy settings reader; Home shares that owner.
The runtime policy assembles its ordinary-session extension after the other modules
and before worker controls, reading canonical fixed settings and the worker fact.

## Contract

- **Pi stays canonical** for provider IDs, credentials, models and retries. The global
  provider runtime (`GlobalProviderResources`, in admin) loads the user's global
  extensions without project resources; project-only extension providers stay in
  their trusted project runtime. It replays every extension's ordered provider
  contributions after unregistering old layers, so removing or reordering a
  contributor leaves no stale fields; a per-extension failure keeps that extension's
  last working registration. Catalog, usage and refresh reads serialize with this
  reconciliation; new global auth is refused retryably while it is pending.
- **Virtual models** are replayed by `GlobalProviderResources`; the picker marks them
  virtual while assistant rows, context limits, usage and cost use Pi's routed
  physical model.
- **`provider.usage`** (`provider-usage.v1`) queries only exact first-party shapes:
  Anthropic OAuth (subscription quota `/api/oauth/usage`, with the bearer Pi's
  built-in `anthropic` OAuth login resolves from `auth.json`; Pi alone refreshes it,
  under its credential lock), OpenAI Codex, OpenRouter, Kimi
  Coding, Z.ai (incl. China), Moonshot Open Platform (balances per region and
  currency, no windows) and OpenCode Go (5-hour, weekly and monthly windows; a 403 is
  unsupported only for `EntitlementError`, rejected for `AuthError`, else unavailable).
  Google Antigravity (`antigravity-acp`, only while every model uses that provider's own
  API) has no HTTP endpoint: the Gateway emits `antigravity-acp:quota:request` on the
  global extension event bus and the provider package answers from agy's own `/usage`
  command (no inference); Gemini groups become Weekly and 5h windows, other groups
  (models Tron cannot route there) are dropped, and no reply within the timeout is
  `unavailable`. The quota is agy's own signed-in account, cached 60 s per runtime and
  auth binding; each miss spawns agy (~2.5 s), so the `provider.usage` RPC never waits on it:
  it returns the last success (its real `updatedAt`; `stale` once older than 30 min), or
  `unavailable` "Provider usage is refreshing" before any success, at once and refreshes in the
  background through the one in-flight request. Gateway start warms it. A sign-in or sign-out
  starts a new account generation and forgets it; model-queue reads keep the 60 s cache.
  Only the global extension bus is asked, so a project-scoped install reports `unavailable`.
  Custom base URLs are unsupported and never sent to a first-party endpoint. Values a
  provider omits stay absent. Exhaustion is a readable window at 100%; no usage read
  skips a model-queue entry. Provider, window and balance counts are bounded (`provider-usage.ts`); successes
  cache for `FRESH_MS` keyed by provider and auth fingerprint, failures back off.
- `provider.list` reports `usageSupported` (the same predicate) and `localOnly` (every
  model and provider base URL host is loopback, so clients show unlimited). A
  credential-only provider may list `modelCount: 0`.
- **OpenAI usage is borrowed** from Codex: only while `openai` uses OAuth and both
  `openai` and `openai-codex` resolve to first-party shapes, `provider.usage` for
  `openai` runs the Codex `wham` read with the Codex credential (`source`
  `openai-codex.wham`) and `provider.list` sets `usageLentTo: "openai"` on the Codex row.
  The `openai` credential is never used for usage; a missing Codex login is
  `unconfigured`; a login change mid-read answers `unavailable`. AuthBroker serializes
  OpenAI and Codex OAuth (both use callback port 1455).
- **OpenAI OAuth eligibility.** One Gateway-wide `OpenAIModelEligibility` owner (Home
  borrows it through the composition-supplied `sessionRuntimeView`; method overrides stay
  session-local, with the view and Home cache policy created only on lazy acquisition) reads the same token's `GET https://api.openai.com/v1/models` (paged, bounded by
  `REQUEST_TIMEOUT_MS`, fresh for `SUCCESS_TTL_MS`) and keeps only `visibility: "list"` slugs the SDK registers, in
  account order. That list is the only authority for first-party OAuth choices; before
  a success, or after a failure without a same-token success, OAuth OpenAI offers no
  choices. API-key OpenAI and custom endpoints are unchanged, and a provider with any
  non-first-party model is left alone. Chat/default model changes, `provider.list`
  counts and `model.list.available` apply it; a new session replaces an ineligible
  saved default with the first available model without rewriting settings; existing
  sessions are never rewritten. Extension `ctx.setModel` and extension re-registration
  of `openai`/`openai-codex` are outside this policy (no SDK pre-selection hook).
  Attached runtimes reload their availability snapshots only when the eligibility
  state (account, OAuth flag, slugs, names) or the stored-credential set changes, never per read, so `provider.list`
  and `model.list` cost does not grow with the open sessions.
- **Runtime construction.** `createProviderModelRuntime` supplies canonical auth/model paths,
  offline refresh defaults and Kimi, Claude Code identity, then Anthropic full-context policy
  wrapping for Gateway and session runtimes. The identity policy sends the Gateway's Claude Code version
  (`claude-code-identity.json`) as the `user-agent` of stored-OAuth `anthropic` requests. The
  full-context policy (`anthropic-full-context.ts`) turns Pi's Anthropic message threads off, so
  every Anthropic Messages request resends its whole conversation.
  Every request's identity carries no provider attribution headers (`attribution: null`).
  The registry receives this factory from composition; injected raw factories use the same policies.
- **Moonshot Kimi K3** caps the completion reservation (`kimi-k3-policy.ts`) via
  `max_completion_tokens` (Moonshot TPM counts the reservation). Account and org quota
  errors are non-retryable; max-concurrency with explicit guidance gets one bounded
  retry; transient overload stays retryable.
- **Context extension descriptor.** `createContextWindowModule` registers the existing
  context-window hooks through SessionContext's `restore`/`apply` port and attaches
  owned runtimes through `modelRuntimeInstalled`. Composition supplies the eligibility
  owner; borrowed Home views never attach. Slots retain and release their exact attachment.
  The same policy owns `initialModel`: new runtimes refresh eligibility before accepting a
  saved default or selecting the first eligible fallback; existing transcripts never use it.
  Its `contextPolicy` factory constructs the concrete session policy after SDK creation;
  the runtime keeps only the neutral `ContextPolicy` port and exact-session binding.
  The provider policy remains the sole owner of budgets and canonical overrides.
- **Unguarded execution.** A model whose API runs its own tools and shell outside Tron's guards
  (`UNGUARDED_APIS` in `model-queue.ts`: `antigravity-acp`) is never available to a queue: worker and
  subagent queues, background completions, inherited delegation, resume, explicit child and fallback
  all read the same availability, which skips it with that reason. The one exception is a Home
  `delegate` that names that model explicitly while Home's activation is the maintainer's turn
  (`HomeRequestPolicy` kind `user`, not a wake): availability admits it for that one task, the
  launch queue holds only it so nothing falls back onto or off it, and the admission's model source
  says read-only and tool limits are not enforced. Resuming that task refuses. A chat the
  maintainer points at such a model directly is unaffected. Pi's model catalog carries no
  execution attribute, so the API list is the classification until a provider declares it.
- **Metered spend brake.** Each usage adapter declares its `billing` (`metered` or `overage`);
  `BILLED_USAGE_PROVIDERS` derives the setting's provider options from it. `ModelQueueOwner` alone reads `run.spend.dailyCents` and owns
  `<tronHome>/state/model-spend.json` (version 1, 0600): per metered provider, the local day,
  the reading kind (`balance` or `extra`), the last USD reading in cents and the cents spent today
(a drop that straddles midnight counts toward the new day). Rows are replaced on a new local day;
  a malformed or oversized file skips metered providers until fixed, never resets.
  The brake runs at admission and, for a task worker, before every request (`spendBrake` through
  `SessionContext.requestGuard`, reusing the 5 s fresh-reading rule): a braked request is never sent,
  and the worker queue moves the run to its next available model or reports the queue exhausted.
  Mid-run the brake fails closed exactly as at admission: an unreadable balance or spend record
  refuses the request, since unknown billing never authorizes spend. Pi routes a virtual model
  before the stream, so the guard always sees the physical provider.
- **Background call ledger.** `ModelQueueOwner.complete` is the sole observation seam;
  cancellation is rechecked after ledger admission before each dispatch. Every
  `runtime.completeSimple` call settles to one row, including queue fallbacks,
  returned errors/aborts and thrown failures. `model-usage-ledger.ts` alone stores these
  counters in `<tronHome>/state/model-usage.json` (version 1, 0600, included in backups).
  Missing initializes empty; malformed, oversized, non-regular or unreadable data refuses
  startup or the next call before dispatch, never resets. Durable atomic publications
  serialize, fsync and prune oldest first to `RETENTION_MS`, `MAX_RECORDS` rows and `MAX_BYTES`,
  enforced on startup and completion; idle files are pruned on next startup/completion.
  An accounting failure after completion diagnoses but preserves the completed model
  reply or original thrown error, without replay. That call may have missing usage;
  the prior file remains unless rename succeeded before a failed directory sync, in
  which case publication is uncertain and the next operation reads the actual file.
  Startup and pre-dispatch ledger failures still refuse; corrupt bytes never reset.
  The allowlist is provider/model, queue role, call kind, completion timestamp (Unix ms),
  owning session or task ID, fixed outcome and fresh input/output/cache-read/cache-write
  counters. Known `cacheWrite1h` is split from total writes to derive 5m writes; absent or
  invalid counters stay null. Replies containing only zeros are conservatively unknown:
  the SDK also initializes omitted usage to zero. Thrown calls have unknown counters. No prompts, responses, credentials, headers,
  arbitrary provider error text or cost estimates are stored. No ledger data is exported,
  sent to providers or exposed through wire/UI. Direct queue callers supply their explicit owner.
  Hidden SDK retries and crash-interrupted calls are not separate rows. A completion
  that outlives its caller's wait still records when it settles while Gateway lives.
- **Model recency.** The provider descriptor owns `RecentModelStore`, `model.recent`
  and the `modelUsed` hook. Only admitted user-input runs record usage; preference
  writes stay off the run path, failures diagnose, and shutdown drains writes before
  shared stores release. The kernel never holds or forwards the preference store.
- Context windows, recents and release dates:
  [runtime configuration](../admin/runtime-configuration.md#context-windows).
  Model fallback queues: [settings contract](../../docs/settings-contract.md).

Provider queues and usage adapters consume the common upstream-error vocabulary
in `util/upstream-error.ts`; transcript projections use that same classification.
Anthropic's HTTP 400 `You're out of extra usage` is a usage-limit refusal, not a
permanent source or authentication failure. Configured worker/background queues
may use their normal fallback; this classification never enables credit or changes
billing, and a subscription's aggregate quota does not prove a model is entitled.
Queue eligibility still treats both usage caps and throttling as usage-limit
failures. OpenCode Go's usage endpoint retains its distinct entitlement/auth/other
403 outcomes; transcript copy never interprets every 403 as a subscription issue.

## Invariants

- Raw credentials and provider response bodies never leave the Mac or reach logs.
- An account's usage or eligibility list never serves another token or account.
- Tron never migrates or aliases a retired provider ID.

## Entry points

- Usage adapters: `provider-usage.ts`; eligibility: `OpenAIModelEligibility`.
- Queue availability and fallback for worker, background and subagent roles:
  `model-queue.ts`; Home owns worker choice at delegation. Typed queues are the
  routing authority, not learned Profile prose. In a Home task worker with a subagent
  queue, `model-queue-session.ts` adds the worker's choice (from its fixed model and
  thinking settings and their recorded source) and the live subagent queue availability
  to the turn frame. Briefs carry only the task.
- Home checks its configured chat model at prompt and wake admission, then uses
  [the worker queue](../../docs/settings-contract.md) for fallback. Exhaustion carries the
  earliest known reset across those choices to the Home scheduler. Local backoff
  estimates are not reset signals. A cached full window crossing its reset needs a
  fresh reading; a deadline alone never makes a model eligible. While a Home wake
  waits on exhaustion, existing global usage reads can show renewed quota, and
  guarded queue checks can identify an eligible fallback. Neither observation
  polls providers or replaces admission. Home's fallback
  record keeps the usage-limit classification, not another session's provider text.
  The Home extension
  advances immediately after Pi exhausts retries; its failed set lasts until
  `agent_settled`. Its `tron.model-queue` entries carry role `home`, so they never
  override a worker choice or the next Home activation.
- A worker's provider error after Pi's retries (`model-queue-extension.ts`): the first in an
  operation waits 60 s (task Stop or drain cancels it) and retries the same model; a later one
  moves down the queue without recording the model in the shared usage ledger, so other
  sessions keep it; the task's canonical `next` keeps the moved-to model across a resume.
  An explicit delegate model launches with a one-model worker queue, so it never moves.
  Each step appends a `tron.model-queue` entry (`waitedMs` or `skipped`, `next`) whose
  `reason` keeps the upstream error category, such as `authentication`, visible.
- `readWorkerQueueSelection` projects this owner's canonical fallback entries
  after the latest explicit choice. Settings can mask that progression with
  Project without resetting it to the original worker seed.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `model-queue.usage-failed` | error | The local counters ledger refused startup/call or failed publication: `source: models`, fixed `code` (`invalid-store`, `read-failed`, `write-failed`); no provider exception text; inspect `state/model-usage.json` locally and preserve corrupt bytes |
| `model-queue.skip` | warning | A fallback queue skipped a model for a background call, or a call hit a usage limit: `source: models`, `code` (queue role); the message names `provider/id` and the reason |
| `model.release-dates` | info on refresh; warning on failure or ignored persisted data | A release-date fetch completed or persisted state was rejected: `updated`, `providers`, `unrecognizedDates`, up to three `unknownDateSamples`, `reason` |

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/providers/provider-usage.integration.test.ts \
  src/providers/context-window-policy.integration.test.ts
```

`src/transport/openai-model-eligibility.integration.test.ts` covers the account list.
Live sign-in and the current account's membership remain manual maintainer checks.

## Not here

- Provider auth flows and the model catalog store: [admin](../admin/README.md).
- Connection accounts: [connections](../../docs/connections.md).
