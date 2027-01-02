# Session catalog and inspection

Catalog identity, acquisition, attention, archive and bounded canonical reads.
Owner: `gateway/session-catalog` (`session-catalog.ts`, `catalog-jsonl.ts`,
`catalog-metadata-index.ts`, `catalog-discovery.ts`, `session-archive-store.ts`); attention lives in
`gateway/projection`. Live input: [execution](execution.md).

## Canonical identity

- On macOS the Gateway takes a nonblocking exclusive kernel lock on the agent
  directory. If `.tron-gateway-runtime.lock.lock` is absent or a directory, it
  also takes the existing heartbeat lock. A paused Gateway keeps the kernel
  lock past heartbeat expiry; a crash drops the kernel lock but not the
  heartbeat directory. Older heartbeat-only builds can still take over an
  expired legacy lock.
- The exact ownership witness at that path (single-link, owner-owned regular
  file, mode `0600`, bytes `tron-agent-runtime-lock-v1\n`) selects kernel-only
  ownership on macOS. The Gateway never creates or changes the witness.
  Unknown file contents or metadata, including an incomplete witness, refuse
  before canonical state opens. Other platforms keep heartbeat ownership.
  This is a dormant reader, not activation or restore: ownership assumes a
  stable agent directory and all writers respect admission. Do not replace
  the agent root or restore a backup over it.
- Canonical Pi JSONL lives in per-workspace folders under `agentDir/sessions`;
  Tron never moves or mirrors it. `session.list` lists user sessions;
  `scope: "all"` adds delegated children. A delegated file is exactly
  `<parent-stem>/forks/<run-id>/<fork>.jsonl` or `<parent-stem>/<producer>/run-N/session.jsonl`,
  even if the parent is gone; a header may bind `parentSessionId` only to that derived
  parent (a contradiction fails closed and is omitted). Every other file, including
  top-level forks named `subagent-*`, is a user session. Names, text and timestamps
  never classify. Older top-level subagent files are not migrated.
- Several files with one embedded ID: all are omitted and open/delete by that ID is
  refused until repaired.
- A new session has no JSONL until its first assistant content; meanwhile the live slot
  projects one runtime-only row (slot time, cwd, phase; a fresh fork also its exact
  `parentSessionId`), openable and deletable, gone if Pi never persists it.

## The catalog owner

- `session-catalog.ts` holds the index of every canonical row and is the only
  membership source for `session.list`, cold open, attention, automation admission,
  workspace lookup, delete and storage maintenance; no request walks the folder. It
  updates from Gateway commit points, a recursive watcher on the canonical realpath
  root, and a whole-folder reconcile every `CATALOG_RECONCILE_INTERVAL_MS` in
  batches that yield to the background scheduler. The watcher's debounce bounds delay
  after a hint, not OS delivery.
- Bounds: 50,001 directory entries, 25,001 directories / 8 MiB of paths, 25,000
  sessions; overflow fails retryably. Headers are read 512 bytes
  first, ≤ 64 KiB each within a 64 MiB aggregate, 16 candidates per batch. Candidate
  rows matching prior path, ID/cwd, file identity, size and mtime are not charged;
  other candidates cap at 8 MiB of observed file sizes, with one oversized candidate
  alone. This estimate is not a hard cap if a file grows during scanning. A candidate
  estimated as a cache hit may fail verification or append and fall through to summary,
  so actual concurrent scan sizes can exceed the cap. Rebuilt rows must still match the
  scanned file identity. Stop/yield is checked before rebuilding; in-flight work may
  finish on cancellation. Names and previews are capped at 1,024 UTF-8 bytes. Raw
  lines are bounded to 64 MiB before decoding; an oversized row stays unproven
  (`catalog-index.failure step=line-limit`).
- `cache/catalog-metadata-v3/` is the owner's debounced acceleration only
  (identity, classification, file identity, size/mtime/EOF, tail hash; text only as the bounded
  name and first-message previews),
  root-bound, 0600. Rows hash by root-relative path into 64 `shard-XX.json` files
  (each ≤ 8 MiB, warned once per process past 2 MiB; ~160 KiB each at 6,500
  sessions) and ≤ 25,000 rows (warned past 20,000). The owner passes the paths changed
  since its last successful save; the index re-encodes only their shards and reuses the
  digest of every other shard its own last successful save under the same root wrote,
  when that file is still in place with the same row count (otherwise, or after a refused
  or failed save, it encodes every shard). A save writes changed shards
  (temporary file, fsync, rename, directory fsync), then commits `manifest.json`
  naming each shard's SHA-256, then removes shards that became empty. Only a
  manifest whose shards all read back with their digests and that refused nothing
  is a startup cut; otherwise every readable shard's rows are re-verified reuse
  candidates and the rest rebuild, so a crash or one corrupt shard never loses the
  others. A shard over its bound keeps its last file, is listed `refused`, and
  reports `catalog-index.failure`. Rows leave only when their canonical file leaves
  the cut; an unprovable file keeps its row. Index version 5 rebuilds counts on
  demand (a version mismatch rebuilds every row from its JSONL); `messageCount` excludes Pi `system` deltas.
- Placement (`session-placement.ts`): a session is `background` while it has an Automation
  `creationOrigin` or is a `child` task's session, and has no invocation start receipt with origin `user`; the live slot folds the same
  entries, so the first typed message clears it on the next summary.
- Integration (`session-placement.ts`): a session whose first entry is a `tron.session-integration.v1`
  custom entry (`{version: 1, integration}`) and whose header has no parent projects
  `SessionSummary.integration`; a fork does not inherit it. It does not change placement.
- A file the owner cannot prove keeps its old row and refuses retryably
  (`catalog_not_ready`). User-scoped reads filter by each row's delegated flag and
  duplicates are quarantined, so a child write cannot fail a dashboard list. A read
  that finds no row waits for queued owner changes before `not_found`.
- Each cut carries the realpath root it traversed; incremental hints and writes are
  bound to it, out-of-root hints require a full traversal.

## Acquisition and startup

`RuntimeRegistry` reads membership, classification and duplicates from the owner's
rows with no filesystem read. Acquisition may reuse one last unambiguous result only
when a fresh ordered comparison proves every absolute row path, cwd and parent path,
ID, delegated flag and file identity unchanged; ambiguity and capacity are checked on
every call. The owner keeps an ID → paths index and the duplicate set
current at every publish, row change and removal, so ID, claimant and duplicate lookups
never scan or sort rows. Live-slot admission and the attention commit read the
current duplicate set, so a later duplicate refuses `conflict`. Before SDK open the
selected file must still be the indexed file (path, stat, header); an unfinished
tail fails retryably; only a live slot's own inode may grow. Malformed files under
`subagent-artifacts` are ignored. Same-session cold opens share one startup; distinct
starts reserve capacity atomically and initialize outside the registry mutex.
`SessionManager.open()` still parses the whole JSONL, so a first cold open scales with
history until Pi offers a seekable open seam. Delete re-proves path, inode and
classification before inode-safe quarantine. It refuses `conflict` for Home chapters
(including during designation and while disabled) and task workers (rows with
`homeTaskId`, running or settled); iOS offers no Delete on worker rows.
While existing task records are not yet recovered it refuses every delete (`busy`,
retryable; `conflict` if recovery failed), since workers can't yet be told apart.

Startup binds the listener first, then loads attention and markers (`starting`),
waits for the first reconcile (`catalog-warming`), reconciles attention and markers
from that cut (`attention-recovery`) and loads stores (`storage-warming`) before `ok`.
Home task recovery runs after serving (`home.status.taskRecovery`). Artifact
maintenance uses the reconciled cut plus live slots and refuses on an incomplete cut.
Stage timings carry method, stage, outcome and duration only.

## Summaries and recency

`session.summary` is a revisioned per-session projection: aggregate and foreground
phase, `waitingForUser`, name, activity time, message count and
first-message title (skill envelopes and slash tokens stripped). Catalog rows carry
Automation creation identity only from a bound Automation invocation receipt (fork
headers win); the run's `system` context message between that start receipt and its
first user message does not break the binding. Pi's pre-append `message_end` refreshes row facts so a new title shows
mid-response. Recency is the canonical user/assistant message time, overlaid while
active by agent events and a 10 s heartbeat; viewing
never reorders. `activeSince` is fixed per active period. Summaries reach dashboards
without changing `listRevision`.

## Catalog pagination

Each traversal is one disposable materialization: every page shares `listRevision` and
an opaque cursor bound to connection, scope, filter, materialization, offset and
revision; leases expire after 30 s or at disconnect, with per-client and global row and
byte quotas. Each hydrated page is capped at 4 MiB before the independent wire limit.
Compact sources budget two 1 KiB text fields and 512 bytes of metadata per row, plus
4 MiB of headroom per traversal and 8 MiB across traversals. Up to 25,000 rows per
lease and 50,000 across leases bound the retained estimate even for different revisions.
Eviction releases the last reference to an unused generation in the same admission.
Additions and removals advance `listRevision`. An uncursored list may send
its retained token (runtime epoch plus page-source generation: `listRevision`, row
facts, the scope and archive filter, archive revision and a projection generation
covering summaries and attention); an equal token gets `notModified: true`. Each scope
and archive filter keeps its own projection generation: a session's summary or attention
change advances only the projections that can list it, so a change to a Home session, or
to one with no live runtime whose rows are all delegated, leaves the `user` tokens valid
while `all` goes stale, and one to an archived session advances only the `only` tokens.
Archive-state changes move the archive revision and catalog-wide changes advance all
four. A rename keeps `listRevision` and the catalog acquisition: the refreshed row
facts and the published summary carry it, so a Home row (always named "Home") or a
row outside `user` leaves the `user` tokens valid. A row shows `interrupted` from the
recovered marker set only without a live runtime or published summary; a runtime that
settles or closes has published a summary, which carries the phase and advances the
tokens.

Unchanged user-list rows, canonical root and freshly checked derived names reuse the
materialized rows and digest; all-scope work invalidates this bounded cache.

## Read attention

`state/session-attention.json` stores only completion and read-through revisions,
manual unread, a recent-completion set and a recovery cursor. Only an accepted prompt
turn's assistant entry ending `stop` or `length` advances completion. A per-session
marker keeps ≤ 16 operations with exact completion stamps (full means newer admission
is refused); restart recovery resolves each stamped `assistantCompletionId` against
JSONL and never infers. Rows and summaries carry `completionRevision`,
`attentionRevision` and `isUnread`. `session.attention.set` is receipt-backed;
mark-read names the rendered revision. A completion seen by an active mobile
presentation is read at once. Home task workers (rows carry `homeTaskId`) complete
read; a failed acknowledgement logs `home-worker-attention-failed`. New, imported and
forked sessions start read; identity replacement moves the record.

## Archive

`session.archive.set` (receipt-backed, `session-archive.v1`) stores a display
projection in `session-archive.json`; it never touches the session file. It needs an
unambiguous idle user session (`busy`/`session_operation_busy` otherwise;
`conflict` for subagents). The idle check and commit share the slot lane; lock order is
registry mutex → session lane → attention/archive lane. Every Gateway-admitted run
clears the record in its admission turn (a prompt still waiting for the
archive lane when its session shuts down is refused, retryable, and never clears it
later; one already clearing is waited for); a Pi-started turn makes the row visible at
once and clears behind it (`sessions.archive.auto-unarchived`). Snapshots carry
`archivedAt`. `session.list` `archived: exclude` (default, `archivedCount` on page one)
or `only` (newest archived first).

## Transcript, context, tree and resources

- `session.open` returns a bounded tail with `transcriptStart`/`transcriptTotal`;
  `session.transcript` pages backward (≤ 512 items and the byte bound; `end - start`
  equals the count) with branch anchor, runtime generation and leaf, failing retryably
  if any moved. Fitted snapshots keep the newest 24 display-bearing entries when they
  fit. Upload envelopes become name/type/size metadata. Fork transcripts carry a
  disposable `forkBoundary` (inherited anchor plus gap ordinal), derived from the
  admitted parent (≤ 64 MiB read, 100,000 entries) or omitted.
- `session.context` adds `instructions` (`agent-instructions.ts`): the exact system
  prompt split into Pi's sections plus the turn context, each attributed to Pi, a Tron
  module (Tron's own sections name theirs: `tron-core`, `agent-browser`,
  `tron-home-task-worker`), a package, a local file or, for a section no owner declares, an
  extension; there is no unknown source. Between runs, Pi's idle prompt.
  `session.resources` projects extensions, prompts, skills, context files and
  tools with handler names, counts and load errors in one byte envelope; every row has
  `distribution` (`external`, `module`, `local`).
- `session.tree`: a flat outline of ≤ 1,000 nodes and 700 KiB, every entry validated
  first; summaries preview 240 characters.
- `session.history.list`/`entry` (`session-history-pages.v1`) need a subscription and
  exact `runtimeGeneration`: pages of ≤ `HISTORY_PAGE_SIZE` previews (`kernel/projection/history.ts`) in reverse append order over all
  branches, cursors anchored by ordinal and entry ID; entry reads ≤ `HISTORY_TEXT_CHARS`
  UTF-16 units with offsets, never splitting a surrogate. Context edits, system messages and
  `usage` (Cache warmed) entries appear here but not as chat rows.
