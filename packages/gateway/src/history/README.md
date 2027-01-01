# gateway/history

## Purpose

Home's one search over recorded history. The session jsonl files under the agent
directory stay the only truth; `cache/history.sqlite` is a disposable index of them
that can be deleted at any time and is rebuilt from the files.

## Owns

- `history-store.ts`: the index. One source row per session file with a watermark
  (device, inode, byte offset and a digest of the first and last 4 KiB before it);
  one message row per text part; each distinct redacted, NFKC-lower-cased text stored
  once (`doc`) with a trigram FTS5 index over it. `refresh` reads only bytes appended
  past each watermark, in transactions of at most 20 ms that commit rows and the watermark
  together, yielding to the event loop between them; an unterminated last line waits. A changed inode, a shrunk file or a digest
  mismatch drops that file's rows and re-indexes it; a vanished file is dropped with
  its rows, and each text no other row cites is deleted from `doc` (`PRAGMA secure_delete` zeroes
  its freed pages) and from the FTS index. FTS5 secure-delete is off (set on every open): a deleted
  text's trigrams, without positions or order, stay in the FTS segments that hold them until a merge
  rewrites those segments, which for a large old segment can be never; deleting the cache clears them. It is off because secure-delete made each text's delete cost tens of milliseconds of loop time on a large index. A corrupt file or a schema change is
  set aside and rebuilt; a busy one is waited on, never set aside. A file whose first line is not a Pi session header (Pi always
  writes the header first) is recorded as `other` and never indexed or re-read. One refresh runs
  at a time; `close` waits for it. A file that cannot be read or indexed (permissions, a line
  over 256 MiB, a SQLite error) rolls back its own transaction, is counted in `failed` and
  retried on the next pass; the rest of the pass and every `history` call continue. The index keeps each distinct folded text once for
  matching; `find` snippets and `read` re-read the cited line from the jsonl and redact it.
  Origin comes from the session and role; an injected-text envelope (`kernel/host/injected-text.ts`)
  names the sender of user and custom messages, and one claiming the maintainer is recorded as
  `relayed`, because only the maintainer's own typed Home messages are his words. This includes
  a steer the maintainer sent to a worker (`kernel/delegation/worker-control.ts` wraps it as
  `from: maintainer`): it ranks with worker text, not first.
  Turn frames (`tron.turn-frame.v1`, `kernel/run/turn-frame.ts`) are not indexed.
- `stats()`: searchable messages, sessions and date span per kind of session (home, worker: a
  session holding a `tron-home` envelope, subagent: a `run-N/session.jsonl`, chat), from per-source
  counts read once per process by one pass over `message` in ranges of 8192 ids, yielding every
  20 ms, and kept current by every insert and drop;
  `home.history` serves it.
- Index work runs on the Gateway's event loop in slices of about 20 ms: dropping a source deletes
  its messages and orphaned texts row by row in 20 ms transactions,
  recounting the source from its remaining rows however the drop ends (done, failed or closed), and `find` resolves its hits one indexed lookup
  at a time. One SQLite statement is not divisible: a cold re-index of a large source can still hold the loop for up to about a second.
- The History sheet's reads (`search`, `context`, `chapterEvents`, `chapterTranscript`, behind
  `home.historySearch`, `home.historyRead`, `home.chapterEvents`, `home.chapterTranscript`): bounded pages of
  index rows (20 hits, 21 neighbours, 100 events, 50 transcript rows), each text re-read from its cited jsonl
  line and redacted. Page reads open each cited line independently in batches of up to four and preserve row
  order; long-line continuations run one at a time to bound concurrent memory. Tool calls and results are left
  out of chapters and neighbours. `historyEvent` turns an
  injected-text envelope on a user or custom message into the event's actor and kind and strips it from the
  text. `find` and `search` walk matching texts by descending text id (the FTS cursor, or `doc` in 8,192-id ranges for
  1–2 character queries), yield every 20 ms, stop after 1,001 matching texts and rank those by each text's last-indexed occurrence
  before `until`: maintainer words, then Home, then other origins, tool calls last; newest first within each. Texts are walked newest-first-indexed, so a query with more than 1,001
  matching texts ranks the 1,001 indexed most recently, which on a full rebuild follow the directory walk, not time. A cited line over 16 MiB is not re-read, so its hit shows no text and a read drops it.
- `history-tool.ts`: the Home `history` tool (find, read). Its description is the
  only agent-facing guidance for history. `read` returns just the hit by default; `around`
  adds indexed neighbours on each side in file order, even across branches. The tool's
  `details` carry the sheet's data as `ToolViewMessage`s
  (actor, kind, tool, time, text, characters `omitted`): find's `hits` (with `total`, `capped`, `until`),
  read's `messages` with the asked-for one marked `focus`; the `history.find`/`history.read` tool-view
  templates draw them.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `history.refreshed` | info; warning at `HISTORY_REFRESH_WARNING_MS` (`gateway-main.ts`) or more | The background refresh that starts once Home task recovery is done finished: `durationMs`, `counts` (files, bytes, re-indexed, deleted, bad lines, failed files). A warning means the index kept the event loop busy, in 20 ms slices, that long; `deleted` names mass session-file deletion as the cause |
| `history.refresh-failed`; `history.index-unavailable` | warning | The start refresh threw (search recovers on its next call); the index could not be opened (search is unavailable, chat continues): `error` |

A History sheet read that holds the loop for a second or more shows as `gateway.event-loop-delay`; a slow one as an `rpc.completed`
warning naming the method and its stages ([transport](../transport/README.md)).

## Dependencies

`util/credential-redaction.ts` for redaction, `util/event-loop-yield.ts` between files and
chunks, `gateway/host` (`kernel/host/injected-text.ts`) for the sender envelope, `node:sqlite`.

## Verify

`scripts/tron test gateway src/history/history-store.integration.test.ts`
