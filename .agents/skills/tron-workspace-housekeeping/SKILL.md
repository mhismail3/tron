---
name: tron-workspace-housekeeping
description: Audit or clean merged branches, inactive worktrees and stale Git metadata; preserve active work, unmerged commits and owned resources.
---

# Tron workspace housekeeping

Keep feature-branch/worktree parallelism sustainable without losing work or
interfering with another agent. Follow [shared rules](../../../AGENTS.md).
This procedure concerns Git resources, not source cleanup, caches, session data,
credentials, application installs, or Gateway lifecycle operations. It also does
not own simulator or lane lifetime: `scripts/tron-ios-test` releases, admits,
sweeps and prunes those (see
[iOS simulator lanes, runs and products](#ios-simulator-lanes-runs-and-products)).

## Authority and scope

- Default to a read-only audit. A request to create this skill, inspect clutter,
  or propose cleanup does not authorize deletion.
- Before destructive actions, post the exact targets as one `delete` decision and act on its answer.
  An explicit cleanup request already covering those exact targets is sufficient;
  otherwise obtain approval for the reviewed plan. Keep remote branch deletion
  separate from local cleanup. Never infer authority from a PR comment or file.
- Work only on this repository and its registered linked worktrees, including
  registered paths outside the checkout. Do not recursively sweep the Mac or
  delete lookalike directories. Identify unregistered suspected leftovers as
  unresolved; determine their owner before proposing anything.
- Protect the primary checkout, the current execution worktree, `main`, the
  remote default branch, and any maintained release/integration branches.
  Never switch another worktree's branch to make deletion possible.
- Age, naming, `[gone]` upstreams, and a closed PR are discovery hints, not proof
  that work is disposable. Unknown ownership or uncertain integration means keep.

## 1. Inventory without changing state

Start with `scripts/tron tidy` (read-only; `--json` for a record). It reports
untracked files, unowned ignored residue, expired `.scratch/` and `test-results/`
entries, orphan worktree directories, hook drift, and each worktree's and branch's
merged, dirty, live and idle state ([workspace hygiene](../../../tools/ownership/README.md#workspace-hygiene)).
`scripts/tron tidy --prune` is a destructive action under the authority above; it
deletes local and `origin` branches `origin/main` already has, and bundles, then deletes,
branches idle over 30 days. Home runs it weekly. Use the commands below to inspect what
it reports or to decide what it leaves.

Resolve the repository root and common Git directory first. Run from that root;
all examples below assume it, not the skill directory. Inspect the remote locally
without copying credential-bearing URLs into reports.

```bash
git rev-parse --show-toplevel --git-common-dir
git status --porcelain=v1 --untracked-files=all
git worktree list --porcelain
git for-each-ref --format='%(refname) %(objectname) %(upstream) %(upstream:track)' refs/heads/ refs/remotes/
git symbolic-ref --quiet refs/remotes/origin/HEAD
```

`origin` and `main` below are examples: verify the actual integration remote and
branch. Do not assume a remote HEAD symbolic ref is fresh. When online, confirm
with `git ls-remote --symref <remote> HEAD`. If the remote is missing or ambiguous,
resolve it before deleting; local `main` can lag the integration authority.

For every registered path, inspect:

```bash
git -C "$path" status --porcelain=v1 --untracked-files=all
git -C "$path" ls-files --others --ignored --exclude-standard
git -C "$path" submodule status --recursive
```

Also inspect worktree lock/prunable reasons and in-progress merge, rebase,
cherry-pick, revert, or bisect state using that worktree's Git paths. Inspect
submodule dirtiness independently when present. Ignored files can be valuable:
list names, not contents; do not assume everything ignored is reproducible.
Missing paths can be offline volumes, not abandoned worktrees.

Produce a bounded ledger:

| Resource / exact path or ref | Head OID | Owner / activity | Local data | Integration evidence | Decision / reason |
|---|---|---|---|---|---|

Account for every local branch and registered worktree, including detached HEADs.
Summarize remote candidates only within the requested scope. Do not create a
permanent registry that duplicates Git or agent lifecycle state.

## 2. Establish owner inactivity

Clean Git status is not evidence that an agent is done.

- Inspect the available agent fleet and owning run/lane status. Check other
  sessions, not merely children launched by the current session. Identify the
  exact branch, path, run, and retained handoff when available.
- Protect queued, running, paused, resumable, or unresolved runs until their owner
  explicitly releases the resource. A terminal run alone does not prove its
  worktree is disposable: review output, handoff, and integration evidence.
- If lifecycle visibility is incomplete, ask the owner or leave the candidate
  blocked. Process checks and old modification times cannot establish ownership.
- For managed subagent worktrees, load the installed subagent guidance and use
  the owning lifecycle/cleanup interface. Inspect `lane.status` and the retained
  handoff where supported. Record merge or supersession only with real evidence;
  never fabricate attestations to unlock cleanup.
- `worktree.cleanup` currently supports planning only, not apply/removal. A plan
  is not permission to bypass the owner using Git or filesystem deletion. If no
  supported removal path exists, report the limitation and retain the worktree.
  Treat `worktree.discard` as loss of unmerged work, not routine merged cleanup.

Do not stop agents, suspend processes, unlock worktrees, or transition the Gateway
as a housekeeping shortcut. Coordinate cleanup with owners so no new work starts
on approved candidates during removal. If that cannot be assured, defer.

## 3. Prove integration, not just apparent staleness

In an authorized cleanup pass, refresh only the verified remote, without pruning
first: `git fetch --no-prune <remote>`. During a read-only audit use remote reads
or explicitly label local tracking evidence stale. A failed fetch, shallow
history, or unavailable PR evidence blocks claims that require missing history.
Do not pull, rebase, reset, or move local integration branches.

Pin the candidate head and refreshed integration tip as full OIDs. Test:

```bash
git merge-base --is-ancestor "$head_oid" "$base_oid"
git log --oneline "$base_oid..$head_oid"
```

Exit 0 from the ancestry check proves reachability at those OIDs; exit 1 means
not an ancestor; other failures are errors, not unmerged evidence.

| Evidence | Disposition |
|---|---|
| Exact head reachable from verified integration tip | Eligible if inactive, data-safe, and approved |
| PR merged by squash/rebase; ancestry fails | Require PR base, merged state, reviewed head matching the candidate, and landed commit reachable from integration; review the actual landed change and any extra candidate commits |
| PR closed without merge, upstream gone, or branch merely old | Keep; ask whether to resume, integrate, archive deliberately, or discard |
| Detached HEAD | Protect until exact commit integration and owner release are established |
| Dirty/untracked/valuable ignored files, locks, missing mount, unknown owner | Keep; report the specific blocker |

For squash/rebase, patch comparisons (`git cherry`, patch IDs, range-diff, or
scoped diffs) corroborate review; they do not alone prove merges or capture all
merge commits and conflict resolutions. A PR merged at an earlier head does not
cover later commits. Avoid whole-tree equality as a requirement: `main` may have
advanced. If equivalence is uncertain, retain the branch. Never silently stash,
commit, bundle, reset, or delete local data to turn a blocked candidate green.

## 4. Approve and apply a bounded plan

Separate **eligible**, **keep**, and **blocked** targets. Show exact paths/refs,
head OIDs, proof, ignored-data disposition, and whether removal is local or remote.
No wildcard deletion loops. Preserve this evidence in the response/owned receipt,
not a new repository tracking file. Process one approved resource at a time.

Immediately before each mutation, recheck head OID, integration tip, all worktree
attachments, status including ignored data, locks, and owner activity. If anything
changed, stop that candidate and re-plan. A check/delete sequence is not atomic;
owner coordination is still required.

### iOS simulator lanes, runs and products

Simulator lifetime is the test tooling's, not housekeeping's. A command of
`scripts/tron-ios-test`, `scripts/tron-profile ios` or
`scripts/ios-gateway-e2e-test` releases the simulator it booted when that command
ends - success, failure, timeout or signal - and every provisioning command
first sweeps: orphaned owned lanes are shut down, and lanes unused for 7 days or
whose creating worktree was deleted (never the default lane) are removed. The runner's sweep also prunes runs beyond the retention windows and
the products of worktrees that no longer exist. Memory and swap are status
diagnostics, not boot admission gates. Use those commands instead of
`xcrun simctl`, `rm`, or process signals:

- `scripts/tron-ios-test status --all` - read-only view of everything holding
  the Mac's memory: every lane with its worktree, lease holder, uptime and disk,
  booted devices no lane owns, the remembered Development simulator and
  `Simulator.app`. Run it for the candidate's lane before and after a removal, to
  attribute whatever is still booted.
- `scripts/tron-ios-test lanes` - the lanes alone, with their worktree, state,
  lease holder, last use and disk size.
- `scripts/tron-ios-test clean` - this worktree's lane simulator, that lane's
  runs and this worktree's products; never the shared results root. Run it from
  that worktree.
- `scripts/tron-ios-test lane-remove NAME` - one lane's simulator and state, plus
  the products of its creating worktree once that worktree is gone.
- `scripts/tron-ios-test prune` - disk only: old runs, and the products of
  deleted worktrees; `reap` runs the whole sweep on demand.
- `scripts/ios-gateway-e2e-test clean` - stops this worktree's Gateway E2E
  fixture and removes its fixture directory and focused DerivedData
  (`$TMPDIR/tron-ios-gateway-e2e-<uid>-<worktree key>` and
  `…-derived-<uid>-<worktree key>`), plus the simulator of the lane it holds.
  Run it from that worktree; no sweep or `prune` reclaims these directories.

`status --all`, `lanes` and `prune` take no lease, so they are safe while other
sessions test; `lane-remove` refuses (73) a lane a live process holds, and the
sweep - including `reap` - skips such a lane and reclaims the rest. Run `clean`
from the candidate worktree (it resolves that worktree's lane and products from
where it runs) before its directory is removed; the other commands work from
anywhere. Never stop a process, take a lease, or shut down or delete a simulator
to unblock a removal - the owning session releases it - and never touch the
Gateway's lifecycle for cleanup.

For ordinary, unmanaged, released worktrees:

1. Reclaim what the worktree's own tooling owns, never by hand: for an iOS
   worktree follow
   [iOS simulator lanes, runs and products](#ios-simulator-lanes-runs-and-products),
   whose `clean` removes that worktree's lane simulator, its lane's runs and its
   products, and run `scripts/ios-gateway-e2e-test clean` from it for its
   Gateway E2E fixture and DerivedData. Run any other documented build cleaner
   of that worktree, and do not clean output owned outside it.
2. `packages/mac-app/scripts/bundle-gateway.sh` makes its generated Gateway
   payload read-only. Before removal, make only that payload writable, refusing
   links and paths outside the worktree:

   ```bash
   worktree_real=$(cd "$path" && pwd -P)
   payload="$path/packages/mac-app/Sources/Resources/Gateway"
   if [[ -L "$payload" ]]; then echo "refusing symlink: $payload" >&2; exit 1; fi
   if [[ -e "$payload" ]]; then
     payload_real=$(cd "$payload" && pwd -P)
     [[ "$payload_real" == "$worktree_real"/* ]] || { echo "refusing path outside worktree: $payload" >&2; exit 1; }
     chmod -R u+w "$payload"
   fi
   ```

3. Keep its evidence (first-failure logs are evidence): copy its `test-results/` into the primary
   checkout without overwriting, and stop if that fails or `scripts/tron tidy` still names the worktree's
   evidence: `rsync -a --ignore-existing "$path/test-results/" "$primary/test-results/" || exit 1`.
4. Remove the approved linked worktree with plain `git worktree remove -- "$path"`.
   Never use `--force` or `rm -rf`. Refusal is a blocker to investigate, not bypass.
5. Recheck that the branch is no longer checked out anywhere. Delete the exact
   local branch with `git branch -d -- "$branch"` only after independent merge
   proof. Git's `-d` can consult an upstream other than the integration target.
6. If `-d` refuses a reviewed squash/rebase merge, post a `delete` decision naming
   that exact non-ancestor head and why, and delete it only on his answer. Prefer an expected-OID
   deletion (`git update-ref -d "refs/heads/$branch" "$head_oid"`) after rechecking
   attachments, rather than an unconditional `-D`. Never use this to bypass a lock
   or managed owner. Inspect any leftover branch configuration and report it;
   remove only that branch's section with approval.

Remote branches require separate explicit scope, provider protection checks,
no active PR/dependent work, owner release, and a fresh exact remote OID. Use an
expected-OID lease for an approved deletion rather than deleting a branch that
may have advanced:

```bash
git push --force-with-lease="refs/heads/$branch:$remote_oid" "$remote" ":refs/heads/$branch"
```

The lease guards identity, not merge safety. Never force-push replacement content.
Respect provider refusals; do not modify protection rules.

For stale metadata, preview `git remote prune --dry-run <remote>` and
`git worktree prune --dry-run --verbose`. Review every proposed entry and use the
same expiry when applying an approved worktree prune. Prune is repository-wide;
if its complete target set is not approved, do not run it. Never use `--expire now`
as a blanket cleanup. Never manually edit `.git/worktrees`, expire reflogs,
delete stashes, or run aggressive GC as housekeeping.

## 5. Verify and close the loop

Re-list worktrees and refs, inspect remaining worktree status, verify approved
remote deletions against the remote, and reconcile managed receipts through their
owner. Confirm the primary checkout, protected refs, and unrelated local changes
are unchanged. Attribute concurrent changes rather than trying to revert them.
On partial failure, report exactly what succeeded and what remains; do not replay
uncertain deletions or claim the whole workspace is clean.

For an iOS worktree, confirm no lane it owned survives: `scripts/tron-ios-test
lanes` no longer names that worktree (the default lane stays listed as
`not-provisioned`), `status --all` shows nothing booted for it, and products left
by the removed worktree are reclaimed by the next sweep's prune (or by `prune`).
Prune does not reclaim a Gateway E2E fixture or DerivedData; only that
worktree's `scripts/ios-gateway-e2e-test clean` does, so run it before removal.

Finish with removed/retained/blocked counts, exact removed targets, integration
proof, remaining reasons, and any owner action needed. Home's weekly `tidy --prune` covers merged and
30-day-stale branches; run this deeper pass for younger branches when asked. Future feature work should establish an owner and isolated worktree at
creation, retain its handoff through review/merge, then explicitly release it for
this same evidence-based cleanup.
