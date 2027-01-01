# Core (`TronMobileCore`)

## Purpose

The app's lowest layer: Gateway wire contracts, transport, pairing profiles, value models and
nonvisual support, built as the framework `TronMobileCore` that the app, the share extension and
the hosted test targets link.

## Owns

- `Gateway/`: `GatewayClient` (one authenticated WebSocket per connection epoch), protocol
  decoding (`GatewayProtocol`, `GatewayProtocolContract`), `SessionEventSynchronizer`, socket and
  bounded HTTP transports, [`GatewayEventHub`](Gateway/GatewayEventHub.swift) and its event stream,
  pairing profiles and their store, LAN pin and path snapshots. Typed RPC admission lives in
  [`GatewayResponseDecoding`](Gateway/GatewayResponseDecoding.swift); connection admission values
  live beside protocol identity, and the hub owns its diagnostic topic vocabulary.
- `Generated/Protocol.swift`: the protocol datatypes' tolerant decoders, generated from
  `packages/core/wire/Protocol.dfy` by `scripts/tron proof wire --protocol` (never edited;
  [Wire](../../../tools/proof/dafny2wire/README.md#wire)). `JSONValue.decodeWire` decodes a response with them;
  the app checks each type's invariants in a validator beside its consumer.
- `Models/`: wire-compatible value types grouped by authority (connection, session catalog,
  transcript, runtime, resources, workspace, terminal, automations, knowledge, notifications…),
  plus `JSONValue` and `ModelDisplayFormatting`. Chat projects admitted nested calls directly
  into `JSONValue` using the generated call fields and status spelling. Absent fields stay absent;
  explicit null arguments stay null. Only nested arguments normalize negative zero to match
  `wFormat`. Keep this mapping aligned with `NestedToolExecutionState.encode()`.
- `Support/`: `AppLog`, `ChatInteractionTrace`, `IOSClientDiagnostics`, `PerformanceSignposts`,
  `MonotonicClock`, `UUIDSource`, reconnect/recovery policies, `GatewayTimestamp`,
  `SharedContent` (share handoff), camera authorization, `ChatViewportMode`.
- `PrivacyInfo.xcprivacy` (Core reads UserDefaults).

## Contract

- **Module boundary.** The app is two Swift modules: the application `TronMobile` and this framework
  (embedded, loaded by the share extension from the app's `Frameworks/`, hence
  `APPLICATION_EXTENSION_API_ONLY`). A lower module cannot see
  a higher one: a Core file that reaches for State or UI fails to compile.
- **Foundation-only.** Core may import Foundation and nondrawing system frameworks (CryptoKit,
  Network, OSLog, Security, AVFoundation for camera authorization), never SwiftUI, UIKit,
  Observation or UserNotifications; `packages/ios-app/scripts/test-source-policy.sh` fails otherwise. Presentation
  stores, UI decoding and notification delivery live in the app target beside their consumers.
- **Access.** A declaration another module uses is `package` (`public` only for an outside
  consumer); every target sets `SWIFT_PACKAGE_NAME = TronIOSApp` in `project.yml`. Test-only
  declarations stay `internal` behind `@testable import TronMobileCore`. A type has exactly one
  owner: no duplicate copies, re-export shims or compatibility typealiases.
- **Checked sends.** In-app screen results and exact decision review responses use their original connection epoch. The app socket
  checks admission on the main actor in the same turn as URLSession submission. Refusal fails that
  request without disconnecting or retrying. Other socket implementations default to refusal.
- **Broadcast transport.** The ReplayKit grant checks for a bundle-scoped Keychain denial and
  pins the pass's persistent reference, profile and token at startup. It checks both items
  again before the socket handshake and every write. Denial, uncertainty or replacement
  permanently retires that grant. A frame belongs to one
  connection. Local retirement and submission are serialized, but the last cross-process
  Keychain check and URLSession enqueue are not atomic. Already submitted data cannot be
  withdrawn. This does not inhibit app capture or revoke Gateway invocations.
- **Transport.** Epoch ownership, deadlines, the shared ping grid, frame and `JSONValue` ceilings
  and decoding are specified in [Gateway connection and events](../docs/events.md). Bounded waits
  and cancellation close the socket before awaiting the operation, because URLSession callbacks
  need not honor task cancellation. `close()` bumps the generation and clears profile and token
  before its first suspension, so a late older close never erases a replacement connection's profile.
  The first reconnect after background retirement races one more dial of the saved endpoint if
  its handshake still has no answer after 1 s. Both share the transport-open budget. A terminal
  rejection from the saved endpoint stops the race. Only the winning authenticated socket can
  activate events or send RPCs. Later attempts use ordinary backoff without a second dial.
- **Event delivery.** One `GatewayEventHub` owns buffering, coalescing, epoch retirement,
  cancellation and stream completion for its client lifetime. `GatewayEventStream` construction
  is Core-internal through its explicit initializer; the backing hub stays file-private.
- **Requests.** Each request owns its send and timeout tasks through queued → sending → sent;
  failure after send begins is a local, non-Codable possibly-sent error the Gateway cannot forge.
- **Decision windows.** A Details tap requests a native lease once on the active
  presentation’s original profile and socket epoch. No mutation receipt or automatic
  request replay participates. The lease uses the original authenticated route for frames and cleanup.
- **HTTP.** Idempotent bodiless GET/HEAD (media, exports, live-view frames) share one long-lived
  session per configuration with per-task byte ceilings and no cache, cookie or credential storage;
  uploads, POSTs and DELETEs use a fresh session per request: CFNetwork may replay a reused
  connection after the server has closed it, surfacing `networkConnectionLost`, so mutations
  never share the reusable read session. Blob reads and upload staging are
  paired-profile operations, so a same-profile reconnect does not disturb them. Response bodies are
  bounded (64 KiB for API responses; media by the Gateway's advertised `limits.maxUploadBytes`).
- **Pairing.** Only `tron://pair` invitations with host, port and an 8–32-character one-time code;
  missing values and duplicate keys fail closed. `GatewayPairer` alone owns `POST /v1/pair`
  (responses ≤ 64 KiB). The device token goes straight to Keychain; profiles persist non-secret
  metadata only. Socket, upload and blob URLs are validated, so an invalid profile never opens
  transport.
- **Profile store.** One transactional boundary: atomic Keychain upsert before a single metadata
  commit, exact rollback on failure, corrupt metadata self-cleans; a malformed optional LAN
  field reads as absent. A missing token means unpaired; a Keychain that cannot be read yet (before first
  unlock) throws instead, so the profile stays paired and offline and the next foreground rereads it.
- **Share handoff.** At most 32 providers, 64 KiB per UTF-8 fragment and 128 KiB in total; prompts
  ≤ 192 KiB; `PendingShareStoring` rejects documents above 256 KiB and reports save failure, so the
  extension opens the app only after a successful write. One slot, cleared after confirmed send.
- **Display URLs.** Strict transcript decoding admits only the canonical forms the Gateway's WHATWG
  normalizer emits. DNS hosts pass regardless of label count; a host whose last label is a decimal or
  hexadecimal number must be a canonical dotted quad (four labels, no leading zeros), so shorthand,
  octal and hexadecimal IPv4 are refused rather than reinterpreted. Private, loopback, reserved and
  documentation IPv4 ranges stay blocked; IPv6 must be global unicast (2000::/3) outside
  2001:db8::/32, read by hextet value. Credentials (even empty), queries, fragments and local
  hostnames remain prohibited.
- **Models.** Model identity is always `(provider, id)`. Cross-file references are plain value
  composition; no model is a second cache or reducer. Wire records (snapshot, transcript, tool
  execution, extension activity and surface values) are the generated types themselves:
  they decode through `decodeWire` inside its corruption-error boundary and serialize through the
  generated `encode()`. Helpers are extensions beside their
  consumer. Client-only duration sample anchors stay outside the wire values: `SessionPresentationStore`
  owns tool anchors keyed by `toolCallId`.

`UpstreamErrorInfo` decodes disposable Gateway error classification beside the
redacted raw assistant error. Swift does not classify provider/HTTP failures;
missing metadata uses raw text as its last-resort presentation.

## Invariants

- Signpost and diagnostic metadata is limited to result codes, counts and bytes: never
  identifiers, paths, methods, filenames, model names, prompts, transcript content or terminal
  output.
- Typed decode failures surface as bounded `invalid_response` errors (method, category, sanitized
  coding path) before any presentation or diagnostic.
- Time and identity enter only through injectable `MonotonicClock` and `UUIDSource` values.
- Scripted test sockets hold no protocol, receipt or admission policy; `GatewayClient` stays the
  only decoder and client runtime.

## Entry points

`Gateway/GatewayClient.swift`, `Gateway/GatewayEventHub.swift`, `Gateway/GatewayProtocol.swift`,
`Gateway/GatewayProfileStore.swift`,
`Support/AppLog.swift`, `Support/ChatInteractionTrace.swift`.

When the upload cursor falls outside the in-memory log, `AppLog` reads both retained
segments afresh per batch. It splits lines inside each file’s byte buffer; only owned
strings survive the scan.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `gateway.rpc` | info on success, warning otherwise | An RPC diagnostic admitted into the incident store, such as the bounded `session.list` record: method, sanitized request ID, outcome, `durationMs`, `code`, profile |
| lifecycle incidents | info | Reconnect scheduling/attempt/failure, foreground/background and path changes with loop IDs; LAN/Tailscale race fields (`packages/ios-app/docs/events.md`) |
| `ChatInteractionTrace` | info, warning and error records in memory | 256-record, content-free ring with the `chat.` prefix, included by **Copy Logs** in Settings → Connections. Under pressure it drops unchanged `chat.composer.availability` repeats, then those samples, then geometry/viewport/checkpoint samples, then other info; `chat.context.begin`, warnings and errors go last |
| `operation.<name>` — names are `gatewayConnect`, `sessionOpen`, `sessionSync`, `sessionResync`, `receiptResolution`, `cacheLoad`, `cacheSave`, `chatProjection`, `firstReadyFrame`, `terminalAttachReplay`, `configurationSliderExpand`, `configurationSliderCollapse` | warning; error when the operation failed and the scene did not retire it | A signpost-measured operation (`PerformanceSignposts.swift`) ended at or above 250 ms, or was open when the scene backgrounded (`outcome=backgrounded`): `durationMs`, `itemCount`, `outcome` |
| `rpc.completed` | debug, memory only | Every RPC completion: `method`, `requestID`, `outcome`, `code`, `durationMs`. A successful `session.setModel` proves the phone got the receipt |
| `rpc.retry-after` | debug, memory only | A disposable read answered `busy` with `retryAfterMs` was waited out (≤ 10 s) and retried once (`GatewayClient.swift`): the phone's half of one `gateway.shed`; never for a mutation |
| `rpc.cancelled` | debug, memory only | A disposable read timed out or was cancelled after it may have been sent, so the phone sent a cancel frame: `method`, `requestID`, `durationMs`; never for a mutation |
| `gateway.connection` | info; warning for a failed handshake outcome; debug for an excused liveness probe | Each handshake stage (`queue-pressure`, `transport-open`, `hello-send`, `hello-receive`, `transport-race`, `liveness`, `transport`): outcome, IDs, `gatewayConnectionId`, `transportOpenMs`, `waitedForConnectivity`, `interfaces`, `transport` (`lan`/`tailscale` when both raced), `reason` (`lan_unreachable`, `lan_pin_mismatch`, `lan_denied`, …), close code |
| `gateway.client-work` | info; warning when the window had slow work | The event consumer's per-category/phase window: count, slow count, maximum and total duration |
| `gateway.response.invalid` | error | An `invalid_response` failure was admitted; only `code=invalid_response`, never the response |

## Verify

Core's real boundaries are the source policy and the fixture Gateway
([runbook](../docs/development.md#gateway-fixture-work)):

```bash
packages/ios-app/scripts/test-source-policy.sh   # Foundation-only imports and module sources
scripts/ios-gateway-e2e-test all                 # RealGatewayPiBoundaryTests: pairing, transport, reconnect
scripts/ios-gateway-e2e-test run-lan             # testRacesLanAndTailscaleLanes; needs a private LAN address
```

A wire-model change needs the matching Gateway test and the hosted journey that decodes it.

## Not here

Lifecycle, reconnect scheduling and every presentation store live in
[State](../Sources/State/README.md). How a type moves into the module is in the
[development guide](../docs/development.md#module-layout).
