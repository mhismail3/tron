# gateway/machine

## Purpose

The Gateway's reach into this Mac: filesystem and Git browsing, Project-root
resolution, worktrees, uploads, and the native capture and
`computer` clients.

## Owns

`filesystem-service.ts`, `workspace-inspection-service.ts` (workspace projection),
`git-worktree-service.ts`, `upload-store.ts`,
`native-capture-client.ts`, `native-capture-transport.ts`,
`cua-client.ts`, the Chrome bridge (`chrome-*.ts`), path containment and workspace bounds. Whether a resolved path is within a
root (`containedWithin`) is decided by the proven block `security/path-shape`
([packages/core](../../../core/README.md)) over path-component tokens; callers resolve and realpath.

## Contract

### Project root

The Project layer is the `.pi/` of a chat's Project root, even for a chat started in a
subdirectory. `projectRoot()` is the only resolver: the realpath of
`git rev-parse --show-toplevel` for the canonical cwd, so each linked worktree is its
own Project. With no work tree (no repository, a cwd inside `.git`, a refused
ownership check) or no runnable Git, the cwd is the Project; a Git timeout stays a
retryable error. `TrustService` resolves it with every inspection
(`TrustInspection.projectDir`) and keys trust decisions by the root. Home's workspace
is a standalone directory, so its untrusted decision never reaches an enclosing
repository. Each runtime build passes the root as the SDK's `projectDir` (from the
[Tron-patched `pi-coding-agent`](../../docs/pi-sdk-maintenance.md#tron-patched-pi-coding-agent)),
so Pi reads Project settings, packages, `.pi/` resources and MCP
configuration there and starts stdio MCP servers there. The chat's cwd still owns
tools, context files (`AGENTS.md` up the tree), session grouping and `ctx.cwd`. Trust
and Project settings changes reload every live chat of the root.

### Mac Terminal

SSH/tmux shells use a private ordinary-user native `/usr/sbin/sshd`, independent
of the Gateway. Security's `MacTerminalService` owns the service, not the machine
module or a Gateway child. Stock Remote Login, system SSH files and PF are untouched.

- **Endpoint:** port 44222, `AddressFamily inet`, only the locally assigned online
  Tailscale Self IPv4 in 100.64.0.0/10. No DNS, LAN, loopback, wildcard, IPv6 or
  alternate-port fallback. CLI and enrollment share one canonical-home lifecycle
  lock; launchd directly runs sshd in the ordinary user's GUI domain.
- **Private state:** `<tronHome>/state/mac-terminal` is 0700; persistent Ed25519 host key,
  config and authorized_keys are 0600. Missing/corrupt initialized identity fails
  closed, never regenerates. Configuration binds one address and disables
  password/PAM/keyboard-interactive login and forwarding.
- **Enable/trust:** `permissions.macTerminalServer` explicitly prepares/starts
  the service at approve floor. The iPhone displays the host fingerprint; only
  **Trust and Enroll** publishes `permissions.macTerminalKey`, device-qualified,
  P-256 only, restricted to Tailnet IPv4. Decline preserves the old enrollment.
- **Status:** paired-iPhone `macTerminal.status` returns username, port, numeric
  hosts, hostKeys/fingerprint, serviceState/detail, enrolled/enrolledKey. It never
  starts or repairs anything. Running requires owned config/key/job/argv plus
  exact listener and PID evidence: the port's listeners are the union of netstat's
  kernel table (every user's sockets) and lsof (this user's), because macOS can return an
  empty netstat table to processes attributed to Tron.app. When it does, another user's wildcard
  listener is invisible, so the exact-listener proof then covers this user's sockets only. Passive health checks do not open
  unauthenticated SSH connections; the client verifies the presented key before auth.
- **Recovery:** stale address, absent Tailnet, port conflict or job failure is
  explicit. Recovery validates the newly assigned address and preserves host key
  and tmux; the iPhone explicitly refreshes enrollment, never silently repins.
- **Revocation:** unset the device key or revoke its pairing. Authorization is
  removed first; failure refuses device revocation. Removing the last key stops
  only the owned daemon. Stopping never kills tmux or unrelated admin sessions.
- **Persistence:** one tmux shell per Mac/iPhone on `tron-mobile`, /dev/null config,
  no plain-shell fallback. Closing a link does not terminate that shell.

Prepare the CLI with `scripts/tron build gateway`, then the maintainer may run
`scripts/tron terminal-ssh status|start|stop|recover --home <existing-tron-home>`.
Status is read-only. Start requires the user's GUI launchd domain and a free port;
stop/recover refuse an unknown label, plist, executable or argument list.
Gateway startup only restarts a service that is already enabled; an intentional stop (`gateway.stop`, Quit) boots out its job and keeps the enabled LaunchAgent, so the next start brings it back. A restart (exit 75) leaves it running. Nothing installs it at startup.

The iPhone pins the private host identity at enrollment
([iOS Mac Terminal](../../../ios-app/docs/architecture.md#mac-terminal)).

### Native capture and computer use

- **`native_capture`** lists bounded window and display handles (`catalog`), selects
  one (`view`, a whole window or a display region in display-local points) or stops
  this session's scopes (`stop`). Selection returns an opaque `native_live` source for
  `display`, never pixels or a grant; `details` adds the selected source's `title` for the iPhone sheet. `native-capture-client.ts` binds one connection
  to the session and extension load and opens the signed
  `Tron.app/Contents/Library/Native/tron-native-capture.node` (API4) only on explicit
  catalog; missing or incompatible code disables capture only. First viewer starts
  capture; last viewer suspends and joins it; reopen reuses the exact retained source.
  Each native operation has an owner deadline; a silent host is an explicit uncertain
  failure, never a fabricated join. Frames are latest-only and never cached.
  Contract: [Mac computer control](../../../mac-app/docs/computer-control.md#direct-gateway-capture-client).
- **`computer`** is a thin `{tool, arguments}` client of the pinned Cua Driver. `cua-daemon.ts` speaks
  the daemon's line protocol per call on a fresh connection to the just-authorized endpoint socket:
  `metadata` must report that endpoint's pid, embedded mode and every version in `CUA_DAEMON`
  (driver release, contract, tools-list schema, capability, MCP protocol, all from the pinned
  `cua-driver-contract`; update them with the pin), then one `call`, whose reply (bounded at 8 MiB) is
  rendered as the CLI's `run_call` renders it. Only `describe` (help) runs the CLI. The Native Host
  owns the per-generation socket; the Gateway gets only a read-only
  `{socket, generation, pid}` before each non-help call. Each Cua client keeps one authenticated
  Native Host connection and asks it for every endpoint (the host revalidates the peer, console and,
  for images, Screen Recording on each request); building that connection costs the host about 1.4 s,
  so a client reopens it only after a failure (one fresh retry of the endpoint request for a lost
  reused link, never for a host refusal), 5 s idle, turn end or close, and rolls over to a spare
  opened at 40 endpoints before the host's 63-receipt budget. A host `consoleLocked` or
  `displayAsleep` refusal of the endpoint is the typed `mac_locked`/`display_asleep` refusal:
  nothing was sent. Input refuses a change in any of them; only observation can bind a successor. Every
  observation first activates the client's driver session, except the iPhone hand-off client's `list_windows`
  window checks: those read no session state. Such a check may itself reclaim a session the driver swept, so
  the next capture's activation need not report a revival; stale input is still refused because the driver
  retired the swept session's captures and screenshot context, so a stale tap or scroll is refused before
  dispatch ("not sent") and the next capture binds afresh. The Gateway accepts no endpoint, environment or session
  from model input. Refused, malformed, non-zero or disconnected results are refusal
  or `outcomeUnknown`, never success or replay. Failed calls return only the operation
  and bounded diagnostics, never driver text, target identifiers or images. An Apple
  Events denial differs from unconfirmed consent; driver authorization alone says
  nothing about macOS access. The operation does not identify the OS requester. Every driver call has a deadline
  (`cua-client.ts`; `type_text`'s exceeds the driver's own request bound); a call that never answers
  has its connection closed and is reported as an uncertain effect, and Stop closes it at once with
  the same result (the daemon may still finish it); before the call line is written either one
  reports that nothing was sent and releases the claim;
  `close()` gives up after 10 s. Help strips the reserved
  fields from the driver schema; driver and adapter staleness both say
  `stale_element_token`. An element token must name the snapshot of the latest window observation (`<snapshot_id>:<row>`, as the driver's default markdown tree prints it). Actions need fresh observations from the same load.
  A desktop observation requires a screenshot. A window needs pixels or accessibility content
  (Markdown, a tree diff, elements or display-only rows). An empty filtered result from a
  populated tree reports no match without enabling input or settling recovery. If window pixels
  are unavailable, usable accessibility content survives without a capture ID.
  A row index is not a token. A typed target cannot mix with flat target fields, and desktop
  scope cannot name a window or an element. Window keys, typing and scrolling without an
  element must address the observed PID and window.
  A matching PID alone is sent with the observed window ID, never left to Cua's focused-window
  fallback. Desktop input still requires a desktop observation and no window target.
  Pixel `click` requires the latest admitted PNG's `capture_id` and coordinates in its
  encoded pixels. The ID precedes large trees in bounded output. Chrome forwards the
  ID from the same window observation it uses to scale page points; neither caller
  substitutes a later capture. See [driver limits](../../../mac-app/docs/computer-control.md#gateway-computer-tool).
  Actions that accept it default to `post_action_wait: "none"` (no 300 ms post-action window watch; a later change is reported on the next action); an explicit value wins. Observation images come from
  disposable files removed before publication. On a locked console, `ConsoleGate` asks
  `LockedUse` (`locked-use.ts`) for a fresh single-use grant bound to the agent turn and ends it at
  turn end or Stop; without the installed broker socket it is inert
  ([Locked use](../../../mac-app/docs/locked-use.md)). Cua telemetry is off; missing Cua
  assets disable only this tool. Before foreground input, inspect the whole desktop
  for system dialogs; the agent handles permission prompts itself under the operating
  context (`workspace/tron-core-extension.ts`).
- **Console admission** (`console-probe.ts`): before every `computer` dispatch,
  again before publishing any observation image, and before `native_capture`
  catalog/view, one bounded (<1 s) read of `CGSSessionScreenIsLocked` and main-display
  sleep refuses with `mac_locked` or `display_asleep`. Each read asks one long-lived JXA
  `osascript` child for fresh CoreGraphics state, one request at a time (about 0.3 ms instead
  of a ~40 ms spawn), within 900 ms of the call including any wait behind another read; it
  exits at stdin EOF, so it never outlives the Gateway. A stalled, dead, malformed or chatty
  child (an answer that is not exactly one line per request) is killed and refuses as
  `console_unknown`; the next read starts a new one. An unreadable or inactive session
  refuses as `console_unknown`, not as a lock that could trigger unlock. Native Host checks
  again before supplying the socket, catalog or stream, and checks Screen Recording only
  for image requests, not AX-only calls. Only `get_window_state` supports `include_screenshot: false`;
  `get_desktop_state` always captures the display and refuses that opt-out before dispatch.
  The first locked/asleep refusal of each episode queues one
  iPhone notification; an unlocked read ends the episode. Browser/CDP tools never pass
  this gate. While a computer turn runs, one `osascript` child holds a
  `PreventUserIdleDisplaySleep` assertion ("Tron active computer turn"), created only
  when the display is awake; `agent_end`, Stop, refusal and shutdown kill it, and the OS
  drops it if the Gateway dies. It never wakes, unlocks or changes power settings.
- **`chrome`** (deferred, registered beside `computer`) uses the user's own everyday Chrome,
  signed in as them, without remote debugging. `chrome-extension.ts` renders a Manifest V3
  extension (fixed `key`, so id `bgoloklnklafbmglpamkemgljkblkgdn`; permissions
  `nativeMessaging tabs tabGroups scripting alarms`, `<all_urls>`). It acts only on tabs in its
  own purple "Tron" tab group (tabs and open return the tabs in `details.tabs` for the iPhone
  sheet): open, read, snapshot (refs `e0…`), scroll, wait, screenshot
  (`captureVisibleTab`), close. Listing tabs does not establish document access. Script injection
  failures never forward Chrome's raw error or URL. For recognized host errors the worker rechecks
  group ownership and tab readiness. A changed or unavailable tab, an error page or a different
  reported URL stops the check. Otherwise it distinguishes a matching URL from an unnamed target
  and reports `permissions.contains` for the listed site only. Neither a matching URL nor a grant
  establishes document identity or cause. No permission request, capture or replay follows.
  The private `offer` op checks the active Tron tab against Chrome’s
  isolated top frame and returns only tab, window, group, document ID and origin, without focusing
  the window or reading form fields. Like `binding`, it refuses unresolved dispatch. `binding` samples the
  tab, window, group, top document id, URL and geometry twice without activating anything (never
  labels or values) and
  refuses unless the tab is active in a focused window with a focused, visible document; it is
  read-only, so it neither clears nor needs a retired dispatch claim, but refuses while one is
  unresolved. A private `prepare` op with the offer pin, run once after an iPhone takes over, requires that
  owned tab to be already active, asks Chrome to focus its window once if the window itself is not
  focused (Chrome's last-focused window can still be behind another app), then re-reads the binding
  for up to 2 s; it never activates a tab, and checks the pin before and after focus. A private,
  passive `peek` checks the pin on both sides of capturing the active tab in a non-minimized window
  (the hand-off viewer before takeover); it activates nothing. Clicks and typing are never synthetic
  DOM events: the extension
  reports the target's on-screen point and Cua sends real Mac mouse/key input to the exact
  Chrome window whose frame matches (`chrome-operator.ts`); a one-shot `pointerdown` listener
  confirms the page saw a trusted event on the target. Snapshot refs belong to that document's
  latest snapshot. Checkbox and radio refs report `focused` and `checked` (boolean, `mixed`,
  or null for unknown ARIA state). Their names use explicit ARIA or HTML labels, control text or
  title, never submission values. Activation review names the choice and state; an unnamed or
  indeterminate choice is refused. After review a focused choice must still be the original
  node in the focused document. Positioning checks the original node and choice state before and after scrolling,
  including the point check after approval. `stale_ref` distinguishes a missing snapshot, absent
  ref, detached node and changed choice. A duplicate label never substitutes for a lost node.
  `scroll` takes the tab, a visible `scrollable` ref and direction `up` or `down`. One native
  tap approves one vertical shift of its nearest scrolling panel: at most three quarters of the
  panel height within the viewport, 480 CSS pixels and the remaining distance. The fixed isolated
  script uses the panel's `scrollBy`, not wheel input, handoff control, model coordinates or a
  page fallback. It rejects hidden or covered anchors, document scrollers and snapping panels.
  The top document must match the latest snapshot. The active focused window, group, tab,
  document ID, URL, zoom and viewport are bound across approval. The anchor, panel, geometry and offsets must match the snapshot; a panel DOM mutation
  during approval also refuses. Every attempt consumes the Gateway refs. A delta is an immediate
  offset observation only, not proof of which rows are now visible or how a site reacted.
  After no movement or an uncertain outcome, observe again without replaying the scroll.
  Typing is paced (40 ms/key), printable
  text only. Replacement requires a writable non-password text input or textarea,
  or an independent contenteditable with at most one text node or placeholder break. Shared and
  compound editors are refused before clicking. Focus and readback require the connected ref itself,
  never a coordinate or ancestor. After locating the window, the operator rechecks focus and the
  selection before sending keys. Native inputs without selection offsets (such as email) prove
  field confinement, not full selection. Native key delivery is not atomic with this check.
  `find_text` reports an exact standalone visible text run in the active focused top document,
  including nonsemantic text omitted by `snapshot`. A sole uncovered pointer text run outside
  links, semantic controls and forms can be used immediately by `click_text` on the same tab.
  One native tap names that text and page. After capture, the worker consumes that observation and
  rechecks the original text node, exact hit, document, viewport and geometry before real input.
  Duplicates, hidden or covered text, unknown affordances and labelled navigation or consequential
  actions never supply a click point. A verified
  pointer hit identifies delivery only, not what the site did. Observe again before acting.
  A failed readback after typing is reported as "typed, readback failed", never
  as not sent. `press` sends no key into a focused password field (shadow roots are followed) or
  when focus is inside an embedded frame, which the page script cannot inspect. Every non-link, non-tab, non-field control (buttons, `role=button`,
  submits), a link or tab labelled post/send/buy/sign in/delete/etc., Space on such a control, and Return in a
  non-search field or rich editor, needs the user's tap on a native change card first. After the
  tap the target is re-read and must be unchanged (same URL, element, frame and point within
  2 px), else nothing is sent. With no card or a decline nothing is sent. Every result and every
  error (which may quote page labels) is prefixed as untrusted web content. A screenshot is
  returned only when the Tron tab was the active tab both before and after the capture. Input reaches only the one Chrome window whose frame
  matches the Tron window, and only while it is on screen. The service worker accepts only a
  single group titled "Tron" and colored purple. Multiple title matches or a different color
  block access and creation. Only when no title matches can `open` create a group. The
  extension itself holds `<all_urls>`.
- The module lists `chrome` among its tools only when the bridge started; otherwise the tool is
  not registered and a warning is logged.
- **Chrome startup**: only `chrome` with `action: "start"` and no other fields requests a
  normal background launch. A fresh native tap covers one request, not navigation. The
  Gateway checks the fixed, non-redirected `/Applications/Google Chrome.app` path and
  its Apple-anchored Google signature and bundle ID, then asks Launch Services to open
  it without a URL, profile or browser arguments. Chrome may restore its own tabs.
  A successful request is not a connection: use `tabs` to check. No automatic launch or retry.
- **Chrome bridge** (`chrome-bridge.ts`): at start the Gateway rewrites
  `<tronHome>/state/chrome-bridge` (0700: `extension/`, `host.mjs`, `host`) and listens on its
  0600 Unix socket `s`. Chrome launches `host` for the native host manifest
  `com.tron.chrome_bridge` (`allowed_origins` is the extension only); the host relays Chrome's
  length-prefixed frames over the socket after a handshake carrying the origin Chrome passed it,
  and the bridge refuses any other origin. The socket's user-only permissions are the
  authentication boundary; no TCP port exists. One peer at a time; a disconnect fails pending
  requests as effect unknown; each request has a 30 s deadline. A separate five-second deadline
  covers origin and extension version together. The Gateway writes the worker before the manifest.
  `getManifest()` identifies the loaded manifest, not the executing code: admission requires both
  its version and the full build digest embedded in the generated worker, plus the worker instance
  UUID used for receipts. The digest detects stale code; it is not authentication. A version, build
  or UUID mismatch rejects the candidate and, only without a peer, requests a Tron extension reload
  at most once per bridge lifetime. The extension reconnects on startup, installation or its 30 s
  alarm. Only a fresh valid handshake can replace a peer. No request is queued or replayed.
  Disconnected errors identify the latest host attempt in this Gateway: an unchanged number does
  not show a new failure. If a later attempt still fails after reload, check the unpacked Tron
  extension and its source directory, not Chrome launch. No host contact cannot distinguish a
  disabled extension from launch failure.
  `scripts/tron chrome-bridge install-host --home <tron-home> [--chrome-dir <dir>]` writes the
  host manifest with an absolute launcher path, even for a relative `--home`, into a Chrome
  user-data directory's `NativeMessagingHosts` (Chrome reads it from
  a custom `--user-data-dir` too); the user loads `extension/` once with chrome://extensions,
  Developer mode, Load unpacked. Chrome 137+ ignores `--load-extension`, and an extension
  added through CDP `Extensions.loadUnpacked` does not survive a plain relaunch.
## Computer execution recovery

The [module fence](../display/README.md) owns live calls. Before a Cua action or a
Chrome operation that can change focus, tab or input state, `computer-settlement.ts`
claims one SQLite row under `state/computer-execution` with a synchronous commit.
The row survives a Gateway crash. It holds only the boot UUID, an opaque dispatch
token, process IDs for Cua and a retirement bit. A conflicting insert cannot replace
it. Every release compares the original token. Neither a deadline nor a successful
Gateway drain is [backend settlement](../../docs/native-tool-settlement.md).

- Chrome snapshot and exact-text lookup bind observations, not input. They still
  refuse pending or unobserved dispatches but never claim or clear one. The
  worker allocates a fresh generation before asynchronous work and drops both
  bindings on disconnect. A late injection can invalidate a newer observation,
  but the document must match the worker generation at every ref or text use.
  The module fence requires the successful lookup on the same load, tab and
  connection. A timeout requires a fresh observation, not input recovery.
- Chrome startup: the claim covers the `open` process, not the lifetime of the browser.
  An unsuccessful request requires observation; a crash losing its completion leaves the
  claim unresolved until reboot.
- Chrome: a terminal response identifies the request on the admitted socket.
  After host loss the same extension worker can report its last completed tracked
  ID on reconnect or when an old call finishes. Only a match to the stored digest of
  worker UUID and request UUID counts. The Gateway never sends a recovery challenge
  containing that ID. The new port gets no old page data. A different worker, clock
  delay, reload or screenshot cannot establish retirement.
- Cua: the daemon's tool result is rendered as the pinned CLI renders it (`cli.rs`, `run_call`).
  A failure before the `call` line is written (connection, identity or version mismatch, abort)
  sent nothing and releases the claim; a missing, garbled, dropped or oversized answer after it
  leaves the claim. The tool reports unresolved execution on a lost input reply;
  wait for retirement before observing through Cua.
  A recognized terminal reply can still describe an indeterminate **effect**.
  `launch_app` is not a published action-result tool in the pinned driver, so its reply has no
  `effect`: a positive `pid` with `launch_state.requested` and `process_running` both true is a
  completed launch, and a pre-launch refusal (`APP_NOT_INSTALLED`, `APP_NAME_AMBIGUOUS`,
  `FILE_NOT_FOUND`, `PROTECTED_HOST_ENTRYPOINT`, returned before any launch) is refused; any other
  launch reply keeps the claim, including a failed or timed-out launch and a helper failure the
  driver only reports as "not known to have been requested". After a completed launch with URLs,
  arguments or a new instance, the daemon may keep demoting the launched app for up to about 8 s.
  Unknown execution overrides even a positive launch result.
  `end_session` is not proof: in [0.76.7](https://github.com/trycua/cua/blob/7c2380af8973b8359ef0691e505696370fcb0272/libs/cua-driver/rust/crates/cua-driver-core/src/tool.rs#L2857-L2923)
  a worker can retain a lease after lifecycle dispatch ends. Without a terminal
  reply, the signed endpoint's daemon must be gone (signal zero returns ESRCH; a claim records it in
  both process columns, and a row a former CLI dispatch left keeps requiring that CLI too). A
  replacement endpoint, EPERM or PID reuse is not enough.
- While unresolved, all non-help Cua calls and all Chrome operations except
  passive `tabs`, `read`, `wait` and field readback are blocked for this Gateway
  home. Diagnostics do not prove retirement. Native capture and managed browser
  tools are outside this boundary. If the original worker and its receipt are
  lost, or the CLI identity was never recorded before a crash, only a verified
  change of Mac boot session retires local execution. No manual row deletion.
- After lost execution is retired, a **new** successful Chrome tab list/page read
  or Cua window/desktop observation must precede further input. A tab list may be empty;
  every listed tab must have a nonnegative integer ID. Resolve the
  original effect separately at the target. Never replay uncertain input.
  This is not isolation from other same-user processes or other Gateway homes.

## Invariants

- No Mac Terminal state lives in the Gateway: the `authorized_keys` file is the store.
- `projectRoot()` is the only Project resolver; a decision for a subdirectory never
  applies to its root.
- Native capture and computer use accept no raw IDs, endpoints or input replay.

## Entry points

`projectRoot`, `WorkspaceInspectionService`, `GitWorktreeService`, `UploadStore`,
`CuaComputerClient`.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `uploads.storage-pressure` | info on return to `normal`; warning otherwise | A 10-minute maintenance pass changed attachment storage pressure; free bytes and the floor in the message |
| `storage.maintenance-failed` | warning | The bounded artifact maintenance pass threw and will retry: `error` |

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/e2e/sessions/project-root.lock.integration.test.ts
cd packages/gateway && npm run test:mac-terminal   # needs the tailnet and Swift 6.2
```

`project-root.lock.integration.test.ts` loads a trusted Git project's root layer from a
subdirectory chat through a real Gateway. `test:mac-terminal`
enrolls through a real Gateway into a real sshd and logs in with the app's SSH client,
then proves same-PID tmux reattachment after transport/network loss and refuses
missing tmux (`test-results/mac-terminal.json`). Its test-only probe observes
`stty size` for up to five seconds after fire-and-forget SSH window-change; a
missed resize fails with the last observed size. Installed XPC and
real-window capture remain manual qualification.

## Not here

Trust decisions: `TrustService` ([admin](../admin/README.md)). Live-view routes:
[display](../display/README.md); uploads: [uploads](uploads.md). Mac-side Native Host: `packages/mac-app`.
