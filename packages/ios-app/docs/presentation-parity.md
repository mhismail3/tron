# Presentation parity

The shared iOS presentation contract. It binds every feature module; the components it names
live in the presentation module ([`Sources/UI`](../Sources/UI/README.md)) unless a path says
otherwise. Feature-specific layouts belong to their module README.

## Owner rule

- Scroll indicators are hidden at the app root (`TronMobileApp.swift`) and again on every managed
  sheet surface (`ManagedSheetPresentation.swift`), because presented sheet content does not inherit
  the presenter's indicator visibility. Only the chat transcript's own scroll view
  (`ChatTranscriptScrollView.swift`) shows its indicator; its rows hide theirs.
  UIKit scroll views ignore that environment, so the terminal, the read-only text reader and
  `tronTextEditor()` (SwiftUI `TextEditor`, which binds the nearest `UITextView` under it and logs the
  `text-editor.indicators-unpinned` fault if it finds none) turn their own indicators off.
- Long single-line text truncates at the tail (the system default; paths and URLs are text). Only ID
  values (session, task, decision, operation and request IDs, commit SHAs, revisions, digests and hashes)
  truncate in the middle, through `tronIdentifierTruncation`. Table values (`TronMetadataTable`,
  Automation facts) stay on one line in place beside their label.
- Every UI/UX change first inspects its neighboring surface owners and this contract. Runtime
  correctness does not authorize a one-off visual pattern: availability explanations use the
  existing information/navigation treatment, and actual in-flight work uses the existing
  control/selection loading.
- Preserve touch and VoiceOver access, Dynamic Type, identity, focus and native layout.
- An approved pattern change updates the shared component and this contract together.
- New features compose these primitives instead of `.body`, `.caption`, stock bordered controls,
  rounded UIKit fields, or system segmented styles.
- The pre-Gateway client is the interaction baseline; the Gateway migration defines no new visual
  language. The session shell stays mounted under the adaptive first-run sheet, and session
  creation keeps the floating action.
- Prefer real-app journeys over source-string checks or broad golden snapshots. Layout assertions
  use bounded tolerances only for an identified width/chrome risk; screenshots are diagnostic
  evidence, not a substitute for a successful interaction. Simulator captures are not
  physical-device acceptance.

## App-wide boundary

`TronPresentation.swift` is the app-wide presentation boundary. The app root installs the
selected type family and the theme-accent interaction tint. Every app-owned Form/List uses the Tron
collection surface; section headers, titles, search, segmented choices, fields, editors, toolbar
typography, row actions, icon buttons, loading labels and prominent actions use shared semantic
components. Toolbar and sheet action icons are theme accent while their container geometry and
Liquid Glass stay default iOS styling, never a second app-drawn container.

- **Surfaces.** Three rules, one owner each (the iOS source policy refuses any other
  `tronScrollSurface` caller): (1) every single container is clear Liquid Glass
  (`tronGlassSurface`, `TronGlassCard`); (2) each entry of a variable-count list is a
  `TronFeedCard`/`TronListCard`, the lift surface: a lifted white fill (Container Opacity scales
  it), glass's edge light as two static strokes (a light inner edge brightest along the top,
  bottom and corners and clear along the sides, over a dark outer hairline) and a soft shadow,
  same geometry, no live backdrop per row; (3) a single
  container that can be very long uses `tronLongContentSurface`, glass up to
  `TronLongContentPolicy.flatSurfaceCharacterThreshold` characters (`flatSurfaceLineThreshold`
  lines for diffs) and lift above it, with identical padding and typography. (4) Explanatory
  and context captions sit bare on the sheet, never in a container (`TronSheetCaption`). Long
  settings screens use lazy outer stacks; small divider-owned sections stay eager. Bounded card stacks that host a
  presenter (Settings sections, Manage Session) stay in an ordinary stack, because lazy eviction
  of glass cards invalidates SwiftUI's layout graph and can end a nested presenter's lifetime.
- **Code insets.** Inside a settings group, monospace content is a `TronSettingsCodeRow` (provider-error messages,
  review exact values), so the group stays the only container.
- **Long content.** Prompt text
  keeps about `promptVisibleLines` lines and masks only the text's bottom ink on overflow; the
  parent glass is never inset-filtered or painted. Only an overflowing prompt opens the full
  shared Markdown reader, routed by the transcript so lazy row retirement cannot dismiss it;
  an overflowing editable queue card opens its editor instead.
- **Typography.** `TronFontLoader` builds descriptor fonts (custom weights, Recursive `MONO`/`CASL`,
  Source Serif optical sizing) from the bundled catalog and the `fontFamily`, `monoFontFamily` and
  `fontAxisValues` preferences, falling back to the matching system role. Created fonts are reused,
  bounded, keyed by every shaping input; Dynamic Type scaling stays with SwiftUI and
  `UIFontMetrics`. Left-aligned secondary copy uses the reading family (serif by default);
  monospace is reserved for token values, durations and tool identifiers.
- **Pills.** Every compact chat pill and tool status/metadata chip uses one leading rhythm: a
  13-point symbol (or a pulse at that nominal size with 20% footprint compensation), then a
  five-point gap. Only a pill with real detail is an interactive Liquid Glass button; no-detail
  pills use a flat tinted fill with identical type and geometry. Tones are `Sendable` semantic
  values resolved to colors only at the view boundary. Every tappable pill/chip opening a sheet
  uses clear Liquid Glass through its shared surface. Provider-error runs retain centered
  alignment and clear glass with contrast-safe red error ink; no flat error override.
- **Role palette.** User input uses `promptText` (theme ink in dark, label in light); tools system primary text with theme-accent icons, commands indigo, attributed extension
  context violet, informational notifications system primary, unknown context slate, warnings amber,
  failures red. Producer and category stay in text so color is never the only signal.

## Sheets and chrome

- **Alignment.** The sheet margin is for surfaces, not text. `tronSectionHeading` aligns headings,
  counts and actions with the row’s content edges (`TronListMetrics.horizontalPadding`, 14 pt
  inside the card). Align loose labels and bare text beside cards to those edges too. Grouped feeds
  use `TronListSectionHeader`: in icon-led lists such as Artifacts the heading aligns with the
  icon’s leading edge, the same inset as text-only rows; counts stay at the trailing inset.
  Compact dashboard rows supply their own metrics. Never pad a heading twice. A heading after a caption keeps the same section gap as one after a row;
  only a heading at the very start of a list omits it. An in-card heading uses zero extra inset.
- **Explanations.** Introductions, section details and footers use `TronSheetCaption`, including
  History’s optional budget header: bare text in `TronTypography.settingsRowSubtext` and label
  color, inset by the row’s 14 pt so it lines up with headings and row text, with a 4 pt
  (`TronListMetrics.lineGap`) vertical inset. Use `TronCaption` inside an existing card. Keep
  selectable documents, prompts, controls, errors and empty states in their own components.

- **Managed sheets.** All app-owned sheets and binding-owned picker/alert boundaries use the
  managed presentation modifiers (`tronManagedSheet`, progressive links); `packages/ios-app/scripts/test-source-policy.sh`
  rejects raw native sheet calls. Their state rules are in
  [Presentation-scoped state](#presentation-scoped-state).
- **Sheet presenter.** Regular-width windows and windows with side safe areas use native sheets
  so the system can move controls between the top and side during resizing. On compact iPhone
  windows without side insets, managed sheets use `TronSheetStage`
  (`Components/TronSheetPresentation.swift`): SwiftUI still presents and dismisses it (as its own
  transparent full-screen cover, so bindings, `onDismiss`, `@Environment(\.dismiss)` and
  `interactiveDismissDisabled` keep their SwiftUI owner), and the stage's transition animators put
  the content on one card that matches the iOS 26 sheet: Liquid Glass, 8 pt side and bottom insets,
  continuous 38 pt top and 54 pt bottom corners, no grabber, the native dimming behind the front
  sheet, glass in the sheet's own colour scheme, a 16 pt top safe area (the system bar's glass buttons sit at it and 16 pt from the sides, so a
  corner button's 21 pt radius plus its 16 pt inset meets the sheet's corner, concentric) and the
  device's bottom inset. The content lays out at the full container width and the card scales it
  to its own width, as the native floating sheet does. System presentations (share sheet, photo
  picker, file importer, Safari, popovers) and iPad (`TronPadSheetMode`) stay native. All
  progressive disclosure moves onto this one presenter; a surface never gets its own sheet patch.
- **Presentation haptics.** Managed sheets (including nested sheets)
  and system pickers play one medium, full-intensity impact through `TronHaptics`, respecting System Haptics.
  Semantic interaction patterns and exclusions are in the [UI haptic map](../Sources/UI/README.md#haptic-map).
  Presenters adopt already-presented state silently; height changes, replacements, re-renders and
  dismissals do not tap. The question interaction keeps only its existing live attention cue;
  state-driven onboarding and pending editor confirmations remain silent across launch/reconnect.
- **Toolbar tint.** Every sheet a row opens inherits its card's accent through
  `TronProgressiveSheetLink`. Every toolbar action uses `tronToolbarAction(accent:role:)` with the
  accent the sheet gives `TronSheetTitle`; both resolve through `TronSheetTint` (inherited Settings
  tint, else the sheet's accent, else theme accent). Only `.destructive` (red) differs; `.neutral`
  Close/Cancel is system primary, and a disabled action greys itself; never paint toolbar icons
  directly.
- **Dismissal.** Modal detail flows dismiss with the native top-right check; top-left dismissal is
  reserved for navigation. Sheets never use pull-to-refresh: History, packages and providers expose
  Reload in the toolbar, Home Tasks re-reads its first page every 5 s while active, and dashboards
  converge through live Gateway invalidations.
- **Filter.** A sheet's filter popup is only `TronFilterMenu` (`Theme/TronSheetSearch.swift`) in the
  top-leading toolbar slot: the native glass `Menu`, its glyph switching to the filled circle while any
  filter is on. One dimension is one inline `TronFilterPicker` whose first option is "All …". Several
  dimensions start with an "All …" reset row, then one `TronFilterPicker` submenu per dimension, each
  first option "Any …". Options are text only, so every row puts its checkmark in the same column.
  Native menu rows draw in the system font (UIKit menus take no font), never the app font.
- **Search.** A sheet searches only through `tronSheetSearch` (`Theme/TronSheetSearch.swift`), applied
  inside the sheet's NavigationStack. Search is hidden by default: a magnifier sits in the top-trailing
  toolbar slot, just before the sheet's own trailing action (Done), with any top-leading actions
  unchanged. For leading search, pass `placement: .topBarLeading` and declare companions in `actions`
  (Artifacts and Profile filters, History Chapters, Other Sessions layout). The magnifier leaves and rejoins
  one native toolbar group, alone or alongside companions that stay put. Tapping it drives one state change under one
  spring (`TronSheetSearchMetrics.motion`): the field's glass capsule grows out of the magnifier's frame to
  the full row, the cancel X slides out of the capsule's trailing edge into the column of the sheet's
  trailing toolbar control (measured from the navigation bar, so it sits under Done at the same 44 pt
  size). A sheet that filters its own list in place by the query (Profile, Artifacts: `tronSheetSearch`
  without results) keeps that list as one view whose top inset grows and shrinks with the field row under
  the same spring, so it never doubles or jumps; a sheet with separate results crossfades its stationary
  content and results overlay sequentially inside composited groups (so `UIScrollView` layers never
  reparent across safe-area origins on open or dismiss), while scope chips fade with the results. Cancel
  runs the same spring back into the magnifier. Under Reduce Motion the field and results crossfade in
  place and an in-place list's inset changes without animation. The field requests focus on tap,
  alongside the 0.22 s expansion rather than after it. A results sheet swaps
  its content for its results (optional scopes are chips under the field); the magnifier glyph, clear and cancel buttons
  and chips use the sheet tint (`TronSheetTint`), never system grey. While search is active the
  sheet keeps the fitted height it had settled when search opened (the measure stays live and is taken
  again when search closes), so neither the fitted height (stage or native detent) nor the
  fitted-content state follows a filtered list; on the iPhone stage the sheet keeps its frame
  (the stage neither refits nor lets the keyboard shorten it; results scroll under the keyboard), the
  sheet does not swipe-dismiss, and cancel (the X beside the field)
  clears and hides the field and returns the content, its scroll position and the sheet's height
  exactly as they were, since the content stays mounted underneath. `TronDashboardFilterSheet` takes a
  `TronSheetSearchField` and results. `presentation-source-policy.py` refuses `.searchable`,
  `.searchScopes`, `.searchSuggestions` and UIKit search bars anywhere else.
- **Info.** Every sheet with technical or metadata details opens them from the top-leading
  `TronSheetInfoButton`.
- **Documents.** Reading sheets use `TronDocumentSheet` (`TronSheetTitle`/Done, shared top chrome,
  `tronPresentation`): text and JSON readers, Markdown readers (`HomeTextReader`, prepared off the main
  actor), Technical details and Instructions (`TronTechnicalDetailsSheet`) and `ChatDetailSheet`.
- **Top blur.** One shared backdrop with a continuous proportional fade, never a solid band;
  `TronTopBlurStyle` owns the depths, radius and adaptive tint. `tronTopBlurSurface` attaches it
  to the concrete scroll surface inside each NavigationStack, below titles and glass controls.
  On sheets it is invisible at rest: its opacity follows the scroll offset 1:1 with no animation,
  from 0 at the top (and in pull-down overscroll) to 1 after the style's height, so a sheet that
  cannot scroll never shows it. SwiftUI scroll views report through `onScrollGeometryChange`;
  UIKit readers (`TronReadOnlyTextView`, PDF, terminal, `TronTopBlurWebView`) report their `UIScrollView` through
  `tronTopBlurFeed`. While sheet search is open its field row (and chips) are a top safe-area inset of
  the list, not padding, so rows scroll under the field, and `tronTopBlurExtent` deepens the same blur
  by that row: the style's blur and fade move down by the row, so the field row's bottom edge gets
  the coverage the navigation bar's bottom edge gets without search.
  The loading reveal applies to scroll content before this overlay: the blur stays at its final
  opacity and position while cards fade and rise beneath it. Every native scroll edge is soft
  (the hard style renders an opaque cutoff on device); system bar backgrounds stay hidden.
  Establish full width before edge chrome; never replace native material or paint an opaque page.
- **Loading.** Whole-content loading is a `TronSheetLoadingState` preference that the enclosing
  `TronPresentationSurface` draws once as a centered pulse; while present it sets
  `tronSheetContentLoading`, hiding every `tronScrollEdgeChrome` scroll view (title and Done stay
  usable). The pulse fades out as content fades and rises 8 points with
  `ChatMotion.transcriptViewReveal` (Reduce Motion: fade only). Owners request it only while they
  have no content, so cached or refreshed content is never hidden or replayed. A sheet whose
  structure is known (the Home sheet) lays out every card at once and renders values still loading
  with the shared `TronLoadingPlaceholder` (the dashboard Usage skeleton) instead. Non-scroll sheets
  (media, terminal, camera) keep their own preparation surfaces.
- **Chat details.** Tool, inbound-event and provider-error sheets draw a `tron.toolview.v1` view
  through `ToolViewBody`; provider errors use `ChatDetailSheet` for navigation, Done, top chrome,
  insets and sizing. The header is the title, then the summary and status as `TronTagPill` glass
  chips in one wrapping chip row; markdown, list, table, link and key/value blocks are glass cards.
  The title and pills align with the container's leading edge, not the row text inset.
  Key/value rows (`TronMetadataTable`, shared with Technical details) keep label and value on one
  line, the value trailing and truncated when long (middle for an ID row); a token value (no
  spaces, with a digit or one of `/_.:-@#`) is monospaced, a hash or UUID shows short,
  and a token that is shortened or at least 16 characters copies its full value on tap (Decision
  details use the same table). A row with an action opens it on tap instead (Automation Recent
  Runs). Values that are not copy rows stay selectable. Raw text and IDs live
  in the one Technical details sheet, whose Started and Completed times read as localized dates.
- **Sizing and stacking.** The presenter applies `tronContentFitSheet` once; no surface sizes
  itself. Each `tronScrollEdgeChrome` scroll that carries a sheet inset reports its top inset plus
  content height (never its bottom inset), and the card takes that height, or the full height below
  the status bar and its deck when it overflows or at accessibility text sizes. A sheet fits only under its
  stage's own cap (`TronSheetStage.fitCap`: below the status bar, its deck and any raised keyboard), so a
  sheet the keyboard shortens below its content stops fitting: it clips and scrolls, with no home-indicator
  margin while the keyboard covers the home indicator. Every height change
  after the open (content, push/pop, loading to loaded, Dynamic Type) runs on the stage's one spring;
  Reduce Motion applies it instantly. While a `TronSheetLoadingState` is shown the sheet holds its last
  settled height; a sheet that is loading before it has ever settled opens full height, then springs
  to its fitted height once loaded. A sheet's height never reaches the sheet that presented it. A pushed sheet is measured
  before it rises, so it opens at its final height. Its presentation completes once measured and the rise runs
  on after it, so a sheet presented from a sheet that is still rising (a route that opens two at once) starts
  at once instead of after the first spring. The measured height is the scroll content's latest
  geometry, read at every scroll-geometry change, so a last content change that lands in the same pass as an
  earlier one still reaches the sheet.
  A child sheet opens over its parent at its own fitted height whatever the parent's size; the
  sheets behind step back as a deck with Glass Lab's `SheetDeck` geometry: the card just behind sits on
  the front sheet's frame, its top 12 pt above the front sheet's and 10 pt narrower per side, each further
  card adding 0.62 of the step before (the whole deck peeks under 32 pt; more than 6 back are not drawn),
  and every card's glass grows or shrinks to end at the front sheet's bottom edge, so a covered sheet shows
  only its 12 pt top band and 10 pt side strips, never a body above or below the front sheet. So a covered sheet shows only its top band,
  whatever its own height, and that band is blank glass: a sheet's content fades out over the back
  half of its way into the deck (opacity `1 − smoothstep(0.55, 1, depth)`) and back in as it comes
  forward, staying mounted so its scroll position and fields survive.
  A covered sheet's glass is masked out under the sheet in front of it (or the one closing over it) and
  follows that sheet through every present, dismiss, drag and scrub, so a front sheet's glass samples the
  dimmed chat alone and looks like a single sheet.
  A parent only scales, moves and is clipped as a card; its laid-out size never changes, and closing
  the child springs it back to its own place. Dragging the front sheet down follows the
  finger at its own height and steps the deck forward with it; a short slow drag springs back, a
  flick or a drag past half the sheet closes only that sheet. A drag that starts on a view adopting
  `TronSheetDragExempt` (the terminal surface) never moves the sheet. A downward drag that starts on the
  deck's peeking strips above the front sheet (not on the front sheet) scrubs the stack like a Rolodex:
  every sheet holds the front sheet's frame (a stack caught in motion meets the finger on a 0.2 s spring)
  while sheets flip away one per 60–144 pt of finger travel (the room below the deck shared out),
  with a selection tick per sheet; release keeps the sheet in focus in front and closes the ones above it,
  a fling down completes the sheet in transit, and scrubbing past the first sheet closes them all; on
  release each remaining sheet springs to its own size. One sheet, a modal sheet in the stack or a raised
  keyboard turns the scrub off. While the keyboard is up neither the drag nor the scrub begins. The keyboard
  lifts the front sheet above it at its own height on the keyboard's curve, capping it below the status
  bar, and every sheet card's bottom corners take the keyboard's 27 pt corner radius until it goes down
  (`TronSheetStage` owns the radius; surfaces read `surfaceBottomRadius`); a fitted surface inside keeps its bottom corners concentric with that radius
  minus the inset, never below its own radius. The lift counts only a keyboard that overlaps the sheet, so a
  hardware keyboard's zero-height frame leaves the resting layout. When the lifted sheet is shorter than its
  content and the focused field sits in its last screenful, the sheet scrolls to its end in the same animation,
  so the last card keeps its bottom inset; a field higher up is left to UIKit's scroll-to-visible.
  One app-wide owner, `TronSheetKeyboard`, holds the current local keyboard frame (another app's keyboard
  is ignored); every sheet derives its lift, height and safe-area insets from it at each layout, so no
  sheet caches keyboard state and any sequence that ends with the keyboard down settles at the
  no-keyboard layout. While the keyboard lifts the front sheet, the backdrop turns opaque (the dimmed
  background colour) so the presenter's composer and toolbar never show around the sheet.
  The measured scroll extends under the bottom safe area; a fitted sheet adds no bottom content
  margin, so content never exceeds its frame and the sheet cannot scroll or bounce (except under the keyboard,
  above); it also does not clip, so
  while a fitted sheet rises or resizes its content and bottom card are clipped once, by the sheet's own
  rounded shape. A paged sheet (the ask_user form) keeps every page mounted and measured, offsets them by
  one page position that follows the finger, and reports only the current page's height through
  `tronSheetFitReports`: no page is inserted or measured mid-swipe, the sheet keeps its height under the
  finger and takes the new page's height as the turn settles. Under Reduce Motion the pages cross-fade. A UIKit text reader (`TronReadOnlyTextView`) reports its text height with
  `tronSheetFitHeight` whenever it is a sheet's own content (not inside a measured scroll), so every reader sheet (JSON, View all
  lines, text and code files and displays) fits a short document like any other sheet and caps a long one at full height; a
  truncated file preview, whose notice sits above the reader, reports nothing and stays full height. While a sheet fits,
  every `tronGlassSurface`/`tronScrollSurface` uses `ConcentricRectangle` bottom corners
  (fixed card radius as the minimum), so only the card nearest the sheet's bottom edge grows to
  share the sheet corners' centres. Every fitted sheet's content takes
  one inset, `TronSheetLayout.inset` (18 pt), on its sides and bottom through `tronSheetContentInsets`,
  so the last card ends one inset above the sheet's edge with bottom corners of the sheet radius minus
  that inset; the floating card's own 8 pt margin plus the inset clears the home indicator. Bottom
  safe-area padding goes only below selectable text placed directly in the sheet: readers, history and task
  text, the inbound markdown fallback and annotations end with `tronSheetEndsWithText`, so a selection drag
  clears the home-indicator zone. A sheet that ends in a box, row or component (terminal, code, JSON, diff,
  markdown card, table, rows), even one holding selectable text, adds no padding inside or below it: the last
  box keeps the padding of every other box, like Manage Home's last card. A scrolling sheet never fits, so
  every surface, the last included, keeps its own radius.
  Feeds and their loading, empty and error states take the same `tronSheetContentInsets`, so a
  failure card keeps the same bottom inset as the rows it replaces.
  An empty feed (`TronFeedEmptyState`) is measured like any feed, so it fits its caption and
  placeholder. Nested scrolls opt out through `tronSheetMeasuresContent`. At its settle point a
  sheet whose content is under `fitCap` is its content's height and does not clip; one over it opens large and clips.
- **iPad sheets.** On iPad managed sheets stay native system sheets sized by `TronSheetDetentDriver`:
  one detent at the measured content height (plus the keyboard's height above the bottom safe area),
  or `.large`, changed through `UISheetPresentationController.animateChanges`; a nested sheet never
  opens shorter than the sheet it covers (the driver floors a child at its presenter's applied
  detent), so UIKit never tucks the parent. On iPadOS 27 `TronPadSheetMode` sets their geometry. A scene at least 1100 pt wide (every full-screen landscape iPad)
  shows a full-height 420 pt trailing column without dimming; the scene or route surface that
  presented it reflows beside it, so the chat keeps taking taps and text, and a sheet opened from
  the column stacks on it in the same column. A narrower scene (portrait, split, windowed) shows
  one large centered page sheet.

## Confirmations, entry and notices

- App-owned confirmations, acknowledgements and rename/bookmark entry use `TronConfirmationSheet`,
  `tronConfirmation` and `tronTextEntrySheet`, with a
  system-primary leading cancel. A short primary label stays in toolbar glass; a long, multi-line or
  accessibility-size label moves to the shared glass action container below the content.
  Destructive roles stay red, and each destructive confirmation shows its own action glyph through
  `destructiveGlyph`. Cancel and interactive dismissal never submit a domain command;
  adapters close their exact presentation binding and capture the accepted action before clearing
  item-backed state. OS permission prompts, menus, document/photo pickers and terminal emulation
  stay platform-owned.
- Destructive, security, text-entry and ambiguous decisions are modal. In-app notices
  (`InAppNoticeCenter`, owned by State) are informational only: no buttons, tap actions,
  navigation or recovery commands. They render in a per-scene pass-through window above sheets
  (`InAppNoticeHost`), one card at a time, with shared 24-point corners and type. Success, progress
  and information use the active `tronPrimary` icon and accent; warning/error roles stay semantic.

## Settings conventions

- **Reuse.** Settings, Manage and Project changes reuse `TronSettingsGroup`, `TronSettingsRow`,
  `TronSelectionRow`, `TronGlassCard`, the shared typography/colors and the managed or progressive
  sheet owner; no local rounded-card backgrounds or duplicated navigation/Done chrome.
  `TronSettingsSections` derives the section count structurally before lazy layout. Groups and
  custom section labels omit a lone heading when `hidesLoneHeading` is set, retaining explanatory detail; standalone
  captions do not count as sections. Presentation surfaces reset this scope for child sheets.
  `TronValueRow`, `TronNumberSettingRow` and `TronTextSettingRow` delegate geometry to
  `TronSettingsRow`. `TronCatalogOptionRow` also composes that row: facts use standard subtext,
  identifier footnotes use the shared code family at the same size, and applying uses the fixed icon slot.
  Sub-destinations disclose as progressively stacked sheets, not pushes.
- **Geometry.** `tronSettingsLayout`: 14-point leading inset, 22-point centered icon column,
  common icon-to-text gap; the decorative glyph is capped at `.large` Dynamic Type so it never
  spills from its column while labels keep full Dynamic Type. Section-owned rows add no second
  inset.
- **Inline actions (#939).** Icon-only actions use `TronInlineActionLabel` without an empty text
  slot: a 28-point circle in a 44-point target. Standalone actions align trailing; value pills
  share the row's trailing edge and 14-point inset without overlapping hit regions.
- **Overrides.** Inherited values have no source affordance, and rows and the Switch Model picker
  have no Revert or Reset to inherited action. A value that
  comes from Project keeps the editor enabled, since a Session choice beats Project. Absent non-secret
  values render a dash. Values and pills remain independent sibling targets, not nested buttons;
  a tool selection's "N of M tools" count never truncates. At
  accessibility sizes, or when the cluster would leave the title less than a 96-point column,
  the cluster stacks under the text column.
- **Reset.** Settings and Controls use the preview/confirmation/receipted
  `settings.change` unset at the writable layer. Inherited values have no reset; nothing invents a default locally.
- **Text entry** ends through `tronTextEntryDone`: the keyboard's own return key is the Done key
  (`.submitLabel(.done)`, drawn as a checkmark on iOS 26 keyboards); there is no Done bar above the
  keyboard. A multi-line field passes its text as `lines`, so return ends editing instead of adding a line.
  Whole-number fields use the numbers-and-punctuation keyboard, since the number pad has no return key. Entry guidance is the schema's `entry`
  (`hint`, `example`); iOS writes no per-key guidance. Free text shows a muted `(empty)`
  placeholder.
- **Accents.** The settings accent flows from `SettingsView` through every progressive sheet; a
  destination reachable elsewhere reads the inherited theme and names only its standalone
  fallback (`tronSettingsVisualTheme(inheriting:)`). Project Trust, Gateway actions and
  warning/error/destructive/log-level colors stay semantic as ink; glass surfaces carry no tint.
  Text is the system label color (typed composer text and user prompts take the theme ink in dark
  mode); icons and interactive accents use the theme accent, or the sheet accent inside a sheet that
  sets one.
- **Captions and notices.** `tronSettingsCaption` attaches a `TronSheetCaption` one feed gap below a
  section. Actionable failures use `TronSettingsNotice` with a trailing Retry.
- **Saving.** Ordinary settings have no Save toolbar: valid edits use the typed
  `settings.change` path; failed initial reads show a `Settings Unavailable` placeholder with Reload; refresh errors use `presentError`. Authentication, package
  installation and maintenance stay explicit commands.
- **Setup cards.** New Session cards are one `TronSetupCardLabel` with
  `TronTypography.settingsRowSubtext`.

## Exact review presentation

`ChangeReviewSheet` (`UI/Components/ChangeReviewSheet.swift`) is the one plaintext before/after
review. It opens at its content height (see Sizing and stacking) and composes standard sections: a summary card (a
plain-language title from `ChangeReviewPresentation`, the reason in `settingsRowSubtext`), one Before/After group per
item with readable values (short commit hashes, package names; full values when shortening would make them equal) and
its explanatory notes as caption, a Technical details row opening a `TronDocumentSheet` with the raw title, digest,
full before/after, scope lines and exact values in `TronTechnicalMetadataSection`s, and, for intent
`provider-api-key`, one `SecureField` for the provider's API key; Approve
stays disabled until it holds text, and the approving answer alone carries it (`secret`), never
shown again. Approve (check, `tronPrimary`) and Cancel (red) are toolbar actions; the native
interaction adds a system-primary leading close that leaves the review undecided. An agent, Home or worker
change arrives as the native `change` interaction (`ExtensionInteractionSheet`): Approve and Cancel
each answer once with the review's digest and `approved` true or false, show a submitting state, and
close only after the answer resolves. MCP Servers settings and the chat model card
(`ManageModelConfigurationCard`) present the same sheet when a dry run requires a tap: Approve
retires it at the tap and applies the change once with the digest; Cancel and native dismissal
send nothing. Generic forms never authorize effects.
The sheet shows Gateway text only. Audit history and Undo belong to the agent's `settings` tool;
owner actions have no generic Undo. Settings and its inherited admin-sheet chrome follow the
selected primary theme; semantic statuses keep their colors.

## Shared lists and readers

- Home, Decision History and Manage Session list sheets share `Components/TronList.swift`. Every entry list (Tasks, Profile,
  Decision History, History, its search, Chapters, a chapter's messages, Artifacts, Session History) is a
  column of `TronListCard`s, the Tasks look: one bordered card per entry, 8 pt apart, under a
  `TronListSectionHeader` per group (Profile area, History day; `TronDateSections`). History and a chapter's
  messages run newest first, day sections included; a chapter's older pages load from the Older messages
  button at the end. History shows each message's role
  (You, Home, Worker…) as the status pill and its kind (Decision, Task result) as a tag; a message sub
  sheet heads the text with the same card.
  Feeds (Tasks, Session History) are a
  `TronFeed` of `TronFeedCard`s, with the next page loaded by `FeedStore` while 5 rows remain.
  `TronFeed` draws through `TronFeedScroll`, and History, its search, Chapters, a chapter's messages
  and Profile use `TronFeedScroll` directly, so every list sheet shares one position chip.
  A feed lays its rows out lazily, except while its content-fit sheet is fitted: a fitted feed is
  shorter than its maximum height, so its rows are laid out eagerly and its content height never depends on
  how much of it is in view; a lazy tail re-estimated under the sheet's edge would move the height it
  sizes, and the sheet would chase it. The chip overlays the feed's scroll chrome, so it rests at the
  sheet's bottom on every frame.
  A feed whose content overflows its viewport overlays a bottom-centred position chip whose 44-pt
  target takes every touch (tap: newest); a feed that fits its viewport never shows it,
  and a content-fit sheet never shows it while it is fitted. The chip is an overlay that takes no layout space; outside a content-fit sheet the feed keeps
  constant bottom safe-area room to clear it, so the chip's visibility never changes the content
  height a content-fit sheet measures. The chip labels its unit as Items; Home
  Tasks count rows newest-first. Their total is the
  current scoped list's loaded row count, marked `+` (VoiceOver: “at least”) until its final
  page. The capsule keeps an elevated surface
  behind its glass so scrolling text cannot show through the label, and wraps at large type.
  A sheet drawn shrunk (the card scales its full-width layout by about 0.96) grows the chip's layout
  height by its measured scale so the target stays 44 screen points; unshrunk sheets are unchanged.
  Chapter topics need no explanatory subtitle; sheet toolbar titles remain single-line.
  An empty feed is a `TronFeedEmptyState`: caption on top, the shared `TronPlaceholderState` centred
  below, no card.
  Each `TronListRow` has: a centred kind icon or ordinal, the title, one status pill top-right,
  12 pt subtext, then tags and time; a row with neither status nor time carries its tags top-right
  (below the title when both do not fit). Instructions align tags beside the whole text column.
  A row with only a title and time keeps both on one line
  (the time below at accessibility sizes). The Artifacts sheet is such a feed: a Tools section by
  last update, then Reports grouped by day, narrowed by a top-leading `TronFilterMenu` (Tools, Reports) and a title search, each headed by the shared `TronListSectionHeader`. Actions are in the detail's top-leading ⋯ menu and a matching long-press menu.
  Instructions subsheet entries (Tools, Rules, Skills, Files) are one `TronFeedCard` per entry, `feedGap` apart, each a `TronSettingsRow` without an icon; a footnote names an entry's source only when it differs from the section's. Chapters
  names the active chapter's soft-limit share: the larger of bytes/24 MiB and entries/50,000.
  Reads are revisioned snapshots, labelled as such, read once per open: live Home session events never
  reload an open feed. A reconnect or foreground re-reads a one-page feed's page in place; a feed with more
  pages loaded reloads from its newest page, so no rows go missing between pages, and a failed read
  with pages loaded shows in the feed with Retry (Home History: at its end, or at a transcript's top). Home Tasks (no Reload) re-reads its first page every 5 s while the sheet is
  active while only that page is loaded (loading a second page ends the poll until the list resets), the same cadence as the Home status and delegation polls. A
  failed read waits for Retry; a load-more reached during a re-read runs after it. Task check-in history
  keeps Reload and does not poll. Each
  Chapters card shows the opening of the first maintainer message (else the first message) among the
  chapter's first ten `home.chapterEvents` messages, read again after a failure when the sheet is next active, its message and task counts as tags and its date range.
- Technical detail uses `TronMetadataTable` for metadata and JSON (field, short type, trailing code
  preview); the raw JSON reader is one selectable, wrapping,
  vertically scrolling sheet, never a horizontal viewport.
- Large selectable text (instructions, raw JSON, file previews) uses the read-only TextKit viewer;
  preparation runs off the main actor, keyed to its exact source so coverage reuses it.
- Markdown renders through `TronMarkdownView` from one immutable prepared document.

## Presentation-scoped state

Returning to the app, reconnecting, resyncing or reloading never dismisses a presented sheet,
re-presents it, or clears what it holds: drafts, text fields, terminal output and scrollback,
scroll position, selection, or a nested sheet (#1073). Data updates in place.

The managed source owns a presentation, not a disposable rendering of its content. Native
SwiftUI presentation graphs can otherwise be reconstructed on foregrounding, discarding local
state and replaying nested transitions. Shared owners keep native lifetime and domain state
separate:

- `tronManagedSheet` gives each presentation a `PresentationStateScope` in the scene's
  `PresentationStateStore` (`TronPresentationStateRoot`), keyed by the presenter's scope path plus
  the sheet identity (and an item sheet's `id`). Rebuilt content finds the same scope; an actual
  dismissal or replacement item retires it and every scope presented from inside it. Route
  surfaces (dashboard, chat route) are the parent scope of their sheets. Presenter state is
  keyed by call site (plus the identity string for `isPresented:`; an item sheet's key has no
  item), so a presenter repeated inside one surface (a chip, row or card) passes `instance:`.
  Siblings sharing a key let only the last-rendered one present; the presenter logs a
  `ManagedSheetPresentation` fault when a shared one starts presenting and traps under
  `HOSTED_TEST`.
  The sheet receives its presenter's environment except interaction enablement: a presented
  sheet is enabled on its own, whatever disabled state its presenter had (#2207).
- Managed sources publish render-input preferences without adding a background view or AX node
  to a control. A source's identity is its own UUID, never an object address: a freed host's address
  can be reused within one canvas update and would inherit the old sheet node's state. `TronNativeSheetCanvas`, mounted at each scene/surface root, contains scope-owned
  `RetainedNativeSheetHost` nodes in one retained SwiftUI hosting controller per surface. Native
  sheet nodes mount while their presenters are idle, before the first binding request; the first
  tap changes an existing node rather than installing an already-presenting graph. Keeping child
  controllers under a disposable container does not retain their presentations. Hosts forward
  inherited environment and transactions; explicit scene-phase and dependency-read observation keep
  activation/freshness live. Invisible mounting stays outside control labels. Native chrome, detents,
  gestures and focus remain platform-owned. Attached active renders reconcile missing sources;
  transient content disappearance is not retirement. Source/scope/scene retirement clears intent
  and empties retained graphs. No second modal stack, route registry or replay is installed.
- Sheet content declares state that must outlive a rebuild with `@PresentationState`; a view
  appearing more than once in one sheet passes `key:`.
- Sheet-content teardown goes in `PresentationScopedResource.presentationDidRetire()` or
  `.onPresentationRetire { }`, never the content's `onDisappear`. Start hooks are idempotent.
  The source's own disappearance ends its presentation, including conditional schema rows: a sheet
  still up when its presenter leaves (an answered decision's card, a removed row) dismisses with its
  native animation, then retires; it never stays up blank. An item sheet whose presenter stays mounted
  passes `present:`, its item's live lookup in the owning store (Automation detail: the automation is
  still in its loaded catalog), and dismisses the same way when it turns false.
- `TerminalEmulatorHost` keeps a sheet's SwiftTerm view, so screen, scrollback, scroll and
  selection survive and no output is replayed.

`packages/ios-app/scripts/presentation-source-policy.py` makes this the default: managed-sheet
content may not declare `@State` unless the line says `// view-local: <reason>`. Native focus
behavior is not overridden. `RealGatewayPairAndChatUITests/testForegroundAndReconnectKeepSheetsAndTheirContent`
checks Mac Terminal setup-panel and nested MCP-form retention on the paired-Gateway
path. Reconnect repaints a fresh emulator attachment.

## Presentation activity

A scene-owned `PresentationActivityCoordinator` (State) owns the ephemeral stack of mounted
surfaces, including the notice window. It is separate from Gateway session visibility and
canonical state, is never persisted, and is not a second state authority.

- Only the topmost surface gets surface-owned publication, continuous animation and viewport
  work. Its ancestors continue only bounded data publication a visible descendant needs
  (`allowsDataPublication`), so tool output and completion stay current without covered loads,
  polls, automatic presentation, animation or viewport observation.
  The shared pulse indicator animates in Core Animation, so running rows on an idle surface cost
  the main thread nothing between updates; it pauses with the same gates.
  An accepted command's outcome (a refusal behind a retiring review card) also publishes under
  that gate, into state the surface's restarted reads do not clear.
  A partial sheet that shows its presenter (`keepsPresenterViewport`, the staged annotation
  sheet) leaves its direct parent's viewport work live.
- Surface tokens are generation-qualified; a bounded tombstone ledger rejects content arriving
  after its generation retired. Binding intent registers a child before its transition, and a
  dismissal lease keeps the retiring generation until SwiftUI's callback. The sheet haptic
  waits for that registered child's content to appear; a request retired unseen is silent
  and reported (`managed-sheet.never-appeared`).
- Disposable loads, media preparation and polls include surface activity in their task identity:
  cover or an inactive scene cancels them, uncover restarts from current inputs. Visible reads
  that need the transport wait for foreground reconciliation; accepted operations do not. Publication rejects cancellation
  (a sent read may throw `GatewayPossiblySentError`, not `CancellationError`) and stale
  ownership. Keep the last complete data.
- Foreground transport recovery continues independently of disposable reads. The foremost
  surface declares required `PresentationRefreshDependency` values: session authority propagates
  down its lineage, queued editing requires the exact session/message, and catalog demand belongs
  only to a surface consuming the roster. Independent Home/global settings and immutable details
  do not restore a covered chat. On reveal, opening readiness checks live subscription authority,
  not just a retained local ready frame; while a reconnect is still reconciling, the model owns
  that restoration, so a foreground never re-covers a retained transcript with its opening
  surface. The dashboard resumes a stale catalog on reveal.
- A schema editor consumes its shared target snapshot through `PresentationDependencyRead`;
  the foremost surface admits the refresh and the settings owner deduplicates it. Providers and
  authorized devices refresh through their visible owners, not an unconditional reconnect pair.
  The dashboard usage card owns its provider-catalog read separately from usage; changed provider
  IDs restart usage without recursively reloading the catalog.
- Compatible read admission changes retain the last complete frame, cursor and viewport until
  replacement data is admitted. New sources clear it; new reads and mutations still require
  current authority. Navigation resets a viewport once per new request, not again on refresh.
- Cover never cancels Gateway intake, sequence admission, canonical reduction, accepted
  mutations, drafts, receipts, terminal connections or notifications. User-started diagnostics
  capture/export also retains result publication across cover or scene inactivity; surface
  retirement and destination authority still fence stale results, and newer share
  intent fences share artifacts and superseded local-capture errors. On uncover each branch's owner installs one current aggregate; chat rebases its viewport once against the newest
  installation and suppresses accumulated entrances; the dashboard publishes one row cut.
