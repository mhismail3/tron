# Repository health

What health is for: **the maintainer gets a product that works and keeps changing the way he wants.**
So health is measured by outcomes (below). Structural measures are diagnostics: they stay only while
a backtest on Tron's own history shows that they predict those outcomes. Every number here is a
signal for choosing work, never a gate, a target or a reason to drop a capability.
`scripts/tron health` recomputes them ([tools/metrics/health.py](../tools/metrics/health.py)); scores,
backtests and the ranked plan live in the re-score report, not here.

## Metrics

Primary metrics are the four outcomes. Each one lists what it protects, how it is measured, how it
misleads, and the counter-metric that catches that.

| | Outcome (protects) | Measured by | Misleads when | Counter-metric |
|---|---|---|---|---|
| O1 | **Escaped defects**: what reaches him works | `kind:bug` issues opened per landed change (`--github`), plus a hand-labelled sample of 40 of his Home messages per re-score (share that report a defect) | bugs are not filed, filed as `kind:maintenance`, or closed as duplicates; fewer changes land | O2 defect-report share (he notices what is not filed); O4 rework after landing |
| O2 | **Maintainer attention**, the scarcest resource | his typed Home messages per landed change, and the share that chase status (`--home-sessions`; the regex gives 15%, a hand check 17.5%) | Home batches questions; landing many trivial commits inflates the denominator | O3 lead time; the sample's share of process steering (he redesigns how agents work) |
| O3 | **Lead time** from his ask to a working build | bug opened → closed (`--github`); landed → next Mac deploy and deploy failures (`--deploy-log`). The iPhone build has no mechanical timestamp yet | issues opened late or closed early; deploys skipped | O1 (fast but broken); O4 |
| O4 | **Verdict trust**: red means a real fault, green holds | share of red/flake issues that a commit naming them fixed in production code (`--github`, a lower bound); landed merges, older than three days, whose issue a later commit or fix names again | reds are closed "not planned" without a cause; tests are deleted to stop reds | O1 escapes |

Diagnostics, with their validation status (backtest in the re-score report). "Validated" means it predicted later
rework on Tron's history better than chance in both backtests; it is still not proof of cause.

| | Diagnostic | Status | Use |
|---|---|---|---|
| D1 | Size × churn per file (the file score) | **validated, weakly** | Rank where to look. Not a quality grade. |
| D2 | Rework: fix share of commits, reverts, fix share hitting the top-15 hotspots | outcome-adjacent | Trend only. |
| D3 | Change locality: modules per landed change | **hypothesis**, partly supported | Follow-up fixes rise with areas touched (70% → 100%), but that is mostly size. |
| D4 | Collisions: merges that re-resolve a conflict; collision-prone files | cost signal | Feeds the collision rule below. |
| D5 | Oracle cost: goldens, hash pins, commits touching goldens, test/production lines | **test lines refuted** as a quality proxy | Pins and goldens count as cost; test lines are not strength. |
| D6 | Navigability: module purpose coverage | **hypothesis, no evidence** | Do not grow docs or rules to move it. |
| D7 | Feedback latency per verify lane | hypothesis (no history to backtest) | Speed work only where a lane blocks landings. |

Code per capability and thin-client ratio are context, not metrics. At capability level, size
predicts absolute fix count (Spearman 0.86 over 23 capabilities). That makes size exposure, not
quality: per change, rework is nearly independent of size. Counting capabilities needs a judgment
attribution (±10%). As a target it rewards merging or dropping capabilities and moving code into
"platform", which already holds 35% of lines.

## Collision rule

Before editing a shared hot file (any `AGENTS.md`,
`scripts/tron`, or a file that `scripts/tron health` lists as a hotspot or collision-prone), list
the open work that touches it, and coordinate or wait if any does:

```bash
f=<path>; git fetch -q origin
for b in $(git for-each-ref --format='%(refname:short)' refs/heads refs/remotes/origin); do
  git merge-base --is-ancestor "$b" origin/main || git diff --quiet origin/main..."$b" -- "$f" || echo "$b"
done
git worktree list --porcelain | sed -n 's/^worktree //p' | while read -r w; do
  [ -n "$(git -C "$w" status --porcelain -- "$f")" ] && echo "dirty: $w"; done
```

## Cadence

Re-score after about two weeks of ordinary feature and bug work. Run
`scripts/tron health --github --evidence --deploy-log ~/.tron/logs/deploy.jsonl
--home-sessions <Home session dir> --backtest <commit two weeks back>`, hand-label 40 Home
messages, and publish the report. Then demote any diagnostic whose backtest no longer beats
chance, and add one only with a backtest.
