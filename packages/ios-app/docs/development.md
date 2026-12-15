# Tron iOS development

The iOS runbook index. The [tron-ios skill](../../../.agents/skills/tron-ios/SKILL.md) owns the
build matrix, signing, device installs, simulator lanes and leases; each script's `--help` is the
reference for its flags and exit codes. Each module's focused journeys are in the **Verify**
section of its README ([source map](architecture.md#source-map)).

## Fresh-clone prerequisites

Use the toolchain pinned in `config/ci-toolchain.env`; the untracked project comes from
`scripts/install-ci-tools.sh xcodegen`, then `scripts/tron ios generate`.

## Generate and build

`project.yml` is project truth. `Sources/Info.plist` is the only orientation authority (iPhone
portrait, iPad all four); add no `INFOPLIST_KEY_UISupportedInterfaceOrientations*` settings.
Static checks that boot nothing:

```bash
packages/ios-app/scripts/test-source-policy.sh        # orientation, sound, managed sheets, Core imports
packages/ios-app/scripts/test-build-matrix-policy.sh  # configuration identity, schemes and test plans
scripts/tron-ios-device compile                       # unsigned LocalDevice compile, no device or lease
```

Physical `install` also holds the same inherited kernel rebuild lease as Mac replacement,
before protocol admission/build/signing. Contention exits 73 without building or installing.
`compile` takes neither physical-device nor Mac-replacement lease and never installs.

UI validation defines `HOSTED_TEST`, so a green UI run does not prove the shipping app compiles:
run `compile` after changing app views or their model APIs.

### Module layout

Where code goes and Core's `package` access rules: [Core](../Core/README.md#contract). After moving
API, regenerate, build, run the minimal set and the source policy check; a file carrying the protocol
constants keeps its path in `scripts/gateway_protocol_contract.py`.

### Type-checking cost

One slow `some View` body slows every incremental build (keep `@Observable` classes small, as
`AppModel`, whose behavior lives in extensions because the macro re-expands the whole class body
per member; split long modifier chains). Find hotspots in a throwaway DerivedData, then delete it:

```bash
cd packages/ios-app && xcodebuild build -project TronMobile.xcodeproj -scheme "Tron UI Validation" \
  -configuration Test -destination 'generic/platform=iOS Simulator' -derivedDataPath "$TMPDIR/tron-typecheck" \
  'OTHER_SWIFT_FLAGS=$(inherited) -Xfrontend -warn-long-function-bodies=100 -Xfrontend -warn-long-expression-type-checking=100'
```

## Build matrix

Configurations, schemes, identities and push routes: the skill's
[routing table](../../../.agents/skills/tron-ios/SKILL.md#routing-table). Builds go through
`scripts/tron-xcodebuild` (`-jobs min(4, CPUs)`, nice +10; an explicit `-jobs` fails). Test builds
pass `ONLY_ACTIVE_ARCH=YES` so Swift packages build for the simulator's arm64 only; packages stay
at their release optimisation level.

### Over-the-air development install

`share` publishes the validated `Tron Device` + `LocalDevice` artifact, built from fetched
`origin/main` (or `--ref BRANCH|TAG|SHA` on origin, share only) in a disposable worktree, to a tailnet-only install page
showing that ref and SHA; only when the user asks.
The maintainer-approved share host owns only port 8443's `/` entry.
Each publication gets its own UUID-bearing build ID and immutable manifest/IPA URLs,
even for concurrent calls sharing a revision and clock value. Retention reads publication
time and identity from `build.json`, not a filename grammar; page/latest aliases stay stable.

```bash
scripts/tron-ios-device share --title TITLE --notes NOTES
scripts/tron-ios-device share-host status
python3 scripts/test-tron-ios-device-share.py  # fixture-only publisher, server and host; no build
python3 scripts/test-ios-share-concurrency.py  # no-live default sentinel, concurrency and URLs
```

### Profiling a real slowdown

`scripts/tron-profile compare` is the only regression verdict (exit 3). Decide CPU changes on
`cpu.instructions`; simulator values are host-CPU proxies, never battery evidence.

#### iOS scenario profiler

```bash
scripts/tron-profile ios --self-test          # prove the measurement path first
scripts/tron-profile ios --scenario idle-chat --scenario tool-loop
scripts/tron-profile compare BASE_RUN_DIR CANDIDATE_RUN_DIR
```

It shares the test runner's lane and lease, builds `DevicePerformance`, and refuses a scenario
whose workload or render check diverged. Scenarios: `ProfilingTests/`
([performance baseline](performance-baseline.md)). The Home-sheet scenario sets and restores its
dashboard filter through `AppLocalBehaviorSettings`, the mounted dashboard's settings owner;
writing its persisted preferences alone does not update a live dashboard.

`ProfilingTests` scenarios run on demand; measured numbers stay diagnostic and are never gates.

#### Attribution: finding the owner

`scripts/tron-profile ios --self-test --trace time-profiler` proves attribution;
`--trace` writes `attribution.json`/`.md` beside the trace, and `compare` refuses traced reports.
Host-wide exports have a 2 GiB budget, so trace a product scenario with `--iterations 1
--window-seconds <n>`. On a device the user profiles `Tron Device`, or runs
`scripts/tron-profile device --attach --device <UDID> --template time-profiler --seconds 30`.

### Always-on diagnostics

What iOS records: [observability](../../gateway/docs/observability.md); copy it with **Copy Logs** in **Settings → Connections**; the phone uploads its app log to the Mac every 60 s while connected.

### Hot reload on the Development simulator

For UI iteration, an agent can reload a saved Swift file into the running Development app in about
a second, on the same screen with the same state:

```bash
scripts/tron-ios-simulator hot                       # build, install, launch with the engine
scripts/tron-ios-simulator hot-wait PATH.swift       # 0 reloaded, 1 compile/load errors (file:line), 2 timeout
scripts/tron-ios-simulator screenshot OUT.png        # then look at the result
```

`hot` builds `Tron Development` into `test-derived-data/<worktree-key>-hot` (stamped like test products,
so `scripts/tron-ios-test prune` deletes it once the worktree is gone) with `-Xlinker -interposable`,
`EMIT_FRONTEND_COMMAND_LINES=YES` and no compilation cache, all on the command line. It launches
the app with `DYLD_INSERT_LIBRARIES` pointing at a simulator-only dylib built from
[`HotReload/`](../HotReload): InjectionLite, pinned in `Package.resolved`, plus a shim. The app
binary never contains the engine. `scripts/validate-ios-artifact.py` refuses an artifact that
contains the engine or was linked interposable. The engine watches only this worktree's
`packages/ios-app` (app, Core and local packages). After each save it writes one JSON line to
`hot-reload.jsonl`, with prose in `engine.log`, both in the hot DerivedData. It also invalidates
every SwiftUI graph so that bodies re-run with their state kept, and shows a pill: "Reloaded X.swift
· N ms" or "X.swift didn't compile". If a save doesn't compile, the app keeps the last good code.
`hot-wait` matches the latest reload that started after the file's last write, so calling it late is
fine; a failure event names its stage (`compile` or `load`, such as a link error). Each reload
records `graphs`, the number of SwiftUI graphs it refreshed: `hot-wait` warns when that is 0, the
sign that an iOS update moved the private AttributeGraph internals the shim relies on. `status`
says whether the installed build is the hot-reload or the ordinary one; `install` puts the
ordinary build back.

Decide reload or rebuild before saving. "Reloaded" does not mean the edit was safe to reload.

| Edit | Result |
| --- | --- |
| Values inside an existing body: padding, spacing, colors, fonts, copy, conditions, method and computed-property bodies | Reloads; visible at once |
| `init`, `onAppear`/`task` work, closures and values captured at setup | Reloads; visible after you leave the screen and come back |
| Adding or removing views or modifiers in a `some View` body (its opaque type changes) | Rebuild: SwiftUI crashes on the stale type |
| Stored properties, enum cases, signatures, generic types, `@Observable`/macro types | Rebuild |
| Assets, string catalogs, `project.yml`, xcconfigs, `Package.swift`, launch code | Rebuild |

After an edit that needs a rebuild, run `hot` again. Final proof is always an ordinary build.

## Efficient focused tests

Native UI validation is on-demand integration proof, never part of the gate. Build once, run
only the owning tests, and rebuild after an edit (stale products are refused):

```bash
scripts/tron-ios-test build
scripts/tron-ios-test run --only-testing TronMobileUITests/<Class>/<method>
scripts/tron-ios-test run          # the minimal set (MINIMAL_ONLY_TESTING in scripts/tron-ios-test)
scripts/tron-ios-test checkpoint   # build, then the minimal set
scripts/tron test --host mini ios checkpoint  # the same, on the Mac mini at this commit
python3 scripts/test-ios-test-infrastructure.py
python3 scripts/test-ios-process-evidence.py  # owned-group timeout diagnostics; no Xcode
```

Repeat `--only-testing` for adjacent journeys; a class selector runs the class. Count the methods
executed: an unmatched selector is not evidence. Screenshots stay in the reported
`TestResults.xcresult` (`xcrun xcresulttool export attachments --path <xcresult> --output-path
<private-dir>`), never in the source tree.

A synthesized tap or drag returns only after the app is idle, so a sheet detent it settles is read
directly afterwards. An `XCTNSPredicateExpectation` or `waitForExistence` polls first after about 1 s,
and each poll takes accessibility snapshots that cost seconds under host load, so a short window over
already-settled state fails on load, not behaviour (#2410). Settings Editor/Revert readiness reads
its hittability and unchanged 44-point bounds immediately, polling only while false. Each evaluation
must complete within the same monotonic five-second deadline; late success is rejected. A fixture that holds a reply to expose a loading state holds it until the
test releases it, never for a fixed time.

The hosted dashboard reveal probe reports shown section orders independently from animation starts.
Rows first mounted after the reveal window are already visible without an animation; they contribute
their shown order, not an animation count. The dashboard journey checks both section presence and an
unchanged animation count across live updates. Its new worker stays behind a named fixture release
permit until the test observes absence and posts the release; host/query latency cannot consume a
fixed injection window. The same fixture-release owner keeps task-list replies behind their existing
named permit.

Hosted foreground captures retain cumulative RPC counts and the latest 64 indexed, timestamped
method/parameter records in the native probe. Parameter JSON over 1,024 bytes is explicitly omitted; the probe reports
how many earlier records were dropped. Captures print the ordered before/after interval before any
fail-fast assertion and attach it with the native state, distinguishing Manage task reads (`limit: 20`)
from filtered Tasks reads without changing the exact read-count assertions. After dismissing Memory,
the Manage journey joins its original native stack and exact reveal-owned read batch before taking
the foreground baseline, so reveal work is not counted as a second foreground refresh.

### Simulator lifecycle

The skill's [Simulator lifecycle](../../../.agents/skills/tron-ios/SKILL.md#simulator-lifecycle).

### Parallel-worker resource ownership

Each worktree has its own lane, DerivedData and products; run one simulator job per worktree.
Home plans heavy work across workers ([host load](../../gateway/docs/host-load.md)); follow the brief's
"Heavy work" paragraph. Simulator jobs are admitted on host memory, not a count:
`scripts/ios-test-lock.py --host-slot` admits every `tron-ios-test` build or run, profiler run,
Gateway E2E command and `tron-ios-simulator install` while kernel memory pressure is normal and swap
has not grown since the last admission, waits (naming the reading and the holders) otherwise,
and `scripts/tron-ios-test slots` lists the admitted holders. build and run wait without an admission deadline.
`tron-ios-test --host-slot-wait-seconds N` explicitly opts into bounded admission (exit 73 when
not admitted), without timing out admitted work. The Development simulator and each device hold host-wide
leases (exit 73 names the holder). Neither
PPID 1 nor high CPU proves abandonment: diagnose with `scripts/tron-ios-test status --all`.

### Opt-in simulator slimming

The native simulator owner supports an experimental, default-off simslim profile on Apple
silicon. Install the archive/binary-checksum-pinned v0.14.0 tool into the checkout's CI cache,
then use an isolated lane with the same explicit setting for every provisioning command:

```bash
scripts/install-ci-tools.sh simslim
TRON_IOS_TEST_SIMSLIM=1 scripts/tron-ios-test build --lane simslim
TRON_IOS_TEST_SIMSLIM=1 scripts/tron-ios-test run --lane simslim
scripts/tron-ios-test clean --lane simslim
```

`TRON_CI_TOOLS_DIR` selects another tool cache. Unset or `0` keeps stock provisioning and
needs no simslim binary; `1` requires the exact binary pin. Other values fail closed.
This is a native-host opt-in, not a remote verify setting or a default/concurrency change.

The requested simulator name includes a fingerprint of the binary/version and conservative
profile. Reusing a marked lane with a different requested name/profile fails before device
mutation: explicitly clean that lane before switching stock/slim, changing the profile, or
upgrading simslim. The marker schema is unchanged. Shutdown is not profile rollback; there is
no restore, watch daemon, unowned-device adoption or separate lifecycle owner. The existing
lease/host slot and process supervisor bound the exact owned UUID; existing boot deadlines,
runner timeouts and concurrency stay unchanged. An already booted slim device is verified
without rebooting it; drift fails rather than being silently repaired.

The profile leaves search, iCloud, store, web and photos enabled, and keeps accessibility
assets, mobile assets and device access daemons. Other managed categories are disabled, so
work requiring additional services must use stock. Fixture UI parity does not prove every
service, real-Gateway journey, physical haptic, APNs or device behavior.

### Test runner safety contract

- Only the exact owned simulator UDID reaches Xcode; only marked simulators are ever deleted.
- `build` stamps `build-identity.json`; `run` refuses products from another worktree or source
  state (exit 74). `scripts/ios-test-process.py` owns each Xcode process group and its deadlines.
  Timeout process listings and samples include only that group; the saved process listing is
  capped at 64 KiB, with up to four samples capped at 256,000 bytes each.
- `tron-ios-test` test phases and `ios-gateway-e2e-test run-ui` journey test phases pass their
  leased simulator UUID to the process supervisor for one passive XCTest idle capture.
  Builds and non-UI Gateway boundary tests do not opt in. A streamed `Wait for com.tron.mobile.testhost to idle` with no subsequent XCTest
  progress for 15 seconds is **provisional prolonged idle**, not a proven 60-second stall or a
  CPU/wakeup measurement. An actual `App animations complete notification not received` warning
  confirms only that same wait; it can also trigger capture when streamed output was delayed.
  Other XCTest progress retires the pending wait; host/Xcode chatter does not. No timeout,
  retry, animation setting, event or test result changes.
- Read `test-evidence/xctest-idle.json`, `app-capture.json`, `app-main-thread.sample.txt` and,
  when the app main queue answers, `app-animation-state.json` in the **same run directory**.
  Admission resolves that simulator's `com.tron.mobile.testhost` app container, its plist
  executable and exactly one live `proc_pidpath` match, rechecked before SIGUSR2 and sampling.
  No name-only process match, device input or other simulator is used. The hosted app's
  PID/launch readiness receipt must match the independently read kernel process birth
  (seconds/microseconds), and both executable and birth are rechecked immediately before
  signalling. Persistent readiness from another process incarnation cannot authorize SIGUSR2;
  sampling still proceeds if readiness fails, after rechecking the same executable/incarnation. An unanswered main queue retains `not-received-within-2s` plus the
  external sample rather than waiting for the app to recover.
- Capture runs off the stream reader with a 15-second total command budget, 3-second command
  limits (10 for the one-second sample and symbolication), a two-second snapshot wait and a bounded 20-second
  join on exit. Diagnostic commands are owned subprocess groups, killed on deadline/output
  overflow; any partial sample stdout survives its deadline. PID listing is capped at 64 KiB; sample and snapshot each at 256,000 bytes (sample
  retains its beginning if capped). Capture failure is evidence, never a test failure.
- `HostedPresentationProbe` installs this signal hook only in `HOSTED_TEST`. It reads the actual
  window layer trees (at most 16 windows, 4,096 layers, depth 64, 128 animations, 16 per layer)
  with each animation's key, key path and timing/repeat/visibility metadata, and the class chain
  of the layer's owning view and up to 11 superviews, never pixels, view text or surface identities.
  In every hosted simulator launch (never on device) it also keeps the ledger XCTest's
  animation-idle wait counts: `UIViewAnimationState` animations that started and never stopped
  (`unstoppedViewAnimations`: start/stop totals, at most 256 outstanding with an explicit
  `outstandingTruncated`, and the newest 16 with key path, layer owner chain and the symbolized
  stack that added them). It holds animations and layers only weakly. Its at-most-16 weak coordinator references read aggregate mounted/activity
  counts directly from `PresentationActivityCoordinator`; activity counting is omitted and marked
  truncated above 64 mounted surfaces. These reads are not a second surface graph.
  Limits/truncation are explicit. Three fixed cache files hold readiness, the supervisor request and the latest snapshot;
  Kernel process birth, PID, random launch identity and a per-capture request nonce fence
  readiness and snapshots. No hook ships in normal builds.
  Public layer inspection cannot explain private SwiftUI/render-server work or prove why XCTest
  waited. A responsive main thread with repeating CA animation is evidence, not a root cause.
- A pass needs one executed, passing test; partial evidence is kept.
- A hosted launch without a fixture argument renders the production `ProductionSceneRoot`.

### Process-evidence diagnostics

The simulator-free owner of timeout process evidence:

```bash
python3 scripts/test-ios-process-evidence.py
```

## Gateway fixture work

Real-Gateway boundaries run against a per-worktree fixture Gateway and fault proxy.
The proxy validates the canonical Gateway entrypoint but preserves the caller's
launch path across restarts so the harness's PID ownership proof stays valid.
Boundary setup writes Home role queues and ordinary-chat model/compaction values to
their respective Session scopes. Compaction snapshot provenance uses `session`,
`global`, `project` or `default`; production admission rejects retired `chat` tags.

```bash
scripts/ios-gateway-e2e-test check      # build selected E2E methods; stop the private fixture on every exit
scripts/ios-gateway-e2e-test all        # prepare, build, run RealGatewayPiBoundaryTests
scripts/ios-gateway-e2e-test iterate    # after an affected Swift edit
scripts/ios-gateway-e2e-test all --only-testing TronMobileE2ETests/RealGatewayPiBoundaryTests/testSharedLinkUploadAndWebSocketLiveness
scripts/ios-gateway-e2e-test run-lan    # the two-lane case; needs a private LAN address
scripts/ios-gateway-e2e-test run-ui --only-testing TronMobileUITests/RealGatewayPairAndChatUITests/<method>
```

`--only-testing` selects exact owned methods, repeats in requested order and survives
lease re-execution. Boundary `run`/`all`/`iterate` own the two default methods;
`run-lan` owns only its LAN method, while `run-ui` owns its UI journeys. No selector
means each command keeps its existing default sequence; foreign, class, suite and
removed native vendor-setup selectors refuse before any build, fixture or lease.

`run-ui` pairs the production scene against a fresh fixture per journey, leaving
`results/<utc>-ui.*`; its `app-log/` holds the hosted app's own `app.jsonl`,
cleared before the journey and copied after it (absent when the app wrote none). `TRON_IOS_E2E_UI_LANES=N` (N ≥ 1) runs the
journeys on N lanes at once: the command's own lane plus `<lane>-uiK` lanes, each
with its own lease, memory admission, simulator and fixture (`laneK/results/`), taking
journeys from one queue, longest first by `TRON_IOS_E2E_UI_JOURNEY_SECONDS` (JSON
journey to seconds). After a failure no lane starts another journey; each journey's
output prints whole when it ends. An extra lane that cannot be leased or booted runs
nothing and is named; the others cover its journeys. The invitation journey requires the full accepted prompt
label before and after foreground, independent of AX role: overflowing prompts
are reader buttons. Generated navigation-title snippets are not transcript
retention evidence and cannot satisfy the full-label query. `status`, `logs`, `stop` and `clean` act only on this worktree's fixture; run
`clean` before deleting a worktree. DTO changes need Gateway tests and Swift decoding.
The fixture's installation root is its isolated `HOME/.tron`. The harness forwards its canonical `TRON_E2E_TRON_HOME`
to XCTest; `RealGatewayUIFixture` requires it and owns the root used by every on-disk Gateway
witness. The separate Pi agent directory is not a source for deriving the Gateway root.
Its canonical lifecycle root is `HOME/Workspace` (exact spelling).
`TRON_IOS_E2E_UI_RUN_TIMEOUT_SECONDS=300` bounds a journey without changing XCTest oracles.

## Manual iOS release validation and delivery

The repository never archives or uploads production iOS artifacts. The maintainer selects a
checked commit with a clean checkout (`scripts/tron version check`), runs the minimal set, required
journeys and a physical review, runs `scripts/verify-ci-toolchain.sh release`, archives
`Tron Release` (with `TRON_DISTRIBUTION=public` for the external TestFlight group, which hides
Quick Rebuild, device installation and Gateway update/rollback; unset keeps them), exports it for App Store
Connect (Organizer's Distribute App with Export, which re-signs it with the production push entitlement), checks the
exported `.ipa` with `packages/ios-app/scripts/verify-archive-privacy.sh <ipa>`, and uploads that `.ipa`. The archive
itself is development-signed by automatic signing, so the check refuses it.

## Privacy

Local-network and camera usage only. Provider credentials never enter fixtures, defaults or logs.

## Moved sections

### Dashboard controls
[Automations](../Sources/UI/Automations/README.md#verify); Home view: [Chat](../Sources/UI/Chat/README.md#verify).
### Automations sheet
[Automations](../Sources/UI/Automations/README.md#verify).
### Sessions settings and model search
[Settings](../Sources/UI/Settings/README.md#verify); picker: [Onboarding](../Sources/UI/Onboarding/README.md#verify).
### UI motion and loading surfaces
[Presentation](../Sources/UI/README.md#verify).
### Transcript surface visual review
[Settings](../Sources/UI/Settings/README.md#verify).
### Settings scope visual review
[Settings](../Sources/UI/Settings/README.md#verify).
### Shared cursor-window lists
[Presentation](../Sources/UI/README.md#verify).
### Connection recovery diagnostics
[State](../Sources/State/README.md#verify).
### New Session draft and accepted-create boundary
[Chat](../Sources/UI/Chat/README.md#verify).
### Composer image paste
[Chat](../Sources/UI/Chat/README.md#verify).
### Tool results and question actions
[Chat](../Sources/UI/Chat/README.md#verify).
### Chat top-blur validation
[Chat](../Sources/UI/Chat/README.md#verify).
### Push notification release configuration
[Notifications](../Sources/Notifications/README.md#verify).
### Chat transcript layout
[Chat](../Sources/UI/Chat/README.md#verify).
### Inline display orientation evidence (CT-23)
[Chat](../Sources/UI/Chat/README.md#verify).
### Post-Stop configuration qualification
[Chat](../Sources/UI/Chat/README.md#verify).
### Home transcript chip previews
[Chat](../Sources/UI/Chat/README.md#verify).
### Focused Home tasks verification
[Chat](../Sources/UI/Chat/README.md#verify).
