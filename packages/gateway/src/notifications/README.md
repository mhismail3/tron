# gateway/notifications

## Purpose

Push notification admission and the user-facing notification inbox: endpoint-scoped
push grants, durable intents, relay delivery and read state. Producers are
RuntimeSlot's automatic terminal and input-required alerts, the model's `notify`
tool and explicit lifecycle result notifications.

## Owns

`notification-service.ts` (`NotificationService`), `grant-store.ts`, `relay-client.ts`,
`notify-module.ts` (optional-owner descriptor), `tron-notify-extension.ts` and `push-seal.ts`.
Store: `state/notifications.json`, one bounded
owner-only version 4 document holding grants (each with its `sealKey`), pending intents, receipts,
revocation tombstones and the inbox (caps in `grant-store.ts`); the `notifications-v4` start-up
migration ([admin](../admin/README.md)) converts a version 3 document. It never stores raw
APNs tokens; secrets and message content stay out of RPC projections, logs and JSONL. The
three automatic-kind switches are Global settings (`notifications.push.inputNeeded|finished|waiting`,
default on, live, agent-changeable), resolved through the settings owner at each admission; the
document holds no policy.

## Contract

- **`notify({message})`** is the reserved first-party tool. The extension gets only a
  narrow enqueue closure: the model cannot choose a device, token, environment,
  topic, relay, request ID, priority, badge, payload or presentation policy.
- **Plain text.** `enqueue` converts every title and message to plain text (`plainNotificationText`)
  before bounding it, since iOS does not render markdown: paired emphasis and code markers (not
  intraword, so `2*3*4` and `__init__.py` survive; nested pairs included), fence lines, headings,
  quotes, list bullets and rules are dropped, `|`-delimited table rows become comma-separated cells,
  links keep their text and whitespace collapses. Text that is only markup becomes empty and is refused as `invalid_request`.
- **Admission** is persisted before dispatch, expires after `INTENT_TTL_MS` and returns
  `queued`, `suppressed`, `rate_limited` or `unavailable`; APNs acceptance is never
  called delivery. Capacity refusals create no intent or inbox row. Failure is
  diagnostic only and never fails canonical settlement.
- **Automatic kinds** (each gated by its resolved Global setting, default on): `ask` (Time Sensitive, input needed), `agent_finished` (a neutral
  terminal category) and `waiting` (Home's finished-results push).
- **Terminal alerts** fire only at Pi's final `agent_settled` at idle, never for
  retries, compaction, queued follow-ups or extension continuations
  (`agent_before_settle` is the last actionable boundary). RuntimeSlot matches the
  exact final run's canonical assistant and queues its one-line outcome (`outcomeLine`: the first
  non-empty plain-text line of the final text, or of the redacted provider error, behind a fixed prefix for
  limited, failed and unknown; `Stopped`/`Interrupted` alone; control characters become spaces; within
  `OUTCOME_LINE_CHARACTERS` and `OUTCOME_LINE_BYTES`); exact
  Gateway abort ownership wins. The dedup source is the assistant entry ID, else the
  invocation terminal receipt ID, else the operation identity. Admission follows the
  canonical terminal receipt: a receipt that exists only in memory after a failed
  append is never announced. Orderly shutdown of foreground work records
  `outcomeUnknown` and attempts one interruption alert. Best effort: process or Mac
  loss can drop an alert and restart never replays one.
- **Input required.** Every admitted semantic interaction (`select`, `confirm`, `input`,
  `editor`, form, including the `pi-ask-user` adapter's) emits one alert from
  `SemanticUIBroker` while pending, keyed by the interaction ID; it never delays the
  interaction. `notifications.push.inputNeeded` governs all of them.
- **Retry card.** `push_retry({reason})` asks for one exact native card (`intent: push-registration-retry`,
  digest over session and tool call). The Gateway writes nothing: approval resolves the request with
  `requested` and the approving iPhone alone rotates its rejected App Attest key and registers again, after
  its own connection, device and generation fences. A duplicate approval is refused at the answer boundary and
  never rotates. The App Attest key is per iPhone, so its card says every paired Mac uses the new key at its next registration. The result is
  "requested", never "registered"; nothing is persisted, so an app death after acceptance is best effort.
- **Automatic keys.** `notifications.push.inputNeeded|finished|waiting` are privacy-tapped: turning one on is
  a widening that needs the native card, turning it off is routine.
- **Presence.** A mobile subscription or local connection may publish
  `session.presentation.set` after sync: token-bound, revisioned, one per connection,
  visible leases expiring after `SESSION_PRESENTATION_LEASE_MS`. A clean close (1000), `session.close` or a hidden
  set ends a lease at once; a dropped socket holds it for a `RECONNECT_GRACE_MS` reconnect grace, ended
  early by the next set for that session. Present or held at observation (latched before receipt
  I/O) means a durable `suppressed` receipt with no intent, inbox row or quota charge.
- **Copy.** Terminal alerts carry the session title (an automation run's: the automation's name)
  and the exact machine/session route; titles drop the `[from: …]` relay header through
  `userFacingPromptPreview`. Preview-disabled grants replace agent text (`explicit`, `agent_finished` and `ask`, so decision
  alerts too) with fixed copy (`ask`: the input-needed line), and every title except `ask`'s and Home's with `Tron`, in APNs and the inbox alike.
  Notification titles carry no control characters. Home's "waiting for you" notice
  is `waiting`. The relay threads alerts by session (`thread-id`), sends `ask` time-sensitive and
  `waiting` passive.
- **Inbox.** `notification.inbox.list {filter: all|unread, cursor, limit 1–50}` orders by
  `createdAt` desc then `id`, with a keyset cursor `<createdAtEpochMs>.<id>`, the
  whole-inbox `revision` and total `unreadCount`. `notification.inbox.read` (one inbox
  or APNs request ID) is idempotent; `notification.inbox.readAll {through}` reads only
  rows at or before the cut. Retention evicts read rows before unread. Committed
  changes coalesce into one `notification.inbox.changed {revision, unreadCount}` within
  `INBOX_CHANGED_DEBOUNCE_MS`. A `queued` row proves durable admission only.
- **Opening reads.** A fresh visible presentation (not `session.open`, hidden or
  provisional) reads every unread row of that chat; for Home, of every chapter the
  Home ledger owns. Selection linearizes with admission under the store mutex; only
  captured IDs are retried on write failure. An explicit `notify` from a chat the user
  is viewing is delivered with its row already read. A migrated identity takes its
  rows; a fork or new session does not. Removing delivered iOS notifications is native
  work, not proven by an inbox read. The K3 `sessionNotifications` policy returns
  the existing service for these two kernel calls; it adds no persistence or retry owner.
- **Registration.** `push.registration.upsert|remove`. Upsert derives `deviceId`
  from the connection and takes an installation ID, endpoint-scoped grant ID/secret,
  the issuing relay origin, the iPhone's Show previews boolean and a required
  `sealKey {kid, publicKey}` (canonical base64url X25519 public key; `kid` is the first 8 bytes of
  its SHA-256, refused otherwise); an identical registration, `kid` included, writes nothing, and a
  rotated `kid` replaces the stored key. The key stays in the grant store, out of logs, RPC results
  and JSONL. `hello`/`system.info` carry
  `pushRegistrationRevision` so a phone re-registers after rotation. A grant from
  another origin or rejected by the relay is rotated by iOS through App Attest, never
  reactivated. Upsert, remove and `device.revoke` share one lane per device;
  revocation disables push before removing the bearer and keeps a tombstone.
- **Relay.** The origin comes only from maintainer-owned `config/PushService.xcconfig`
  (exact public HTTPS). Delivery uses `/v4/notifications` and revocation `/v4/grants/{id}`; every
  target is sealed with `sealPushAlert` (title, body, route and expiry: the agent text with previews
  on, the preview-disabled copy above with previews off) and the body is the relay's v4
  `{version: 2, notificationKind, interruptionLevel?, requestId, kid, sealed, expiresAt}`, with no text,
  so alert content is end-to-end encrypted between the Mac and the iPhone. No category/action metadata,
  no redirects, a `TIMEOUT_MS` deadline, `REQUEST_MAX_BYTES` request and
  `RESPONSE_MAX_BYTES` response bounds, HMAC over method, path, timestamp, request ID and body hash.
  Transient outcomes retry with the same request ID after the relay's `retryAfterSeconds`
  (else the schedule in `notification-service.ts`) until the intent expires; ambiguous ones are terminal.
  Relay `invalid_signature`/`installation_unavailable` invalidate the grant. The relay
  owns the per-device backstop ([push relay](../../../push-relay/README.md); ask and explicit
  notify skip the daily cap); `rate_limited` is terminal. The Gateway adds no quota.

- **Seal** (`push-seal.ts`): `sealPushAlert` is HPKE base mode (RFC 9180)
  DHKEM(X25519, HKDF-SHA256)/HKDF-SHA256/ChaCha20-Poly1305 from `node:crypto`, info `tron-push-v1`.
  AAD is u16-length-prefixed `tron-push-v1`, kid, requestId, notificationKind, interruptionLevel (or
  empty) and the u64 big-endian `expiresAtMs`. Plaintext is version byte 1, u16-length-prefixed UTF-8
  title (≤256 B), body (≤512 B), sessionId (≤160 B), machineId (≤256 B), then `expiresAtMs`, then the
  Decision Center target: one byte (1 for a decision push, else 0) and a u16-length-prefixed decision
  id (≤64 B, empty for the digest), zero-padded to 1,280 B. An opener that stops after `expiresAtMs`
  ignores the target and a sealer that omits it leaves zeros (no target); output is enc ‖ ciphertext, always 1,328 B. A field over its bound throws. The
  [fixture](../../../protocol-fixtures/push-seal.json) is the cross-platform vector the iPhone opens.

## Invariants

- The inbox is canonical for content, route, delivery outcome and read state; the iOS
  cache is a disposable projection.
- Reads never write the document unless a row actually changed.
- Home task results are delivered by Home's wake inbox, with at most one advisory
  push ([Home tasks](../modules/home/tasks.md)).

## Entry points

`NotificationService` (admission, inbox, registration); `NotificationGrantStore`; `PushRelayClient`;
`notify-module.ts` implements call-time `runTerminal`/`interactionRequired` kernel hooks.
[gateway/run](../sessions/README.md) retains presence sampling, task-worker skip and waiting episodes.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `notification.inbox.read_failed` | warning | Session read state could not be persisted; unread state is kept in memory only |
| `notification.push.refused` | warning | Admission refused at the bounded pending-intent capacity: `kind`, `outcome=refused`, `reason=pending_capacity` |
| `notification.push.failed` | warning | Relay delivery ended non-accepted: `kind`, `outcome=failed`, bounded `reason` |
| `notification.push.rate-limited` | info | The relay refused one request at a device cap: `kind`, `outcome=rate_limited`, `reason` (`daily_limit`, `hourly_limit`); never retried blindly |
| `notification.inbox.list` row `title`, `sessionId`, `isUnread` and whole-inbox `unreadCount` | RPC projection, no log | For a Home row left unread after opening a completion, compare the rows' session identities: two Home chapters can differ. A synchronized opening reads the ledger-owned Home rows in its cut; `notification.inbox.changed` carries the committed count |

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/notifications/notification-inbox.integration.test.ts \
  src/e2e/sessions/runtime-terminal-notifications.integration.test.ts src/notifications/push-seal.test.ts \
  src/e2e/notifications/notifications-queue.lock.integration.test.ts
```

`runtime-terminal-notifications.integration.test.ts` drives a local fake relay and the
real mobile open/sync/visible journey, writing
`test-results/runtime-terminal-notifications.integration.json` and
`test-results/home-title-payloads-{preview,redacted}.json`. Behavior lock: the
`src/e2e/notifications/notifications.push.lock.integration.test.ts` journey (terminal and
input-required pushes at the relay boundary, presence suppression, the task-worker skip), which
runs on demand. After initial open/sync, the lock asks the real runtime to publish
its idle snapshot and requires that ordinary `session.snapshot` at the phone before
admitting work. The failed-run step holds the phone's real socket writes through
terminal ownership retirement, then requires an idle `session.rebaseline`. Both
null-blocker paths are pinned: terminal snapshots may all supersede unsent state,
so neither path relies on compression completing before receipt I/O.

## Not here

- The relay service and App Attest: the relay package and iOS.
- Exact in-chat change review: [settings contract](../../docs/settings-contract.md#native-review).
