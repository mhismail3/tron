# gateway/decisions

## Purpose

The Decision Center: one Gateway-owned queue of
self-sufficient decisions that agents post and keep working, that the maintainer answers on his
iPhone, and whose answers wake whoever waits.

## Owns

- `decision-store.ts`: the only authority for decision state, at `state/decisions/` (one
  `<id>.json` envelope per item with the store revision and a content digest, written with
  `durableAtomicWriteJson` under one `AsyncMutex`; evidence images re-encoded to PNG by `sips`, downscaled until each fits `DECISION_BUDGET.imageBytes` so a
  `decision.evidence` read fits one mobile frame; evidence videos copied byte for byte after a box parse
  finds `ftyp`, `moov` and only H.264/HEVC video tracks, and read in `VIDEO_CHUNK_BYTES` chunks by `offset`; both into
  `state/decisions/evidence/<id>/`). Every transition asks the proven block `home/decisions`
  (`packages/core`); a refusal writes nothing. Start removes staged `.tmp` files and closes the
  replaced item of a supersede whose second write a crash cut off, so one item stays open.
  Expiry runs on a timer to the next `expiresAt`. Closed, delivered items beyond the newest
  `RETAINED` records are pruned with their evidence, never a record the same write produced (so the
  store revision survives a restart). A multi-record write (supersede) is all or nothing: a failed
  later write restores the earlier files before anything is published in memory. Orphan evidence
  folders are removed at start. Misses live beside them in `state/decisions/misses/<id>.json`
  (`DecisionMiss`, one durable write each, the oldest pruned beyond `RETAINED`).
- `decision-admission.ts`: post admission and the card-face budget (`DECISION_BUDGET`, the one
  source of the tool schema's limits): kinds `choice` and `action` only, characters per field,
  2–4 options with a recommended one, a `pattern` from the closed vocabulary: `land`, `one-off` and `handoff:invite` in code (`PATTERNS`) plus the patterns in
  `context/decisions/patterns.json` (`{ name: { category, meaning } }`, read once when a runtime registers the
  tool, and that one snapshot both renders its schema and admits its posts, so an edit applies from the next runtime; a malformed file is named in the refusal and only the code patterns apply; stored records load whatever
  their pattern) (each named
  pattern bound to one category; `one-off` fits any category and never earns a rule or quotes earlier answers), evidence for the details sheet (`DECISION_BUDGET.images` images, `.videos` .mp4/.mov videos of at most `.videoBytes`, and 1 excerpt of 4 × 60), a one-line `context` (120), up to 12
  sources, `log`, `commit`, image and video paths resolved against the poster's working directory and
  admitted only under it or the internal workspace `files/`, an expiry and log range bounded by `DECISION_BUDGET`, 64 KiB per
  record, and a `rule` card's summary holding a line `Moves: <metric> from <baseline>; check after
  <yyyy-mm-dd>` that the weekly self-check reads back. It collects every problem and refuses once, naming each field, its length and limit, and
  a path's resolved form and the allowed roots.

- `decision-tool.ts`: the `decision` tool (post, list, withdraw, supersede, answer, metrics, reverse, miss, delete) in ordinary,
  worker and Home sessions. Answer and supersede add the item's `title` and `question` (answer also the chosen option's label as `choice`) to `details` for the iPhone sheet only; the model text is unchanged. Its schema states the field budgets and shapes (a refusal names the limits it does not show, such as the expiry and log range), per-kind source and evidence shapes and
  which fields post requires; the schema refuses a value over its bound first, then a post's field, path and source checks run at execution and refuse once with every problem. Defaults: `kind` choice, `audience` maintainer,
  a source `label` from its kind
  and ids, `blocks.taskId` the caller's task unless `proceeding`. A post whose key is the caller's own open item with new content
  replaces it in place (an atomic supersede; the reply names `replaced`); another poster's open key is
  refused. Ownership is the poster session: a resumed task keeps its worker session, so its earlier items stay its own.
  `withdraw` is the poster's, and Home's for a `maintainer` item whose poster session is not a running task's worker
  (a running worker withdraws its own). `reverse` is Home's: it records on an answered item that the answer
  was later undone (`reversed {at, reason, sources}`, sources admitted as a post's); the item stays answered,
  a second reverse returns it unchanged and any other state is refused. `miss` is Home's too: it records a correction the maintainer
  made outside any card (`{id, at, reason, category, pattern, decisionId?, sources}`); the pattern defaults to the
  given decision's, else `one-off`, the category to the pattern's or the decision's, and the pair is admitted like a post's.
  `delete` is the one path for an approved internal-workspace deletion (the agent guard refuses shell `rm`/`mv` there). A post
  may carry `deletes`: 1–12 distinct normalized workspace-relative paths under `artifacts/`, `reports/`, `files/` or `state/`
  (never a root itself, no `.`/`..`, no glob), each existing, with no symlink in its parent chain, and each a line of its own in
  `summary`; only on category `delete`, audience `maintainer`, with an option `delete` labelled `Delete`. The poster or Home then
  runs `delete` on it, admitted only when the maintainer answered `delete` from a device (never Home), without free text and not
  reversed, and only once: the store re-checks every path and writes `deleted {at, sessionId, toolCallId}` before removing them
  (a symlink is removed itself, never followed), then logs `decision.deleted` with what was removed and what failed. A failed
  removal is reported, not retried; the record stays the audit trail.
  Reverse and miss share the reason check, source admission and Home-only check, all the store's, outside the
  proven block, because no item's state changes. `supersede` takes the replaced
  item's fields (stored evidence copied) and only the changed ones. `id` accepts a prefix unique among the caller's own items (Home: all); an ambiguous one is refused
  with a count, never other ids.
  The Gateway binds the caller (session, Home task id, tool call, whether it is a Home chapter); a
  Home wait can reference an open decision posted by any chapter of that Home. Other waits require the exact poster session.
  A post's reply returns its pattern and quotes the pattern's last 5 answers and their
  recommended-accept rate and suggests `proceeding` when all 5 took the recommendation.
- `message-tool.ts`: the `message` tool, in task worker sessions only: `{to: "home" | <taskId>, text}`,
  nonblocking and without authority. `details` carries a readable `recipient`, `delivery` and, for a task, its `task` id for the iPhone sheet.
  Unlike a routine `checkin`, a message to Home wakes it for coordination needed before `report`.
  The delivery outbox holds it as an attributed trigger (`from: worker; kind: message; authority: none`); one
  undelivered message per task and `MESSAGES_HELD` in all, released once its text is in Home's canonical file. To a
  task it is a gateway steer into that running worker (`from: worker`, authority none), refused when the
  task has no live worker. Home answers with `task steer`. Messages are in memory: one lost to a
  Gateway restart before Home's turn admitted it is not replayed.
- `decision-context.ts`: the details sheet. Each typed source resolves through its owner (canonical
  entry, task check-in or report, `git show`, `gh issue view`, a log line range of at most
  `DECISION_BUDGET.logLines` lines, another decision); every excerpt is capped at `EXCERPT_BYTES` and passes `redactCredentials`;
  a missing source is `unavailable` with its reason. A reversed answer's sources resolve the same way
  (`reversalSources`), and each earlier answer of the pattern carries `reversed`.
- An explicit `native_live` source on a maintainer post or supersede must name one successful
  direct display of an exact, non-private window in the poster’s current branch. It stores an
  ordinary entry reference. Only a same-poster entry resolving to a current window on an open
  maintainer item gets a `native_live` Details row without a URL. Neither history nor reversal
  sources activate it. With `decision.window.v1`, a paired `decision.window` read checks the
  decision ID, revision, source index, session and entry and issues an ephemeral viewing lease.
  It neither answers nor delivers a decision. Viewing does not pause work or authorize private input.
- An explicit `handoff` source on a maintainer post or supersede names the `computer` or `chrome`
  handoff called after this decision in the same reply; it stores that reply's ordinary entry
  reference and is refused when the reply has no handoff after it or one before it. On an open
  maintainer item from the same poster, any entry source holding a handoff call resolves to a `handoff` Details row whose `tron://handoff/<session>/<tool
  call>?offer=<generation>` link opens that exact live offer in the iPhone's Computer sheet, or to
  "This hand-off has ended." once the offer settles; the hand-off RPCs still check the paired device,
  the generation and private control. Only the live source excerpt carries the offer’s instructions;
  neither the link nor the automatic invitation’s push contains them. A reused tool ID in another reply cannot revive an old link.
- A ready top-level computer or Chrome handoff posts one `handoff:invite` (`hands-on`) for the
  bound target, or reuses the explicit invitation for that reply’s first handoff. The Gateway owns the
  invitation’s question and scope warning in either case. A closed invitation cannot be revived. Automatic posts
  use the handoff’s tool call ID, so distinct targets in one reply never share a claim. An invitation
  is not an approval: the answer RPC refuses it. Its open revision fences control; withdrawing or
  replacing it cancels the offer. The tool retires the invitation without delivering an answer. Its
  colon keeps it distinct from configurable patterns. A maintainer post or supersede must supply
  exactly `sources: [{kind:"handoff"}]` afresh, without `expiresAt` or `proceeding`. The session
  tracks the decision ID against the unique later call in this reply. The call stays pending through
  control and a resumable disconnect. Its terminal tool result (including a failed bind) withdraws the
  still-open invitation, as does agent end if the call never ran. Start withdraws orphan invitations
  after supersede recovery. Withdrawal neither answers nor schedules delivery; an answer or replacement
  that won the store lock stands. Invitations supply neither recent-answer advice nor rule candidates.
  Ordinary decisions with the same source keep their independent lifetime.
- `module.ts`: the `tron-decisions` module (ordinary and Home sessions) and its RPCs:
  `decision.list` (open or history, ≤50 a page), `decision.get`, `decision.evidence`,
  `decision.context` (paired devices only, ≤64 KiB) and `decision.answer` (paired devices only,
  idempotent by `commandId`, stale revision refused). Every store change broadcasts
  `decision.changed {revision, openCount, ids}`.

- `decision-delivery.ts`: the delivery outbox. An answer (or a non-proceeding expiry) is written with
  `delivery.state = "pending"` in the same store write; this owner then routes it by its poster session: the
  posting task gets a gateway steer even before it parks. A successor in the same session gets that
  steer only if it is waiting for this exact decision at admission; otherwise Home gets the answer.
  An ordinary session gets an owned prompt (`decision:<id>:…`). A busy session or retryable acquisition
  failure keeps the answer pending for that session. Everything else (Home's own posts, a settled
  task, a deleted session) goes to Home as an
  attributed trigger message through Home's input-admission trigger sources: into a running Home
  turn at its next steer point (a steer whose append fails keeps the answer handed out until the next start), otherwise by a wake that carries every pending answer at once. The delivered text is
  `Decision <id> answered by <the maintainer|Home> ("<title>"): <option> — "<text>"`; to a session
  or Home it is enveloped `from: maintainer|tron-home; kind: decision; authority: task` (an expiry:
  `from: gateway`, authority none), to a worker it is the gateway steer's envelope. A failure on one
  item is logged and retried without holding up the others. Proof of delivery is that exact text in the target's canonical transcript; the
  sweep (on every store change, at kernel start and on a retry timer) checks the poster, the
  in-flight target and Home before sending, records `delivery.entryId` and never sends a second
  copy, so a crash between append and receipt cannot deliver twice.

- Tap index: the native change broker (`kernel/host/semantic-ui-broker.ts`) reports every change
  card it presents and settles through the `changeCards` kernel hook; this module writes a `tap`
  item for it (bound to session, interaction id and host epoch) and settles it with the card:
  approved or declined is `answered`, expiry, abort or retirement is `expired`. The broker stays the
  only authority: `decision.answer` refuses tap items and the iPhone answers them through
  `extension.respond` with the exact digest. At start every tap item still open is `expired`,
  because its interaction died with the previous process.
  On the iPhone a swipe never answers a tap, rule or taste item; those are answered only by their
  exact card or an explicit option pick (`DecisionPresentation.swipeAnswers`).

- `decision-metrics.ts`: the read-only learning projection (the `decision.metrics` RPC, and the
  tool's metrics action for Home): per category, pattern and UTC day over queue items posted in the window, the
  posted/answered/expired/withdrawn counts, recommended-accept (the recommended option, no free
  text, not reversed), reversed answers, escalated (home items the maintainer answered), missed (misses recorded in the window, by category, pattern and day), overrides, free text, median and p90 time to answer and blocked time (task posters, until
  delivery). `ruleCandidates` names the patterns that earn a rule proposal: at least 5 answers in
  30 days, at least 90% took the recommendation, the last 5 all did (a reversed answer did not) and no miss on the pattern since the fifth-newest answer, not an Approvals-list category
  (taste, spend, publish, delete, delivery, access, personal) nor `rule` (exact text needs his
  approval each time), and no `rule`-category answer other than the recommendation in 90 days on its
  pattern (a declined standing-decision card) or on the candidate's `key` (`rule:<pattern>`, the key
  Home's instruction-change proposal card for it posts with). The post reply never suggests
  `proceeding` on a `rule` card. Home proposes one with `profile learn` kind `standing-decision` and a
  `proposal` (pattern, why): the profile's existing exact native card carries that context (`requestChange` `decision`),
  so it is indexed as a `rule` item. One path, one tap; the Gateway never answers for him.
- `decision-push.ts`: the push owner. One push titled "Decision Needed", its body the first item's
  title, when the open count rises from 0; after that at most one "Decisions Needed" digest an hour
  ("3 decisions · 1 blocks a worker"). Both carry the typed `decisions` target (`{id}` for one item,
  `{}` for the digest), so a tap opens the Decision Center on that card instead of the Home chat. Nothing is
  sent inside the `decisions.push.quietHours` setting (`HH:MM-HH:MM`, Gateway local time, Global,
  Home and UI writers). Pushes go through Home notifications as kind `ask`, so the device's
  input-needed policy applies; a failed push logs `decision.push-failed`.
- Improvement lane: objective improvements land under the gate and surface as one `proceeding` card per build
  (pattern `improvement-landed`, key `improvement-landed:<revision>`), replaced in place as more land.
- Weekly self-check: a maintainer-confirmed Home Automation (not created by code) whose prompt is
  "Read decision metrics. For each rule candidate, draft the smallest standing rule and propose it
  with profile learn kind standing-decision and proposal; post nothing else." It is created only
  after he confirms it in Home.

A maintainer answer carries his authority only for the scope of the decision it answers; a Home
answer carries only Home's. Evidence is copied at post, so a path cannot be swapped afterwards.

Bounds: 200 open queue items (block law K1); tap and rule items mirror native cards, are opened
only by the change broker and are not counted.

## Verify

```bash
scripts/tron test gateway src/modules/decisions/decisions.integration.test.ts
```

Two answers racing on one revision: one wins and the other is refused; a retried command id
replays its receipt. A crash with an answer staged restores the committed record; a crash between
a supersede's two writes leaves exactly one open item; a supersede whose second write fails leaves the
old item the only open one; a write whose publication is uncertain (directory sync fails after the rename)
stops the store until restart, so a retry cannot post the item twice.

At the tool and RPC boundary (lock Gateway, real sessions and sockets): no session answers its own
post; another session cannot answer a home or maintainer item; a local Mac client can neither answer
nor read details; a stale revision is refused; a retried command id replays its receipt; Home
answers a home choice another session posted but never a maintainer item.

Across a restart: an answer written while the Gateway is down is delivered once at start and
receipted with its canonical entry; with the receipt reset to pending (a crash after the append),
the next start restores the receipt from the canonical proof and does not deliver again.

Change cards: a card raised through a session's `requestChange` appears as a tap item; the queue
answer is refused, a wrong digest leaves it open, the exact tap applies once and settles it; a card
left open across a restart is expired at start and never applied.
