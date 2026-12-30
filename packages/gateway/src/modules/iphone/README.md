# gateway/iphone

## Purpose

Let sessions run the user's Apple Shortcuts on their iPhone or on this Mac and get the output back,
see the Tron app's screen on their iPhone while they allow it, and let iPhone events (a Shortcuts automation running **Tell Tron**) reach Home. This is the
`device.v1` capability.

## Owns

- `phone-bus.ts`: the per-connection manifests and the pending invocations. An invocation goes
  to the newest connection hosting the capability. A paired device may answer a shortcut once,
  including after reconnect. A screen answer requires the original live connection and uninterrupted
  membership of the capability until the result arrives before its deadline. Withdrawal, displacement
  and disconnect settle pending captures as unavailable; regrant cannot revive them.
- `mac-shortcuts.ts`: the Mac executor, `shortcuts list` and `shortcuts run -i -o` with a deadline.
- `iphone-extension.ts`: the tools `iphone_shortcuts_list`, `iphone_shortcut_run` and `iphone_screen_capture` in namespace
  `iphone`, `deferred` exposure; never declared up front.
- `device-events.ts`: the in-memory Home trigger inbox for `device.event`.
- `module.ts`: the `device.manifest`, `device.result` and `device.event` RPCs and the capability.

## Contract

- RPCs (mutations with `commandId`, paired iPhones only; a Mac-local connection is refused):
  `device.manifest {appBuild, capabilities}`, `device.result {invocationId, outcome, text?}`,
  `device.event {event, payload?}`; only a screen `device.result` may carry `image {mimeType, data}` (base64 PNG or JPEG,
  anything else refused `invalid_request`). Event to the phone: `device.invoke {invocationId,
  capabilityId, input, deadline}`. Types live in `packages/core/wire/Protocol.dfy`.
- `iphone_shortcut_run {name, device: iphone|mac, input?, timeoutSeconds?}` shows one native card
  per shortcut name and device per session (on first use); a declined card runs nothing.
- `iphone_screen_capture {}` invokes `screen.broadcast` (the whole screen, from the iPhone's ReplayKit
  broadcast extension on its own connection) when a connected iPhone hosts it, else `screen.capture` (the
  Tron app's own window), 15 s deadline, only while a connected iPhone's manifest lists one. It refuses
  while an iPhone privately controls the Mac and shortly after, and once any private control has happened it
  asks the broadcast for `{fresh: true}`, a frame captured after the request, or a refusal. A device's
  new manifest displaces other connections hosting an overlapping capability, so the extension's
  manifest stands beside the app's; the iPhone lists it only while its "Let Tron see this screen" toggle is on, and
  refuses an invoke that arrives after the toggle went off, so the device is the one authority. No
  approval card: the toggle is the standing grant. It returns the picture as an image block and, for
  codemode scripts, `structuredContent {outcome, text, image?}`. Each call logs
  `iphone.screen.capture` with the session and outcome.
- Outcomes: `ok` with the text output or `no output`; `error`; `refused`; `unknown` (deadline
  passed or the call was stopped after delivery: never retried automatically); `unavailable`
  (no connected iPhone hosts it: returned at once with no approval card, nothing is queued, and the
  fixed push "Tron needs your iPhone" is enqueued at most once per session per 10-minute clock
  window). A result after the deadline is refused `not_found`.
- The same inbox carries `gateway.version-changed` and a busy Home checkpoint's
  `gateway.replace-refused` (`trigger.kind: gateway`). Only the latter has a
  [journal owner](../../admin/host-control.md) that can reconstruct it after restart.
  Neither a duplicate completion nor a journal rewrite re-arms a stopped wake. Startup
  can offer an unappended refusal again; canonical delivery in the approving chapter
  or any successor suppresses it, even if the turn stopped afterwards. Missing lineage,
  a disabled or re-designated Home, or a superseded attempt cannot authorize delivery.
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
