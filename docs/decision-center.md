# Decision Center

Status: shipped at `27cb7f592a` (2026-12-04); §1–§7 are the v1 design it implements. v2 changes
(2026-12-05: closed patterns, one card per piece of work, concise face, agent messaging, the
improvement lane) are folded into the sections they change.

## Why

Agents can now work for hours at a time, so Mohsin's attention is the scarce resource, and
the thing that spends it is decisions. Today a decision reaches him in one of nine forms. Some
of them block the agent's turn, some are lost on a restart, and none can be counted. The Decision
Center replaces them with **one Gateway-owned queue of self-sufficient decisions**:

- agents post what they need and keep working;
- he answers items in any order on his iPhone, adding free text if he wants;
- the answer wakes whoever is waiting;
- every answer is evidence that turns repeated patterns into standing rules, so fewer
  decisions reach him over time.

It follows Feder's "ranked inbox of decisions, every yes or no teaches it" and Yegge's "the
only constraint remaining is human attention" (hands-on, taste and accountability gates).

## 1. Inventory of today's decision surfaces

Paths are relative to `packages/gateway/src` unless they start with `ios-app/`.

| # | Surface | Owner (file:line) | Blocks? | Answer flows back | Persistence | Fate |
|---|---|---|---|---|---|---|
| 1 | `ask_user` form | `extensions/tron-ask-user-extension.ts:58`; absent path `:78`; absent = Home not viewed `extensions/ask-user-module.ts:9`; broker `kernel/host/semantic-ui-broker.ts:228`; iOS `ExtensionFormSheet.swift`, `AskUserToolPresentation.swift` | Yes: it holds the tool call. Home answers "absent" when he isn't viewing | `extension.respond` → `broker.respond` → tool result | In-memory pending interaction, lost on restart (`tron.ask-user.interrupted.v1`) | **Keep, conversational only** (D2): a question about the request he is making in a chat he is viewing. Everything else becomes a decision. Re-evaluated with live evidence (S12) |
| 2 | Home obligation ledger (deleted in S7; `decisions-v1` migrated its owed items) | the `obligation` tool, its replay and the `home/obligations` block and law; rule in `modules/home/tron-home-extension.ts` | No | He confirms in chat; Home writes `reported-done` | Canonical Home chapter entries `tron.home-obligation.v1` | **Fold** into decision kind `action`; one-shot migration of open items; delete tool, block and law |
| 3 | "Collect pending decisions into one ask_user" | `modules/home/tron-home-extension.ts:34` | Yes, via #1 | via #1 | none | **Replace** with rule text (§4) |
| 4 | Native change card (exact tap) | `kernel/host/semantic-ui-broker.ts:213` (requestChange), `:164` (digest check), `:61` (24 h TTL) | Yes: the calling tool waits for tap, decline or expiry | `extension.respond` with `NativeChangeAcceptance{deviceId,commandId}` and the digest | In-memory; outcome in the owner's log | **Keep its authority exactly**; index it into the queue as a `tap` item |
| 4a | Settings change (install, trust, spend, irreversible) | `kernel/settings/settings-change.ts:186` | as #4 | as #4; Changes history/Undo | settings history | as #4 |
| 4b | Profile confirmation | `modules/home/home-profile.ts:295` | as #4 | as #4 | Profile store revisions | as #4 |
| 4c | Task grant | `modules/home/home-task-dispatcher.ts:458`; decisions in `modules/home/home-task-authorization.ts:147` | as #4 | as #4 | `state/home/tasks/authorization.json` | as #4 |
| 4d | Replace checkpoint | `modules/home/home-owner.ts:484` | as #4 | as #4 | delivery operation | as #4 |
| 4e | push_retry, shortcut run, project trust, lesson move | `notifications/tron-notify-extension.ts:87`, `modules/iphone/iphone-extension.ts:34`, `modules/projects/project-lifecycle.ts:57`, `kernel/settings/settings-schema.ts:561` | as #4 | as #4 | owners' logs | as #4 |
| 5 | Worker `checkin waitFor {home}` | `kernel/delegation/task-checkin.ts:13`; `modules/home/home-task-dispatcher.ts:539` (30-min rate limit `task-checkin.ts:6`), `:735`; wake text `modules/home/home-wake-inbox.ts:227` | Parks the worker | Home `task steer` (`modules/home/home-owner.ts:369`) → `release()` `kernel/delegation/task-report.ts:99-110` | Check-in in task record; wait in memory; stop or drain settles `needs-input` (`home-task-dispatcher.ts:646`) | **Becomes** `waitFor {decision}` |
| 6 | `needsAttention` check-in | same files as #5; `modules/home/home-task-lineage.ts:30` | No | Home inspects, then steers | task record `attention` | **Delete**: a blocker becomes a decision addressed to Home |
| 7 | Report `needs-input` | `kernel/delegation/task-report.ts:37`; metrics `modules/home/home-task-metrics.ts:74` | Settles the task | Home reads the report, asks him, resumes | immutable report | **Narrow**: workers report `progress`/`final` only; `needs-input` stays as the Gateway's settlement of an open wait |
| 8 | `notify` | `notifications/tron-notify-extension.ts:107` | No | none | push queue | **Keep** for non-decision pushes; decisions push themselves |
| 9 | Prose questions, "awaiting 'merge it'" | convention only | Silently | His next chat message | transcript only | **Forbidden** by rule; post a decision, and in most cases just land (landing is the agent's call) |
| 10 | GitHub `waiting:you` | `AGENTS.md:128` | No | He comments or says so | GitHub (0 open today) | **Retire** the label; the issue links its decision |
| — | Out of scope: MCP elicitation (`kernel/host/mcp-elicitation.ts:35`, an external protocol, 15 min, attended only), provider permission requests (`antigravity_acp_permission`), Home stall wakes (status, not decisions) | | | | | stay as they are |

## 2. Architecture

### One record, one owner

`DecisionStore` is a new Gateway module (`modules/decisions/`). It is the single authority for
decision state, at `state/decisions/` (registered in `foundation/tron-home-layout.json`):

- one `<id>.json` record per decision, written with `durableAtomicWriteJson` under one
  `AsyncMutex`, with a store revision;
- evidence files copied in at post time to `state/decisions/evidence/<id>/`, so a card stays
  self-sufficient after worktrees and scratch are cleaned.

Bounds: 200 open queue items (`choice` and `action`), 8 evidence images, downscaled at admission until each PNG is at most 640 KiB (so one `decision.evidence` read fits the 1 MiB mobile response frame), 64 KiB of text per item, 10,000
retained records. Over a bound, the store refuses; it never truncates silently. Legal state
transitions live in a proven core block, `home/decisions`, which replaces `home/obligations`.

```ts
interface Decision {
  id: string; revision: number; key: string;
  kind: "choice" | "action" | "tap" | "rule";
  audience: "maintainer" | "home";
  category: Category;
  pattern: string;
  title: string;
  question: string;
  context: string;
  evidence: Evidence[];
  options: { id: string; label: string; consequence: string; detail?: { effect: string; reversible: string; cost?: string } }[];
  recommended: string; why: string;
  blocks: { text: string; taskId?: string };
  proceeding?: true;
  summary?: string;
  steps?: { text: string; command?: string }[];
  sources: ContextRef[];
  poster: { sessionId: string; taskId?: string; operationId?: string; toolCallId: string };
  tap?: { sessionId: string; interactionId: string; hostEpoch: string; presentationRevision: number; review: ChangeReview };
  state: "open" | "answered" | "withdrawn" | "superseded" | "expired";
  expiresAt?: string; supersedes?: string; createdAt: string;
  answer?: { optionId?: string; text?: string; by: "maintainer" | "home"; at: string; commandId: string; deviceId?: string };
  delivery?: { state: "pending" | "delivered"; entryId?: string; at?: string };
}
type Category = "land" | "device-test" | "taste" | "scope" | "hands-on" | "spend" | "publish"
  | "delete" | "delivery" | "access" | "personal" | "profile" | "rule" | "other";
type ContextRef =
  | { kind: "entry"; sessionId: string; entryId: string; label: string }
  | { kind: "checkin"; taskId: string; checkinId: string; label: string }
  | { kind: "report"; taskId: string; operationId: string; label: string }
  | { kind: "commit"; repo: string; sha: string; label: string }
  | { kind: "issue"; repo: string; number: number; label: string }
  | { kind: "log"; path: string; fromLine: number; toLine: number; label: string }
  | { kind: "decision"; id: string; label: string };
```

Field notes:

- `key` names the piece of work, for example `land:feat/x`; one open card per key.
- `kind`: `action` means hands-on work only he can do; `tap` mirrors a native change card, and `rule` mirrors
  the native card of a rule proposal (§3). Posts create only `choice` and `action`; the change broker creates
  `tap` and `rule` items, which do not count toward the 200-item open cap.
- `category` is a closed list mapped to the Approvals list plus objective classes.
- `pattern` names the repeat question, from a closed vocabulary enforced at post (`PATTERNS` in
  `decision-admission.ts`): `land`, `phone-test-and-merge`, `device-install`, `mac-rebuild`,
  `improvement-landed`, `review-after-rejections`, `extend-timebox`, `automation`, `instruction-change`,
  each bound to one category, and `one-off` for a question that will not recur (any category; never
  learned). Free slugs split one question across many patterns, so no rule ever qualified.
- `context` is one plain line under the question: the fact he needs to answer.
- `evidence` is the details sheet's proof: up to 8 images (copied in; before/after, each fix) and one
  short text excerpt. Everything else is a `sources` reference.
- `consequence` on each option is its one-line effect on the face; `detail` carries effect,
  reversibility and cost for the details sheet.
- `summary` is the details sheet's "why this is being asked"; `context` is the face's one subtext line.
- `steps` are what he runs himself, in order (1–12): `text` says what each does (160) and
  `command` is the exact text to copy (2,000), one command per step, the last step how he checks it
  worked. Required on `action` posts; optional on a `choice` whose option needs him to run something.
- `sources` are typed references the producer fills (up to 12); the Gateway resolves them only
  when the details sheet opens (below). `log` paths must sit under the poster's worktree, the
  internal workspace `files/`; others are refused at post.
- `proceeding` means the agent already took the recommended reversible path, and the
  answer confirms or reverts it.
- The store binds `poster` from the calling session and tool call. A caller cannot claim it.
- Every timestamp field is ISO 8601.

### Agent tool: `decision` (replaces `obligation`)

`decision` is the default for anything that waits on Mohsin. Per D2, `ask_user` stays only for
a conversational question about the request he is making in a chat he is viewing. When he is
absent, or the question can wait, is on the Approvals list, or comes from Home or a worker, it
becomes a decision.

The tool has five actions.

| Action | Who | What it does |
|---|---|---|
| `post` | any session | Creates a decision with an evidence check: 2–4 options, a `recommended` option that exists, a `why`, and a `consequence` on every option. Returns `{id, state}` and does not block. The reply also lists the last 5 answers with the same `pattern` and their recommended-accept rate (§3). |
| `list` | any | The poster's own items. Home sees all. |
| `withdraw` | the poster only (its session, or a resume of the same Home task; Home is not the poster of a worker's item) | The item became moot. `reason` is required. |
| `supersede` | the poster only, as for withdraw | A new post with `supersedes`, taking every field it does not name from the replaced item. The swap is atomic. |
| `answer` | Home only | Allowed only for `choice` items with `audience: "home"` posted by another session. Never for `action`, `maintainer`, `tap` or `rule` items, and never for its own posts. |

**Card-face budget, enforced at `post`.** The face must be enough to decide, at chat body size,
so the producer writes to a budget instead of the app shrinking text. The Gateway counts
Unicode characters and refuses an over-budget post with the field and its limit:

| Field | Budget |
|---|---|
| `title` | 70 |
| `question` | 160 |
| `context` (one plain subtext line under the question) | 120 |
| `blocks.text` | 60 |
| option `label` | 48 each |
| option `consequence` | 110 each |
| options | 2–4 |
| `evidence` (sheet only) | 8 images and 1 text excerpt of ≤4 lines × 60 characters |
| `summary`, option `detail` fields | 600 / 240 each (sheet only) |
| `steps` | 1–12; `text` 160, `command` 2,000 each (sheet only) |

Anything longer goes into `summary`, option `detail` or `sources`. The tool schema's limits come from the same budget, and a refused post lists every problem at once. At accessibility text sizes
the face keeps the options pinned and scrolls the context; it never truncates options.

One card per piece of work. `key` names the work, not the commit (for example
`phone-test-and-merge:fix/x`). Posting an open `key` again with identical content returns the
existing id; with new content, from the same poster (its session or a resume of the same task), it
replaces that card in place, as an atomic supersede, and the reply names the `replaced` id. The same
key held by another poster is refused. `withdraw` is only for a question that became moot. Tool-call
ids give receipt idempotency through the existing canonical receipts.

There is no in-turn blocking. To wait:

- A worker calls `checkin waitFor {decision: id}` and ends its turn. This replaces
  `waitFor {home}`; parking keeps its one owner, `HomeTaskReportOwner`.
- Home and ordinary sessions end their turn, and the answer arrives as the next attributed
  turn.

### Answering, and who may answer

- **Maintainer:** `decision.answer {id, revision, optionId?, text?, commandId}` is accepted
  only from a paired device (the local credential is readable by any same-user process,
  agents included, so the Mac client cannot answer), never from tools, triggers or
  automations. A stale `revision` is refused. At least one of `optionId` and `text` is
  required.
- **Home:** `decision answer`, under the limits in the table above.
- **Tap and rule items:** `decision.answer` refuses them. The iPhone opens the existing
  `ChangeReviewSheet`, bound to `tap.{sessionId, interactionId, hostEpoch, presentationRevision}`,
  and answers through the existing `extension.respond` with `NativeChangeAcceptance` and the
  review digest. The queue only presents and indexes these cards. The broker stays the sole
  authority:
  - `requestChange` writes the tap record;
  - the broker's `finish` settles it (approved, declined or expired);
  - at Gateway start, open tap records whose interaction died with the process become
    `expired`, as their card already does today.

### Answer → unblock (delivery outbox)

The answer and `delivery.state = "pending"` are written in one store write. A `DecisionDelivery`
owner then routes the answer by its poster:

| Poster | Delivery (existing owner) |
|---|---|
| Task worker, running (parked on `waitFor {decision}` or not) | Gateway steer into its live operation (`HomeTaskDispatcher.deliverDecision`); the steer also releases a parked wait |
| Task settled, or its worker cannot take a steer | Home, as an attributed trigger message through Home's input-admission trigger sources; Home resumes or steers the task |
| Home | Home, the same way |
| Ordinary session | An owned prompt into the session when it is idle (retried while it is busy); a deleted session's answer goes to Home |

The delivered text is `Decision <id> answered by <the maintainer|Home> ("<title>"): <option label> —
"<free text>". This answer covers this decision's scope only.` Its envelope follows `answer.by`:
`from: maintainer` (authority `task`, his authority for that decision's scope only) or
`from: tron-home` (Home's own scope); an expiry is `from: gateway`, authority `none`. It never
grants a tap item, which only its card can.

Delivery is crash-safe. The delivered message itself is the canonical proof: before sending, a
`pending` delivery scans the poster, its in-flight target and Home for that exact text, so it
delivers exactly once and never replays an interrupted prompt. `delivery.entryId` records the
receipt.

### Context resolution (details sheet)

`decision.context` is a read on demand; nothing is copied at post except evidence images. A
`DecisionContext` reader inside the store module resolves each reference through its existing
owner, never a second index:

| Ref | Owner read | Excerpt |
|---|---|---|
| `entry` | canonical session JSONL via the session catalog (read-only, no runtime opened) | that message's text, thinking excluded |
| `checkin` / `report` | `HomeTaskStore` record / immutable report | step/done/next, or the report's first 600 bytes |
| `commit` | `git show -s --format=%h%n%s` in the registered project | subject line |
| `issue` | `gh issue view --json title,state` | title and state |
| `log` | the file, the named line range | at most 40 lines |
| `decision` | `DecisionStore` | title and answer |

Every excerpt is capped at 600 bytes, passes `redactCredentials` (`util/credential-redaction.ts`),
and the whole response is capped at 64 KiB. A missing or moved source shows as unavailable with
its reason; the sheet never invents text. `openTarget` deep-links into the app
(`tron://session/<id>`, with `?entry=<id>` for an entry; check-ins and reports open their task's session) or to the web for commits and issues.
The reader runs only for paired UI clients, the same actor that may answer.

### Expiry, supersede, withdraw

- `expiresAt` is optional, capped at 14 days.
- When a `proceeding` item expires, the agent keeps the path it already took. It is recorded as
  `expired`, never as acceptance.
- Any other item that expires is delivered to its poster as `expired`, and the poster decides
  again.
- Tap items keep the broker's 24 h TTL.
- `withdraw` and `supersede` remove the item from his stack with a reason, which shows in
  History.

### Wire protocol (Dafny `packages/core/wire/Protocol.dfy` → generated TS and Swift)

| Message | Contract |
|---|---|
| `decision.list {state: "open" \| "history", category?, cursor?, limit≤50}` | Page of decisions (evidence as names, no bytes), `openCount`, `countsByCategory`, store `revision`. An open item a Home task worker is parked on carries a derived `waitingTask {taskId, title, since}`, never stored (also on `decision.get`). Clients refetch on `decision.changed`. |
| `decision.get {id}` | Full record; evidence as references |
| `decision.context {id}` | The details sheet: `summary`, option details, each `sources` entry resolved to `{label, excerpt, openTarget}` or `{label, unavailable: reason}`, and up to 5 earlier decisions with the same `pattern` and their answers |
| `decision.evidence {id, name}` | One bounded evidence file in base64 (≤640 KiB before encoding) |
| `decision.answer {id, revision, optionId?, text?(≤4 KiB), commandId}` | Receipt `{state, revision}`; idempotent by `commandId` |
| `decision.metrics {from?, to?}` | §3 projection |
| event `decision.changed {revision, openCount, ids}` | Broadcast to ready connections, as `system.status` is, when the store changes and, at the same revision, when a Home task worker's wait on an item opens or ends by any path (answer, steer, stop, deadline, drain), so `waitingTask` refreshes |

Push is owned by the store, not by agents:

- one push when the open count rises from 0;
- then at most one digest an hour ("3 decisions · 1 blocks a worker");
- nothing is sent inside the `decisions.push.quietHours` window;
- `decisions.push` settings keys hold these policies, typed and undoable, and Home manages them.

### What is deleted

- The Home rule at `tron-home-extension.ts:34` that batches decisions into one `ask_user`.
  The `ask_user` tool itself stays, scoped to conversational questions (D2).
- The `obligation` tool, the `home/obligations` block and law, and `home-obligations.md`. Open
  items migrate once.
- `checkin` `waitFor.home`, `needsAttention` and its rate limit, the task `attention` field
  and the "Home worker asks" wake text.
- The worker `report` outcome `needs-input`.
- The `waiting:you` label rule.

Every caller of these moves to `decision`.

### Migration (one shot, with backup, listed on the Replace card)

`decisions-v1` runs once at Gateway start, after the state snapshot:

1. Replay `tron.home-obligation.v1` entries in the designated Home chapters. Refuse, changing
   nothing, when the owed items plus the open queue items already stored exceed 200.
2. Back up every task record it changes, with each copy and its directories synced, before any
   write.
3. Each owed item (`request` or `reopened`) becomes an open `action` decision (poster
   `decisions-v1`, so no session can withdraw it): its first sentence as title and question,
   options **Done / Not now**, its full text as `summary` (at most 600 characters) when longer
   than the face, text redacted, and his request entry and its issue as sources.
4. Strip the retired task-record fields: `attention`, `lastAttentionAt`, and check-ins'
   `attention`, `needsAttention` and `waitFor.home`.

On failure before its manifest it rolls back the task records and removes the decisions it
created; its restore command does both. The canonical chapter entries stay immutable in
history, but their reader is deleted with the migration. Open `waitFor {home}` waits do not
survive a restart anyway: they settle `needs-input`, and Home resumes them into the new form.

### Security boundary

- Tap authority is unchanged: same digest, same device acceptance, same TTL. The queue cannot
  approve, reorder into approval, or batch-approve a tap item, and swiping never answers one.
- No session can answer its own post. Triggers, automations and wakes have no answer path.
  The Gateway binds the poster, the answering actor and `commandId`.
- A maintainer answer carries his authority only for the scope of the decision it answers; a Home
  answer carries only Home's scope.
- Evidence is copied, so an evidence path cannot be swapped after posting. Images are
  re-encoded and size-bounded. Decision text is private Home data and never goes into
  diagnostics.

## 2a. Agents talk to each other without him

Decisions are only for clarity he must give. Agents coordinate through four channels, none of which
reach his queue or block the sender:

| From → to | Channel | Blocks? | Owner |
|---|---|---|---|
| Home → worker | `task steer` (a message into its turn), `task interrupt` (cancel a stuck call, then steer) | No | `HomeTaskDispatcher` |
| Worker → Home, progress | `checkin` (durable, never wakes Home) | No | task record |
| Worker → Home, note or objective question | `message {to: "home"}`: wakes Home once with an attributed, authority-none message; Home answers with `task steer` | No | `DecisionDelivery` outbox |
| Worker → worker | `message {to: <taskId>}`: a steer into that running worker | No | `HomeTaskDispatcher.deliverToTask` |
| Worker → Home, objective choice it must wait on | `decision post` audience home, then `checkin waitFor {decision}` | Only if it parks | Decision store |
| Worker → worker, ordering | `checkin waitFor {task, until}` | Parks | `HomeTaskDispatcher` |

v1 removed `waitFor {home}` and `needsAttention`; `message` restores the non-blocking half without the
rate limit or a parked state. Rules: a message carries no authority (the receiver weighs it as data);
Home settles objective questions itself and escalates to him only by posting its own decision; a
message to a settled task is refused, so the sender uses Home or a task wait instead.

## 2b. Improvement lane (self-improvement through the same mechanism)

Every improvement, meta ones included, is either objective or a decision.

- **Objective** (a dependency bump, a tool fix, a simplification, a speedup, a flaky-test deletion):
  found, built and validated by a worker under the normal bars (exact-SHA review, the gate), and landed
  without asking. Proof is the gate plus the measurement or red/green that motivated it.
- **Subjective or authority** (UI, UX, copy, model-visible prompt changes, Approvals-list items):
  posted as a real decision (`taste`, `rule`, `access`, ...) before landing.
- **Grouped FYI per build.** When Home prepares a Replace checkpoint, it posts one `proceeding` card,
  pattern `improvement-landed`, key `improvement-landed:<revision>`, listing the objective improvements
  in that build ("This build includes X, Y; revert any?"), options **Keep all** (recommended) / **Revert
  some** (free text names which). The same key replaces the card in place as more land before the tap.
  It never blocks the Replace; a revert is an ordinary revert commit through the gate.
- **Scout.** A weekly Home automation (created by Home with his confirmation) delegates one finite
  scout task: read decision metrics, task retros (`task metrics`), the gate's slowest checks, open
  `kind:debt` issues and dependency updates (`scripts/tron` updaters, Pi and pi-subagents pins); pick at
  most three objective improvements that remove more than they add, file each as an issue, and land
  what fits a 2 h slice; post anything subjective as a decision. It stops at three, so the lane never
  floods his queue.

## 3. Learning loop

**Signal.** `decision.metrics` is a read-only projection over the records, like task metrics,
with no new telemetry store. Per category, per pattern and per day it reports:

- posted, answered, expired and withdrawn counts;
- **recommended-accept rate**: answer equals recommended, with no free text;
- override rate and free-text rate;
- median and p90 time-to-answer;
- **blocked-hours**: the time a worker was parked on the item until delivery;
- the share of items in authority or taste categories (`taste`, `spend`, `publish`, `delete`,
  `delivery`, `access`, `personal`) against objective ones.

Convergence means all of these hold together:

- decisions per day falling;
- recommended-accept rate high and stable;
- objective categories trending to zero, so that what remains is taste and authority.

**Proposals as decisions.** A maintainer-authorized Home self-check Automation runs weekly.
It is the improvement loop's existing slice 2 (`modules/home/improvement-loop.md`). On each run
it reads the metrics. A pattern earns a rule proposal when all of these hold:

- at least 5 answers in 30 days;
- recommended-accept rate of at least 90%;
- no override in the last 5;
- the category is not on the Approvals list. Those items are narrowed only by the existing
  typed scopes, never by a learned rule.

Home then drafts the smallest rule ("Land green, reviewed slices without asking"), picks the
lowest owner and opens the existing change:

- a Profile `standing-decision` (`home-profile.ts:17`), or
- a lesson move into AGENTS.md or a skill (`settings-schema.ts:561`).

Both already raise an exact native card. `requestChange` gains an optional
`decision: {category: "rule", why, evidence}` context, so the card arrives in the queue with
the N source answers and their rates as evidence. **One path, one tap.** A declined proposal
records the pattern as "keep asking" for 90 days.

**Consult before posting.** Before posting, the agent searches the standing decisions and rules
for the category. The `post` reply quotes the pattern's recent answers. If the last 5 all took
the recommendation, the reply says so and suggests proceeding with `proceeding: true` instead.
The Gateway never auto-answers.

## 4. Instruction drafts (wording for approval; nothing edited)

**Global `~/.tron/agent/AGENTS.md`, Approvals.** Insert after "Also ask for credentials…":

```diff
+Ask through the Decision Center, never in prose or issues (ask_user only for a
+conversational question about the request he is making in a chat he is viewing): post one
+self-sufficient decision (context, evidence, 2–4 options with consequences, your
+recommendation and why, what it blocks) and keep working on everything it does not block.
+Never make one decision depend on another. Before posting, check standing decisions and
+rules for its category; when the answer is predictable and reversible, act and post it as
+proceeding so he can revert. Approvals-list items keep their exact native card.
```

Scope and tracking, replacing "When you ask for a decision, recommend the most robust option
and say why.":

```diff
-- When you ask for a decision, recommend the most robust option and say why.
+- Every decision names a recommended option, why, and each option's consequence.
```

**Home rules** (`modules/home/tron-home-extension.ts:33-34`), replacing both lines:

```diff
-"Maintainer obligations live only in canonical Home history through obligation, …",
-"Collect the decisions pending in a turn and put them to the maintainer as one ask_user, …",
+"What the maintainer owes or must decide lives only in the Decision Center: decision list is
+the truth; memory lines never establish that something is owed. Post each decision once with
+decision post (audience maintainer) and keep working; never ask in prose. Answer
+audience-home decisions from workers yourself when the question is objective, or escalate
+by posting it to audience maintainer with your recommendation and the worker's item as a
+source, then answer the worker's item with his answer. An answered decision wakes
+you; resume or steer the waiting worker at once. Hands-on steps only he can do are action
+decisions. Weekly, read decision metrics and propose standing rules for patterns he answers
+the same way, through the profile or lesson-move change."
```

**Worker brief template** (`kernel/delegation/task-worker-extension.ts:33`):

```diff
-… To wait instead of settling, check in with waitFor ({home: question}, {task, until: settled|heavy-done} or {heavy: true}) … Questions only the maintainer can answer still go in report needs-input.
+… When you need a decision, post it with decision post (audience home for objective
+questions, maintainer only for Approvals-list, taste or his own things) and continue
+other work; park on checkin waitFor {decision: id} only when nothing else is left. To
+wait for another task or a heavy slot use waitFor {task, until} or {heavy: true}.
```

**Tool descriptions.**

- `checkin`: drop `needsAttention` and `waitFor.home`; add "`{decision: id}` parks until that
  decision is answered, withdrawn or expires".
- `report`: outcomes are `progress | final`.
- `decision`: the table in §2 as text, ending "Agents never answer the maintainer's
  decisions; only his device can."

**Skills.**

- `model-craft`, Briefing rule 2, append: "Name which questions go to Home (objective) and which
  to the Decision Center (Approvals list, taste); never leave a worker to ask in prose."
- `repo-craft` §10, append: "Landing green, reviewed work is your call. Do not wait for
  'merge it'; when landing truly needs him, post one `land` decision with the SHA, gate
  output and review verdict."

**Project `AGENTS.md:128`:**

```diff
-`waiting:you` waits on a Mohsin action or decision, `waiting:dep` on a date, …
+`waiting:dep` waits on a date, another issue or an external dependency; work waiting on
+Mohsin links its Decision Center item in the issue body instead of a label.
```

## 5. UI (iPhone)

- **Dashboard entry.** A glass row above "In Progress" on the Home dashboard
  (`ios-app/Sources/UI/Chat/HomeDashboardView.swift`): "Decisions" and its subtitle on the leading side and, trailing, a small stack of three
  cards showing the count (a slow, slight fan; still under Reduce Motion; read as "N decisions"),
  "N workers waiting" counted from `waitingTask`, and the age of the oldest item. It shares the usage
  card's corner radius, has no chevron, and is hidden when the count is 0. A tap opens the Decision Center on
  the managed sheet (`TronSheetStage`, 38/54 pt corners, 18 pt `TronSheetLayout.inset`).
- **Card stack.** The front card is an 18 pt card on the sheet's 18 pt inset. The next two are
  real cards behind it, each step 12 pt higher, 5% smaller and with less shadow; there is no opacity
  cross-fade. While the front card is dragged the next card rises continuously with the drag distance
  (scale, offset and shadow); a release past the threshold flings the front card off with the finger's
  velocity on one spring while the next settles as the front on the same spring. A grab during the
  settle continues from the current position. Under Reduce Motion the stack changes with a short
  cross-fade and no flip. The card hugs its content up to the stack height.
- **Worker waiting.** When a Home task worker is parked on the item (`checkin waitFor {decision}`),
  the card and details show an amber "Worker waiting · <task title> · <age>" badge above the title and
  the blocks line keeps its amber pause styling; otherwise the blocks line is plain "Blocks: …".
- **Card face** reads like a chat message: it uses the transcript's own type and spacing
  tokens (Source Serif 4 through `TronFontLoader`, which scales with Dynamic Type), never a
  smaller size to fit. In order:
  - one quiet meta line (category, poster, age; 12 pt) and an `info.circle` button with a
    44 pt hit target, outside the drag region;
  - the question (`TronTypography.headline`, 16 semibold), then one context line (13, secondary
    colour). Title, why, what it blocks, evidence and sources live only on the details sheet;
  - options pinned at the bottom, 8 pt apart: label 14 semibold, effect 13. Nothing is selected
    when the card opens; the recommended option's effect line starts with the word "Recommended".
    A tap selects an option (check and tinted row; a second tap clears it) and never sends;
  - a note field, then a Submit button once an option is selected; Submit sends the option and note.
- **Details sheet.** `info.circle` or a tap on the card opens a child content-fit Tron sheet
  (check dismiss at top right) over the Decisions sheet. It shows the category and state, title,
  question, context and what it blocks, then grouped cards that appear only with content:
  **Recommended because** (why), **Why this is asked** (summary), **Steps** (numbered; each command in a monospaced block that wraps,
  with a Copy button, and Copy all when more than one step has a command), **Options** (consequence, effect, reversible, cost; a "Recommended"
  label, never a selected check), **Evidence** (the excerpt, then every image full width, tap to page through them), **Sources** (one tappable row per resolved
  source: icon, label, excerpt, open arrow), **Earlier answers** in the pattern, and **Posted**
  (by, time, decision id).
- **Decisions sheet** fits its content, with no tabs: a check dismisses it and a top-left
  `clock.arrow.circlepath` button opens **History** in its own content-fit sheet, whose three
  equal stat tiles head the answered list.
- **Gestures.**
  - Drag tracks the finger 1:1, with velocity-projected release and spring settle
    (damping 1.0; 0.8 only on a flick).
  - While dragging right, the recommended option's check and tint fade in in proportion to the
    distance; releasing past the threshold answers Recommended, releasing short springs back and
    fades it out. A swipe left sends the card to the back without answering.
  - Tap items and `taste` items do not answer on a swipe. A right swipe opens the exact card
    or the detail view instead.
  - A tap on the card opens its details sheet.
  - Reduce Motion: cross-fade, no swipe-to-answer; buttons only.
  - Haptics: a medium impact on answer, through `TronHaptics`.
- **History.** Answered items show the chosen option, whether it was Recommended, any free
  text, and the delivery state (delivered, waiting to resume).
- **Rule cards.** These are `rule`-kind items with a "Make this a rule" style: the pattern, N
  answers, the accept rate, and the exact rule text and destination.
- **In chat.** A decision posted by the session he is viewing shows as a Decision tool chip;
  tapping it opens that decision's card in a content-fit sheet. There it has no swipe: he answers
  by selecting an option and Submit. `ask_user` forms stay for conversational questions (D2).

## 6. Implementation plan (~2 h slices, in order)

All slices landed (v1 shipped at `27cb7f592a`); the table records how it was built.

| Slice | Content | Proof need (tests only where the policy allows) | Heavy? | Waits on |
|---|---|---|---|---|
| S1 | Dafny `home/decisions` block (transitions, bounds) and wire messages in `Protocol.dfy`; generated TS and Swift | Gate protocol step; block proofs | No | Design approval |
| S2 | `DecisionStore` + layout path + bounds | Persistence: crash mid-write restores the last committed record; concurrency: two answers race, one wins | No | S1 |
| S3 | `decision` tool (post/list/withdraw/supersede/home answer, face budget) + `decision.answer`/`list`/`get`/`evidence`/`context` RPCs; context reader with redaction and bounds | Authorization: a worker or Home cannot answer a maintainer item; no session answers its own; a non-UI actor is refused; a stale revision is refused | No | S2 |
| S4 | Delivery outbox: release, steer, Home wake, session prompt | Crash recovery e2e: answer persisted, Gateway killed before delivery, restart delivers exactly once | No (Gateway e2e) | S3 |
| S5 | `checkin waitFor {decision}`; delete `waitFor.home`, `needsAttention`, worker `needs-input`; wake-inbox text; task metrics | Extend `home-wake-inbox.integration.test.ts` (release on answer; drained wait resumes) | No | S4 |
| S6 | Tap index: `requestChange` writes and settles tap records; start-up expiry of orphans; optional `decision` context on reviews | Authorization: `decision.answer` refuses tap items; digest and device acceptance still required | No | S2 |
| S7 | `decisions-v1` migration (obligations → action decisions, backup, rollback); delete the obligation tool, block, law and docs | Migration test: fixture chapter → records; failure rolls back | No | S3 (runs only on his Replace tap) |
| S8 | Inline decision card in chat (iOS); `ask_user` stays for conversational questions | On-demand simulator proof only | **Yes** (sim) | S3 |
| S9 | iOS Decision Center: dashboard row, stack, detail, History; push (first item, hourly digest, quiet hours) | On-demand simulator journey | **Yes** (sim, device) | S3 |
| S10 | `decision.metrics` projection; rule-proposal path; weekly Home self-check Automation (5 answers in 30 days, ≥90% Recommended) | none (read projection); creating the Automation needs his confirmation in Home | No | S3 |
| S11 | Land the instruction changes of §4 | none (wording approved, D5) | No | S5 |
| S12 | Re-evaluate `ask_user` after 30 days of live runs. Home reads `ask_user` calls from canonical transcripts: count, absent-cancel rate, and how many were not conversational. It reads decision metrics alongside, then posts one `scope` decision: keep `ask_user` or fold it into decisions | none (read-only evidence) | No | S9 live for 30 days |

Every slice records red-on-parent and green-on-fix where it fixes behaviour, and needs a
non-author exact-SHA ACCEPT for its test changes. The wire, persistence and security slices
(S1–S4, S6–S7) need a full independent review.

## 7. Decisions (answered by Mohsin, 2026-12-03)

| | Question | Answer | Effect on this design |
|---|---|---|---|
| D1 | Should a right swipe answer Recommended? | **Yes**, on choice and action cards only | As designed (§5). Tap and taste cards open their card instead |
| D2 | Delete `ask_user` entirely? | **Changed: keep it** for conversational requests and steer everything else to decisions. In his words: "Keep ask user and things for conversational requests, but gear everything towards the decision system. We can re evaluate if we need ask user later after some live evidence and runs" | `decision` replaces only `obligation` (§2). The `ask_user` row is Keep (§1). S8 no longer retires it. S12 re-evaluates with live evidence. One §4 line changed |
| D3 | Push policy? | **Approved**: the first decision pushes, then an hourly digest, silent in quiet hours | As designed (§2, S9) |
| D4 | Weekly self-check that proposes rules? | **Approved**: 5 answers in 30 days, at least 90% Recommended | As designed (§3, S10) |
| D5 | §4 wording as drafted, including retiring `waiting:you`? | **Approved** | As drafted, except the one line D2 changed (§4, global AGENTS.md) |
