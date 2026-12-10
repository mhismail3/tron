# Repository metrics

`scripts/tron metrics` measures one commit. Counts are trailing evidence, not
phase targets or required closing paperwork.
It reports and never gates: the exit status is non-zero only for a usage or Git
error (an unknown revision exits 2 and writes nothing).

```bash
scripts/tron metrics                      # HEAD
scripts/tron metrics <rev>                # any commit, without checking it out
scripts/tron metrics --compare <base>     # delta table <base> → HEAD
scripts/tron metrics --compare <base> <head>
```

Each measured commit is written to `test-results/metrics/<sha>.json` (keys
sorted, no wall-clock time, no machine paths). `--compare` measures both commits
with the current rules, writes both files, and prints a Markdown table plus a
one-line `Metrics Δ:` summary for slice closing comments. Stored JSON is never
read back, so a comparison cannot mix classification rules.

## Determinism

Everything comes from Git objects of the named commit: `git ls-tree -r` for the
inventory, `git cat-file --batch` for contents, and commit history for the
hotspot window. The working tree, index, untracked files and the clock are never
read, so the same commit always produces byte-identical JSON.

## Classification

Every tracked path gets exactly one category (`lockfile`, `thirdParty`, `binary`, `docs`,
`tests`, `production`, `tooling`, `fixtures`, `data`), by the first matching rule in
`metrics.py`. Rules use only the path, the Git file mode and the blob bytes. Paths are Git's
bytes decoded as UTF-8; undecodable bytes are kept as escapes.

**Hand-written** = `production + tests + tooling + docs`. `fixtures` (golden and
fixture data) is reported separately so locks do not distort the hand-written
signal. `data`, `lockfile`, `thirdParty` and `binary` are excluded from
hand-written totals but reported with file, line and byte counts.

Known consequences: SwiftPM `Package.swift` counts as code by its suffix;
hosted fixtures count as tests although they compile into the iOS app target
under `HOSTED_TEST`, as does `ChatHostedProbe.swift`. Tracked generated outputs
today are data files (model release dates, asset catalogs), so there is no
generated-code category.

**Package** = the second path segment under `packages/`, else the first segment,
else `(root)`.

## Observed metrics

- **Lines** = LF count, plus one for a non-empty final line without LF. Blank and
  comment lines count. Binary files have zero lines and report bytes.
- **`M3.size`**: hand-written lines and files, per-category files/lines/bytes for
  all categories, and hand-written lines per package and category.
- **`M2.fileSize`**: hand-written files with more than `SIZE_THRESHOLD` lines, per category, and the full list sorted by lines then path.
- **`M2.hotspotShare`**: the share of non-merge commits in the trailing window before the
  measured commit's committer time that touch one of the most-touched paths. Ancestors dated
  after that time (clock skew) fall outside the window; touched paths use `--no-renames`, so a
  rename touches both names and a root commit touches all its paths. A window with no
  commits reports `share: null`, printed `n/a`, never 0%.

- **`M4.structure`** (from `tools/ownership`, on the commit's objects): `modules`;
  `rootEntries`; `scriptsTopFiles`, files directly in `scripts/`. The
  schema stays `tron-metrics/1`.

## Not measured here

Verify records per-run step timings in `test-results/verify/<sha>.json`.
Metrics does not read those reports: execution duration is not derivable from Git objects.

Import edges are not inferred from text search (`scripts/tron layers` owns the graph): type-only, dynamic,
re-exported and path-mapped imports make a grep graph wrong in both directions.

## Compare

Totals come from the two snapshots, so renames never double count. The change
table pairs paths with `git diff -M` (Git's default similarity, raised rename limit) and attributes the hand-written line delta to `added`,
`deleted` (its base lines subtracted), `renamed` and `modified`; the rows sum to
the hand-written total delta. A pair whose category changed is listed as
`reclassified` (its delta stays in its change row; a file moved into or out of a
hand-written category contributes its full lines). Files over `SIZE_THRESHOLD` lines are
followed through renames and listed as `renamed`, `left` (deleted, or now at or
under the threshold) or `entered`.

## Health

`scripts/tron health` (`health.py`) builds on this inventory and the module owners. It scores
every file from its size, churn, cross-module co-change and fix commits, prints the outcome
signals and diagnostics of [docs/HEALTH.md](../../docs/HEALTH.md) diffed against the baseline
commit, and backtests diagnostics with `--backtest <t0>`. The Git part is deterministic; the
optional `--github`, `--evidence`, `--deploy-log` and `--home-sessions` inputs are local reads,
labelled in the output. It never writes outside `--csv <dir>` and never gates.
