# gateway/display

## Purpose

Visual results in chat: the first-party `display` tool and its artifact store,
read-only browser and native live viewing, and nested-call presentation.

## Owns

`tron-display-extension.ts`, `display-contract.ts`, `display-artifact-store.ts`,
`browser-live-view*.ts`, `browser-live-cdp.ts`, `browser-tool-reference.ts`,
`native-live-view.ts`, `nested-presentation-extension.ts` and the capture/computer
extensions, including `computer-contract.ts`. Native capture qualification: [native tool
settlement](../../docs/native-tool-settlement.md).

## Contract

**Pure wire values.** [The L1 contract](../modules/display/contract.ts) owns the
projection/artifact/live-view descriptors, kind vocabulary and schema/capability
constants. Protocol consumes that contract directly; admission, provenance,
stores and live-view lifetime remain here. The module-host hooks are the existing
consumer operations, not a second display service port.

**Display descriptors.** `display-modules.ts` owns `DisplayOwner` and display/native-capture
metadata. Composition supplies its shared store, live views and lazy native session reads;
Display reads only disposal and canonical `ToolReferences`, not the Run implementation.
Native capture remains absent without live views. Transport consumes the owner directly.
The display projection also admits canonical artifact/live-view references in one scan;
runtime slots cache its result only for the exact current session and leaf. Successful direct
native displays retain their entry IDs in this cut. Decision viewers additionally require an
exact window registration, the original ready client and an open decision revision at admission,
frame acquisition and lease sweep. Losing that scope closes only its viewer, not other observers.
It also admits each extension load with a display-owned session/generation/token scope;
extension attribution consumes that scope without depending on the live-view registry.

**Computer descriptor.** `computer-module.ts` owns `tron-computer` metadata and
its per-session extension. Availability remains Mac-only, sampled when the
runtime requests its extension; session identity is read at each operation.
Each extension load has a Cua session and Locked use turn. The module shares one
execution fence across all loads, including inherited child tools. Non-help
`computer` calls and whole `chrome` operations reject contention without queuing.
Only a native approval wait yields the fence: any intervening operation invalidates
that approval, even if it has already finished. The operator still rechecks the
target. Switching load or tool invalidates Cua observations and Chrome snapshot
refs; Chrome also binds refs to the tab and bridge connection.

Stop revokes further dispatch, not effects already sent. Each operation keeps its
Gateway work handle until its underlying adapter promise settles, even if Pi
abandons the waiter. A late reply cannot advance the operation or publish success.
No operation is automatically replayed. A deadline, disconnect or killed Cua CLI
can leave an unknown effect: retiring the Gateway call does **not** prove Chrome
or the Cua daemon idle. A [durable dispatch claim](../machine/README.md#computer-execution-recovery)
keeps conflicting input blocked across Gateway restart. Neither fence covers
managed browsers, capture or other processes, or grants controller authority.

**iPhone hand-off.** Two targets share one offer, sheet and fence. Only a top-level tool call
offers (a call made from codemode is refused before anything is offered), and the call emits a
`details: {handoff: "ready", offer, guide}` partial update once the offer exists; `offer` is a fresh
generation for that tool call. Both tools require a top-level `guide` with the task/page (`task`),
`action` (Tap or Scroll), exact `target`, visible `landmark`, stopping condition (`until`) and what
Tron will verify and continue (`resume`). Use only public labels, never URLs or private data. The
Gateway checks these before binding and renders one four-line guide for this generation. Hand Back
requires a new observation; it does not confirm the requested result or authorize repeating input.
Until someone takes over, `computer.handoff.view` serves paired iPhones
read-only frames of the offered target (Chrome through the bridge's passive `peek` with the offer pin, a
`captureVisibleTab` of the already active tab; native through the window checks below, never waking
Locked use); its captures accept no input, and any other session, tool call or generation, or an
offer someone has taken over, is refused, so a stale or wrong viewer stays read-only. Home offers too (`computer`
is a default Home tool, `chrome` a deferred one) and so do delegated workers; the iPhone opens the
offer from that chat or its one live invitation. The bound tool posts the invitation itself (or uses
an explicit invitation for this offer); there is no separate approval (`modules/decisions/README.md`). Agent `display` live views and Decision
Center `native_live` windows are never bound to an offer: Native Host catalog handles are opaque and carry no pid or window id on the Gateway, and a
managed browser is not the user's Chrome, so those viewers stay read-only. `chrome` action `handoff` offers
the active Tron tab without activating it (`machine/chrome-handoff.ts`). The offer pins its window,
group, top document ID and HTTP(S) origin. Previews check that pin before and after capture. A
new document, even at the same URL, cannot inherit the offer. This is a target check, not secret
entry or post-return isolation. Only after Take Over does the first frame re-check the pin, wake Locked use
through Cua, focus the window with the bridge's `prepare` and verify the private, read-only
`binding {tab}` (unique purple group, active tab, focused window and document, top document id,
URL and geometry, sampled twice) plus Cua's pid and window id, whose process must be Google Chrome
signed by Google's team (`machine/app-identity.ts`). Preparation runs once: a different active tab,
another owner of the window or any failure refuses, never retargets, and later frames refuse too. `computer` tool
`handoff` requires an unbroken run of native calls from this load. It binds the window last observed by `get_window_state`
(`machine/native-handoff.ts`) and clears that observation, so another offer or action needs a
new one: pid, window id, app name and frame from `list_windows`, on screen, layer 0, with a
known stacking order. Its process must be an app bundle whose signature `codesign` verifies
against `anchor apple generic` (Apple, Developer ID, App Store or Apple Development
certificates; never ad hoc or self-signed), with its bundle id matching `Info.plist`; browsers by bundle id
or by declaring an `http`/`https` URL scheme are refused (they go through `chrome`), and any
unverifiable identity is refused. Each offer is under its tool call id (`computer-handoff.ts`)
and the call waits; an offer no iPhone takes within 5 minutes ends as `expired`. Only Hand Back
returns success. A lost iPhone connection or a lapsed 15 s lease (the app went to the background,
for example to read a second factor) ends input at once and pauses the offer for 2 minutes: the agent
stays excluded, nothing is replayed and Locked use is not woken again; only the same iPhone's explicit
Take Over resumes it, and every input then needs a frame taken after the resume, revalidating the same
target. A device revocation (also while paused), Stop, an input in flight at the loss, the cap or the
pause running out end it. Every ending other than Hand Back (Stop, cancellation, expiry, a lapsed pause) aborts the agent's turn (only while that turn is still current) and refuses
that chat's `computer` and `chrome` calls until its next turn. Only an unclaimed expiry marks the
originating turn's abort signal. The SDK message-end hook gives that aborted assistant message the
five-minute explanation before live delivery and persistence; it never starts another turn.
After a Chrome hand-back the chat's
next Chrome action must be a successful new snapshot of the handed tab (observations excepted),
unless a new tab list from that chat shows the tab gone;
after a native one the Cua observation is already stale. A paired iPhone that takes the offer
(naming that tool call) reserves the shared fence as registered Gateway work, so every agent
`computer`/`chrome` call in every load refuses, `native_capture` catalog/view and
`iphone_screen_capture` refuse during control, for any capture that overlapped it and for 3 s
after; once any private control has happened `iphone_screen_capture` asks the ReplayKit broadcast
for a fresh frame (presented and delivered after the request on the host clock, within 2 s) or is
refused. Stop, drain, the iPhone connection closing or its device being revoked end control at
once. Taking over closes every live viewer lease (`browser_live`, `native_live`, decision windows;
earlier viewers and other devices) and stops its observer, and new leases are refused until control
ends; a viewer opened afterwards starts a new observer, so every frame it sees was captured after
control ended. Take Over also aborts all pending offer previews across chats. A preview that overlaps
control is discarded even after Hand Back, and previews stay blocked through disconnect pauses. Unrelated views close too. The shield and the revocation of a paused offer go through the
Gateway's live-view registry, which every Mac Gateway has; without it a paused offer still ends when its
pause runs out. Each frame is the bound window as a JPEG (at native size, scaled down only past 1440 px, under 600 KiB, `sips`); a native window's frame is captured without an accessibility tree (Chrome's still needs one for its page area): the frame needs only the PNG and its `capture_id`, which a screenshot-only read still publishes, and it skips an AX walk that can take its full budget on a busy app. Input is
pointer-only: taps and one-axis scrolls in frame pixels, each naming and consuming the latest
frame's capture. There is no keyboard input: the pinned Cua driver's `type_text` can fall back to
process-wide key events and `press_key` refocuses then posts, so delivery to exactly one field is
not proven; text and keys are not part of the wire contract and are refused before dispatch.
Before every frame and input the Chrome target re-pins tab, window, group, document, URL and
geometry, requires exactly one on-screen Chrome window with the same pid, window id and frame,
and accepts taps only inside the single AX web area whose size and bottom-right edge match the
binding's viewport in screen points. The web area may come from Cua's actionable `elements` or its
display-only `observations`; it needs `truncated: false`, no `observations_truncated`, well-formed
frames and exactly one `AXWebArea` across both lists (side panels, DevTools and toolbars are
refused). A frame without one is sent with `interactive: false`: the iPhone shows it view only and
refuses taps, while Stop and Hand Back still work. The native target re-checks the same pid, window
id, app name and frame, on screen
and not covered: any on-screen window with unreadable bounds, or intersecting it at the same or a
higher z_index, an unknown z_index or a positive or unknown layer, refuses. Coverage is only what
the pinned Cua `list_windows` reports (layer 0 windows and selected panels); other overlays are not
seen, and Cua sends clicks and scrolls to the window's pid and window id, not a screen point, so
nothing here proves what was on top at dispatch. A tab switch or
window change seen after an input, or a driver failure after dispatch, reports the effect as
unknown. Click and scroll delivery are not proven live either; the window rechecks are not atomic
with dispatch. The 15 s lease pauses during an input; the fence is released only after an in-flight
input settles. Hand Back drops a pending frame and, before releasing the fence or acknowledging return,
rechecks the bound window or Chrome pin. It verifies target identity, not the user’s intended effect;
the resumed agent must observe again. Failed verification, revocation during return and unknown input
end control without continuation. Phone
control uses the agent turn's Locked use lease: Cua may wake the Mac while
binding the offer and once more for the takeover's first call, never from later polling. A Mac
that locks again ends control as `locked`, also when the lock is seen just after an input was sent
(reported as "may have been sent" and never retried); a later unlock does not revive it. Locked use
has no lease identity the hand-off can observe, so a lock and unlock between two polls is not
detected. Control ends as `timeLimit` 10 minutes after
takeover however actively the iPhone polls; either needs a new offer and takeover.
`computer-handoff-rpc.ts` serves
paired iPhones only (`computer-handoff.v2`, offered on a Mac Gateway):
`computer.handoff.view` `{sessionId, toolCallId, offer}` (a read), `computer.handoff.start`
`{sessionId, toolCallId, offer}`, `computer.handoff.frame` `{controlId}` (a read,
so frames never enter command receipts), `computer.handoff.input` `{controlId, input}` and
`computer.handoff.end` `{controlId, reason}`, decoded by the generated `ComputerHandoff*` wire
types; a repeated command id returns the stored outcome without dispatching. An input returns its
outcome as soon as it is known and then captures the next frame under the same exclusive control;
the next `computer.handoff.frame` within 2 s takes that capture instead of starting another, so the
frame never enters the input's receipt; any refusal of an admitted call drops that capture, so the next frame is fresh and bound. A native
window's post-input capture skips only its leading visibility check, and only when the input's own
trailing check (identity, bounds, occlusion) just passed with no other target operation in between; it
still checks again after capturing. Every other frame, view and Chrome capture checks before and after. Inputs during that capture are refused as not queued, while
Hand Back and Stop end control at once and abort it. Each call logs
`computer.handoff` with `<op>:<outcome>` and its duration in ms, never frames or captures; the
outcome of a console refusal is its cause (`mac_locked`, `display_asleep`), and only completed
views and frames log at debug. A view never wakes a locked Mac: after Locked use relocks idle under
an offer, views are refused `mac_locked` until Take Over, whose first frame wakes it once.
AX frame coordinates and z-order semantics are taken from the pinned driver's source, not proven
live.

**Display results.** `display` advertises `display-artifacts.v1` and persists one
ordinary `tron.display.v1` tool result in canonical JSONL: bounded title, caption,
alt/fallback text, content kind, requested `sheet`/`inline` surface, and an
opaque artifact or public HTTPS URL — never paths, bytes, credentials or coordinates.
The Gateway validates the closed shape into a typed transcript field; lookalikes stay
ordinary output. Project sources are visible paths relative to the trusted workspace
(no hidden components, traversal or symlinks), opened no-follow, hashed while copied,
descriptor identity kept through publication; recognized types must pass magic and
UTF-8 checks. Public URLs are credential-free HTTPS without query or fragment, never a
local, private, reserved, link-local or multicast address; the Gateway never fetches
them. The tool's snippet and the `display-and-computer` skill ask for proactive, honestly
labelled visuals and prefer `inline` for bounded images; that is guidance, not a transport default.

**Canonical v1 validation.** The fixed eligibility arrays and wire enum include `floating`
for exact validation of persisted results and cached transcripts. This is not a tool option
or UI destination. Only eligible inline requests render inline; all others open sheets.
Signed browser receipts retain their authenticated automatic bit but never present UI.
Retire these v1 fields only with the canonical data and protocol transition in #3012.

**Markdown images.** The first 16 distinct standalone image targets may snapshot visible relative PNG/JPEG/GIF/WebP children beneath the document directory, at most 25 MiB combined. Refused or missing targets count toward this bounded scan. The canonical `markdownImages` mappings contain destinations and ordinary immutable artifact descriptors, not filesystem authority. Missing/refused children stay unavailable; no remote fetch, traversal, symlink or lazy source resolver is admitted. Projection reference collection includes children for exact-branch reads, fork/rekey, restart reconciliation and deletion. [Rendering contract](../../../ios-app/docs/display-artifacts.md#markdown-images).

**Artifact store.** `DisplayOwner` coordinates one durable store constructed by
composition, separate from the transient `BlobStore`. Its traced lane admits reads and
session removal; Core supplies live deletion/membership facts and one exact-leaf reference
cut. Storage initialization remains parallel with blob initialization; it runs read-only artifact
checks up to four ahead and applies their outcomes in directory order, rechecking an entry when an
earlier deletion or permission repair followed its check, and removes orphan objects last. Then loaded-runtime
ownership reconciliation is awaited through the projection policy. Maintenance reads fresh
catalog membership, and rekey grants complete before identity commit. Store internals own: random logical IDs over immutable SHA-256 objects, session
owner links that survive restart and pass to a fork before its identity commit.
Ownership reconciles against the complete JSONL tree (abandoned branches keep theirs);
deletion and catalog maintenance drop links, objects go with the last owner and
reader. Bounds: item/type bytes, logical bytes and count, concurrent ingestion and
readers, owner fan-out, a 1 GiB filesystem floor. A read also needs the ID on the
exact active branch. Downloads: one inclusive byte range (416 when unsatisfiable),
stable ETag, `nosniff`, never in WebSocket snapshots. Missing or corrupt objects stay
explicit unavailable displays with text fallback. Ingestion synchronizes canonical
object bytes before their first retained metadata publication, including an unreferenced
object left by an interrupted attempt. A retained object is reused without synchronizing
the discarded duplicate staging inode; each new artifact still durably publishes metadata.
Trusted store callers can retain a granted, digest-matched inode in their own staging
path without learning the canonical path. The caller syncs its destination directory;
EXDEV leaves no link and requires the caller's durable copy publication. Ownership
revocation unlinks Display's names, not another store's independently retained bytes.
Maintenance durably publishes changed metadata only for surviving owners or readers.
For artifacts with neither, it closes read admission, removes the directories under
its mutation lane, and synchronizes their parent once before returning (also after
partial failure). It never synchronizes empty metadata just to erase it immediately.

**Browser live view** (`browser-live-view.v1`). `agent_browser` stays the only
automation owner. Its `get cdp-url` result carries an opaque `browser_live` source that
`display` consumes without connecting; live sources open in Computer. Authority is the nonreplaceable `builtin:agent-browser` factory backed by the
pinned, digested native artifact and engine. User Git/npm browser packages
cannot replace that owner. Native launch records validate the actual loopback listener,
process start identity, profile and issued launch nonce before attachment.
Only an explicit `get cdp-url` result from that builtin admits a view; lifecycle
metadata, `open` and raw endpoints grant nothing. The adapter seals the descriptor to
the tool call and session with an ephemeral key; copies grant nothing. Noncanonical
endpoints are rejected. At most 4,096 browser generations are observed per Gateway;
exhaustion denies admission.

Viewing is authorized only by an admitted display result or sealed browser projection
on the exact active branch, inside the device credential admission. Frame and DELETE
carry `X-Tron-Live-Lease`/`X-Tron-Live-Generation`; `X-Tron-Live-After` suppresses a
repeat JPEG; 204 `X-Tron-Live-State: waiting` clears pixels, `unchanged` keeps them.
One unfinished frame response per viewer. Only GUID-bearing browser endpoints are
admitted; they identify the original browser directly. There is no Gateway consent
broker, retained identity socket or GUID-less attachment route. Native admission owns
launch provenance; the projection owns exact active-load receipts. Historical sources
cannot follow a reused port without the original browser GUID.

A viewer makes one read-only CDP attachment
to the exact loopback browser endpoint; target changes are followed; more than eight page
targets, ambiguous visibility, a failed command or a 5 s setup/command/first-frame
deadline ends observation. It never silently reconnects a failed source. No phone input becomes a CDP command. ACK credits, pending
frames, frame size/edge/pixel bounds, the screencast request size and the command deadline
are bounded in `browser-live-cdp.ts`; registration and viewer caps in `browser-live-view.ts`.
Last-viewer close, revocation, runtime replacement or transport disposal stops
observation, never the browser; idle leases expire after `BROWSER_LIVE_VIEW_LEASE_IDLE_MS`. Reopen reconnects only
the original endpoint. Frames are never persisted. Children use `agent_browser` through
their own allowlist; child live views, process-wide browser admission and a Chrome
reaper are out of scope.

**Nested presentation.** Pi's `nestedCalls` summaries omit results, so the display
extension stashes validated display descriptors and sealed browser receipts from
nested `tool_result` events per parent call (32 descriptors, 16 KiB, `complete:false`
when dropped), cleared at parent completion, agent end or shutdown, and enriches only
the parent's `details.tronNested`. Browser receipts are resealed to the parent call ID.
Projection reads the persisted details live and after cold reload.

## Invariants

- Viewing authority is always the exact active canonical branch; retention alone
  never authorizes a read.
- Runtime replacement and slot disposal revoke the retiring session's views and load
  token without revoking unrelated live sessions. The real-runtime lifecycle lock
  checks both boundaries and rejects re-admission with the retired token. Display
  performs retirement through the kernel's synchronous, best-effort `sessionRetired`
  observers; runtime slots do not retain the live-view registry.
- Live viewing never launches, controls or closes a browser.

## Signals

| Signal | One-step diagnosis / boundary |
| --- | --- |
| Chrome attached but no live source | Only builtin GUID-bearing browser endpoints promote a sealed active-load receipt; GUID-less and user-package sources are refused. For `owned_launch_required`, run `scripts/tron test gateway src/e2e/sessions/browser-fork-receipts.integration.test.ts` to check native launch admission. |
| Maintenance durable-write work | Run `scripts/tron test gateway src/e2e/display/display-image-lifetime.integration.test.ts -t 'durably removes unowned'`: the real fsync counter must record two retained metadata publications plus one deletion-directory sync, independent of the removed set's size. The same journey checks reader lifetime and cold-reopen authority. |

## Verify

```bash
scripts/tron test gateway src/e2e/display/runtime-retirement.lock.integration.test.ts \
  src/e2e/display/display-image-lifetime.integration.test.ts \
  src/transport/server-live-view.integration.test.ts
```

Canonical-branch cases: `runtime-registry-operations.integration.test.ts`.

## Not here

- How to present results and drive native apps: the global `display-and-computer` skill in
  `~/.tron/context/skills`. Tool guidelines keep only its pointer and the safety lines.
- HTTP admission and leases' credential cut: [protocol](../transport/protocol.md).
- Uploads, blobs and exports: [uploads](../machine/uploads.md).
