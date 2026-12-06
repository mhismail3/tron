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
  past each watermark, in 2,000-line transactions that commit rows and the watermark
  together; an unterminated last line waits. A changed inode, a shrunk file or a digest
  mismatch drops that file's rows and re-indexes it; a vanished file is dropped with
  its rows and FTS entries (FTS secure-delete). A corrupt file or a schema change is
  set aside and rebuilt; a busy one is waited on, never set aside. A file whose first line is not a Pi session header (Pi always
  writes the header first) is recorded as `other` and never indexed or re-read. One refresh runs
  at a time; `close` waits for it. The index keeps each distinct folded text once for
  matching; `find` snippets and `read` re-read the cited line from the jsonl and redact it.
  Origin comes from the session and role; an injected-text envelope (`kernel/host/injected-text.ts`)
  names the sender of user and custom messages, and one claiming the maintainer is recorded as
  `relayed`, because only the maintainer's own typed Home messages are his words.
- `history-tool.ts`: the Home `history` tool (find, read). Its description is the
  only agent-facing guidance for history.

## Signals

`history.refreshed` (info: duration, files, bytes, re-indexed, deleted, bad lines) after the
background refresh at start; `history.refresh-failed` and `history.index-unavailable` (warning).
`cache/session-search.sqlite` rows stay registered to this owner so the retired index file is
classified as rebuildable until it is deleted (#2812).

## Dependencies

`util/credential-redaction.ts` for redaction, `node:sqlite`.

## Verify

`scripts/tron test gateway src/history/history-store.integration.test.ts`
