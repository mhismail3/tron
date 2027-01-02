# Chat

## Purpose

The session shell, Sessions dashboard, chat route (transcript, composer, tool and context details),
Manage Session, Home's chat and sheets, New Session and session history.

## Owns

- Shell and dashboard: `SessionShellView` (`SessionShellProfileRouteOwner`), session rows and
  swipe actions, `ArchivedSessionsSection`, `SessionTitleSearch`, `HomeUsageSummaryCard`,
  `ArtifactsSheet` (`artifacts.list`: a `TronFeed` that derives counts from its last row and formats day headers as they render, with a Tools section by last update and Reports
  grouped by day; it loads on open and has no Reload; the top-leading `TronFilterMenu` narrows to Tools or
  Reports and the sheet search matches titles; a row opens the page in the in-app WebKit viewer. A tool or report row's
  long-press menu and the viewer's top-leading ⋯ menu (`TronDocumentSheet` `menuActions`) offer Open in Safari and
  Pin/Unpin to Dashboard, the viewer's also Share, which shares the page's public link (`shareUrl`) while `scripts/tron report-share` shares it, else its tailnet URL).
  `ArtifactPins` keeps pins on this iPhone (`UserDefaults` `dashboard.artifactPins.v1`), per server and URL path, in
  pin order; each `artifacts.list` read, and the dashboard's on connect and foreground, refreshes their titles and drops
  any the Mac no longer lists (the list holds each kind's newest 500, so an older pin past that is dropped too). A page's microphone request
  (`getUserMedia`) gets the system prompt under `NSMicrophoneUsageDescription`; camera capture is denied.
- Chat route: `ChatView` (composition and lifecycle root), `ChatRoutes`, `ChatTranscriptSheetRoutes`,
  `ChatSessionPresentation`, `ChatTranscriptScrollView`, `ChatTranscriptOrientation`,
  `ChatScrollCoordinator`, `ChatComposerView`, `ChatTranscriptPresentationStore`,
  `ChatTranscriptProjectionKernel`, `ChatCommittedLedger`, `TranscriptRow`, `TronMarkdownView`.
- Details: `ToolDetailSheet` and `ToolViewBody` (`ToolViewSheet.swift`), extension interaction,
  form and widget sheets, attachment previews and camera capture.
- Manage Session and Home: `SessionContextSheet`, `WorkspaceInspectorSheet`,
  `AgentInstructionsSheet`, `SessionTreeSheet`, `HomeManageSheet` and the `Home*Sheet(s)` files.
- `NewSessionSheet`, `NewSessionConfigurationOwner` (`NewSessionCreationOwner`), `ProjectSettingsSheet`.

## Contract

- **Authority.** Canonical truth is Gateway/Pi; `SessionPresentationStore` owns the mounted
  authority, `AppModel` is its façade, and `ChatTranscriptPresentationStore` owns only immutable,
  disposable rendering. `ChatView.body` never constructs the timeline. The mounted route supplies
  an immutable session ID to every prompt, mutation, extension response, terminal operation and
  secondary read; dashboard rows never become a subscription fallback.
- **Dashboard.** Rows are profile-qualified and only user sessions (subagent backing sessions
  stay hidden). Active rows first, held by `activeSince`; settled rows by `updatedAt`. The
  dashboard shows usage, Decisions, the selected server's Pinned artifacts (hidden when none; a row opens the artifact
  viewer, a trailing swipe unpins it, its View All opens the Artifacts sheet), Home's In Progress and Recently Completed workers, then Other Sessions;
  each capped section's View All opens its full list in a sheet. Recently Completed's sheet groups
  its rows under Today, Yesterday, Previous 7 Days, Previous 30 Days, then one header per month
  (`TronDateSections.recency`). A session row keeps one `TimelineView` whose relative-time clock pauses
  off screen, so scrolling never swaps a row's subtree. The Other Sessions sheet's
  leading toolbar button toggles Recent and By Project (folders per project and server, ten per
  folder by default, Settings › Appearance › **Chats per project**, 1–100), remembered on this
  iPhone (`dashboard.otherSessions.layout.v1`). Swipes:
  Archive/Unarchive (gray, `session-archive.v1`), Rename (theme accent), Mark Read/Unread (gray), Delete
  (red, no destructive role); every one confirms through the shared sheet and nothing is staged
  locally. **Archived (N)** is not on the dashboard: it is the last section of the Other Sessions sheet (View All) in
  both layouts, only for a non-zero count, collapsed until tapped (a non-zero count keeps the Other
  Sessions section and its View All on the dashboard even with no other sessions), and reads `archived: "only"` pages
  per server. Its rows open the session; Unarchive and Delete are in the row's context menu (the sheet
  is a ScrollView, so there are no swipes) and its accessibility actions, each confirmed. Sheet search
  filters loaded archived titles too, loading the first pages when a query starts.
- **Automation runs.** The Gateway's `SessionSummary.background` decides placement: a background
  session (an Automation run or `child` task nobody has typed into) is not on the dashboard. Runs stay
  reachable from Automations › an Automation's Recent Runs (status, a chat glyph once promoted); a
  `child` task's session from its parent's Manage Session › Tasks. A run's title is "<Automation> ·
  <time>" and its envelope header is a **Started by** chip opening the Automation (a **Deleted
  Automation** sheet when its Gateway's loaded catalog no longer has it).
- **Row markers.** A session row's trailing `SessionRowMarker` icons name aspects of the session
  (Automation-created, from reMarkable, forked), each with an accessibility label and no text; the
  reMarkable marker reads the Gateway's `SessionSummary.integration`.
  The **Decisions** row always shows when the Gateway has `decisions.v1`, with a check seal while
  nothing is open; its subtitle reads "No decisions waiting" only once a read confirms that.
  **View steps** opens the numbered instructions above the recommendation and summary. HTTPS links in
  questions, context and Details prose open separately from answering; labeled links show their destination
  host. Option controls stay selection-only; their prose links are in Details. Commands stay literal.
  In Decisions and the chat Decision sheet, revealing Submit while editing follows the padded end of the card through size changes until a manual scroll. A card moved to the back gives up note focus but keeps its draft.
  The same open card’s Details in chat and Decision Center can show **View Mac window** for a
  resolved native window entry. A tap presents Computer above Details without switching chats,
  answering the card or granting input. A stale tap reports an unavailable source in place.
  Dismissal and late failure return to Details; a failed source cannot be opened again there.
  A newer archive authority retires an in-flight pass and starts a fresh first-page pass; a
  continuation refused as `invalid_request` is not retried, and that server restarts from page
  one while retaining rows already shown.
  Search filters titles locally (`SessionTitleSearch`); content search is Home's `history` tool.
  The floating Home button's resting logo and working orb share `tronPrimary`; its waiting-for-user
  glyph keeps semantic amber.
- **Opening.** Every new presentation synchronizes a fresh bounded latest page behind an opaque
  surface with a centered pulse; cached or paged prefixes are never its baseline. One optional
  exact backward page fills a sparse tail. After one covered display frame the transcript reveals,
  and readiness (send, paging, interaction, extension routes) waits for a current first-ready frame.
  The composer stays mounted throughout. An interrupted open waits in `waitingForConnection`; a
  retained transcript shows `ChatRecoveryStatusLine` in the title's place after a two-second grace
  (#878), at once for credential or Gateway rejections.
- **Projection.** One deterministic `ChatTranscriptProjectionKernel` turns canonical entries into
  raw atoms and assembles joins, groups and semantic maps globally; there is no second projector.
  Work is serialized off the MainActor, coalesced to the newest source, and installed at a display
  frame while the last complete commit stays visible. Only canonical rows enter
  `ChatCommittedLedger`; streaming and runtime rows stay in `ChatLiveRegion`. Message presentation
  IDs come from the Gateway and are never rewritten; duplicate IDs fail closed into one fresh
  synchronization. `TranscriptRowPresentationPolicy` decides whether a row exists. Markdown and
  thinking are prepared off-main under one LRU (4 MiB, 512 Markdown, 4,096 thinking segments).
  For messages with thinking, the worker reuses the aligned fragment’s normalized parts.
  Swift string equality permits different UTF-8 spellings, so changed bytes and live text use
  the current snapshot directly. The LRU takes the newest source for each identity.
- **Viewport.** `ChatTranscriptOrientation` puts the newest row at the content origin.
  `ChatViewportMode` is `.pinned` (the native bottom size-change anchor owns growth, with zero app
  writes) or `.anchored` (top retention, target-free). Underflow uses that same anchor so a resize
  that briefly fits the whole transcript keeps the reading end. Only explicit intent changes mode.
  `ChatScrollCoordinator` owns the bounded commands: catch-up, semantic restore (within one point,
  one-second deadline) and prepend (eight-second deadline); every `ChatLayoutTransaction` ends
  settled or abandoned. Catch up from far back first jumps to a staged frame at the reveal (80–140
  points) above the newest end, measured from the pinned end so the composer and keyboard
  obstruction never shrink it, then scrolls smoothly (#330). A detached reader keeps one frozen installed commit until it returns.
  UIKit owns keyboard motion and the composer's single first responder; the composer is the
  ScrollView's sole bottom safe-area inset. Exactly one scroll owns the status-bar gesture.
- **Spatial roles.** Transcript and composer share a centered column up to 672 pt wide; the
  scroll surface stays full width. The write button keeps its own accessibility target beside
  Catch Up as the column resizes. User prompts right-anchored (≤ 364 points, clear glass), agent prose and
  tools left, system events centered. Entrances follow the role once per semantic identity;
  existing rows never animate stack-wide. An outgoing prompt installs at full natural size and
  only fades and rises 20 points over 280 ms, keeping its physical row through canonical
  replacement. Streaming text reveals newly admitted words by opacity only (220 ms fade).
- **Streaming Markdown lists.** The parser can reuse earlier items from the last block when the
  bytes through the newline before its final item match and the next line is still a list item.
  Otherwise that line might extend the preceding item. Reused ranges move with the current list;
  the final item and its continuation lines are parsed again.
- **Message menus.** The native menu hosts one real content tree and exposes its actual descendants,
  never a second accessibility rendering. The host forwards public traits and app-owned model,
  route, resource, presentation and theme context; its private SwiftUI layout/scroll environment
  belongs to that host and is not copied from the surrounding transcript. UIKit owns the native
  preview and menu lifetime; mutable actions recheck the live window, item identity and current action.
- **Composer.** Unfocused with an empty draft (no text, attachments, resources, annotations or
  picker), whatever caused it (send, keyboard dismissal, a sheet, backgrounding), the input bar's
  glass becomes one capsule in the bottom-right corner
  (`TronFloatingActionMetrics`: 20 pt from the side, 4 pt above the safe area or 8 pt above a keyboard) with
  its own smaller `chatSize` (48 pt): a chat bubble (`chat-composer-write`, "Write a message") whose tap focuses the input and
  whose 0.2 s hold opens the + menu (`TronHoldMenu`, shared with the dashboard button), with Stop to
  its left in the same capsule while running. With a vertical toolbar, the standalone bubble
  moves to the bottom of that bar; the editor, Stop pair and draft actions stay inline. The extension-activity button becomes a matching circle
  in the bottom-left corner; while the session has running child tasks (the snapshot's
  `runningChildTasks`) a matching circle left of it shows `ProcessActivityOrb` and opens Manage
  Session › Tasks. Counts above one sit outside the interactive glass so the lift cannot crop them.
  The compact controls spring up once after both the navigation transition and transcript opening finish (fade under Reduce Motion). Waiting for connection or a failed open
  still allows drafting.
  Without a keyboard the compact composer reserves 16 pt above the safe area. While the newest row
  is input-side (`isInputSide`: every row drawn trailing, such as a prompt, steer or queued card,
  or inbound context like a decision answer or task result) and the transcript follows the pinned
  tail, the transcript rises just enough to keep that row 8 pt above the capsule. Left-aligned rows
  never lift. A queued steer's card and its converted prompt share a bottom edge during the
  crossfade, including when the prompt has an attachment. The row's position in the inverted stack
  consumes that lift as replies grow; dragging releases it without changing the native pin or
  scroll range. The hold menu takes the button's own element order
  (the dashboard's is fixed; the chat button's matches the + menu). The catch-up arrow is a separate
  glass sibling right of the full bar or 8 pt left of the compact capsule. Matched glass geometry
  joins and separates the shapes without moving the capsule (compact Reduce Motion fades only). The same
  glass shape morphs between the two states alongside the keyboard (`ChatMotion.composerMorph`, a short ease-out
  under Reduce Motion) and the transcript inset follows its height; the caret stays clear until 85% of
  the morph (at once under Reduce Motion), while typing works throughout. Drafts remain editable during opening and active turns; only submission waits. Send
  replaces Stop when a draft exists; `acceptsQueuedPrompts` alone allows steering (the send
  menu picks steer or follow-up). Stop is preemptive and fenced by the operation ID. Queue cards
  (≤ 364 points) open an editor and cut long text like a user prompt; long-press reorders or clears. Steer cards and their editor
  share primary ink and clear glass with the Home sheet and Manage Session; follow-up stays purple.
  The shared prompt card owns annotation-envelope rendering in optimistic, pending and queued states:
  annotation chips sit inside the card beneath its header, even without typed text. Photo/file-only
  prompts keep their attachment content in the same card; empty typed text remains editable/sendable. `/` completes commands and
  prompts, `@` skills only (`skill-prompt.v1`). Picker secondary copy uses
  `TronTypography.subheadline`, matching sheet row subtitles; quote annotations (#899) compose `<annotation>`
  blocks into the sent text; Save hands the keyboard straight to the composer input (#1597); the annotation sheet shows its comment
  above its quote; the comment grows with its text and the sheet scrolls, with no inner box. On iPad
  only, Return sends like an enabled Send (hardware Shift+Return, IME commits, paste and dictation
  still edit) and saves the annotation bubble like its check (hardware Shift+Return adds a line). The `testPad*` journeys run on an iPad
  simulator and skip elsewhere; `testPhoneReturnInsertsNewline` keeps iPhone Return a newline.
  A completed assistant message's adjacent paragraphs, headings and list items are one TextKit
  run, so native Copy/Annotate ranges cross those block boundaries with emphasis, links, heading
  levels and list markers intact; each block keeps its own static-text accessibility element
  and frame, and a list item reads its marker. Selection stays on at accessibility text sizes.
  With the composer or a comment field holding the keyboard, message text selects without first
  responder (own drag, handles, loupe, Annotate + system menu); UIKit's text-interaction gestures
  other than the link tap are off, so they cannot ask for first responder and bounce the keyboard
  (#2383). That selection outlives its menu: it ends on a tap in its message text, another chat
  selection or Annotate; composer focus and taps elsewhere leave it drawn. Starting any chat
  selection clears every other one, so the transcript holds one at a time. A staged quote's tap
  keeps the sheet open and reveals the source above it via
  `ChatAnnotationPresenter` + a detached `ChatScrollCoordinator` reveal, then flashes it (#2387).
  An anchored quote exposes `chat.annotation.quote` as one button while its source presenter is
  available; its combined accessibility label remains the quoted text.
  Staged selections anchor by run-scoped UTF-16 range for their highlight (not persisted). Blockquotes,
  code blocks and each table cell are their own selectable runs through the same Annotate path; a
  selection does not cross them (#1112). Camera, photo and file attachments stage locally (10 items, 25 MiB);
  `CameraModel` drives one `AVCaptureSession` (#937), created lazily on first use because SwiftUI
  may construct and discard the sheet model every render; on a camera switch the first-frame
  detector is armed before the session commit. The camera sheet fits its content at full width: the
  live feed at the `.photo` preset's 3:4 and a captured photo at its own aspect, controls overlaid;
  a photo taller than the screen allows stays full height. The context ring opens Manage Session.
- **Streaming Markdown tables.** When extending a document, the parser can reuse the last table’s
  cells through the penultimate row if the raw bytes through its newline still match, including
  the header and separator. The separator occupies one source line but no rendered row. The last
  row is parsed again, and block identities and ranges always come from the current source.
- **Edge dictation.** `EdgeDictationController` (`EdgeDictation.swift`) owns the gesture and overlay,
  `EdgeDictationRecognizer` the microphone and speech. A one-finger hold of 0.3 s within the right 16 pt
  (the chrome inset) of the transcript's visible band, between the top bar and the composer or keyboard,
  starts it; 10 pt of movement first fails the hold, so a scroll or back swipe starting at the edge
  still scrolls, and taps, selection and the composer are outside the strip. It plays `dictationStarted`,
  and in one `GlassEffectContainer` a 48 pt glass mic disc materialises at the edge and, 90 ms later,
  a fixed-width glass card with the live text grows out of it (`glassEffectID`, matched geometry; no
  sound: one would land in the recording). The disc itself pulses while listening: a smoothed
  scale (up to 12%) and accent tint follow the input level, and the glyph breathes while listening.
  The card's glass sits over an 88% surface fill so its text reads over any transcript. Dragging toward the centre past 72 pt arms a red
  trash disc with a selection tick and a semibold red "Release to cancel"; back un-arms. Release while armed discards; release with text
  appends it to the draft (`ComposerDraftTextPolicy.appending`, one space when the draft does not end
  in whitespace, caret at the end, no focus change so the keyboard does not jump in) and the card
  stretches into the composer as it fades; empty text dismisses quietly. Speech is iOS 26
  `SpeechAnalyzer` + `DictationTranscriber` on device (punctuation, emoji, volatile results;
  model assets download on first use), audio `.record`/`.measurement`, deactivated with
  notify-others and the previous category restored after every path, on an audio interruption and when the scene backgrounds.
  Denied, restricted, unsupported-language or failed starts show one line in the card, held 1.6 s after
  release; an audio interruption before any text arrives shows one too, and the card shows at most the
  latest 120 characters. The disc's centre is fixed once at the hold (64 pt above the finger, clamped
  so 128 pt below its top stay in the band); the card's top aligns with the disc's and it grows only
  downward, so nothing moves vertically after the first frame. Text finalized after release lands even if the scene backgrounds meanwhile. Reduce Motion
  crossfades, with no scale pulse (only the tint follows the level).
- **Tools.** Calls and results join by `toolCallId` into one chip; consecutive calls with equal
  nonempty segments form one run chip whose aggregate sheet lists bounded summary rows. Only the
  latest invocation can tint a running or settled chip red: canonical transcript group order, then finalized
  `groupIndex` within the last group, never result-arrival or timing metadata. Aggregate failure count,
  icon and elapsed labels remain cumulative. Other active runs are amber. The
  chip and its aggregate sheet read one `ChatToolRunPresentation.tone`; only the list reverses
  declaration order. A single-decision receipt keeps its own chip and Decision sheet between
  ordinary stretches; list and metrics calls stay in the aggregate. Every
  chip opens a top-anchored detail sheet presented above the rows by `ChatTranscriptSheetRoutes`,
  starting at medium per fresh presentation. Every tool sheet is the Gateway's `tron.toolview.v1` view
  (`TranscriptItem.view`, built by `kernel/projection/tool-view.ts`): `ToolViewBody` draws its title,
  summary, status and blocks (key-value, markdown, code, diff, terminal, table, list, image, link,
  JSON, messages) in one serif sheet with flat containers; the app never reads a tool's payload to lay it out.
  A `messages` block (History find and read) draws each message as a card: actor or tool pill, kind tag,
  relative time, the text with the query highlighted, then id, absolute time and a quiet "+N characters";
  a focused message is outlined and its neighbours dimmed; its note is one caption below.
  A running call without a view shows its input and live output as code. The top-leading info button
  opens one **Technical details** sheet (`ToolTechnicalDetails`): execution facts, then raw input,
  output and details JSON inline. Links open only for http, https and mailto. [Display
  artifacts](../../../docs/display-artifacts.md) owns display, memory-bounded photo previews and honest
  load-failure fallback. An executing Chrome or computer `handoff` call shows **Take Over** and **View** beside its run only when the
  connected Gateway advertises `computer-handoff.v2` and the call reported `details.handoff: "ready"` with its
  `offer` and four-line `guide`. Decision Center takes the same guide from its live source excerpt.
  Without both the generation and guide neither route offers control. Instructions stay with the
  Computer sheet while connecting, viewing and controlling, independently of frame availability.
  The sheet emphasizes the action and Hand Back cue. Short guides fit their contents; longer ones
  scroll separately from the status, aspect-fit viewport and bottom controls.
  Once a chat's opening is ready, the app is active and nothing else is in front (no question, editor,
  context, activity, queue, attachment, Home or other display sheet) and the chat was not opened for a decision
  review (whose other prompts wait for an explicit tap), a
  waiting offer opens that viewer by itself, once per offer per chat opening (opening it from the chip counts), and
  never takes over. It opens the one Computer viewer (`ComputerSheet` → `ComputerHandoffControl.swift`): read-only
  `computer.handoff.view` frames of that exact offer, with **Take Over** in the toolbar. A refused view says why
  instead of waiting: a `mac_locked` refusal says Take Over unlocks the Mac (only Take Over wakes it), `display_asleep`
  asks to wake the display, and any other refusal shows the Gateway's message. Take Over turns the
  same sheet into control with Hand Back and Stop side by side. A tap on Take Over in chat or on the
  invitation card takes the same path with a one-use claim bound to the tapped connection, without a
  second prompt. The card resolves only the live offer, never accepts a swipe or answer and retires
  when the tool finishes. Other decisions, approval cards and live viewers keep their own actions.
  Hand Back waits for target verification. A failed or lost result never implies a successful return
  or prompts a retry. Close dismisses the result; it does not authorize continuation. After a
  successful Hand Back it keeps the last frame, read-only with "Last view · not live" above the viewport, only
  while the sheet stays presented and the app active; any other ending, leaving the app or closing the sheet drops it.
  A Chrome chat return with that last view confirms in the sheet alone. Native and invitation claims
  retain their notice, including when the retiring card dismisses the sheet. Stop
  still supersedes a Hand Back pressed while starting. In
  control it polls frames (paused for 2 s after a touch and while the app is not
  active). Resizing the viewport cancels its gestures, clears the touch mark and refits the image
  without ending control. The viewer binds each tap or scroll to the frame under the finger at touch-down, marks the touch at once
  and dims the frame until the Gateway answers ("Sending…", then "Sent. Updating the screen…" until a
  changed frame), ignores touches while one is pending, and never asks to tap again: a touch on a frame that
  changed underneath it says "Not sent". A touch during a frame refresh is held, never sent, until the
  refresh returns and is sent once only if the new frame's bytes equal the touched one's. Nothing is sent once
  Hand Back or Stop is pressed or control ended, and a late result never replaces the ending message. Hand Back
  pressed while a tap is in flight waits for that tap's result and then hands back once ("Handing back after the
  last tap…"); Stop supersedes it at once and says the last tap may have been sent. A Stop whose request failed
  says it may not have reached the Mac. Masking also drops any held touch, the touch mark and the last frame's
  bytes. It has no keyboard
  input, shows a view-only frame (`interactive: false`) without sending taps, says "may have been sent" for
  anything but a
  Gateway-answered `invalid_request` refusal, never resends, keeps every call on the connection that started control,
  sends a Hand Back or Stop pressed while starting exactly once after start, and stops control when it closes
  without Hand Back. It drops the frame at the first failed refresh, when the app leaves the foreground, at end and
  for any result that arrives after control changed. While the sheet is up the app holds a private marker in the shared Keychain group (one per app
  variant, removed only by its owner, which records the clearance time on the host clock). If it cannot
  set the marker the sheet shows no frame. The ReplayKit broadcast refuses while any variant's marker
  exists or cannot be read, and afterwards shares only frames presented after the latest clearance. A
  stale marker is cleared at launch. Leaving the app (for a second factor) drops the frame and sends no
  Stop; opening the viewer and Take Over again resumes the paused offer. A decision's `handoff` source opens the same viewer for its exact offer. Display and decision live views stay
  read-only. In control it logs `computer.handoff.takeover-to-frame` and `computer.handoff.tap-to-changed-frame`
  (milliseconds from the gesture's end to applying the first frame whose bytes differ, a proxy for
  presentation, not a display-link measurement) to the app log. The test host uses its own Keychain group. `ToolDetailPresentation` owns one name/icon catalog for transcript chips,
  sheet titles and resource tools; codemode's nested displays open from their display blocks; unknown
  extension/MCP names are humanized without changing
  invocation identity.
- **Native change reviews.** An agent's change that needs the maintainer's tap arrives as the
  native `change` interaction and presents `ChangeReviewSheet` from the interaction sheet (a
  `provider-api-key` review adds its secure key field); generic
  forms and ask_user never authorize effects. “Review the exact card” rereads the decision and opens
  a dedicated conversation route with its own identity. Only the matching live change can appear
  automatically on that visit. Closing the review, leaving the active scene or losing the original
  connection never picks a different prompt. Other prompts on that route require an explicit tap.
  Ordinary chat keeps its normal presentation order. Historical settings-outcome contexts use the
  ordinary context viewer. `ChatTranscriptSheetRoutes` owns transcript sheets
  above lazy rows, including push review, so scrolling cannot dismiss them. Positive status uses
  the compact-pill owner's contrast-safe success palette; failures keep the shared error palette.
- **Thinking and context.** Thinking shows at most four measured lines, opening the full trace on
  tap. Compaction, branch, configuration and extension status share one notification-pill language;
  command pills never show arguments. Built-in MCP startup warnings use the service name and impact
  on the pill and sheet, without terminal commands or raw diagnostics. Chat formats the same stored
  notification on arrival and replay. Every row another agent or Tron delivered (custom messages and
  prompts Tron sent: messages, steers, briefs, decisions, task and child results, triggers) is
  right-aligned context drawn only from its `semantic.inbound` envelope (`InboundEnvelope` in
  `Protocol.dfy`; `InboundEventPresentation`), never from its text: the pill is the Gateway's
  one-line `summary`, its icon and tone come from the typed event, and the pending count is a
  footnote. A custom input bound to a Home wake leads with Home’s status symbol and text,
  then the sender’s summary, sharing two lines at most with tail truncation and no elapsed
  time. The accessibility value describes Home’s
  processing, not the worker’s state. Only the input’s own invocation IDs and lifecycle count,
  never nearby tools or session phase.
  `InboundEventSheet` names the sender and draws the row's Gateway view through
  `ToolViewBody`, omitting the summary pill when it repeats the sheet title. A decision-answered
  row instead shows the Decision Center's `DecisionCard` for that
  decision (answered, so read-only with the chosen option marked) once `decision.get` loads it, and
  keeps the Gateway view when it cannot. Every pill and chip draws in `TronPillShape`
  (corner radius min(height/2, 18)): one line stays a capsule, a wrapped pill becomes a rounded
  rectangle. The exact text (attribution line and model instructions), details JSON and the
  envelope's ids stay behind its top-leading info button, in the shared **Technical details** sheet
  tool details use. `ChatSemanticPillRole` owns chip color by message
  category, never origin kind: tools and own-session chrome use theme ink (running amber, failed
  red), Automation `tronAutomation` teal, Worker `tronSteel`, subagent-origin context seafoam, notifications and
  processes blue, commands and prompt templates indigo, other inbound context neutral slate.
- **Provider errors.** The projection kernel joins all adjacent assistant-error occurrences,
  including mixed types. Every visible non-error row (user Continue, model change, assistant
  content or tool activity) splits a run; empty error text parts do not. The first presentation
  identity stays stable as a live tail joins and settles; cold/history uses the same assembler.
  Gateway `errorInfo` owns friendly classification; there is no provider mapping in Swift.
  One centered compact error pill shows the uniform message or Provider errors and a ×N count.
  `ChatCompactPillSurface` enforces interactive Liquid Glass, with semantic red tint and stronger
  error ink; only non-tappable informational pills may retain a flat surface.
  The existing transcript notification route keeps its sheet live above lazy rows.
  `ChatDetailSheet` owns navigation/Done, content-fit sizing, top chrome and insets; its body is the
  run's `ToolView` (`ChatProviderErrorView.swift`): runs add a Breakdown list, then per occurrence,
  newest first, a details key-value block (model, type, time, HTTP status) and the message as code.
  Its Technical details sheet holds entry and request IDs and each raw error text.
- **Haptics.** Live events only, through `TronHaptics`; `ChatLiveHapticLedger` tells live from restored.
- **Extension interactions.** The mounted route is the sole sheet owner and presents pending
  interactions only after the first ready frame. Forms (one to eight questions) keep a device-local
  draft; swipe-down preserves it and only Cancel resolves. Retained extension state is reachable
  only through the one **Activity** sheet.
- **Manage Session.** Usage card (tokens left over the used line, Compact Now trailing), then
  `MCPSignInCard` (only while an MCP server reported by `mcp.list` needs sign-in; Sign In starts
  `mcp.auth.start` for this session and opens `MCPAuthSheet`), then the shared system-primary `ManageModelConfigurationCard` (catalog model/provider, Switch Model, Effort and
  Context Window), read from `settings.resolve`, the model catalog and the session's thinking levels; writes
  go through `settings.change`; the shared approval sheet owns request review.
  Session container: Workspace (`workspace-inspector.v1`), Instructions, Session
  History (`session-history-pages.v1`), Tasks (`TasksSheet(owner: .session(id))`, the session's child tasks; its subtitle reads "N running" with a pulse while any run);
  Terminal and Export as HTML/JSON, then an **All Settings** card (`manage-session-settings`) opening Settings over it. Workspace gives its single-line horizontally scrolling path a full line above a
  horizontally scrolling status-pill row; status content stays clipped to that row. Manage Session, the Home sheet and every sheet they open take
  the selected primary sheet theme (semantic colors aside). Session's usage, Model, workspace/history
  and settings containers share one primary-ink theme scope. The plain context usage bar
  and history prompt/response icons and Current pill resolve `tronPrimary` in their shared owners;
  Current pill fill/border derive from the same ink. Instructions lists its sections as the shared
  `TronListCard` feed (title, summary, then an Each turn tag and one owner tag as trailing `TronTagPill`s that wrap below the title together when the row is narrow) and names a section's shared source
  once, in its Source group; entry rows carry no icon or source column, and a footnote names an entry's
  source only when it differs from that shared source (or its contributing tools for a rule). Other history kinds retain semantic colors.
  A sub-sheet's `title` constant (or
  `HomeSheetDestination.title`) is also its row's label.
- **Top bar.** `ChatTopBar` owns the chat's top chrome (Back, title or recovery status, and the
  context ring, which opens the Home sheet in Home's chat and Manage Session elsewhere) as a
  top safe-area inset with at least 16 pt above the controls and 16 pt side insets plus the
  leading `containerCornerInsets`. When the system provides a vertical toolbar, native Back and
  the context ring move there, leaving the title in the inset. Otherwise the navigation bar stays
  hidden and `InteractivePopGestureEnabler` keeps the edge gesture. UI tests find the inset as `chat.top-bar`.
- **Back swipe with the keyboard up.** UIKit drops the keyboard's safe area when the interactive pop
  begins while the keyboard keeps sliding with the chat. `InteractivePopKeyboardHold` holds the bottom
  inset measured at the gesture's start for the whole swipe, so the transcript and composer stay where
  they were; a cancelled swipe releases it once the returning keyboard restores that inset (or after
  one second), and a completed swipe leaves with it held.
- **Back to the opening sheet.** A chat opened from a dashboard sheet (Automations and its detail,
  a View All section, Decisions) or from a Home sheet inside a chat (Tasks' Open
  Session, Manage Home's Automations) records that sheet with its route; when the chat is popped (Back or
  swipe) with no replacement route, `SessionShellView` re-presents the sheet. Sheet-local state such as
  scroll position is not kept; the dashboard Automations sheet keeps its open detail, and a Home sheet
  returns to its own destination (Manage Home for its Automations).
- **Home.** The floating Home button routes the `openSessionId` from `home.status`; Home's composer sends
  `home.prompt` and follows a successor chapter carrying the unsent draft. A chat claiming Home reads
  **Home** in its top bar: its ring opens the Home sheet, and the composer's Stop is the only Stop (#811). Home sheets are routed by `ChatView`'s `HomeSheetRoute`, open at medium,
  and read through `HomeSheetReadOwner`; Tasks follow the Gateway
  [Home contract](../../../../gateway/src/modules/home/tasks.md). `HomeContextSummaryCard` shows a native used-fraction ring, state and pressure-colored
  worker pills, cumulative Total tokens (`input + output + cacheRead + cacheWrite`) and the latest
  cache-hit percentage, with the ring centered against title and subtext together. Its stats line
  uses `SessionSummaryTypography.usageValue` (the shared Dynamic Type code family at the settings
  subtext size), independent of the selected reading family. Both Manage
  surfaces place their model card immediately below the summary. Normal sessions retain their own summary. Profile groups active notes by personal area, then superseded or retired notes under No longer applied, in a `TronFeedScroll` and shows exact scope paths; its top-leading `TronFilterMenu` narrows by area, kind and status and its sheet search matches note text and path, both over the loaded list, with **Confirmed by you** / **Inferred** states; confirmation is per exact note, never bulk. Prior organization stays read-only until explicit placement review. Placement does not grant execution permission. Retire uses destructive styling throughout. Chapter cards show the
  opening of the first maintainer message (else the first message) among its first ten and keep their message/task counts in shared tags. Every `TronSettingsRow` and `TronListRow` subtitle uses
  `TronTypography.subheadline` (13 pt, smaller than the title), with no per-row override except `monoSubtext` paths in code type; task Result and Worker values, including timestamps,
  multiline check-ins and live-run times, read the same. Values wrap without a line cap; titles keep their existing typography.
  Message attribution tags are unchanged. History Entry heads with
  `TronTagPill`s: Current or Other branch, the kind, the time, the `#entry` id,
  then branches and bookmark. Actions are `TronSettingsRow`s in one settings group, as TaskSheet's
  Output and Control. Metadata, Actions and Content flow together in one sheet scroll view. Content
  is Markdown for a prompt or response and `TronTypography.codeJSON` text otherwise (the code size
  `TaskTextSheet`'s transcript also uses), on a natural-height surface, never an independently
  scrolling reader or a sheet-height frame.
  Detail sheets put
  Summary before the message, show tool JSON/output in the shared code block, and expose canonical
  transcript plus shared technical metadata. Captions use `settingsRowSubtext` across surfaces.
  Shared list previews measure and place at the same line-limited height, keeping task-card
  metadata insets balanced without changing other sheets' padding.
- **Dashboard usage.** Provider names remain visible while only their value cells use the shared
  Providers skeleton (static with Reduce Motion). Refresh retains published values. Manage Session
  keeps its published Workspace row when a subsheet covers it; only a different cwd clears it.
- **New Session.** Settings, trust and Git preparation are fenced to the original profile,
  lifecycle and workspace; one command per gesture; a created route is consumed once and never
  replayed into a replacement Mac.

## Invariants

- Opening, paging and live intake never reveal an unverified projection; coverage retires
  disposable work but never accepted commands, drafts or canonical intake.
- Detached readers receive no automatic scroll writes; pinned readers follow only through the
  native anchor.
- Disposable state (opening, imports, entrance ledger, display selection) lives in
  `ChatSessionPresentation`; nothing here is persisted except drafts via State.
- Dashboard row context and relative timestamps use the shared code caption typography,
  independent of the reading family, including View All.
- Reduce Motion removes spatial motion and never hides authoritative text.
- The Home sheet (the ring's sheet, titled **Home**) leads its toolbar with the shared Mac Terminal
  button (`home-mac-terminal`) and lists the summary card, Instructions, History, Tasks, Profile, Artifacts and
  Automations (the dashboard's own sheets; Open Session there is disabled for other Gateways), then one card holding a **Manage Home** row (`home-manage-controls`) and an **All Settings** row (`home-manage-settings`, Settings over the Home sheet); Manage Home opens
  a subsheet with the model card, Pause/Resume Home (`home-manage-pause`/`home-manage-resume`) and
  destructive Disable Home (`home-manage-disable`) rows, read from its own `home.manage` status; each
  tap presents a `TronConfirmationSheet` before the mutation. An unresolved Home command replaces them
  with Check completion (`home-manage-check-completion`).
- Home delegation is global (one Home per Gateway) and shows in the Manage Home subsheet below its rows
  (`HomeTaskPermissionsView`, polled `home.taskPermissions`) only when there is something to act on:
  an active or to-be-reconfirmed scope (`home-delegation`: title "Home delegation", subtitle "All trusted
  projects", Active/Reconfirm pill and Revoke as trailing content that stacks below the labels before it
  could cover them), Reconfirm permissions when needed, and each available one-use grant (key, target, Revoke).
  With none, it shows nothing, including no loading or error state. Every Revoke confirms in a
  `TronConfirmationSheet`; granting stays on the native approval card.
- **Tasks.** One `TasksSheet(owner:)` serves Home (owner `home`, Home sheet › Tasks) and a session's children
  (owner `session:<id>`, Manage Session › Tasks), reading `tasks.list` and `tasks.spend` (the caption's token total).
  A row opens `TaskSheet`: `tasks.status` detail, Output (Report from `tasks.report`, settled only; Transcript from
  `tasks.transcript`, each paged in `TaskTextSheet`), Control (Steer and Stop while active, Resume once settled,
  through `tasks.steer`/`tasks.stop`/`tasks.resume` with a confirmation or text entry). Home adds View all
  check-ins (`home.taskHistory`) and Redeliver (`home.redeliverTaskResult`), which carry Home's route.
  While the task has a worker session, the top-leading Open Session dismisses the whole sheet stack and
  opens it: from Home through the Home sheet's staged return, from Manage Session through its staged route.
  Accessibility identifiers take the owner's prefix (`home-…`, `session-…`); the caption's token total covers every
  task of the owner, whatever the filter; it is read after the first page and again on the next poll after a task sheet closes.
- Tasks and check-in history use `TronFeedRow.unique` to derive positions once per render, keeping the first occurrence across pages.
  Tasks default to all work; the top-leading `TronFilterMenu` narrows to in-progress or finished. The list has no Reload: it re-reads its first page every 5 s while active and only that page is loaded (a second page ends the poll); a failed read waits
  for Retry. View all check-ins keeps Reload and does not poll. The Gateway owns grouping by explicit resume links, never by title.
- Task check-ins use shared list insets and line/block spacing once per record: summary headline,
  under a heading (Latest check-in) the body starts on the settings-row text column, past the icon,
  standard settings-size current-operation metadata and labelled Done/Next/Blocked fields.
  Relative time shares the heading row with a full 44-point target and opens
  the exact date and operation, also available to accessibility. Canonical prose stays literal;
  missing spaces in submitted prose are never guessed by a renderer.
- View all check-ins uses the shared paged feed across every resume, retaining operation
  events even when no check-in was sent. A check-in opens its carried full record without
  another read; the feed's identity fences its filter and each continuation. An explicit
  incomplete-history notice preserves evidence gaps rather than inventing missing records.

## Entry points

`SessionShellView.swift`, `ChatView.swift`, `ChatTranscriptPresentationStore.swift`,
`ChatScrollCoordinator.swift`, `ChatComposerView.swift`, `ToolDetailSheet.swift`,
`HomeManageSheet.swift`.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `display.media` | error | A current artifact download failed or its AVPlayerItem failed, once per preparation (`DisplayVideoPlayback.swift`): `requestID`, `stage`, player `status`, allowlisted error `domain`/`code` and one underlying pair; never names, paths or URLs |
| `display.html` | error | The HTML display sandbox could not be armed (`ChatDisplayViews.swift`). `networkRules=false`: the network-blocking rule list did not compile, so the page is not loaded and the fallback shows. `scripts=off peerConnectionsDisabled=false`: a build that admits page scripts could not confirm WebRTC off, so the sheet rendered the page script-free |
| `opening.failed` | warning | The conversation layout did not settle and the open failed (`ChatView.swift`); settlement reasons in `details`. Chat's trace records: [Core](../../../Core/README.md#signals) |

## Verify

`TronMobileUITests/TronIntegrationSheetsUITests`, `TronMobileUITests/DecisionCenterUITests` (Decision Center stack, details, History and the inline card, light and dark) and `TronMobileUITests/ComputerHandoffUITests` (`HostedComputerHandoffFixture`: Take Over, a tap bound to the displayed capture, Hand Back, an uncertain input not resent) are the hosted UI journeys kept on demand. Real
boundaries: `scripts/ios-gateway-e2e-test run-ui` and `scripts/tron test gateway
src/e2e/sessions/home-activation.e2e.test.ts`. Motion,
gestures, the private top blur and the keyboard need a `Tron Device` check.

## Not here
Mounted-session state and drafts: [State](../../State/README.md). Event and sync rules:
[events](../../../docs/events.md). Shared components and sheet rules:
[presentation parity](../../../docs/presentation-parity.md). Settings sheets reached from Manage
Session: [Settings](../Settings/README.md). Terminals: [Terminal](../Terminal/README.md).
