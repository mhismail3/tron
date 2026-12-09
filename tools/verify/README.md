# Verify

## Gate

`scripts/tron gate` is the one admission to main. From a committed worktree it fetches
`origin/main`, merges the change `--no-ff` in a temporary worktree, runs every check below in
parallel, and pushes that exact merge to main only when all pass. The whole run, from invocation
to the push or refusal, has a 58 s deadline, the only time bound. Its fetch and push share one OpenSSH connection unless `core.sshCommand` is configured. Vitest runs with `--allowOnly=false`; the checks use the worktree's installed Gateway dependencies when they match the merged lockfile's version, integrity and resolved source, and otherwise `npm ci --include=dev` (pinned Node, `--prefer-offline`) from the merged lockfile into the temporary worktree first, inside the deadline. A failure, a dirty tree or an expired deadline refuses and leaves main unchanged. There are no
retries, skips, quarantine, selection by risk tier or later full suite: what the gate does not run
is not a gate. One gate runs per clone at a time: it holds `tron-gate.lock` in the common Git directory, which every
linked worktree shares, and a second gate refuses at once, naming the holder's PID and worktree. `--check` runs the same gate and pushes nothing. Each run writes
`test-results/gate/<time>-<id>/` (one log per check and `result.json` with outcome, SHAs and per-step
seconds).

Checks: the privacy guard, the shrink-only determinism baseline (no new `.skip`/`.only`/sleeps/snapshot oracles), the context lint (`context_lint.py`: rule text names no missing hyphenated skill, bare or backticked, and no sentence or `;`-clause of eight or more words repeats across project AGENTS.md, Home rules (all of `tron-home-extension.ts`, `home-task-actions.ts`, `home-task-dispatcher.ts`, `home-request-policy.ts` and `task-worker-extension.ts`), core and other tool text (sources that register tools or prompt guidelines, or define a tool with `executionMode` sequential or parallel); global skill names, kept by hand from `~/.tron/agent/skills`, in `context-lint-globals.txt`; known pairs in `context-lint-baseline.json`, which may not grow past the merge base; each layer file's string-literal bytes, import lines excluded, equal to its entry in `context-budgets.json`, where `--write-budgets` only adds new files, lowers shrunk ones and drops gone ones and raising an entry is the maintainer's instruction-change decision; a changed file prints its bytes and tokens per request; outside the gate, `context_lint.py --profile <Profile.json>` lists active Profile notes whose text names Home, Tron, workers, subagents or agents, candidates the weekly scout judges and proposes moving to their owning layer), `scripts/tron ownership`, the protocol contract, generated wire freshness (`proof wire --protocol --check`), proof freshness (`proof packet --fresh`), generated documentation blocks (`docs check`), the iOS source, build-matrix and archive-privacy policies (`packages/ios-app/scripts/test-*.sh`), documentation and agent
policy (skill catalog, platform guards, exact dependency pins), no added code comments, the gate's own tests and the gateway lane's isolation tests, the Cua driver asset and iOS artifact
validator refusal controls (`scripts/test-cua-assets.sh`, `scripts/test-ios-artifact-validator.sh`),
Gateway production and test-support typecheck, oxlint and its rule fixtures, the Gateway `node --test` script checks
(TypeScript build, Tron-home environment preflight, device binding), and the fixed Gateway suite named in
`gate.py` (`GATEWAY_TESTS`, where `.lock.integration.test.ts` selects every lock file, and `PROCESS_TESTS` in one nested
Vitest run, one worker per file; read from the merged tree, not the invoking checkout), under a temporary HOME with a
separate TMPDIR: caught regressions (extension artifact discovery,
Home task tool), authorization and privacy, migrations, crash recovery, concurrency/receipts, and real
Gateway-process boundaries. A test joins the gate only if it caught a real regression or guards
one of those classes, and only if the gate still fits its deadline.

`scripts/install-hooks.sh` installs a pre-push hook that runs the gate for any push to main not
already admitted by `scripts/tron gate`. **Enforcement is convention only:** `git push --no-verify`
or a push from another clone bypasses it, and GitHub enforces nothing beyond no force-push or
deletion on main.

## Lanes

`scripts/tron test <lane>` runs one lane here; `scripts/tron test --host <name> <lane>` runs the same
command on the host `git config tron.verify.<name>` names (an ssh destination; `mini` is the Mac mini),
at this exact commit. The lanes are `gateway` (Vitest files), `tooling` (every tracked `test-*.py`, or
the named files), `ios` (`scripts/tron-ios-test`: `build`, then `run` for the minimal set of in-process
view tests and hosted reconnect journeys, or `checkpoint` for both) and `mac`. The remote side
(`tools/verify/host.py`) refuses a dirty tree, pushes HEAD to the host's bare `~/tron-ci/tron.git`,
runs one job per host at a time (one heavy job per host; a second waits and names the holder) in
`~/tron-ci/jobs/<lane>`, `npm ci`s only when the Gateway lockfile or pinned Node changed, and streams
the lane's own output and exit. Exit 69 means no result (unreachable, unset or unprepared host, under 20 GiB
free disk, or stopped before the lane started), never a test verdict; closing the session stops the job, waiting or
running. Real-Gateway iOS journeys stay `scripts/ios-gateway-e2e-test`; `ios run --only-testing
TronMobileUITests/RealGatewayPairAndChatUITests/<method>` hands them to its `run-ui`, which builds
and runs each against its own fixture with an isolated temporary Tron home, here or on a host.

A host needs Xcode with the pinned iOS runtime, `scripts/tron-node install` and
`scripts/install-ci-tools.sh xcodegen` with `TRON_CI_TOOLS_DIR=~/tron-ci/.ci-tools`, and
`git init --bare ~/tron-ci/tron.git`. Signed device and share builds on the mini use automatic
signing with the App Store Connect API key in `~/.appstoreconnect/private_keys` and an Apple
Development identity in `~/Library/Keychains/tron-signing.keychain-db`, whose random password is
`~/.tron-signing/keychain.pass` (600, a random URL-safe token); `scripts/tron test --host` unlocks it
over `security -i` stdin before the lane; another ssh session unlocks it the same way before signing.

## On-demand proof

Everything else is proof an agent runs when it chooses, never admission:
`scripts/tron test gateway <files>` (isolated HOME/TMPDIR under `/tmp`, scratch processes reaped,
Chrome for Testing provisioned once per clone when a run names no test file or a browser journey), `scripts/tron test mac`,
`scripts/tron test ios` and `scripts/ios-gateway-e2e-test` (simulator journeys), and
`scripts/tron determinism` / `scripts/tron context audit`. See the [oracle policy](test-oracles.md).
