# Loops

Two readers of the live `~/.tron` records that close a loop the Gateway leaves open. Neither is a
gate or a test; both run from any checkout with the system `python3`, and only the sweep writes.

## Runtime sweep

```bash
python3 tools/loops/sweep.py              # since the cursor; files or comments on issues
python3 tools/loops/sweep.py --dry-run    # print breaches only; cursor unchanged
python3 tools/loops/sweep.py --since 2026-12-07T00:00:00Z --dry-run
```

It reads every `~/.tron/logs/gateway.jsonl*` segment for warning and error records of the classes
in `THRESHOLDS` newer than the cursor `~/.tron/workspace/state/runtime-sweep/cursor.json` (first
run: the last 24 hours) and at least a minute old, so a record still being written lands in the next window. A class breaches when its count reaches the first number or its longest
`durationMs` reaches the second (`None` disables that bound). `rpc.cancelled` has no count bound: a
cancel is the client abandoning a disposable read it no longer needs, so only a long one is a signal.
A writing run holds an exclusive lock on `sweep.lock` beside the cursor from reading the cursor to
writing it, so two concurrent runs file each breach once: the second waits and reads the advanced
cursor. For each breach it comments on the open issue titled
`Runtime sweep: <event> over threshold`, or files it through `scripts/tron work issue create`
(`kind:bug`, `area:gateway`). The body carries the window, count, longest duration and the three
longest records reduced to allowlisted fields (`FIELDS`): no messages, ids, paths or contents; a
`method` that is not shaped like a protocol method is replaced. Comments run as work session
`runtime-sweep`. The cursor advances only after every breach was written, so after a failed write
the next run repeats the whole window and comments again on the classes already written.
Thresholds are constants; change them in a reviewed commit when an issue shows one is wrong.
A daily Home automation runs it; the state directory's README says how.

## Context health

```bash
python3 tools/loops/sweep.py --context --default-tools "${initial_direct_tools[@]}"
```

Pass the caller's initial direct tool names as separate arguments, never names loaded by search.
Missing or empty input skips only the idle check. Diagnostics and all findings go to stderr;
stdout is the read-only JSON list of findings still owed a card. Each finding carries `key` `context-health:<fingerprint>`, `kind`, `where`, `text` and `measure`
(`finding` in `sweep.py`). Checks: `dangling`
(skills and tools an enabled automation prompt or global AGENTS.md names but nothing defines),
`reload_failures`, `duplicates` (global AGENTS.md sentences a context-lint layer repeats), `prefixes`
(prefix growth and churn per request kind; churn compares a session's consecutive tools and system hashes under
one `hashKey`, and only their sizes across Gateway runs) and `idle_tools` (registered defaults only).
Open keys and keys answered within 90 days print as `skip` and stay out of JSON.
The weekly scout posts up to 5 cards, one per remaining finding, with the measure and exact diff.

## Rule-change score

```bash
python3 tools/loops/score.py dc-cbba2c1e                 # decision: its answer time
python3 tools/loops/score.py 0a1a72e37b                  # commit: its commit time
python3 tools/loops/score.py dc-cbba2c1e --date 2026-12-07T20:50:41Z   # when it went live
```

For the 14 days before and after the event it prints:

- the override rate per decision pattern (answered with an option other than the recommended one),
  from `~/.tron/state/decisions`;
- the REJECT lines of the review-findings ledger;
- tokens per request (input, cache read and write, output) per request kind, from
  `~/.tron/logs/requests.jsonl*`, whose segments reach back about four weeks.

A side with fewer than 5 cases prints `too few` instead of a rate. It reads correlation, never
causation: workload mix changes between windows.
