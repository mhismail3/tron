# Tron Mac development

The Mac runbook: build, test, reinstall and release. Architecture: [Mac README](../README.md);
payload rules: [gateway-payload](../scripts/README.md). Every Stable transition (app
replacement, Gateway update, promotion, rollback, restart) is the user's or maintainer's;
agents prepare and validate artifacts and report the exact action.

## Stage the gateway

Install the pinned generator once (`scripts/install-ci-tools.sh xcodegen`). The Xcode target
runs `ensure-gateway-bundle.sh` before compiling when the payload is missing, so the built app
needs no global Pi, Node or XcodeGen.

```bash
packages/mac-app/scripts/ensure-gateway-bundle.sh
packages/mac-app/scripts/bundle-gateway.sh --allow-unconfigured-push [--skip-install [--skip-download]]
packages/mac-app/scripts/bundle-gateway.sh --verify-only   # read-only
packages/mac-app/scripts/bundle-gateway.sh --clean
node scripts/gateway-install-inputs.mjs check packages/gateway full
```

`config/Distribution.xcconfig` holds the public product links both apps read from their
Info.plists (download page, feedback URL, TestFlight link; an empty TestFlight link shows the
wizard's unavailable fallback); `scripts/distribution/validate-distribution-config.sh` refuses an empty
download/feedback link or any non-HTTPS link in Release, and it is the one file
`scripts/personal-info-guard.sh` skips.
`config/PushService.xcconfig` is the maintainer-owned public push origin shared with iOS;
`--allow-unconfigured-push` stages a dev payload without push. A Stable source update keeps
its validated base's configuration; when a newer contract invalidates the selection, repair
may use only the configured artifact, the launcher's bundled root or the checkout's prepared
bundle, in that order. Notification state lives outside payload versions.

The build also compiles the universal Node-API capture client into
`Contents/Library/Native/tron-native-capture.node` (`native-gateway-client/build.py` checks
the Node header pins that `scripts/tron-node pin` writes; see
[capture client](computer-control.md#direct-gateway-capture-client)), embeds the native host
(`PRODUCT_NAME=TronNativeHost`; the copy/sign phase is the only embedder).

## Generate and build

```bash
scripts/tron mac generate
cd packages/mac-app
../../scripts/tron-xcodebuild build -project TronMac.xcodeproj -scheme TronMac \
  -configuration Debug -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath build/DerivedData
```

`scripts/tron-xcodebuild` runs at most four CPU-sized jobs at nice +10, with no host-wide
queue ([iOS resource ownership](../../ios-app/docs/development.md#parallel-worker-resource-ownership)).
The build fails closed when staging cannot complete. The post-build phase signs nested Login
Items and the Node runtimes with `TronNode.entitlements` (V8 needs `allow-jit`; native
modules stay minimally entitled) before resealing the app. The pinned `agent-browser` engines keep
their own Developer ID signature. Before a full swap, `scripts/verify-mac-install.sh --artifact-only`
checks both executable engines against the source pins, loads the host browser extension and
creates and opens a disposable session. It never executes the foreign binary. `TRON_CI_XCODE_VERSION` is the CI
reference, not an upper bound: a later Xcode is usable when generation, Release build,
payload validation and installed verification all pass.

## Efficient focused tests

CI compiles the app and tests unsigned (`CODE_SIGNING_ALLOWED=NO`) and runs nothing; hosted
`TronMacIntegrationTests` need the team's signing certificate, so run them locally.
`scripts/tron test mac SingleInstanceLockTests` builds and runs the named classes under scratch
`HOME`/`TMPDIR`; on demand only, never part of the gate. By hand, build once, then select suites:

```bash
../../scripts/tron-xcodebuild build-for-testing -project TronMac.xcodeproj -scheme TronMac \
  -configuration Debug -destination 'platform=macOS,arch=arm64' -derivedDataPath build/DerivedData
xcodebuild test-without-building -project TronMac.xcodeproj -scheme TronMac \
  -configuration Debug -destination 'platform=macOS,arch=arm64' -derivedDataPath build/DerivedData \
  -only-testing:TronMacIntegrationTests/SingleInstanceLockTests \
  -resultBundlePath build/Focused.xcresult
```

Run test execution with scratch `HOME`/`TMPDIR`, but never carry them into the signed build or
substitute ad-hoc signing. The suite holds only real-boundary tests: spawned processes and
pipes (`SubprocessTests`, `CodeSignatureProbeTests`, `CuaProcessOwnerTests`,
`MenuBarTerminationTests`, `SingleInstanceLockTests`), the menu-bar log tail
(`MenuBarLogReaderTests`, from the Gateway's `logs/gateway.jsonl` segments), the built launcher and payload trees
(`GatewayLauncherArgvTests`), the native host in a demand-launched Mach service
(`NativeHostRetirementTests`), real files (`WizardProgressFilesystemTests`,
`TronLogFilesystemTests`, `GatewayNetworkCacheFilesystemTests` for numeric version-1
admission, Boolean refusal and owner-only writer round trips), the cross-language payload format
file `packages/mac-app/scripts/gateway-payload-contract.json` that the C launcher, bundler and deploy tests also
read (`GatewayPayloadContractTests`), and `MacQuitGatewayTests`, which runs the Quit coordinator against
the signed bundled Gateway in a disposable launchd job with the shipped `KeepAlive` and
`ExitTimeOut` (clean exit, a held model request past 20 s, caller cancellation, stall recovery
without relaunch, missing or stale receipts, retry, restart-75). Then run
`packages/mac-app/scripts/verify-signed-pi-payload.sh` on the built app.

The lock probe deliberately splits each newline-framed marker across writes; its reader
waits for the complete line within the existing deadline, never treating pipe chunks as records.

Script checks (pinned Node, `scripts/tron-node exec`): `node --test --test-concurrency=2
scripts/gateway-payload-deploy.test.mjs`, `node --test scripts/gateway-install-inputs.test.mjs`
(real `npm ci` repair, #1010), the payload scripts in [gateway-payload](../scripts/README.md#verify),
`python3 scripts/test-verify-mac-install.py` (fixture app and real TLS listeners, report in
`test-results/mac-verify/report.json`) and `python3 scripts/test-tron-mac-replace.py`.
Pi SDK rollback: `cd packages/gateway && npm run test:pi-sdk-rollback`.

## Permission identity and stale listings

Keep `Tron.app` (`com.tron.mac`) at `/Applications/Tron.app` with its one native host. FDA
belongs to the wrapper; Screen Recording may show as Tron and Accessibility as Tron Native Host;
computer use needs both and never Input Monitoring. A first capture may raise a separate
direct-capture dialog that the grant booleans do not reveal: the user handles it, and
automation inspects the whole desktop first. If Settings shows Tron enabled but its row stays
ungranted, use **Permissions… → Restart Helper**; never restart the Gateway, reset grants or
kill a draining helper. Retired identities may be removed with System Settings' minus control:
`com.tron.agent`, `com.tron.mac.dev`, `com.tron.qualification.computer-use`,
`com.tron.qualification.native-observer`, `com.tron.qualification.native-capture`. Never reset
TCC globally or edit its databases.

## Scripted checkpoint

`scripts/tron checkpoint` fetches current main, reuses the signed Mac full-build path
(including its bundled Gateway), and prints PASS/FAIL for each of five stage-current
smoke groups. Existing real-Gateway simulator journeys own pairing, fixture state,
leases and host memory admission; supplementary real Registry/socket/process tests
cover Home memory/Profile, settings approvals, display persistence, SSH and protocol.
Each group names its executed probes in `test-results/checkpoint/<sha>/report.json`;
logs and xcresults survive failures, and later groups still run after a failed probe.
This is a smoke selection, not exhaustive product or deployed-device qualification.
It does not measure the five program metrics or claim real APNs/device validation.
The SSH oracle starts a temporary high-port tailnet listener with fixture keys/state;
it never changes Remote Login, user SSH keys or the live Gateway.

Agents use `scripts/tron checkpoint --test-mode`: committed HEAD instead of fetched
main, a disposable signed-build checkout and isolated Gateway/state, no reinstall
preparation, install, live restart or live-state mutation. Default mode is also validation
only. The maintainer may run `scripts/tron checkpoint --prepare-reinstall` to invoke existing
`mac reinstall --app` preparation only after every smoke group passes; this writes the
existing live maintenance receipt/active pointer and can block other replacements until
finished or abandoned. It is mutually exclusive with test mode. That existing
command does **not** install or restart anything: Finder replacement, launch and live
verification remain the maintainer's manual actions below; rebuild the iPhone if its
slice changed. A green simulator checkpoint alone is not a deployed-cohort claim.

## Reinstall a local Release build

A manual developer installation, not a deployment. It is also the bootstrap for a lockstep
protocol bump or a launcher/plist change (the new launcher refuses an older selection and runs
its bundled Gateway; a registered plist changes only by reinstall and Pause/Resume). Never
remove `~/.tron` or `~/.tron/agent`: they hold Gateway state, credentials, sessions and the
internal workspace ([contract](../../gateway/docs/internal-workspace.md)).

Build with a worktree-local derived-data path:

```bash
scripts/tron mac generate
cd packages/mac-app
../../scripts/tron-xcodebuild -project TronMac.xcodeproj -scheme TronMac \
  -configuration Release -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath build/DerivedData-Release build
```

Then the maintainer chooses **Quit Tron** in the old app (it drains, stops and verifies the
exact Gateway and retires the native helper; if anything is unproven it stays open), replaces
`/Applications/Tron.app` in Finder only after Quit succeeds, launches the new copy and waits for
Running. Do not install a new iOS app before `scripts/tron mac verify` passes: it requires
Stable's launchd PID to be the sole 9847 listener running the validated payload with matching
authenticated `system.info`, the current runtime contract (including the pinned XcodeGen tree,
signed or the pinned upstream digest), an incompatible older selection only if the launcher
rejected it, and no Debug LaunchAgent or Login Item in the bundle; the Debug Gateway is developer-owned and never checked. It probes the owner's listeners in order (LAN TLS may refuse) and
executes only the host-native runtime. Then check a historical chat, a fresh worker, browser,
Ask User, pairing, settings, trust, models and packages; a pass proves supervision, not data
continuity.

### Resumable local reinstall preparation

```bash
scripts/tron mac reinstall --app packages/mac-app/build/DerivedData-Release/Build/Products/Release/Tron.app
scripts/tron mac reinstall --select-bundled-offline  # optional: retire external Stable payloads
scripts/tron mac reinstall --confirm-offline         # after Quit succeeded and writers stopped
scripts/tron mac reinstall --verify                  # after Finder replacement, launch, Resume
scripts/tron mac reinstall --finish
```

Maintainer-only on live state (agents test on fixtures). It never replaces apps, changes
LaunchAgents, starts or stops Gateways or approves permissions. The first call validates both
apps and teams and records the candidate's code and resource seals
(`scripts/verify-mac-install.sh --artifact-only` plus the signed Pi smoke test). Offline means
`com.tron.server` and `com.tron.mac.native-host` registered with `state = not running` and no
PID, and no loaded Debug job (`service-loaded`). Private
`~/.tron-maintenance/<operation-id>/` receipts hold revision, phase, identities, backups (the
agent home and every other `~/.tron` entry as the [home registry](../../../docs/tron-home.md#backups)
selects them, the old app, machine-group file, browser config; never Keychain or browser
profiles) and SHA-256 manifests with modes, ACLs, xattrs and link text; only
`com.apple.provenance`/`quarantine` copy values may differ. `--select-bundled-offline` renames
the whole `state/payloads/stable` into `retired-stable-payloads` and must finish before
`--confirm-offline`; `--verify` then requires the bundled runtime (`scripts/tron mac verify
--require-bundled`). One lock serializes the commands; reruns resume; `--restart` begins a
fresh inventory (refused mid-step or after verify); `--abandon` archives a superseded operation;
`--status` shows the checkpoint. Nothing is retried, reset or rolled back automatically;
`--finish` removes only the active pointer. Rollback restores the protected backup only when no
accepted new work would be lost.

`~/.tron-maintenance` is the single local recovery root. Reinstall retention is manual (Replace prunes
its own store, see Retention below): keep one coherent set until its successor passed
restore and continuity checks. These are local checkpoints, not off-device backups. A rehearsal
copy is scratch of the operation it rehearses: delete it when that operation finishes. A
forward-only migration keeps its original archive and the prior app and payloads it needs in its
own operation directory until the maintainer retires it.

## One-tap Mac app replacement

`scripts/tron mac replace` (iPhone Settings → Connections → Quick Rebuild → **Replace Mac
App**, or the Mac, #984) replaces the app and its bundled Gateway in one tracked operation.

```bash
scripts/tron mac replace --plan              # quick, full or none, and why
scripts/tron mac replace --start             # start, retry or resume
scripts/tron mac replace --status --follow
```

- **Path and revision.** Fetched `origin/main`. Quick (the Gateway's source update) when the
  payload lock, dependency manifest and protocol match and `packages/mac-app` is unchanged;
  otherwise a full signed Release build and swap.
- **Runner.** Its own launchd job (`com.tron.mac.replace.<id>`) on a private copy of its scripts
  read from the revision it builds, never from the invoking checkout:
  preflight → build → verify signature → stop workers → stop Gateway → swap → start → verify →
  finish. RPC goes to the listener the `com.tron.server` PID holds on 9847 with the
  `local-auth.json` bearer; failures name `client-output`, the Gateway code,
  `connection-lost`, `timeout` or each unreachable endpoint. Once its journal settles and the
  result notification is requested, the runner boots out its own job through a detached
  `launchctl`; every `start` also boots out exited runner jobs whose `runner.plist` lives in this
  store (never a running one or another store's), so settled operations leave no launchd label.
- **Preflight** checks source, HEAD, disk, signing, registrations, protocol with the requesting
  iPhone and that no `mac reinstall` is active. Both the Replace checkpoint and an iPhone outside
  the new protocol accept the latest published OTA build when its protocol matches the target
  Gateway and no iOS build input (`packages/ios-app`, excluding `docs/`,
  `config/PushService.xcconfig` or `config/ci-toolchain.env`) changed since its commit, otherwise requiring a new build
  (`TRON_IOS_GATEWAY_PROTOCOL_TARGET=source scripts/tron-ios-device share`); preflight and finish
  name that build, which the iPhone installs from :8443 to reconnect. It refuses wrappers
  without `TronReplacementQuitVersion`, which need one manual reinstall first. Quick also
  verifies the checkout's installed dependency tree against its lock before stopping workers,
  because the source updater loads its dependencies from that tree. A full Replace builds in its
  own worktree and never installs into the checkout, so an unchanged payload lock does not prove
  the checkout's tree is current: a missing, partial or stale tree is repaired here with `npm ci`
  using the installed app's runtime. A failed repair, or a verifier refusal that is not drift
  (for example a symlinked installed package), stops preflight.
- **Workers** stop through Home's task stop path on a manual Settings or CLI Replace and
  can be resumed in place. A Home checkpoint omits that step, even if a worker resumes after
  approval. The journal keeps that choice across attempts. The two paths cannot join or retry
  each other's operation. After an interrupted Quit, the offline CLI can recover the same
  operation without changing its worker policy. **Stop** is the app's coordinated Quit through
  the replacement handoff.
- **Drain check.** Before Quit (full) or the source update (quick), the runner reads
  `gateway.drain.status` and waits up to 5 minutes for accepted work to settle. Any blocker left
  fails the step naming its category, session and age; Tron is not quit and nothing is swapped.
  Workers already stopped by a manual Replace stay resumable. A busy Home checkpoint leaves
  admission open and reports the refusal to Home; another attempt needs fresh approval.
- **Swap** clones what the [home registry](../../../docs/tron-home.md#backups) backs up, and every
  `~/.tron` path it does not know (`state-snapshot`), moves the Stable payload channel and old app into
  the operation directory and installs the verified build. A failure after the swap restores and
  verifies the previous app and payloads; the snapshot is never restored over newer data.
  Kept apps (`previous-app-<n>/Tron.app.kept`, `failed-app-<n>/Tron.app.kept`) are not `.app`
  bundles: Launch Services does not resolve them even when registered, so Finder,
  Spotlight and `open -b com.tron.mac` reach only `/Applications/Tron.app`. Rollback renames
  the kept copy back and verifies the restored Gateway's revision.
- **Verify** requires the running revision and protocol, the app's cdhash and `scripts/tron mac
  verify --require-bundled`. Builds live in `~/.tron-maintenance/replace/builds/<revision>`;
  git and builds run with Homebrew's bin on `PATH` for git-lfs.
- **Helpers.** After verify, every privileged helper the new app bundles
  (`Contents/Library/Privileged/<name>.bundle`, today [Locked use](locked-use.md)) whose installed copy
  is stale is upgraded in **one** `sudo -S` run, fed the admin password from the Agents vault
  (`op read` with the Keychain service-account token) on stdin, never argv or a log, then `sudo -k`;
  no dialog. The preflight refuses before anything stops when that password is unreadable.
  Absent helpers are never installed implicitly: `scripts/tron mac helpers install <name>` is the
  opt-in. A refused install never rolls back the app; the finish step names the pending helpers
  and `scripts/tron mac helpers update` retries. `mac verify` fails a stale helper; the
  replacement's own `verify --require-bundled` leaves helpers to this step, so a pending helper never
  rolls back the app.
- **Retention.** After a full replacement is journaled `succeeded`, it keeps only its own operation
  (journal and every attempt's app and payload copies) and the build it installed (`scripts/tron
  checkpoint` and `mac reinstall --app` read it). It deletes every other build, its own `state-snapshot-<n>` unless a migration ran (rollback never reads
  it, and a migration keeps it as the pre-migration copy), and every older operation's journal
  and rollback set (`previous-app-<n>`, `retired-stable-payloads-<n>`, `state-snapshot-<n>`, an interrupted `partial-state-snapshot-<n>`,
  `failed-*`): those are superseded, because rollback restores only this operation's set and a
  snapshot is never restored over newer data. Other entries in an operation directory (a
  migration's archive) stay until the maintainer retires them. After any succeeded replacement it
  also deletes the `files/` of each `~/.tron/state/migrations/<id>/` backup whose migration the
  installed `startup-migrations.json` no longer lists, keeping its `manifest.json` so the migration
  never reruns: a migration's backup retires with its code. Each deletion and each path it cannot
  delete is named in `journal.log`; it never rolls back a verified install.
- E2E: `python3 scripts/test-tron-mac-replace.py` (fixture app and job, never Stable;
  `--rpc-only` (includes the drain-blocker runner), `--launch-services-only`, `--quit-only`,
  `--checkout-only`, `--retention-only`, `--snapshot-only`, `--helpers-only`, `--locked-use-only` for single boundaries; artifacts under
  `test-results/mac-replace-*.json`).

## Debug Gateway

```bash
scripts/tron dev start       # build, stage, offline provider activation, start on 9848
scripts/tron dev restart     # stage and drain-restart
scripts/tron dev status
scripts/tron dev stop
scripts/tron dev handoff     # maintainer only: tested Debug artifact → inactive Stable candidate
```

Debug builds the selected worktree directly, runs the installed signed launcher with the `dev`
selection and keeps `~/.tron-dev`. It is
loopback unless `--tailscale`; later commands inherit the recorded host and reject a conflict.
A short atomic command lock fails concurrent commands closed; an orphan child with the exact
recorded identity is stopped, a foreign listener never. Staging takes every Mach-O file under
`app/node_modules` from the installed app's validated bundle, matched by package version and
integrity, and its signed runtime when the Node version matches; otherwise handoff refuses with
"rebuild and install a signed app". Handoff compares Node and `runtime/` byte for byte with
Stable and never changes Stable's selection or restarts it.

## Release

The public flavor: a notarized DMG on this repository's GitHub Releases and the iPhone build in the
external TestFlight group. It is separate from the maintainer's own install, share builds and
Replace, which this section never changes. Only the maintainer publishes the DMG and adds builds to the external group; never automate it.

1. **Build** from a clean worktree at the release commit, on the Mac holding the Developer ID
   identity, with the build setting `TRON_DISTRIBUTION=public`. It writes `TRONDistribution`
   into Info.plist and `TRON_DISTRIBUTION=public` into the bundled `com.tron.server` environment,
   so the Gateway drops source update/rollback, Mac Replace and iPhone install; `package-dmg.sh
   --layout release` refuses an app built without it. Unset (every other build) changes nothing.

   ```bash
   scripts/tron mac generate
   (cd packages/mac-app && ../../scripts/tron-xcodebuild build -project TronMac.xcodeproj \
     -scheme TronMac -configuration Release -destination 'platform=macOS,arch=arm64' \
     -derivedDataPath build/DerivedData-Release \
     CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="Developer ID Application" TRON_DISTRIBUTION=public)
   ```

2. **Package and notarize** (needs `create-dmg`; about 10 minutes):

   ```bash
   packages/mac-app/scripts/package-dmg.sh \
     --app packages/mac-app/build/DerivedData-Release/Build/Products/Release/Tron.app \
     --output packages/mac-app/build/Tron-<release>.dmg --volume-name Tron --layout release --notary-profile tron-notary
   spctl -a -vv -t open --context context:primary-signature packages/mac-app/build/Tron-<release>.dmg  # source=Notarized Developer ID
   ```

   It runs the same pre-swap artifact checks on the input app, staging copy and read-only mounted
   image, plus DMG checks for distribution, universal helpers, exact Node slices and entitlements.
   It notarizes and staples the app, images and signs the DMG, then notarizes and staples it
   before mounting; a rejection prints the notary log. Release
   signatures carry a secure timestamp and no `get-task-allow`. Without `--notary-profile` the DMG
   is unsigned (local use only).

3. **Publish** (maintainer): a GitHub Release, marked latest, tagged `mac-v<release>` with the
   asset `Tron-<release>.dmg` and these notes. `<release>` is `MARKETING_VERSION`, or
   `<MARKETING_VERSION>-<TRON_APPLE_BUILD>` when that marketing version already has a published release:

   ```markdown
   Tron <version> for Mac. Apple Silicon only (M1 or later).
   Protocol <protocolVersion>: use the TestFlight build released with it.
   Install: open the DMG and drag Tron to Applications.
   Update: quit Tron, replace Tron.app in Applications with the new one and open it; it restarts its agent.
   Changes: <summary>
   ```

4. **Pair with iOS.** The protocol match is exact, so the external TestFlight group gets only the
   iOS build whose `config/GatewayProtocol.json` `protocolVersion` equals the DMG's
   `Tron.app/Contents/Resources/Gateway/manifest.json` `protocolVersion`; a newer one cuts off
   every tester on auto-update. The internal group keeps every build.
5. **Cadence.** TestFlight builds expire after 90 days: cut a paired DMG and iOS release at least
   that often.
