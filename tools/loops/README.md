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
`durationMs` reaches the second. For each breach it comments on the open issue titled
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
python3 tools/loops/sweep.py --context    # read-only; JSON of findings still owed a card on stdout, every finding on stderr
```

Each finding carries `key` `context-health:<fingerprint>` (sha256 of kind, location and normalized text), `kind`,
`where`, `text` and `measure`. Kinds: `dangling-skill` (an enabled automation prompt or global AGENTS.md names a
skill no skills directory holds), `dangling-tool` (it names a tool that observations saw called but that neither the
Gateway source, the installed Pi packages nor the last day's calls define), `duplicate` (a sentence of at least 80
characters in global AGENTS.md says what a context-lint layer says), `prefix-growth` (a request kind's tools plus
system bytes p50 grew at least 5% over the previous week), `prefix-churn` (requests that changed their session's
prefix hash carry over 25% of the kind's cache-write tokens in 7 days), `reload-failure` (any failed
`session.resources-reload` in 7 days, by stage and code), `idle-tool` (a defined tool with 0 calls in 30 days of
`~/.tron/logs/observations`; skipped until 30 days exist) and `rule-candidate` (the live Gateway's decision
`ruleCandidates`). A finding whose key is open, or was answered in the last 90 days, in `~/.tron/state/decisions` is
printed as `skip` and left out of the JSON. The weekly improvement scout posts one card per remaining finding, at
most 5, with the measure and an exact diff in its details.

## Rule-change score

```bash
python3 tools/loops/score.py dc-cbba2c1e                 # decision: its answer time
python3 tools/loops/score.py 0a1a72e37b                  # commit: its commit time
python3 tools/loops/score.py dc-cbba2c1e --date 2026-12-07T20:50:41Z   # when it went live
```

For the 14 days before and after the event it prints:

- the override rate per decision pattern (answered with an option other than the recommended one),
  from `~/.tron/state/decisions`;
- the REJECT share of `reviewer` subagent runs (a run's last verdict line; `BLOCK` counts as REJECT
  and `OK` as ACCEPT) and, per reviewing parent session and side, the rounds to its first ACCEPT
  plus the sessions that reached none, from `~/.tron/state/subagents/async-subagent-runs`, plus
  the REJECT lines of the review-findings ledger;
- tokens per request (input, cache read and write, output) per request kind, from
  `~/.tron/logs/requests.jsonl*`, whose segments reach back about four weeks.

A side with fewer than 5 cases prints `too few` instead of a rate. It reads correlation, never
causation: workload mix changes between windows.
