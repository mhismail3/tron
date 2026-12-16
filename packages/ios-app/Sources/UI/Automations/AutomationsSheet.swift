import SwiftUI
import TronMobileCore

struct AutomationSummarySelection: Hashable, Identifiable {
    let profileID: String
    let summary: GatewayAutomationSummary
    var id: String { "\(profileID):\(summary.id)" }
}

extension View {
    func automationsSheet(
        isPresented: Binding<Bool>,
        selection: Binding<AutomationSummarySelection?>,
        identity: String,
        opensSessions: @escaping (String) -> Bool = { _ in true },
        onOpenSession: @escaping @MainActor (String, String) -> Void
    ) -> some View {
        tronManagedSheet(isPresented: isPresented, identity: identity) {
            AutomationsSheet(selected: selection, opensSessions: opensSessions, onOpenSession: onOpenSession,
                             onDone: { isPresented.wrappedValue = false })
        }
    }
}

struct AutomationsSheet: View {
    @Binding var selected: AutomationSummarySelection?
    let opensSessions: (String) -> Bool
    let onOpenSession: @MainActor (String, String) -> Void
    let onDone: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @PresentationState private var preferences = AutomationDashboardPreferencesOwner()
    @PresentationState private var createPresented = false

    private var viewPreferences: AutomationDashboardViewPreferences {
        get { preferences.value }
        nonmutating set { preferences.set(newValue) }
    }

    private var eligibleProfileIDs: Set<String> {
        Set(model.automationCatalog.allEndpoints().map(\.id))
    }

    private var availableBuckets: [AutomationProfileCatalog] {
        model.automationCatalog.buckets.filter { eligibleProfileIDs.contains($0.id) }
    }

    private var filter: AutomationInventoryFilter { viewPreferences.inventoryFilter }
    private var actionFilter: AutomationActionKind? { viewPreferences.actionFilter }
    private var serverFilter: String? {
        viewPreferences.effectiveProfileID(eligibleProfileIDs: eligibleProfileIDs)
    }
    private var isFiltered: Bool { filter != .all || actionFilter != nil || serverFilter != nil }

    var body: some View {
        let rows = AutomationInventory.rows(
            buckets: model.automationCatalog.buckets, eligibleProfileIDs: eligibleProfileIDs,
            profileID: serverFilter, filter: filter, action: actionFilter
        )
        TronDashboardFilterSheet(
            title: "Automations",
            accent: .tronAccent,
            onDone: onDone
        ) {
            filterMenu
        } content: {
            content(rows)
        } floating: {
            DashboardFloatingButton(
                symbol: "plus",
                accent: .tronAccent,
                label: "New Automation",
                identifier: "automations.new"
            ) { createPresented = true }
        }
        .task(id: PresentationActivityTaskID(
            source: scenePhase,
            presentationActive: presentationActivity.allowsDataPublication
        )) {
            if presentationActivity.allowsDataPublication, scenePhase == .active {
                if presentationActivity.allowsPresentationPublication { reconcileViewPreferences() }
                model.automationCatalog.activate()
            } else {
                model.automationCatalog.deactivate()
            }
        }
        .onChange(of: model.profileRevision) { _, _ in
            if presentationActivity.allowsPresentationPublication { reconcileViewPreferences() }
            model.automationCatalog.invalidate()
        }
        .onChange(of: model.connectionState) { _, _ in
            model.automationCatalog.invalidate()
        }
        .onDisappear { model.automationCatalog.deactivate() }
        .tronManagedSheet(item: $selected, identity: { "automation.detail.\($0.id)" }, present: { selection in
            guard let bucket = model.automationCatalog.buckets.first(where: { $0.id == selection.profileID }), bucket.failure == nil else { return true }
            return bucket.summaries.contains { $0.id == selection.summary.id }
        }) { selection in
            AutomationDetailView(selection: selection, onOpenSession: opensSessions(selection.profileID) ? onOpenSession : nil)
        }
        .tronManagedSheet(isPresented: $createPresented, identity: "automation.create") {
            AutomationFormView(selection: nil, onSaved: { createPresented = false })
        }
    }

    @ViewBuilder
    private func content(_ rows: [AutomationInventoryRow]) -> some View {
        if !model.automationCatalog.hasLoaded {
            TronLoadingState(label: "Loading Automations", accent: .tronAccent)
                .frame(minHeight: 200)
        } else if rows.isEmpty {
            TronPlaceholderState(
                title: isFiltered ? "No matches" : "No Automations",
                detail: isFiltered
                    ? "Adjust the filters to show more Automations."
                    : "Create a durable prompt or notification schedule for a persisted session.",
                icon: isFiltered ? TronSymbol.filter : "clock.badge.checkmark",
                accent: .tronAccent
            )
            .transition(.opacity)
        } else {
            AutomationInventoryList(rows: rows) { selected = $0 }
                .equatable()
                .animation(TronDashboardContentMotion.animation(reduceMotion: reduceMotion), value: rows.map(\.id))
        }
    }

    private func updateViewPreferences(
        _ update: (inout AutomationDashboardViewPreferences) -> Void
    ) {
        var next = viewPreferences
        update(&next)
        guard next != viewPreferences else { return }
        viewPreferences = next
    }

    private func reconcileViewPreferences() {
        var next = viewPreferences
        next.reconcile(knownProfileIDs: model.profiles.profiles.compactMap { profile in
            guard profile.isEnabled, (try? model.profiles.token(for: profile)) != nil else { return nil }
            return profile.id
        })
        guard next != viewPreferences else { return }
        viewPreferences = next
    }

    private var filterMenu: some View {
        TronFilterMenu(isFiltered: isFiltered, identifier: "automations.filter",
                       reset: ("All Automations", { updateViewPreferences { $0 = AutomationDashboardViewPreferences() } })) {
            TronFilterPicker(title: "Status", selection: binding(\.inventoryFilter),
                             options: AutomationInventoryFilter.allCases.map { ($0 == .all ? "Any status" : $0.rawValue, $0) })
            TronFilterPicker(title: "Action", selection: binding(\.actionFilter),
                             options: [("Any action", nil)] + AutomationActionKind.allCases.map { ($0.label, Optional($0)) })
            if availableBuckets.count > 1 {
                TronFilterPicker(title: "Gateway", selection: Binding(get: { serverFilter }, set: { id in updateViewPreferences { $0.selectedProfileID = id } }),
                                 options: [("Any Gateway", nil)] + availableBuckets.map { ($0.profile.label, Optional($0.profile.id)) })
            }
        }
    }

    private func binding<Value>(_ key: WritableKeyPath<AutomationDashboardViewPreferences, Value>) -> Binding<Value> {
        Binding(get: { viewPreferences[keyPath: key] }, set: { value in updateViewPreferences { $0[keyPath: key] = value } })
    }
}

private struct AutomationInventoryList: View, Equatable {
    let rows: [AutomationInventoryRow]
    let onSelect: (AutomationSummarySelection) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.rows == rhs.rows }

    var body: some View {
        LazyVStack(spacing: TronListMetrics.feedGap) {
            ForEach(rows) { row in
                TronFeedCard {
                    Button { onSelect(row.selection) } label: { TronListRow(row.content) }
                        .buttonStyle(.plain)
                        .accessibilityLabel(row.accessibilityLabel)
                        .accessibilityIdentifier("automation-card.\(row.selection.summary.id)")
                }
                .transition(.opacity)
            }
        }
    }
}
