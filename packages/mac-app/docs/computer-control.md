# Native computer use

Tron owns the signed Mac permission host, canonical Gateway sessions, and the
read-only iPhone viewer. Cua Driver owns desktop observation and input. There is
no second planner, browser engine, custom event injector, held-input ledger, or
input-recovery mirror. Browser automation remains with `agent_browser`.

## Owners and permissions

One bundled `Tron Native Host.app` is an accessory Aqua application. The wrapper
alone initiates the Native Host’s explicit AX and Screen Recording requests and controls helper registration/retirement; permission requests occur
only from an explicit user action, never from status polling, setup readiness checks or view
appearance. The
Native Host needs Accessibility and Screen Recording; Full Disk Access remains
part of the Mac wrapper's core setup. Input Monitoring is not requested for an
unused event-observer implementation. Existing OS grants are never reset by an
update or by removing an unused permission surface.

macOS may additionally ask to allow direct screen capture rather than its private
window picker. The two ordinary TCC booleans do **not** prove that this separate
system dialog has been completed. A window-only screenshot can exclude an alert
covering the window. Before foreground input, the agent must inspect the full
desktop for blocking permission/security dialogs. Neither a focused window nor
first-in-ordinary-window order proves an unobstructed input target. The agent
handles a permission prompt itself when the authorized task needs that grant for
that app, and reports any prompt its tools cannot complete.

`CuaProcessOwner` starts the bundled driver directly from this permission-bearing
process, with `--embedded`, its exact host bundle ID, standard authorization, and
an owned parent-liveness stdin pipe, and `--no-overlay`: no agent cursor is drawn, so actions do not wait for its glide. The Gateway never launches the daemon.
The embedded daemon also receives `--no-automation-prompts`. On the pinned macOS driver,
Finder rename, Safari select and background document save check Apple Events consent
without asking before scripting. Granted targets can proceed. Unknown or missing consent
refuses the scripting path, not a request to grant broader access. This switch does not
suppress Accessibility, direct screen capture, or a target application's own dialogs. Cua's
telemetry is disabled in the daemon and the help CLI environments. History, PiP, browser,
agent, installer and backend-configuration surfaces are not exposed by `computer`.
The native helper owns a private 0700 directory and a fresh UUID-scoped socket for
each child generation; the pathname stays below macOS's 104-byte `sockaddr_un` limit, otherwise
automation is disabled. It exposes only a running, same-user UNIX socket. No
endpoint is reused after restart. The host returns the PID of that exact child
together with the socket and generation. The Gateway connects to exactly that socket for each call, never a default or a successor,
and sends the call only after the daemon's `metadata` names that PID and the pinned versions; it
requires that process to have exited for process-based retirement. Startup failure leaves permission/capture
services available. Retirement seals startup, closes the pipe, and shares one
retained wait for actual child exit across every caller; it does not equate a
proxy's exit with native completion.

The shipped driver is pinned to Cua0.76.7, revision
`7c2380af8973b8359ef0691e505696370fcb0272`. GitHub marks this release prerelease.
Sheet controls belong to their addressed parent window only when AX proves that
attachment; unrelated windows and stale element tokens remain refused.
`cua-driver-release.json` is the single release pin used by staging, composition
validation and project generation. `ensure-cua-driver.sh` checks the archive and
executable digests, the exact configured architecture set, and the upstream signing identity
before staging. Generation seals the expected binary digest into the helper's
Info.plist; runtime verifies the vendor signature and that digest before launching.
Architecture validation compares the order-independent `lipo -archs` result instead
of relying on the multi-architecture `-verify_arch` form, whose parsing differs
across Xcode releases. `scripts/test-cua-assets.sh` owns its missing, extra, duplicate,
tool-failure, and output-order controls.
The adjacent manifest cannot choose a different release. This is installed-asset
validation, not an atomic-launch sandbox against concurrent same-user file changes. The vendor
signature is preserved; the outer app seals the executable and its MIT notice.
No installer, daemon, permission request, or production update runs during staging.
Cua is optional to ordinary Gateway startup and source-only updates; missing or
incompatible native assets fail the computer operation, not the whole Gateway.

## Gateway computer tool

The first-party `computer({tool, arguments})` tool is a narrow adapter over Cua's
daemon socket protocol (the pinned CLI's `call` path, without its process). One extension load owns its endpoint binding, session identity, latest
opaque references, and at most one accepted invocation. Pi remains the canonical
session/operation owner. Its awaited `session_shutdown` event closes the bound Cua
session before invalidating the load; no parallel session registry is introduced.

Only explicit observation can establish or refresh an endpoint. Before that read,
the adapter confirms Cua’s owner-bound `start_session`: an idle-expired session
may be revived, but its old observation proofs are discarded. Actions never revive
an expired session, silently reconnect to a successor, or replay after refusal. Caller-supplied session, endpoint, environment,
private protocol fields, screenshot paths and Cua's `locked_input` are refused: a locked console
is the Gateway's to refuse or unlock, never the driver's. The adapter injects
its load identity and bounds argument/output size, AX traversal and image bytes.
Images are returned as actual model image blocks after bounded PNG header/size
admission, not as dead temporary-file references. Temporary image files are
removed after publication preparation; they are not a live-video cache.

Fresh observation is required before another action. Element references must
belong to this load's latest window observation. Coordinate actions require an
image; foreground/desktop actions additionally require full-desktop observation.
For `click(x,y)`, Tron requires the explicit `capture_id` from the last published
screenshot. Another window or desktop observation retires it, as does dispatch.
Cua consumes the binding, checks session, target and live dimensions, and maps
image pixels to native window pixels or primary-display points. It checks window
ownership by PID/window ID, not incarnation, and identifies the desktop as primary,
not by display UUID. Equal-sized replacements or changes after admission can escape
these checks. Other gestures (including separate `double_click` and `right_click`
tools) do not have this binding. Capture is not controller authority.
The agent still verifies the intended app effect and honors user takeover/Stop.

Window geometry commands use exact observed window metadata; their desktop-point
coordinates are not misclassified as screenshot pixels. Cua can exit0 with a refusal
or an unverifiable result. An action object without an affirmative outcome marker
is also `outcomeUnknown`, while marker-free observation payloads remain valid. The adapter parses these
outcomes: refusal is not success, and `unverifiable`/partial results remain
`outcomeUnknown`. It never retries a mutation. Stop closes the call's connection and prevents further dispatch; the original
daemon call may still finish. Call deadlines are 10 s (`type_text` 125 s).
[Gateway recovery](../../gateway/src/machine/README.md#computer-execution-recovery)
distinguishes a retired dispatch from a verified effect. Host/transport loss
leaves its effect uncertain, not safe to replay. Crash containment is not a claim
that process death proves physical key/button release in every failure scenario.

## Installed capture wire contract

The separate capture service `com.tron.mac.native-host.capture` remains in the
same Aqua process. Its shared Objective-C protocol is implemented in the inert
`TronNativeCaptureHost` static library; only the executable starts listeners.
The capture listener authenticates actual XPC PID/UID/audit session, public code
requirements, and current Stable job/process/payload provenance. Birth/path and
retained SCK objects are not exec- or WindowServer-incarnation proof. This is not
a sandbox against arbitrary code inside the admitted Gateway or the same OS user.

Each connection has one issued transport session bound by the Gateway to its
canonical session/load. Up to32 opaque handles retain initial SCK window/display
filters and identity bindings. The catalog offers connected displays and visible
layer-zero windows; inactive utility/menu surfaces cannot fill the bounded list.
Each entry includes source kind and logical width/height in points. App/title text
is bounded display metadata, never a target re-resolution mechanism. Capture handles are not input grants.
Four authenticated connections and four pending handshakes are bounded separately;
only a started stream reserves the one global native-capture slot. The slot retains
pending handshake tasks through validation and deadline completion. Service retirement
closes admission, cancels pending validation and joins it before unregistering;
a closed-slot check alone is not a completed admission lifetime.

Control JSON is nonempty UTF-8 and at most65,536 bytes. All requests carry version1,
operation and loadID. Except hello, they carry issued bootID/connectionID/sessionID.
Controls carry exact command IDs and bounded receipts (64, with Stop reserved).
Pulls forbid commandID and use strictly increasing disposable readSequence values.
The service reserves two cleanup replies independently of eight ordinary replies.

| Operation | Payload / result |
| --- | --- |
| hello | ready + issued identities |
| catalog | bounded opaque sources |
| start | exact handle and optional immutable display-local region → fresh stream generation |
| pull | generation/readSequence → latest JPEG or empty |
| suspend | actual stream join; only a clean join allows the retained target to resume |
| stop | terminal scope retirement, joined or retirementFailed, optional diagnostic |
| automationEndpoint | read-only Cua socket/generation/PID check; optional `screenshot: true` requests Screen Recording preflight, not pixels or input authority |

The Gateway derives screenshot intent from the same decision that supplies Cua’s image
output file. Every dispatch except help checks the endpoint; an action cannot switch
generation or socket. `consoleLocked`, `displayAsleep` and `consoleUnknown` refuse unsafe
admission. A failed screen preflight or ScreenCaptureKit’s explicit user decline gives
`permissionUnavailable`; neither identifies which consent is missing. A generic stream
error is not proof of denial. Broad AX trust is not a gate for a target-specific operation.

Native demand expiry requests Stop after15 seconds without demand and joins it.
Timeout itself never releases the stream reservation. Joined retirement with a
diagnostic releases capacity but is not a clean qualification result. Failed
native retirement retains capacity. Last-viewer close suspends capture; explicit
Stop, source loss, failed suspension and load replacement retire the reference.
A new stream is created only for the exact retained target after the previous
stream's clean join, never by PID/title/window/display lookup or uncertain-start replay.
Display identity includes its UUID, not whichever display later becomes primary.
A region is a positive finite rectangle within that selected display, in logical
points from its top-left. Window handles do not accept a region. The source/crop
is pinned on first start and checked on resume. Display resolution/rotation changes
invalidate a cropped selection rather than widen or move the requested area;
whole-display streaming can follow changes on that same display.

## Direct Gateway capture client

The Mac-owned `Contents/Library/Native/tron-native-capture.node` uses C Node-API8,
not V8 APIs or a relay. API4 requires typed source metadata and immutable display
regions alongside endpoint bootstrap. Import is inert;
explicit open validates the installed outer/helper signatures against the actual
signed Node publisher and pins the helper CDHash on NSXPC. No alternate binary,
endpoint, credential or code requirement is accepted from a model.

JavaScript owns Promises; native code owns disposable callback references. Each
Node environment bounds four connections, with four ordinary request slots, one
independent suspend/Stop slot, and one terminal queue slot per connection. Accepted
requests and explicit close retain actual event-loop liveness; idle clients do not.
One bounded TSFN queue carries callbacks. Native allocation failure seals admission
and uses a NULL terminal sentinel without allocating another payload object.
Rejection sweeps clear each callback exception before notifying later callbacks;
callbacks are consumed once and are not retried. Forced teardown drops references
without calling JavaScript; NULL-env queue disposal never reads finalized context.

Suspension joins the host receipt **and** an already-admitted JS read/start callback
before allowing resume. Terminal close joins a pending suspension before using the
reserved control lane. Interruption invalidates immediately before JS notification;
an already-admitted send may remain uncertain. Native transport loss is never
reported as clean remote retirement.

## Capture and viewer

`NativeWindowCapture` is a single-use stream over a retained selection. Its producer
is bounded to1280×1280,1–5fps, queueDepth3, BGRA8/sRGB/SDR,8MiB raw and2MiB JPEG.
Encoding is synchronous and latest-only, with no task per frame. SCK startup/idle
status samples are classified before complete-frame timing/readiness checks;
terminal status samples still end the source and overlay rejection remains active.
A rejected sample logs only bounded numeric status/buffer/geometry metadata through
macOS unified logging (`com.tron.native-capture`, `frame-validation`), never pixels,
window titles, target identities or arbitrary framework exception text. This is
failure-only evidence, not a per-frame log or alternate frame store. Signed source
extents and inward scalar cropping are validated before CGRect construction;
contentRect is scaled by scaleFactor, not contentScale. At a surface edge, at most
one Float32 ULP of numerical error is accepted and normalized to the actual buffer
before inward cropping. Larger overflow and interior fractional-pixel rules remain
strict; this never widens the selected source or reads outside the pixel buffer.
Failure diagnostics retain full numeric precision for these subpixel errors.
Only the exact canonical
null presenter-overlay sentinel is accepted as absent; malformed/nonempty
presenter metadata terminates capture rather than leaking another surface.

`WindowCaptureStreamLifetime` owns callback admission, start/stop waits and sample/
delegate queue drains. Abandoning a presentation waiter does not abandon native
cleanup. An uncertain native removal cannot be turned into joined retirement by
process death, elapsed time or an empty local cache.

`native_capture` + `display` and the existing shared HTTP/iOS viewer remain separate
from input. Only canonical display references on the active branch authorize
viewing. First visible lease starts capture; last lease closes pixels and suspends
it. Browser/native viewers share budgets and the same native layout/decode/activity
owners. Historical installation and reconnect do no hidden work. Input coordinates
come from Cua's own current observation, not the phone video's crop or scale.
Capture failure closes producer admission separately from transport revocation.
The service can return only a finite, pixel-free failure to the still-current peer;
peer loss or explicit retirement continues to fence all ordinary replies. Capture
failure preserves a finite cause separately from cleanup diagnostics;
Gateway retains only a bounded, short-lived classification for the ended reference.
iOS shows that safe cause, not the model's alternative text or a raw native error.
Transient frame GETs may retry within a small fixed budget on the same lease;
admission, native start, ended sources and input are never automatically replayed.
See the Gateway [display](../../gateway/src/display/README.md) module and iOS `display-artifacts.md` for their owner contracts.

## Qualification and maintenance

Focused checks cover Cua endpoint/session policy, refusal/uncertainty and images;
real subprocess pipe/retirement ordering; host admission/capture/suspend; signed
Node addon queue/exit/allocation paths; and mounted iOS paint/visibility/geometry.
Live vendor-driver checks use a disposable fixture and independent app outcomes.
They do not certify every app, OS version or sudden mid-action host death. A locked
console or sleeping display is refused by the Gateway with `mac_locked`/`display_asleep`
(unless installed [Locked use](locked-use.md) unlocks it for the turn) at each `computer` dispatch and `native_capture` catalog/view; a live view already streaming
before the lock is not stopped ([Gateway machine](../../gateway/src/machine/README.md#native-capture-and-computer-use)). Same-installed-host end-to-end validation remains an explicit gate.

The retained `TronNativeCaptureQualification` creates its own marker window, checks
actual decoded colors and resize geometry, joins Stop, then checks source close
with a second stream on the same selection. It is capture-only and never inputs.
Build without launching or changing permissions:

```sh
packages/mac-app/native-computer-control/qualification/build-capture.sh \
  --output "$HOME/.tron/workspace/files/builds/native-capture/<new-run>"
```

Native app replacement and Gateway transitions are manual maintainer actions.
Before replacing an installed app, use the old wrapper's **Quit Tron** action.
It stops and verifies the exact Gateway process before joining native-helper
retirement; uncertainty leaves the wrapper open. Quit preserves approved Login
Item registrations: the Gateway exits cleanly without launchd relaunch, and the
native helper exits after capture/automation drain, once the wrapper has received
its confirmation and closed the connection, but remains registered for
on-demand launch on the next app start. No manual disable/enable step is needed.
Uninstall still drains and unregisters the helper before Gateway/files.
`.notRegistered` is a no-op; `.notFound`/unknown cannot establish retirement and
must not be silently treated as success. Never delete user data, reset grants or
weaken signing pins to make an update pass.
