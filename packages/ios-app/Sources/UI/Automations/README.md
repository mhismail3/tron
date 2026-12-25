# Automations

## Purpose

The Tron menu and the Automations sheet (list, detail, run detail, create/edit) over the Sessions dashboard.

## Owns

`DashboardModeMenuButton`, `DashboardChrome`, `AutomationsSheet`, `AutomationDetailView`,
`AutomationRunDetailView`, `AutomationFormView`, `AutomationPresentation` and
`AutomationStatusPresentation`.

## Contract

- **Tron menu.** Sessions is the only dashboard. The Tron logo opens one native menu: Settings;
  Automations and Artifacts, each a sheet over the dashboard; New Session. On the Home dashboard
  the single Tron button sits in the system's vertical toolbar when available and floats over
  the dashboard otherwise. A tap opens the Home chat; a 0.2 s hold
  (`TronFloatingActionMetrics.menuHoldDuration`, through `TronHoldMenu`, which the chat's compact
  chat button shares) opens the same menu through a menu-primary sibling button, its only
  presenter: a menu on the touch button adds UIKit's own context-menu hold and opens late without
  the haptic. `UIButton.menu` is assigned only when it changes, because reassigning it during a
  SwiftUI refresh collapses submenu navigation.
- **Dashboard title.** `DashboardChrome` hides the navigation bar and draws the "Tron" title in
  the top safe-area inset. In iPadOS windowed mode the title row drops by the window's top-leading
  container corner inset (`containerCornerInsets`) so the system window controls never overlap it,
  at rest or collapsed. Rounded corners can also report a small inset; the title row reserves
  at least 44 pt including the top safe area.
  The scroll inset is a constant `contentMargins`, never a translated scroll view, whose safe-area
  insets would change mid-gesture.
- **Automations sheet.** Content-fit height (large when it overflows); every identity-qualified, connected Gateway
  advertising `automations.v2` contributes rows (others are absent, never a warning). Active
  Automations list first, then paused, drafts and finished ones (attention, running, next
  occurrence, name, ID within each group). `AutomationInventory` projects every row's strings once
  per sheet body evaluation, never while rows scroll; an equatable lazy list draws them as shared `TronListRow` feed cards
  (name with one status pill, cadence, Gateway tag, last run; no leading icon). The top-leading `TronFilterMenu` holds
  status, action and Gateway choices, persisted by the sheet's own
  `AutomationDashboardPreferencesOwner` (opened from the dashboard menu or the Home sheet); a floating button adds an Automation. No search. Opening a session from an Automation, or a push
  route, dismisses the sheet first. No pull-to-refresh: `automation.changed` drives refresh while
  presented.
- **Styling.** Automations follow the user's primary theme; only attention and failure read
  red and success green. Detail and run detail open with a header card (name, status pill,
  context). Detail reads the Prompt or Message as a text block, Controls, then Schedule, Recent
  Runs and Delivery as compact `TronMetadataTable` label/value tables under titled sections; run
  detail reads its facts as titled settings groups of rows without an icon gutter;
  identifiers, revision and created/updated sit in a Technical details sheet behind the info
  button. Controls are one line of compact glass buttons directly on the sheet, under the section title with no card around them (Run Now, Edit, Pause or Enable, then Delete in red behind its confirmation), icon-only when the titles do not fit; only the Use this Gateway row, shown while another Gateway is selected, sits in a card above them. Recent Runs are one tappable table row per run: status icon in the run's status color, day and time, then the status trailing, with "in chat" once promoted. The editor uses the same rows, with text entries under
  their row title. Its sections are not lazy: scrolling a lazy stack of these mixed-height
  editor cards looped layout on the main thread.
- **Expiry.** Every automation may have an expiry, displayed in detail. Expired
  automations remain visible but cannot run or enable. Home uses the normal inventory
  and editor; there are no monitor-specific restrictions or controls.
- **Reads.** List pages omit action bodies, require one exact catalog revision, and cap each Gateway
  at 1,024 definitions; prompt or notification content comes only from authenticated,
  surface-scoped `automation.get`. iOS builds no schedule engine and infers no execution state; the
  editor uses the Gateway's schedule preview.
- **Targets.** A strict union: Home (`homeId` and `routeGeneration`, plain messages only),
  an existing session, or a workspace with `newPerRun` (prompts only; each run's session is
  an ordinary user session). Home availability reads are disposable and fenced to the
  presentation, selected Gateway connection and foreground generation; editing retains
  the saved route instead of silently rebinding it. Home messages wait through busy,
  paused, disabled, blocked or cooling states; the 60-second cooldown is per automation. Create/edit supports session prompts with
  optional skill/prompt invocations, and notifications to an existing session. New-session interval
  schedules are limited to one run per 24 hours by Gateway policy. Shell, webhook,
  extension-command, attachment, deployment and Gateway lifecycle actions have no UI or wire path.
- **Mutations.** Command IDs through the focused profile's `ConfirmedMutationExecutor`; a background
  Gateway stays read-only until **Use This Gateway**. Run now, enable, cancel, delete and
  uncertain-outcome resolution require confirmation and keep revision fences.
- **Prompt provenance.** A canonical Automation prompt renders in the prompt container under an
  Automation label only with the complete Gateway-authored invocation tuple (`automation:<run UUID>`); partial
  provenance fails closed to the ordinary prompt. Receipt-attributed Home trigger messages
  reuse the inbound context chip as **Automation · name**, opening the full request and
  technical details. They never render as maintainer prompts or approval outcomes.
- **Research files.** No Knowledge library, search, source detail or coverage settings route exists. Profile keeps its separate Home sheets and command owner.

## Invariants

- No local automation journal or schedule engine; Gateway reads are the
  only authority and are fenced per surface.
- Handoffs carry explicit untrusted-evidence wording and never replay or auto-send a prompt.
- Accepted mutations remain with the confirmed executor across dismissal.

## Entry points

`DashboardModeMenuButton.swift`, `DashboardChrome.swift`, `AutomationsSheet.swift`, `AutomationFormView.swift`.

## Signals

None of its own; catalog reads report through the State owners.

## Verify

```bash
scripts/tron-ios-test run
```

The Automations fixture accepts no mutations.

## Not here

`AutomationCatalogCoordinator`: [State](../../State/README.md). Ordinary research files:
[knowledge files](../../../../../docs/development.md#knowledge-files).
