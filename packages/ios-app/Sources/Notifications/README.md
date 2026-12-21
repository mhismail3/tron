# Notifications

## Purpose

Remote alert registration through Tron Push, opening sealed alerts, notification taps, and the
Gateway-backed notification inbox.

## Owns

`AppDelegate`, `PushNotificationCoordinator`, `NotificationInboxCoordinator`,
`DeliveredNotificationRead`, `SealedPushAlert`; the `TronNotificationService` extension
(`NotificationService/`) is its only other host.

## Contract

- **Registration.** Only after a Gateway profile exists; the user's permission decision is
  authoritative and denial never blocks pairing or chat. The app obtains an opaque APNs token,
  proves its signed Development or Release identity to the fixed Tron Push origin with App Attest
  through the relay's v4 routes (the challenge names the App Attest key and route), and transfers only
  the returned endpoint-scoped installation grant to the authenticated Gateway, with the public half of
  that grant's seal key as `sealKey {kid, publicKey}`. A grant records the relay origin, route and seal
  `kid` that issued it; a mismatched or keyless (v3) grant, or one whose seal key is missing, is
  replaced through the Worker, never transferred. v4 does not know an App Attest key attested only on v3,
  so that key's first v4 assertion is refused and the phone attests a new key, spending the launch's one
  automatic rotation. A Gateway whose relay origin differs is treated as unavailable.
  The stored registration acknowledgement is dropped before a register request is sent, because a
  lost response may mean the Gateway already removed the grant; a re-allowed permission re-registers.
- **Retries.** One bounded, profile-generation-owned operation: a fresh challenge and proof per
  attempt, two backoffs for timeouts and retryable 5xx, no commit across a profile or token change.
  Every key rotation goes through `rotateInvalidKey`, which spends the one automatic budget. A relay 401
  is classified by its `reason` (`RelayRefusal`). Only `unknown_attestation_key` (the relay holds no
  usable installation for the key) or an assertion's typed `DCError.invalidKey` rotates, and only while
  the budget is unspent; once it is spent, the current key is marked rejected and the attempt stops
  (`stoppedRejected`, or `stoppedInvalidKey` for `DCError.invalidKey`), so the agent-requested card can
  offer a fresh key. A challenge reason (`challenge_mismatch`, `challenge_expired`, `challenge_replayed`)
  retries once with a fresh challenge and the same key, then stops. Any other or missing reason stops with
  the key kept: a new key cannot fix a proof-parsing or signature check (the relay finds the installation by
  key ID, which is the attested public key's hash, so a failure there is a data or verifier mismatch), a
  stale assertion counter, or `invalid_relying_party` (an app identity mismatch every key of this app
  shares). A registration that
  starts with a flagged key rotates it only while the budget is unspent, and the card rotates once; both
  spend the budget. There is one automatic key rotation per app launch; success never re-arms it. Every
  later rotation in that launch requires an approved card. Other rejections stop without credential
  churn; APNs tokens are preserved. Registration reconciles on connection, foreground, profile,
  permission and token changes; Worker failure leaves it pending.
- **Agent-requested retry.** A `push-registration-retry` card (`ChangeReview.intent`, shared native change
  card) rotates the rejected key only on the iPhone that approves it. `PushRegistrationRetryApproval.approve`
  captures a `PushRetryFence` (the answering connection: selected profile, machine, runtime epoch and
  lifecycle admission from `AppModel.pushRetryConnection`, the device, and the registration generation)
  before the answer. It refuses without answering when the coordinator is not on that connection. After the
  Gateway accepts the answer it re-reads the connection and calls `retryAfterApprovedCard`, which refuses if
  anything changed. The Gateway request is then only "requested"; registration success is not claimed. Nothing
  is persisted: an app death or a lost response after acceptance loses the effect (best effort, no replay).
  Duplicate approvals are refused at the answer boundary and never rotate. The approved attempt does not
  re-arm the automatic budget. The key is per iPhone, so the card says every paired Mac uses the new key at its next registration.
- **State.** There is no Push screen. Every registration stage change is recorded as a `push.registration`
  app-log event (outcome = stage label), which reaches the uploaded diagnostics log; a relay refusal's
  "Stopped: rejected" event also carries `status=<HTTP status>` and, when the relay names one, its
  `reason=<code>` (lowercase letters, digits and `_`, at most 64 bytes); retry after a stop is
  the agent's `push_retry` card.
- **Seal keys.** A profile's grant carries one CryptoKit `Curve25519.KeyAgreement.PrivateKey`: a
  replacement grant reuses the current grant's key while it loads, otherwise a new key is created. It is
  stored as one
  generic-password item per `kid` (unpadded base64url of the first 8 bytes of SHA-256 of the raw public
  key; service `com.tron.push-seal.v1`, `PushSealKeychain`) in the access group `com.tron.push-seal`, which
  only the app and the Notification Service Extension hold (the Broadcast extension keeps
  `com.tron.shared`), `AfterFirstUnlockThisDeviceOnly`. The grant
  stores only the `kid`. A new key is deleted only when saving its grant fails; otherwise keys are kept
  (rotation and deletion: #2958).
- **Sealed alerts.** Every alert is sealed by the Gateway to this iPhone's key, so alert content is
  end-to-end encrypted: the relay and APNs see only the kind, level, request ID, `kid`, expiry and a
  fixed-size blob. A relay v4 alert arrives with `mutable-content` and the relay's per-kind generic
  title and body. The `TronNotificationService` extension (bundle `com.tron.mobile[.beta|.testhost].NotificationService`;
  entitlement: only `keychain-access-groups` `com.tron.push-seal`; links CryptoKit, Security and
  UserNotifications, not `TronMobileCore`) compiles `SealedPushAlert.swift` from this module. It
  loads the private key named by `tron.kid`, rebuilds the AAD from the clear `tron.{kid, requestId,
  kind, level, expiresAt}` and opens `tron.sealed` with CryptoKit HPKE (the Gateway's
  `push-seal.ts` layout). Both outcomes first drop any clear `sessionId`, `machineId` and thread
  identifier and `decisions`, so a route comes only from the sealed plaintext. An open alert gets its title, body,
  `threadIdentifier` = session and `userInfo.sessionId/machineId`, so tap routing and delivered reads
  treat it like any routed alert, plus `userInfo.decisions` (`{}` or `{id}`) when the plaintext names
  the Decision Center target.
  Any failure, an alert at or past its sealed expiry, or `serviceExtensionTimeWillExpire` delivers
  the relay's generic title and body with `userInfo.tron.fallback` = `payload`, `key`,
  `keychain`, `open`, `expired` or `timeout`. A fallback alert carries no route: tapping it opens
  Tron, and delivered reads skip it. On every scene activation the app counts delivered fallback
  alerts it has not yet counted in this process, by reason, as `push.decrypt-fallback` events.
- **Secrets.** App Attest keys, token bytes and grants use a Keychain namespace separate from Gateway
  credentials; an unreadable Keychain document is never overwritten with an empty one (push fails
  closed while the Gateway stays usable). The app shows no push credential state and accepts no relay URL or push
  credential from settings.
- **Alerts.** No badge, background fetch or notification approval actions. Exact changes
  are reviewed in the shared in-chat native card. The bundled `tron-notification.caf` sound; ask pushes are Time
  Sensitive (entitlement in every build configuration). A foreground synchronized chat's
  presentation lease suppresses its own agent-terminal alert at the Gateway. Input needed,
  Finished and Waiting are Global settings the agent changes; the app sends no policy with
  `push.registration.upsert`.
- **Icon.** iOS owns the small app icon in system notifications; there is no per-notification
  theme color or icon override in Tron's payload. Theme selection uses bundled alternate app
  icons through UIKit, not a notification extension or communication-avatar workaround. Apple
  documents system-scaled notification icons, but not alternate-icon cache refresh timing;
  neither new nor already-delivered notification parity is guaranteed. Device validation is
  separate from simulator app-icon previews. See [Apple icon guidance](https://developer.apple.com/design/human-interface-guidelines/app-icons)
  and [alternate-icon workflow](https://developer.apple.com/documentation/xcode/configuring-your-app-to-use-alternate-app-icons).
- **Delivered reads.** A synchronized chat becoming visible captures a native delivered cut,
  matching admitted machine/session routes at or before that visibility. Home membership comes
  from `home.chapterList`, not dashboard names or rows; a failed ledger read never widens cleanup.
  Profile, connection and presentation currency fence native reads and removal. Only captured
  request IDs are removed, leaving other routes and later deliveries intact. This is native presentation cleanup, not proof of canonical inbox
  persistence: the Gateway's independent captured-ID read retries remain authoritative.
- **Taps.** Admission rejects partial, oversized or non-opaque routes, resolves the machine only
  against a paired profile, marks the inbox row read without delaying navigation, and joins an
  in-flight same-profile reconnect at transport activation. A tap on the chapter the Gateway's
  `home.status` names opens Home itself, which sends through `home.prompt`. A tap for the presented
  conversation keeps that chat; any other target mounts only after the presented chat retires, so
  its restoring open never contends with the target. A tap from Automations or Artifacts switches
  to Sessions first. A tap carrying an admitted `decisions` target opens the Decision Center sheet
  instead of a chat, its `id` card raised to the front when still open. A background or cold tap is held in memory only, never persisted.
- **Inbox.** `notification-inbox.v1`. `NotificationInboxCoordinator` keeps a bounded projection of
  two server windows per profile (`all`, `unread`, the latter the server's own page), merges
  refreshes by id so loaded older pages and keyset cursors survive, and pages each window through
  its scroll sentinel. Mark Read sends each profile a `readAll` cut at its newest shown row; opening
  a synchronized chat acknowledges that chat's rows (all of Home's chapters for Home). Kinds:
  `agent_finished` (neutral "Agent finished" for every terminal outcome) and `waiting`. No
  pull-to-refresh; `notification.inbox.changed` drives updates and a failed read keeps rows. The
  sheet's loading pulse is only for the inbox's first windows: once any profile's window is shown, a
  refresh (even of an empty Unread window after Mark Read) keeps the settled rows or empty state.

## Invariants

- Settings and logs never expose origins, identifiers, tokens, proofs, grants, response bodies,
  certificates or bindings.
- Gateway list pages and command receipts are the inbox authority; there is no client read mirror.

## Entry points

`PushNotificationCoordinator.swift`, `NotificationInboxCoordinator.swift`, `AppDelegate.swift`,
`DeliveredNotificationRead.swift`; `SessionPresentationStore`'s synchronized visibility callback.

## Signals

`push.registration` app-log events, one per stage change. `push.decrypt-fallback` (warning,
outcome = reason, count) when delivered alerts fell back to generic content.

## Verify

```bash
scripts/validate-push-service-config.sh config/PushService.xcconfig
```

Registration tests inject notification, App Attest and HTTP seams; seal keys use the real Keychain,
whose group the test host holds through `TronMobileTest.entitlements`. `SealedPushAlertTests` opens
the Gateway-sealed [protocol fixture](../../../protocol-fixtures/push-seal.json) through that group and
checks the `key`, `open` and `expired` fallbacks; it does not run the extension process. Delivered-read tests use real
Notification Center local deliveries and production chat visibility over a fixture Gateway;
`HostedDeliveredNotificationFixture` owns exact-ID cleanup. Neither suite proves APNs delivery.
`TRON_PUSH_SERVICE_ORIGIN` is shared with the Mac payload, so a change installs the Mac first.
Before shipping an identity, check its signed entitlements, pair a physical device, rotate its
token by reinstalling, and verify revoke, offline retry and the `push.registration` events in exported diagnostics.

## Not here

The inbox sheets: [Settings](../UI/Settings/README.md) (`NotificationInboxView`). The relay: the
relay package.
