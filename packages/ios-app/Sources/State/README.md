# State

## Purpose

The app's authoritative UI projection and its owners: the Gateway lifecycle, the mounted session,
the dashboard catalog, accepted-mutation receipts, drafts, and the per-domain coordinators that
feature UI reads. Canonical truth stays in the Gateway and Pi; everything here is a bounded,
disposable projection or an in-flight command owner. The `ios-app/state` module owns this
folder, [`Kernel`](../Kernel/) and [`Chat State`](../Features/Chat/State/) through
[`state.module.json`](../state.module.json).

## Owns

| Owner | Responsibility |
|---|---|
| `AppModel` | Shrinking MainActor composition façade: cross-owner orchestration, mounting and revocation, global error publication, navigation results. It stores no parallel lifecycle, token, snapshot graph or projection mirror. |
| `GatewayLifecycleCoordinator` | Enrollment, focused profile, connection state and identity, reconnect, foreground reconciliation, serial retire/close, teardown. |
| `DashboardGatewayConnectionPool` | Shallow catalog connections for the other paired Macs. |
| [`ChatSessionPresentation`](../Features/Chat/State/ChatSessionPresentation.swift) | ChatView-owned presentation reference and its opening, sheet, selection and composer-view state. |
| `SessionPresentationStore` | The mounted session: target, subscription lease, synchronization, cursor, paging, presentation lease, session-keyed secondary reads. |
| [`SessionPresentationContracts`](../Features/Chat/State/SessionPresentationContracts.swift) | Mounted identity, transcript-window values and the store delegate contract; open-response admission is `GatewaySessionOpenResponse` in Core's `GatewayProtocol`. |
| `SessionCatalogCoordinator`, `AutomationDashboardPreferencesOwner` (`DashboardStateOwners`) | Dashboard rows per `(profileID, sessionID)`; Automations sheet preferences. |
| [`ConfirmedMutationExecutor`](../Kernel/ConfirmedMutationExecutor.swift), `SessionMutationService` | Kernel receipt policy for every mutation; session command DTOs. An exact decision review pins the original profile, connection, session, interaction, host epoch, presentation revision and entire review. The response checks the pending change at submission; a missing receipt never replays it. |
| `ComposerDraftCoordinator`, [`ComposerDraftStore`](../Features/Chat/State/ComposerDraftStore.swift) | Composer text, staged resources, annotations, attachments, uploads, submission. |
| [`ComposerDraftContracts`](../Features/Chat/State/ComposerDraftContracts.swift) | Draft, attachment, editor and submission values, admission policies and injected transport/file-access operations. |
| `ChatMediaLoader`, `SessionExportArtifactStore` | Transcript media by `(profile, lifecycle, session, blob)`; photo decoding preflights dimensions/component depth against 64 MiB, then verifies actual bytes; export artifacts. |
| `MacTerminalController`, `MacTerminalEnrollmentStore` | Mac Terminal enrollment and shells ([Terminal](../UI/Terminal/README.md)). |
| `SettingsTrustCoordinator` | Settings resolve/change/approvals and project trust. |
| `ProviderAuthCoordinator` | Provider/model catalogs, auth operations and prompts, MCP sign-in. |
| `HomeStatusPresentationOwner`, `HomeSheetReadOwner`, `HomeMutationCoordinator` | Home status, Home sheet reads, Home commands. |
| `AutomationCatalogCoordinator`, `AutomationRPCClient` | Automation summaries per Gateway. |
| `KnowledgePresentationIdentity`, `KnowledgeDestinationIdentity` | Shared transport/read and accepted-result identities used by settings, uploads, auth and Profile; no corpus projection. |
| `IntegrationsRPCClient` | Connection-owner projections and mutations. |
| `SessionHistoryStore`, `FeedStore` | History pages, shared accumulating feed paging. |
| `PresentationActivityCoordinator`, `PresentationRefreshPolicy`, `ManagedSheetPresentation`, `PresentationScopedState` | Foremost read demand, native sheet graphs, binding leases and presentation-lifetime state ([parity](../../docs/presentation-parity.md#presentation-activity)). |
| `InAppNoticeCenter` | The one in-app notice queue. |
| `SnapshotCache` | Disposable session-summary cache. |
| `AppDiagnostics`, `AppLogUploader`, `IOSMetricKitDiagnostics`, `GatewayGitInspection` | Client incidents and the offline Copy Logs text, the app-log upload to the Gateway device file, MetricKit summaries, Git reads. |

## Contract

- **Connection and events** follow [Gateway connection and events](../../docs/events.md):
  lifecycle, reconnect schedule, receipts and session synchronization are specified there.
- **Device capabilities.** `DeviceCapabilityHost` answers `device.invoke` (`device.v1`): it
  sends `device.manifest` when a connection reaches `connected`, runs `shortcut.run` and
  `shortcut.list` (the user's `Tron · List Shortcuts`) through the Shortcuts x-callback URL
  (Shortcuts comes to the front; the result returns through `tron://device-result`), runs one
  shortcut at a time, answers `screen.capture` with a JPEG of its own key window (`TronScreenCapture`,
  ≤ 600 KiB) only while "Let Tron see this screen" is on (listed in the manifest only then, refused
  on the device otherwise). The app pins the grant before scheduling capture, checks again after
  capture and checks the grant, deadline and lifecycle at socket submission. Turning off retires
  that grant even if immediately turned back on. Pictures never enter the reconnect queue.
  While it is on, the app keeps a broadcast pass (selected profile and its
  token, shared Keychain group `com.tron.shared`, scoped to the containing app ID). `ScreenBroadcastPublisher`
  serializes updates off the UI thread. Ordinary reconnect keeps an unchanged pass. Off invalidates
  pending publication, signals running broadcasts and queues a bundle-scoped Keychain denial before
  deletion with read-back. A cold profile refresh cannot clear denial. Only an explicit off-to-on
  change can clear it, after verifying the old pass is gone; a failed regrant can require toggling again.
  Off requested is not revocation confirmed: a fresh extension could still use a retained pass before
  the denial commits (including interruption) or if both persistence and removal fail. A Darwin signal
  only retires a running grant. Unverified deletion logs `device.screen-broadcast-pass` /
  `revocation-unknown`. Neither this toggle nor a successful write establishes a private-entry barrier.
  The user starts ReplayKit from Control Center. The extension hosts only `screen.broadcast` and
  pins one `ScreenBroadcastGrant` through reconnects. Pause, disconnect and finish clear the frame;
  resume needs a fresh sample. A `screen.broadcast` invoke with input `{ "fresh": true }` waits at
  most 2 s for a frame whose host-clock presentation and delivery times are both after receipt,
  otherwise refusing without the retained frame. The extension checks for retirement every three
  seconds and checks permission before and after encoding and again at transport handoff. It shows
  a 3 s "Tron looked" notification for a prepared answer. The app never runs or answers after its deadline or twice, and holds an
  undelivered result only until its deadline. `TellTronIntent` (Sources/App) opens its own
  short connection, sends `device.event` and fails visibly within 25 s; it never queues.
- **Scene admission.** The launch phase seeds both catalog-read and push-navigation admission
  before startup suspends, only while no scene transition has been observed. An active,
  inactive or background callback keeps authority across startup awaits; the launch's older
  phase cannot restore or revoke that callback's admission.
- **Typed targets.** Settings use `SettingsTarget.global` or a session target
  (`SettingsTarget.sessionGatewayTarget`); providers use `ProviderCatalogTarget` `.global` or
  `.session(id:)`. Global reads never inherit the selected session's project; a newer same-target read rejects an older completion.
- **Settings.** Read only through `settings.resolve` and written only through `settings.change`
  ([settings contract](../../../gateway/docs/settings-contract.md)); hand-built screens send schema keys
  with `SettingsTarget.keyChange`, so iOS holds no settings-path table. Trust is the
  `permissions.projectTrust` key. `SettingsTrustCoordinator` keeps one bounded `SettingsSnapshot`
  per target that its readers share; generic edits dry-run first.
  The app has no project list or lifecycle pages: the agent creates projects (`projects` tool)
  and changes existing-project trust; the app writes `permissions.projectTrust` only from the
  untrusted-project prompt and the Project Settings trust row.
- **Provider auth.** Operations belong to the device identity; a 4-operation, 64-element,
  16 KiB pre-response quarantine admits events that arrive before `auth.begin` returns. Lost
  operations recover through `auth.begin` (`recovered: true`) and `replaceOperationId`; unsent input
  is memory-only and never resubmitted. Provider pages are bounded (1,000 rows, 4 MiB strings),
  model pages too (50 pages, 25,000 models, 16 MiB, 500 per page), published atomically per target.
  Usage is a separate `provider-usage.v1` read, never merged with session usage.
- **Drafts.** `ComposerDraftScope(profileID, sessionID)` keys text, staged resources and unsent
  attachments with monotonic revisions and a 24-inactive-draft LRU. `ComposerDraftStore` persists
  ≤ 256 KiB text plus the 10-item / 25 MiB attachment budget under a 24-draft / 256 MiB disk LRU
  (metadata manifest, digest-verified payload files, atomic swap: the manifest is replaced by one
  `rename(2)` beside the draft directories, so an interrupted write keeps the previous complete
  manifest; typing rewrites only the manifest and never rehashes payloads). Restore hashes only the
  restored draft's payloads; a process's first load or save checks every draft's structure once,
  removes the corrupt ones and keeps the LRU clock and byte index in memory. Only corruption (a
  failed bound, digest, decode or missing file) removes a draft; any other read or write error is
  logged as `composer.draft.<load|save|scan>` and keeps it. A failed load leaves the scope unrestored
  and unsaved; the next flush retries the restore first. As with any restore, text typed before it
  lands wins over the stored text, and stored attachments are kept beside live ones. Text above the Gateway's
  192 KiB limit is rejected before any clearing. Staged upload IDs survive remount and reconnect to
  the same Mac (#916) and are never persisted. The hosted composer upload journey verifies
  exact user-entered text after an awaited checkpoint and a new app process, using a UUID-owned
  filesystem root rather than an initial-text seed.
- **Session tree.** After a bookmark or navigation, the store reads the array already admitted
  by the Gateway client. Non-array responses still use the keyed decoder for the `nodes`
  diagnostic. Generated node decoding, subscription ownership and tree admission precede installation.
- **Submission.** Admission installs one outgoing row synchronously; a definite rejection restores
  the exact draft; a possibly-sent outcome keeps the row and receipt; a runtime replacement before
  canonical delivery restores the draft for review and never replays.
- **Catalog.** User-scope 500-row pages, at most 50 pages / 25,000 identities, published only
  when complete. One traversal with a dirty bit absorbs invalidations; a mixed revision restarts
  silently once. Three consecutive current-owner failures mark the list stale without stopping
  retry. During this launch, each profile warns once until its next successful publication
  (including an unchanged projection) or removal. Reconnecting does not reset that warning.
  Projection failures never recycle a responsive socket.
- **Archive.** `session-archive.v1` owns membership. Archived rows come only from
  `archived: "only"` pages under a per-surface latest-request fence and are never cached; the count
  is summed per capable profile and never fabricated as zero.
- **Home.** `HomeStatusPresentationOwner` holds only the focused Gateway's in-memory status,
  read by the mounted surface's exact token; `HomeChatRouteKey.matches` decides whether a route
  claims Home. `HomeMutationCoordinator` is the sole Home command authority, receipt-only:
  `missing`/`pending` receipts never replay and one unresolved command per profile stays owned until
  an explicit completion check. `HomeSheetReadOwner` owns one disposable read per managed sheet.
  A re-read of a refused request keeps the refusal visible until its own outcome lands.
- **Notices.** `InAppNoticeCenter` holds at most eight notices, 4 KiB each and 16 KiB total, FIFO,
  one card at a time; dwell 2–12 s (4 s normal, 8 s errors) on the injected clock. Notices are
  informational and scope-retired with their owner.
- **Cache.** `SnapshotCache` persists only ≤ 250 unique bounded summaries (128 KiB each, file
  < 8 MiB, backup-excluded, complete-until-first-authentication). It never stores transcripts or
  archived rows. Only catalog changes write it; live summaries coalesce into one trailing save;
  backgrounding writes inside the draft checkpoint's assertion. A version-4 row is the generated
  `SessionSummary`'s canonical encoding (declaration order), read only through the generated
  decoder. A file or row it refuses, including values outside the JS-safe integer domain, is
  discarded and the catalog fully refetches through `session.list`. The file holds only
  Gateway-owned summaries and archived count, not device-only data; drafts and profile credentials
  have separate stores. Row preflight examines the generated summary, not the presentation wrapper.
  Client-only Gateway profile fields live in `CatalogSession` and are never stored.

- **Hosted idle evidence.** `PresentationActivityCoordinator` exposes only aggregate current
  mounted/activity counts to `HostedPresentationProbe` through bounded weak references, never
  copied surface state or surface identity strings. The simulator process supervisor owns
  trigger, capture and retention ([idle diagnostics](../../docs/development.md#process-evidence-diagnostics)).

## Invariants

- One authority per fact: no second lifecycle phase, receipt map, queue mirror or event journal.
- Every disposable read captures and rechecks profile, lifecycle generation, connection epoch,
  managed presentation activity and latest request across each await.
- Accepted mutations stay with their receipt owner across dismissal, cover and reconnect; nothing
  replays a command whose outcome is uncertain.
- Profile retirement synchronously revokes suspended work, presentation intake and provider auth;
  A → B → A replacement cannot resurrect stale work.
- Interrupted prompts are never replayed automatically.

## Entry points

`AppModel.swift`, `GatewayLifecycleCoordinator.swift`, `SessionPresentationStore.swift`,
`DashboardStateOwners.swift`, [`Kernel/ConfirmedMutationExecutor.swift`](../Kernel/ConfirmedMutationExecutor.swift),
`ComposerDraftCoordinator.swift`.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `gateway.catalog` | info, or warning/error as the call site marks it | Catalog admission and terminal decisions with generations, failure, page, revision and retry budget |
| `model.catalog.rejected` | error | A model page refused: page, schema path and finite reason, never values |
| iOS client ring | memory | 200 in-memory records (including typed decode failures) included by Copy Logs |
| `app.started` | info | Once per launch: version, build, OS, sampled `launchScene`, recorded `scene`, `sceneTransitionObserved`, `catalogReadsAllowed` and `pushNavigationReady`. Compare with `scene.active` and catalog admission to diagnose startup versus a failed list RPC. |
| `scene.resign-active` | info | The scene resigned active from a foreground phase and the buffer flushed: `sceneAt`, `from` |
| `scene.foreground` | info | The scene left the background (a resume's inactive phase): `sceneAt`, `from=background` |
| `scene.background` | info | The scene entered the background and the buffer flushed; recovery parks here |
| `scene.active` | info | The scene became active, including at launch: `sceneAt`, `from` |
| `pairing.link` | info when received; warning when cancelled or unparsed | An invitation link reached the scene: `received` before pairing starts, `cancelled` when that pairing was cancelled, `unparsed` for a pair link that did not parse. No record means the link never reached the app, or the app ended within the 5 s flush window. |
| `pairing.result` | info on success; warning on failure | A pairing attempt settled: `outcome`, failure `code` |
| `session.open.failure` | warning | Opening a session failed: `code` (`transport` only when the Gateway was never reached), `gatewayCode` (the Gateway's own code, `none` when minted locally), `profileID`, `connectionID`, `lifecycleGeneration` |
| `session.sync.failure` | warning | A mounted projection could not resynchronize: `code`, `profileID`, `connectionID`, `lifecycleGeneration` |
| `logs.upload` | warning | An app-log upload pass to the Gateway device file failed: `code`; the next pass resumes from the Gateway cursor |
| `gateway.attempt` | info | One finished connect attempt per profile, from the selected lifecycle or a dashboard pool entry: `owner` (`selected`, `pool`), `attemptId`, `retry`, `stageReached`, `reason`, `interfaces`, `pathSatisfied`, `delayBeforeMs`, `foreground`, `durationMs`, `outcome`; an unreachable pool profile writes about one per five minutes |
| `connection.episode` | info | An admitted loss ended (`endedBy` `connected`, `background`, `stopped`): `startedAt`, `endedAt`, `attempts`, `causes`, `foregroundMs`, `maxGapBetweenAttemptsMs`, `durationMs` |
| `reconnect.stalled` | error | A foreground episode spent `reconnectStallBound` (20 s) with no attempt in flight or scheduled; at most once per episode: `guard`, `heldForMs`, `silentForMs`, `attempts`, `boundMs` |
| `app.main-stall` | warning | The main actor missed a 1 s off-main ping for `mainStallBound` (2 s) during a foreground episode (selected profile only): `durationMs`, `boundMs`, `foreground` |
| `gateway.lifecycle` | info | An admitted reconnect/path/detail event in the incident store (`AppDiagnostics.swift`): `kind` (`reconnect.*`, `path.changed`, `detail.*`), `profileID`; `reconnect.parked`/`-resume` (`reason=pathUnsatisfied`, 30 s `boundMs`) and `reconnect.skipped` (refusing guard) are one record per park, resume and guard change |
| `managed-sheet.never-appeared` | OSLog fault (`ManagedSheetPresentation`) | A live sheet request registered but retired before its content appeared (refused, deferred then torn down, or a stuck presenter closed with its parent): `identity`, call `site` |
| `presentation-state.scope-leak` | OSLog fault (`ManagedSheetPresentation`) | More than 256 presentation-state scopes are live; scopes are never evicted, so this names a missing retirement: `live`, newest path |
| `ios.metrickit` | info | A MetricKit metric or diagnostic payload was recorded (`IOSMetricKitDiagnostics.swift`) |

## Verify

State is exercised through hosted journeys over a scripted Gateway socket and the real-Gateway
lane ([runbook](../../docs/development.md#efficient-focused-tests)):

```bash
scripts/tron-ios-test run \
  --only-testing TronMobileUITests/TronIntegrationSheetsUITests/testEstablishedSocketLossThenOpenTimeoutsBecomeUnreachable \
  --only-testing TronMobileUITests/TronIntegrationSheetsUITests/testSecondaryRecoverySurvivesBackgroundAndResetsOnlyOnRetryOrSuccess \
  --only-testing TronMobileUITests/TronIntegrationSheetsUITests/testRetryConnectionRecoversUnreachableDetails
scripts/ios-gateway-e2e-test all
scripts/ios-gateway-e2e-test run-ui --only-testing TronMobileUITests/RealGatewayPairAndChatUITests/testInvitationLinkPairsCompletesSetupStreamsAndReconnectsAfterBackground
```

The first set drives the selected lifecycle and dashboard pool with a byte transport and an
accelerated clock. The real-UI journey keeps the mounted chat, draft and keyboard through a proxy
blackhole and a held replacement open. The Builds journey creates real sessions, then resolves
its original canonical session row from the dashboard and revisits its installed app. Gateway catalog bounds are owned by
`runtime-registry-catalog.integration.test.ts`.

## Not here

Transport and wire models: [Core](../../Core/README.md). Shared presentation rules:
[presentation parity](../../docs/presentation-parity.md). Rendering of chats, settings and
dashboards: the feature modules under [`Sources/UI`](../UI/README.md).
