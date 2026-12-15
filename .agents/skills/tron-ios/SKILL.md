---
name: tron-ios
description: "Build, test, install, inspect or release-validate Tron iOS: simulators, devices, signing, push, schemes, configurations and archives."
---

Run from the repository root. `packages/ios-app/project.yml` is canonical;
the Xcode project is disposable generated output. There is no separately
distributed Beta product.

## Routing table

| Work | Scheme | Configuration | Route / identity |
|---|---|---|---|
| Simulator app iteration | Tron Development | Development | beta route, `com.tron.mobile.beta` |
| Real-Gateway E2E | Tron Development | Test | `scripts/ios-gateway-e2e-test`, `TronMobileE2ETests`, real Gateway fixture |
| Physical development device | Tron Device | LocalDevice | optimized development, production-sandbox, `com.tron.mobile` |
| Performance measurement | Tron Device Performance | DevicePerformance | `TronMobileProfiling`, production-sandbox, never a validation gate |
| Scenario profiling (agents) | `scripts/tron-profile ios` (Tron Device Performance) | DevicePerformance | optimized hosted test on the owned test simulator, shared lease |
| TestFlight upload | Tron Release | Release | production; [TestFlight upload](#testflight-upload) only |
| UI validation (the only `tron-ios-test` product) | Tron UI Validation | Test (run and test actions) | `HOSTED_TEST` app, `TronMobileUITests` |

`LocalDevice` is the optimized normal-use configuration: Swift `-O` whole-module
compilation, normal Clang optimization, testability disabled, and
`dwarf-with-dsym` symbols, while development signing remains available for an
explicit Instruments attachment. `Tron Device`'s Run action sets
`debugEnabled: false`; its explicit Profile action is the only profiling action
for the physical normal-use app. Do not create a shadow bundle or add a second
profiling scheme.

The canonical physical install pair is `Tron Device` + `LocalDevice`.
The supervised Rebuild and Install sheet may explicitly select Fast debug (on by
default for UI iteration); it uses the same pair and identity with
`--fast-debug`, unoptimized compilation, and a separate DerivedData cache. Both
install modes compile per file; only the scheme's Profile action builds the
whole-module `LocalDevice` binary. It is never a Release mode. Build role, push route, and exact Gateway protocol range are emitted into
`Info.plist`; signed artifacts are authoritative. Test's beta relay route is
internal compatibility only and is not a real APNs lane. A Stable device install
must follow a verified matching Mac app/Gateway install; the device helper fails
before `devicectl` when their signed protocol metadata differs.

## Commands

Simulator tests are on-demand proof, never part of the gate. Commit the source first, then use
`scripts/tron test ios` (this host's `scripts/tron-ios-test`), or `scripts/tron test --host mini ios ...`
for the same command on the Mac mini at this commit; heavy simulator work goes to the mini. Run one heavy
job per host under the global Shared machines rules. Native helpers below
remain host-local execution owners for in-lease work, admitted on host memory, not a job count.

```bash
scripts/tron-ios-simulator install
scripts/tron-ios-simulator start
scripts/tron-ios-simulator status
scripts/tron-ios-simulator stop
scripts/tron-ios-simulator hot            # UI iteration: save, hot-wait, screenshot (development.md)
scripts/tron test ios build
scripts/tron test ios run --only-testing TronMobileUITests/<Class>/<method>
scripts/tron test ios run                 # the minimal set, with current built products
scripts/tron test ios checkpoint         # build, then the minimal set
scripts/tron test --host mini ios checkpoint
scripts/tron test ios status --all
scripts/tron test ios lanes
```

A failed `build` prints `error: path:line: message` for each build error and a
failed `run` prints `failure: test: message` for each test failure (first 20),
read from the run's result bundle (`Build.xcresult`, `TestResults.xcresult`) by
`scripts/xcresult-failures.py`. A run whose `test.log` shows a runner restart or a test that started
without finishing fails with status 65 and prints `crashed: test` for each, whatever the summary
says. Read that block first; the console prints the run directory. A fresh
source needs `checkpoint` or `build` before `run`; missing or stale products are still refused.
Native `lane-remove`, `reap`, `prune` and `clean` remain owning maintenance commands, not routine
remote test steps; remove only resources you own and have authorization to delete.

For a physical development device targeting Stable, first complete the Mac
Release reinstall runbook and `scripts/tron mac verify`, then use the device
helper without overriding its safe defaults:

```bash
scripts/tron-ios-device install
scripts/tron-ios-device launch
scripts/tron-ios-device status
scripts/tron-ios-device stop
```

When the user asks for a build on their phone and it is not reachable by
`devicectl` (away from the Mac), run
`scripts/tron-ios-device share --title "<what this build is>" --notes "<what
changed, what to test>"` and post its `Install page:` link in the chat (a
`notify` with the link is fine). Plain `share` builds fetched `origin/main`, never
the caller's checkout; to share a preview, push it and add `--ref <branch|tag|sha>`.
`install` always builds fetched `origin/main`. It publishes the same validated `Tron Device` +
`LocalDevice` artifact to the tailnet-only share host on this Mac; see
[Over-the-air development install](../../../packages/ios-app/docs/development.md#over-the-air-development-install).
Share when the user asks or for an iOS screen change's phone check (`phone-test-and-merge`
decision, [project AGENTS.md](../../../AGENTS.md#validation-and-landing)). If the share host is not
reachable, post an `access` decision before running `scripts/tron-ios-device share-host enable`; never change other
Tailscale serve ports or enable Funnel. Never upload builds to a third-party
host.

For webpage-only styling or fixture previews, follow the
[canonical static-webpage guide](../../../tools/web/README.md); the OTA renderer
stays the page owner. Do not build or publish iOS just to preview CSS.

For an explicitly source-built Debug Gateway on 9848, use
`TRON_IOS_GATEWAY_PROTOCOL_TARGET=source scripts/tron-ios-device install`; this
still verifies the source and iOS artifact contract but does not claim Stable is
ready. Never use that target to bypass a mismatched Stable installation. Its one
Stable use is a protocol bump: `TRON_IOS_GATEWAY_PROTOCOL_TARGET=source
scripts/tron-ios-device share` publishes (never installs) the new-protocol build of
main that the iPhone's Replace Mac App preflight requires, installed after the swap.

The iOS build-output root, its worktree-local test products and its shared-test
lease ownership are documented
in [iOS development](../../../packages/ios-app/docs/development.md#test-runner-safety-contract);
the lanes, release and sweep this skill depends on are in
[Simulator lifecycle](#simulator-lifecycle) below.

Generate Xcode with `scripts/tron ios generate`; it resolves the pinned
repository-managed XcodeGen. If the tool is absent, install it with
`scripts/install-ci-tools.sh xcodegen`.
Use `scripts/validate-ios-artifact.py` on signed products and
`packages/ios-app/scripts/verify-archive-privacy.sh` for the exported App Store `.ipa`.
Never install Release or DevicePerformance through the ordinary helper. Do not
erase app/Keychain data on a device or the Development simulator (lane erases
belong to the tooling); the one exception is publishing a user-requested development `share` to this Mac's tailnet-only
share host above.

To measure an iOS change, agents run `scripts/tron-profile ios --self-test`,
then the relevant `--scenario`, before and after, and judge with
`scripts/tron-profile compare`; usage, scenarios, metrics and caveats are in
[iOS development](../../../packages/ios-app/docs/development.md#ios-scenario-profiler).

For a real slowdown on a device, the user selects **Product → Profile** on `Tron Device` to
open Instruments, or attaches Instruments to an already normally launched
optimized app. Start with Time Profiler, Points of Interest, SwiftUI, and
Concurrency/System Trace as indicated by the hypothesis; correlate existing
bounded Logs Share diagnostics and signposts, then repeat the same interaction
under matched conditions. Keep the matching dSYM and verify its UUID against the
profiled app binary. This is user-owned profiling: agents may generate and
validate source/build artifacts but must not install the app or mutate Gateway
state. Performance Trace/processor tracing is optional hardware-assisted
follow-up, not default telemetry; device/OS support and trace size are limits.

## TestFlight upload

Agents upload with the global `ios-distribute` skill's `testflight.py` (its TESTFLIGHT.md), which
signs the app and its extensions manually with the team Distribution identity. If TestFlight already
has `TRON_APPLE_BUILD`, land `scripts/tron version bump beta` through the gate first. The archive is
heavy work: read `host-resources` and check in `heavy: start`/`done`. Run its stages from a clean
worktree of your own at the gated release commit after `scripts/tron ios generate`, with
`--container packages/ios-app/TronMobile.xcodeproj --scheme "Tron Release" --bundle-id com.tron.mobile
--build-setting TRON_DISTRIBUTION=public --ipa-check packages/ios-app/scripts/verify-archive-privacy.sh`.
Beta App Review, the external group and App Store review or release need the maintainer's approval.

## Simulator lifecycle

Lanes, release and the sweep are owned by
`scripts/ios-test-simulator.py` and shared by `scripts/tron-ios-test`,
`scripts/tron-profile ios` and `scripts/ios-gateway-e2e-test`; do not release or
reclaim simulators yourself.

- A lane is one state directory and one device name: `--lane NAME` (or
  `TRON_IOS_TEST_LANE`) uses `$HOME/.tron/internal/ios-test-NAME` and the device
  `Tron iOS Tests (NAME)`, while the default lane keeps
  `$HOME/.tron/internal/ios-test` and `Tron iOS Tests`. With no lane selected, a
  linked worktree runs in its own lane, named by its worktree key, and the
  primary checkout in the default lane, so parallel worktrees need no `--lane`;
  the runner, the profiler and the Gateway E2E harness take the same selection.
  Lanes do not serialize against each other; lanes of one worktree share its
  single products directory, so build in one lane per worktree at a time.
- Every command that provisions a lane's simulator releases it when the command
  ends - success, failure, timeout, SIGINT, SIGTERM or SIGHUP - unless
  `--keep-booted` asks to reuse it for a tight test-fix loop. A signal reaches
  the whole command tree and the release waits up to 30 s for it (then warns
  and releases), so a stopped test is not left running under a released
  simulator. A release, or a sweep of any lane no command leases, erases a lane
  simulator whose data has grown past 8 GB. A lane a live
  process leases is never disturbed, by the tooling or by an agent.
- Every command that provisions a lane's simulator first sweeps: orphaned owned
  lanes (booted with no live lease) are shut down, and lanes unused for 7 days
  or whose creating worktree was deleted (never the default lane) are removed. The runner's sweep also prunes runs beyond the retention windows
  and the products of worktrees that no longer exist. `scripts/tron-ios-test
  reap` runs that same sweep on demand, and `prune` reclaims disk alone.
- Home plans simulator work across workers; your brief's "Heavy work" paragraph says when and in what
  shape to run. `scripts/ios-test-lock.py --host-slot` admits simulator jobs on this
  Mac while kernel memory pressure is normal (the one check it shares with the Gateway's
  `hostAdmission()`) and, by its own rule, swap has not grown since the last admission; there is no job count. `tron-ios-test` (`build`, `run`, `checkpoint`, `prepare`, `diagnose`), `tron-profile ios`, `ios-gateway-e2e-test` (all but `stop`/`clean`) and
  `tron-ios-simulator install|hot` are admitted after their lane's lease; a job that is not admitted waits,
  printing the reading and the holders. `scripts/tron-ios-test slots` lists the admitted holders. Each
  holder is a kernel `flock`ed file, so a killed or crashed job leaves the registry once its command tree has ended. Each lane keeps its own simulator and DerivedData. There is no CPU
  or load admission, and none should be scripted around a run. Run only one simulator job per
  worktree.
- `scripts/tron-ios-test status --all` is the read-only view of everything
  holding this Mac's memory: the Mac's own free memory and swap in use, every
  lane with its worktree, lease holder, uptime
  and disk, booted devices no lane owns, the remembered Development simulator,
  and `Simulator.app`. Run it before a final response. `lanes` lists lanes
  alone, `lane-remove NAME` reclaims one lane with its simulator and state, and
  `clean` reclaims this lane's simulator, its runs and this worktree's products; exact unowned-simulator removal requires `scripts/tron-ios-test clean-unowned UUID NAME` and refuses Development, lane-owned, malformed or ambiguous ownership; it reads other lane leases without locking them and repeats the same ownership scan after shutdown before deletion;
  the shared results root is never removed wholesale.
- The remembered Development simulator (`scripts/tron-ios-simulator`) is only
  ever shut down by its own `stop`; no test tool deletes it. The simulators the
  test tooling does own - the ones with its own marker - are deleted by `clean`,
  `lane-remove` and the sweep.

## Stop rules

- You may start, restart and stop the Debug Gateway (`scripts/tron dev`) to
  validate iOS work against it; check `scripts/tron dev status` first and do not
  replace another worktree's running candidate. Never run `scripts/tron dev
  handoff` or any Stable/production Gateway transition; post it as a `delivery`
  decision (pattern `mac-rebuild`) with the exact command.
- Never infer push routing from `DEBUG`, bundle naming, or a scheme; inspect the
  emitted artifact metadata and entitlements.
- Never install iOS before its target Gateway contract is verified. A protocol
  bump is Mac-first; do not widen the advertised minimum as a migration shortcut.
- Never use retired build names; use the canonical `Tron Device` + `LocalDevice`
  pair, the only one the device helper accepts.
- Never shut down, delete or erase a simulator by hand, and never touch one a
  live lease, another session or the Development helper owns. Release one you
  booted outside the test tooling with its owning helper
  (`scripts/tron-ios-simulator stop` for the Development simulator).
- Never work around a held Development simulator or physical-device lease
  (exit 73 from `scripts/tron-ios-simulator` or `scripts/tron-ios-device`,
  naming the holder) with raw `xcodebuild`, `simctl` or `devicectl`; wait for
  the holder's command to finish.
- Never build for, boot, install on or drive a simulator or device through an
  agent tool outside the `scripts/ios-test-lock.py` leases and host admission: Xcode's
  MCP (`xcrun mcpbridge`; Xcode 27 `xcrun mcp-server`), XcodeBuildMCP,
  MobileBuildMCP, AXe or any similar MCP/CLI. They bypass the lanes and
  host admission; use the commands above.
- Never install a production Release artifact through the ordinary device
  helper. The user-requested development `share` is not a release path.
