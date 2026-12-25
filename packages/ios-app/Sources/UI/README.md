# Presentation

## Purpose

The shared presentation layer every feature composes: theme, typography, sheet chrome and the
reusable components. Its binding rules are [presentation parity](../../docs/presentation-parity.md).

## Owns

- `Theme/`: `TronPresentation` (app-wide boundary: managed sheets, settings rows and groups,
  confirmations, loading, top blur, toolbar tint), `TronTheme`, `ThemeColor`, `FontSettings`, `TronFontLoader`,
  `TronSettingControls`, `TronDateControls` (`TronDateValueButton`, `TronDatePickerSheet`, shared by
  Automations and Home), `TronCardRail`, `TronDisclosure`, `TronContentFitSheet`, `TronWidthCap`,
  `TronSafariView`.
- `Components/`: `TronDocumentSheet`, `TronList` (the list standard, and `TronTagPill`, the one standalone glass tag pill: sheet headers and the Instructions rows; dense list-row metadata keeps the flat `TronListTagPill`), `TronTextEntrySheet`, `StructuredJSONView`,
  `TechnicalDetailPresentation`, `TronNativeSheetCanvas` (surface-level native containment for
  State-scoped `RetainedNativeSheetHost` graphs), `TronSheetPresentation` (`TronSheetStage`: the compact iPhone
  managed-sheet card without side insets, deck stacking, sizing, keyboard lift and drag), `TronPadSheetPresentation` (`TronPadSheetMode`: iPad
  side-column and centered sheet geometry), `InAppNoticePresentation` (`InAppNoticeHost`),
  `ProcessActivityOrb`, `ResourceTagLabel`, `ThinkingLevelPresentation`, `TronHaptics` (the app's one
  haptic seam; hosted journeys read `TronHapticsProbe`).

The feature folders under `UI/` are their own modules with their own READMEs: [Chat](Chat/README.md),
[Settings](Settings/README.md), [Automations](Automations/README.md),
[Onboarding](Onboarding/README.md), [Terminal](Terminal/README.md).

## Contract

- Keep SwiftUI and the current look/behavior; UIKit replacements are only for measured transcript,
  composer or long-list hotspots: previewed, lock-gated, pixel-identical slices deleting the SwiftUI version.
- Every tappable pill or chip that opens a sheet must use clear Liquid Glass through its shared style.
- Managed editor drafts use the existing presentation-scoped state owner: seed from accepted
  values once per presentation, preserve local edits across canonical refreshes, and discard on
  dismissal. String-list editors keep stable item identity and commit only through Save;
  `TronSettingsListRefreshUITests` holds a real AppModel/socket read across edits and checks reopen.
- Components are presentation only: they take values and emit intents, own no Gateway reads,
  receipts or canonical state. Native sheet sources are preference inputs, not views inside controls;
  `TronNativeSheetCanvas` mounts retained ordinary SwiftUI sheets at the containing surface root,
  publishing the complete source batch once per render.
- One owner per pattern: a new or changed pattern changes the shared component and
  [presentation parity](../../docs/presentation-parity.md) together.
- Fonts are built from descriptors and reused, bounded, by every input that shapes them; adaptive
  palette colors parse their hex once and select by interface style only when resolved.
- Appearance stores the app's icon theme in `AppearanceSettings.themeColor`: Emerald,
  Deep Burgundy or Olive Gold. The same `ThemeColor` enum owns bundled app-icon names and
  light/dark ink; `packages/ios-app/scripts/generate-theme-icons.sh` compiles it to generate Icon Composer
  variants and alternate-icon build settings. `AppearanceSettings.selectTheme` persists the
  explicit selection and requests its bundled icon through UIKit, serializing that operation.
  It never changes icons on restoration, foregrounding or color-mode switches. An icon failure
  preserves the selected in-app theme and allows an explicit retry; no second saved icon choice.
  The picker is one horizontally scrolling row of Liquid Glass tiles, a third of the row each (most
  of it at accessibility sizes), each tile's checkmark in its theme's own `ink`; the selected
  tile carries a checkmark and the `isSelected` trait; tiles have no border.
  Glass carries no tint: `tronGlassSurface`, buttons, pills and fields use clear `.regular` glass.
  `Color.tronPrimary` is the system label color (white in dark mode, black in light) for body
  text. Typed composer text and user prompt bubbles use `promptText`: the theme's dark ink in dark
  mode, label in light. Titles (sheet, chat and dashboard titles, section headers), the composer placeholder and the
  code-block header use the theme accent; the skills/prompts picker close button stays label color, and
  Home's picker hides the User/Project scope tags because Home loads only user-scope resources. `Color.tronAccent` is the selected theme's `ink` for icons and interactive accents: links,
  View All (inside a sheet that sets `TronSettingsVisualTheme`, such as Technical details, View All
  and similar inline actions take that sheet's accent through `TronSheetTint`), selection, toggles, progress and usage bars, toolbar and floating buttons, the
  Decisions badge; `.labelStyle(.tronAccentIcon)` colors only a `Label`'s icon. Chips and pills keep
  their own tone-colored text. `tronTextMuted` is the one
  neutral text gray (slate remains as a status, unselected-option, neutral-pill and usage-track accent), kept for timestamps, placeholders, disabled controls, read inbox rows, unselected
  radio marks and transcript trace/quote/diff-context text. Semantic colors (warning, error,
  success, follow-up, subagent, paused/finished slate) keep their hues.
  `TronSettingsVisualTheme` carries one accent through inherited destinations.
  Semantic status and resource identities stay independent. UIKit inputs refresh primary ink
  on update, not only creation. Home and session composer placeholders share `inputPlaceholder`,
  accent ink at 60% opacity; typed text uses `promptText` and controls retain full primary ink. Normal usage labels, context-ring arcs and Changes states use primary;
  warning and failure colors remain semantic. Memory kind icons use smaller primary symbols.
  `ProcessActivityOrb` (Home dashboard activity, running child tasks) defaults to primary ink for its dots; the composer's
  extension-content glyph shares that identity. Its Canvas renders synchronously.
  The iPad side-column scene panel is masked, not clipped: a clip stops at the layout frame and
  leaves black bars under the status bar and home indicator.
- A fitted `TronFeedScroll` measures all rows unless their gaps alone exceed the iPhone sheet cap.
  Each ordinal must represent a displayed row, not an unloaded item.
- Section headings are visible by default, including dashboard and top-level Settings groups.
  Settings drill-in pages opt in with `TronSettingsSections(hidesLoneHeading: true)`;
  only a structurally lone section loses its heading, never its explanatory detail.
  `TronSettingsGroup.trailingDetail` keeps short counts on the heading baseline, trailing;
  explanatory `detail` remains below. Keyboard Done uses the native borderless toolbar control,
  with its full intrinsic label width, independent of compact settings control sizing.
  `TronSettingsSections` counts structural section slots before eager or lazy layout; it supplies
  the count to groups and custom `tronSectionHeading` labels. Standalone `TronSheetCaption`s opt out
  of the count with `containerValue`; attached captions stay with their section. Each presentation
  surface resets the scope, so a single-section child never inherits its parent’s section count.
- `ResourceTagLabel` is the one capsule for distribution (External, Module, Local) and scope
  (User, Project) tags; Project takes precedence and the tags are mutually exclusive.
- `InAppNoticeHost` renders the State-owned notice center in one non-key, pass-through window per
  scene above sheets: one card, 24-point corners, 240 ms transitions (180 ms fade under Reduce
  Motion), swipe or accessibility dismissal, no buttons. Success, progress and information icons/glass
  accents follow `tronPrimary`; warnings and errors retain semantic amber/red.
- `ThinkingLevelPresentation` renders `xhigh` and its variants as **Extra High** everywhere without
  rewriting wire values.

## Invariants

- Toolbar icons resolve tint through `TronSheetTint`; nothing paints them directly. `TronSheetDoneButton`
  owns the standard button-sized checkmark and Done label; the presenter supplies tint, action and identity.
  Single-tool routes use `SingleToolSheet` for the same title, action and detail chrome.
- Every app-owned sheet goes through the managed modifiers; raw `.sheet` calls fail
  `packages/ios-app/scripts/test-source-policy.sh`.
- Managed sheets and system pickers dispatch one medium, full-intensity impact through
  `TronHaptics` on a live presentation, including nested sheets. Existing-at-mount sheets,
  replacements, height changes, re-renders and dismissals are silent. Question interactions
  keep only their live attention cue; automatic onboarding and pending editor requests are silent.

## Haptic map

`Components/TronHaptics.swift` owns all generators. View-bound feedback respects System Haptics
and foreground activity. User-intent closures, not value observers, own control feedback.

| Event | Interaction | Generator / intensity | Why |
| --- | --- | --- | --- |
| `sheetPresented` | Shared live sheet presentation, when its content appears; system picker on request | Medium impact / full | A perceptible lift, without a sharp rigid snap; a refused or deferred request is silent until shown |
| `toggleChanged` | Shared toggle rows and schema renderer switches | Selection | One mechanical flip; no ticks on server/restored values |
| `selectionChanged` | Choice picker change; checklist add/remove; Decision option select/clear | Selection | A detent, not a completion; choosing the current value is silent |
| `copied` | Message Copy (menu/AX); code-block Copy | Light impact / full | A small confirmation after the clipboard write |
| `answerSubmitted` | Accepted Ask form answer | Success notification | Confirms the Gateway accepted the atomic response; cancel stays silent |
| `actionFailed` | Rejected composer transport in the active chat | Error notification | Distinguishes refusal from an accepted send; cancellation stays silent |
| `terminalBell` | Existing terminal bell | Warning notification | Preserves the bell through the shared seam, foreground only |
| `menuOpened` | Tron-button hold opens menu | Medium impact / full | Marks the hold threshold, not the initial touch |
| `dictationStarted` | Chat right-edge hold starts dictation | Medium impact / full | Marks the hold threshold; arming and disarming cancel tick `selectionChanged` |
| `promptSent` | Gateway accepts prompt | Light impact / full | Marks acceptance |
| `attachmentAdded` | Newly attached items | Selection, up to six 70 ms apart | A bounded insertion cascade |
| `runFinished` | Live normal run completion | Success notification | Distinct completion |
| `workerMessage` | Live worker result in the open chat | Soft impact / full | Subtler than the main agent completion |
| `questionPresented` | Live input-needed sheet | Rigid impact / full | Attention only, never stacked with a presentation impact |

Scrolling, loads, reconnects, restored/replayed/background events, duplicate arrivals, sheet
resize/dismiss/restore and checklist Save are silent. Save only forwards a draft, so it must not
claim durable success. Destructive warnings and Home arrival cues are intentionally not added:
confirmations already communicate risk and another arrival cue could duplicate chat attention.
Physical feel and System Haptics off require a device; simulator journeys observe semantic output.

## Entry points

`Theme/TronPresentation.swift`, `Components/TronDocumentSheet.swift`, `Components/TronList.swift`.

## Signals

None.

## Verify

Theme, ink and glass are verified by reading the source and on device.

```bash
packages/ios-app/scripts/test-source-policy.sh
```

The loading journey samples rendered material, not accessibility geometry; the paged-list journey
covers failure, retry and scroll retention. The source policy rejects raw sheets, system alerts
and stock loading placeholders. Typography, motion and Reduce Motion are reviewed on a device.

## Not here

Presentation-lifetime state and the surface activity stack live in [State](../State/README.md);
their rules are in [presentation parity](../../docs/presentation-parity.md).
