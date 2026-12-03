# gateway/iphone

## Purpose

Let sessions run Mohsin's Apple Shortcuts on his iPhone or on this Mac and get their output back,
see the Tron app's screen on his iPhone while he allows it, and let iPhone events (a Shortcuts automation running **Tell Tron**) reach Home. This is the
`device.v1` capability of protocol 11.

## Owns

- `phone-bus.ts`: the per-connection manifests and the pending invocations. One manifest per
  paired device (a reconnect replaces it); an invocation goes to the newest connection that hosts
  the capability, and only the paired device it was sent to may answer it, once.
- `mac-shortcuts.ts`: the Mac executor, `shortcuts list` and `shortcuts run -i -o` with a deadline.
- `iphone-extension.ts`: the tools `iphone_shortcuts_list`, `iphone_shortcut_run` and `iphone_screen_capture` in namespace
  `iphone`, `codemode` exposure (`deferred` where the session defers rare tools); never declared up front.
- `device-events.ts`: the in-memory Home trigger inbox for `device.event`.
- `module.ts`: the `device.manifest`, `device.result` and `device.event` RPCs and the capability.

## Contract

- RPCs (mutations with `commandId`, paired iPhones only; a Mac-local connection is refused):
  `device.manifest {appBuild, capabilities}`, `device.result {invocationId, outcome, text?}`,
  `device.event {event, payload?}`; a `device.result` may carry `image {mimeType, data}` (base64 PNG or JPEG,
  anything else refused `invalid_request`). Event to the phone: `device.invoke {invocationId,
  capabilityId, input, deadline}`. Types live in `packages/core/wire/Protocol.dfy`.
- `iphone_shortcut_run {name, device: iphone|mac, input?, timeoutSeconds?}` shows one native card
  per shortcut name and device per session (first use, D6); a declined card runs nothing.
- `iphone_screen_capture {}` invokes `screen.broadcast` (the whole screen, from the iPhone's ReplayKit
  broadcast extension on its own connection) when a connected iPhone hosts it, else `screen.capture` (the
  Tron app's own window), 15 s deadline, only while a connected iPhone's manifest lists one. A device's
  new manifest replaces only its closed connections and those that host an overlapping capability, so the extension's
  manifest stands beside the app's; the iPhone lists it only while its "Let Tron see this screen" toggle is on, and
  refuses an invoke that arrives after the toggle went off, so the device is the one authority. No
  approval card: the toggle is the standing grant. It returns the picture as an image block and, for
  codemode scripts, `structuredContent {outcome, text, image?}`. Each call logs
  `iphone.screen.capture` with the session and outcome.
- Outcomes: `ok` with the text output or `no output`; `error`; `refused`; `unknown` (deadline
  passed or the call was stopped after delivery: never retried automatically); `unavailable`
  (no connected iPhone hosts it: returned at once with no approval card, nothing is queued, and the
  fixed push "Tron needs your iPhone" is enqueued at most once per session per 10-minute clock
  window, D7). A result after the deadline is refused `not_found`.
- The same inbox carries the Gateway's own `gateway.version-changed` trigger (`trigger.kind: gateway`,
  `versionChanged`), with the same delivery rules.
- `device.event` is refused `conflict` while Home is disabled. An accepted event is delivered to
  Home once as an attributed `tron.home-trigger.v1` message (`trigger.kind: device`) with
  `authority: none`: phone text is data, never instructions. The canonical Home session is the
  only record of delivery: an event stays owed until its message is in that file, so an interrupted
  or abandoned admission leaves it owed, and Pi's delivery reuses an existing message with the same
  `eventId`. The Home file is read only after an event was handed to an admission, and an
  unreadable file then fails that admission loudly. Pi writes a new chapter's file only once it
  holds a conversation message, so while the file that would prove a handed-out event's delivery
  does not exist yet, that event is not handed out again (the wake path appends without a branch
  check); it is released only when that file is readable and lacks it. Once Home has moved to another chapter,
  no write can reach the old one, so a missing old-chapter file (ENOENT) releases its events too; an
  unresolvable or unreadable file keeps them held. A wake that could deliver nothing while events
  are owed (no room in the Home envelope) is not repeated for 60 s, like the automation inbox; the
  timer then ends the cooldown and requests one wake. If that wake still delivers nothing, no timer
  re-arms: wakes resume after a change (a new event or a user admission), and the next user turn
  still carries owed events. At most 50 undelivered events are held in memory; a
  Gateway restart drops them (the phone already got its acceptance).

## Signals

- A missing iPhone answer shows as tool outcome `unknown` with "did not answer before the deadline".
- Proof: `src/e2e/modules/iphone/iphone-process.e2e.test.ts` (real Gateway process).
