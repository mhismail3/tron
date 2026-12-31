# Mac maintenance scripts

## Purpose

Own the operator-facing Mac replacement and offline reinstall workflows. The
[Mac runbook](../packages/mac-app/docs/development.md) owns the live procedure.

## Owns

`scripts/mac.module.json` lists this module's files. `tron_mac_replace.py` owns
replacement planning and the detached journaled runner. Plan and start run from a
private Git ZIP of fetched main. Git records the commit in the ZIP comment, so a
concurrent fetch cannot change the revision selected by the archived code.
The checkout remains the Git working directory for quick-path checks; `tron_mac_replace_platform.py`
is its installed-host boundary. `tron_mac_reinstall.py` owns manual preparation,
verified backups, resume and recovery evidence; it never installs or launches an app.

## Contract

`scripts/tron mac replace`, `mac reinstall`, `mac helpers` and `mac verify` are the entry points.
Privileged helpers ship in the app as signed `Contents/Library/Privileged/<name>.bundle`
(identifier `com.tron.helper.<name>`, installer `Contents/Resources/install.sh`
`check` without root: exit 0 current, 1 stale, 3 absent). Root copies each bundle to a
private directory, verifies the copy against the app's team, and runs only that copy. The full replacement's `helpers`
step and `mac reinstall --verify` install every stale one in one `sudo -S` run fed the admin password
from the Agents vault on stdin (never argv or a log; `sudo -k` after); the full replacement's preflight
refuses before anything stops when that password is unreadable. An absent helper is installed only by
`mac helpers install <name>`. A refused install never rolls back the app: the journal records the helpers as pending and `mac helpers update` retries.
`mac verify` fails a stale helper; `--require-bundled` (the replacement's own verify) skips it.
Replacement builds fetched main, pins the exact-app Quit request and retains rollback
material. Before draining workers, full replacement runs `verify-mac-install.sh --artifact-only`.
After checking both engine pins against source and loading the host browser extension,
the signed app's native Node loads its Gateway
entry point and uses its own protocol client to create and open the same session on loopback.
The probe has a disposable home, offline Pi, no prompt and a 60-second deadline.
After the swap, the selected revision’s `--require-bundled` verifier requires a fresh authenticated
[`system.info` session proof](../packages/gateway/src/transport/protocol.md#hello-and-identity) from
the running Gateway on the same connection as its identity (15 seconds). A missing or failed proof
fails Verify before the rollback window closes. The operation’s `logs/verify.log` records the isolated
session snapshot pass. Rollback compares the running Gateway’s revision, fingerprint and epoch
with the restored selection’s manifest and requires Home task recovery to be available.
The quick source update does not run the bundled verifier.
On macOS, Stable deployment and launcher selection enter through Reinstall's
`~/.tron-maintenance/lock`. Deployment takes its channel operation lease before
releasing the maintenance lock; offline Replace and Reinstall refuse an active
operation rather than waiting on it. The launcher does not acquire the operation
lease and drops the maintenance lock on exec, so promotion and rollback may wait
for launcher health without blocking selection or pending-attempt repair. Only a
copy subprocess writing under the Stable channel inherits the operation lease.
Reinstall's outstanding receipt reserves the selection against deploy writers
between manual steps. Use matching launcher, updater, and maintenance code;
legacy binaries do not participate in this exclusion.

Manual reinstall requires successful Quit and writer quiescence before
confirmation; Finder replacement and launch remain operator actions.

## Invariants

- The detached runner owns the shared Mac/iOS rebuild lock. Only commands that must
  exclude another rebuild after runner death (build, verification, install and rollback)
  inherit its descriptor through `run_rebuild` or explicit Git checkout handoff. Ordinary `run` and `capture` children,
  including credential clients and their background daemons, never receive it.
- No replacement or activation instruction after a stale source or corrupt backup.
- An interrupted offline window rechecks its persisted inventory in a new process.
- Replace snapshots and Reinstall backups skip both legacy heartbeat directories.
  They preserve the exact private agent and workspace witness files or refuse invalid
  entries before changing copy modes. Reinstall refuses a frozen inventory that omitted
  a now-present witness. This neither creates the files nor authorizes a whole-root restore.
- Before either move, full Replace journals both backup destinations, the verified kept app's
  signing team, CDHash and sealed bundled manifest digest, and the separate Stable channel
  inventory digest or explicit absence. It checks the kept app after retirement. Rollback
  checks both original roles before moving either and again after migration restores, before
  relaunch. Missing bindings, different signed apps and changed channel contents stop recovery;
  an old journal is never backfilled from what happens to be on disk. With a verified retired
  channel, a failed install’s new channel is kept separately. The expected payload identity
  is read while those roles are still verified, before releasing maintenance for relaunch.
- The runner reads the journal under its operation lock. If rollback cleared the swap
  but did not settle, migration restoration and Gateway health are uncertain. Resume
  records `rollback-failed` for manual recovery, without replaying a restore or starting
  another attempt.
- Replace retains a superseded operation's journal until its owned cleanup succeeds, so a later prune can retry refused paths. It leaves the current rollback set and unrelated archives alone.
- Reinstall finish removes only the active pointer after verification, retaining recovery bytes.
- Fixture tests never establish approval for a live install, restart or data migration.

## Verify

`python3 scripts/test-tron-mac-reinstall.py` runs the real parser/workflow in fresh
children over private fixture files and OS locks. Its platform boundary substitutes
identity documents for signed apps and a held OS lock for a host writer. It proves
backup/refusal/resume/evidence behavior and the home registry's backup selection, not
signing, service detection or launch.
Production `main()` admission/error mapping is outside this lock; the fixture enters the parser and workflow, not the live-host entry point.
Results, including failures, go to `test-results/mac-reinstall/report.json`.

`python3 scripts/test-tron-mac-replace.py --checkout-only` exercises real Git/LFS
under the launchd PATH; `--quit-only` compiles a standalone AppKit fixture using the
production nonce-bound handoff and termination owners; `--rpc-only` also runs the
runner loop against a Gateway reporting a drain blocker; `--snapshot-only` has the
staged runner clone a fixture home and checks the home registry's selection and interrupted channel retirement; `--launch-services-only`
swaps a uniquely identified fixture app under `~/Library/Caches` (Launch Services
ignores temporary directories) and checks the kept copy is unlaunchable. The full replacement suite
also builds a private Gateway and swaps a fixture app under its own launchd jobs;
that heavier lane is distinct from the offline preparation lock.

`--helpers-only` checks lease release with surviving background helpers and exclusion with an orphaned verifier, then runs bundled fixture installers behind a recording sudo: one run for every stale
helper, absent ones untouched, a refused password pending, the password never in argv or a log, and the
`mac verify` helper check. `--locked-use-only` builds the real Locked use helper twice from
different checkout paths with an Apple Development identity and runs its `check` against a fixture
install: an unchanged rebuild is current; changed, re-signed, modified or extended code is stale.

`python3 scripts/test-verify-mac-install.py` uses fixture artifacts and real TLS
listeners. No test here qualifies a real reinstall; that proof belongs to the
maintainer's requested rebuild window.

## Signals

`STOP: <category>` refuses an unsafe manual transition and preserves its operation.
Replacement step journals retain exact failures and rollback state.

## Not here

Mac UI, launcher/payload packaging, native helper implementations, Gateway lifecycle
and releases remain with their package owners. No maintenance test touches real Stable.
