# Loops

Read-only readers of the live `~/.tron` records that close a loop the Gateway leaves open.
Neither is a gate or a test; both run from any checkout with the system `python3`.

## Runtime sweep

```bash
python3 tools/loops/sweep.py              # since the cursor; files or comments on issues
python3 tools/loops/sweep.py --dry-run    # print breaches only; cursor unchanged
python3 tools/loops/sweep.py --since 2026-12-07T00:00:00Z --dry-run
```

It reads every `~/.tron/logs/gateway.jsonl*` segment for warning and error records of the classes
in `THRESHOLDS` newer than the cursor `~/.tron/workspace/state/runtime-sweep/cursor.json` (first
run: the last 24 hours). A class breaches when its count reaches the first number or its longest
`durationMs` reaches the second. For each breach it comments on the open issue titled
`Runtime sweep: <event> over threshold`, or files it through `scripts/tron work issue create`
(`kind:bug`, `area:gateway`). The body carries the window, count, longest duration and the three
longest records reduced to allowlisted fields (`FIELDS`): no messages, ids, paths or contents.
The cursor advances only after every breach was written, so a failed write is retried next run.
Thresholds are constants; change them in a reviewed commit when an issue shows one is wrong.
A daily Home automation runs it; the state directory's README says how.
