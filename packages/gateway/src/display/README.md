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

**iPhone hand-off.** `chrome` action `handoff` binds one Tron tab through the bridge's private,
read-only `binding {tab}` (unique purple group, active tab, focused window and document, top
document id, URL and geometry, sampled twice; never activates) plus Cua's pid and window id
(`machine/chrome-handoff.ts`). It offers that target under its tool call id
(`computer-handoff.ts`) and the call waits; an offer no iPhone takes within 5 minutes ends as
`expired`. Only Hand Back returns success; every other ending aborts the agent's turn (only
while that turn is still current) and refuses that chat's `computer` and `chrome` calls until
its next turn. After Hand Back the chat's next Chrome action must be a successful new snapshot
of the handed tab (observations excepted), tracked per chat. A paired iPhone that takes the
offer (naming that tool call) reserves the shared fence as registered Gateway work, so every
agent `computer`/`chrome` call in every load refuses, `native_capture` catalog/view and
`iphone_screen_capture` refuse, both during control, for any capture that overlapped it, and for
3 s after it ends; once any private control has happened, `iphone_screen_capture` asks the
ReplayKit broadcast for a fresh frame (presented and delivered after the request on the host
clock, within 2 s) and is refused rather than given the retained one, and
Stop, drain, the iPhone connection closing or its device being revoked end control at once.
Each frame is the bound window as a JPEG (at most 1440 px, under 600 KiB, `sips`) with Cua's AX
elements for the web area and text fields; the binding must be identical before and after
capture. A truncated or capped AX result, or a web area whose size and bottom-right edge do not
match the binding's viewport in screen points, leaves the frame without a page area. Each input
names and consumes the latest frame's capture and must find the same tab,
window, group, document, URL and geometry, and exactly one on-screen Chrome window with the
same pid, window id and frame. Taps and scrolls must fall inside the single AX web area (so the
toolbar, tab strip, side panels and DevTools are refused, as is any frame without one). Text
and keys name a point that must hit exactly one AX text field (text field, secure field, text
area, search field or combo box), and the binding's focused field must be the element the user's
last completed tap (or typing) focused in this document: the extension's isolated world gives each
focused field an opaque per-document id (a WeakMap, never a DOM attribute or value). A key, a
scroll, a refused or uncertain input, or a new document clears that selection. The focused field's box must
also be the AX field under the point. A replacement that takes focus gets a new id and is refused;
a field inside a frame is refused because the binding then sees no focused top-document field.
Within one document the page itself remains the trust boundary: script can still choose which of
its fields gets focus after a tap, or move focus between Cua's focus check and the keystrokes. Private text goes only into
an AX secure field while the binding reports the focused field as a password input. The keystrokes target that frame's AX element token,
so a replaced or removed element is refused by Cua. Focus is not atomic: page script could move
focus between Cua focusing that element and its keystrokes. Cua's AX output can carry values of
non-secure fields inside the Gateway process; it is never returned or stored. Native live views
already open keep streaming to their paired viewers (never to the agent) during control. AX frame
coordinates are taken as global screen points; that is checked against the binding, not proven
live. Text is 1 to 200
printable characters, never logged, persisted, returned or put on a command line. A tab switch
seen after an input, or a driver failure after dispatch, reports the effect as unknown. The 15 s
lease pauses during an input; the fence is released only after an in-flight input settles. Phone
inputs use the agent turn's Locked use lease. `computer-handoff-rpc.ts` serves paired iPhones
only (`computer-handoff.v1`, offered while the Chrome bridge runs): `computer.handoff.start`
`{sessionId, toolCallId}`, `computer.handoff.frame` `{controlId}` (a read, so frames never enter
command receipts), `computer.handoff.input` `{controlId, input}` and `computer.handoff.end`
`{controlId, reason}`, decoded by the generated `ComputerHandoff*` wire types; a repeated
command id returns the stored outcome without dispatching. Each call logs `computer.handoff`
with `<op>:<outcome>` and its duration in ms, never frames, captures or text.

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
