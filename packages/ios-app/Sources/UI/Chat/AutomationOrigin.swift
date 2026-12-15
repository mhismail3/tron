import SwiftUI
import TronMobileCore

extension AppModel {
    func automationSelection(profileID: String?, automationID: String) -> AutomationSummarySelection? {
        let profileID = profileID ?? profiles.selected?.id
        return automationCatalog.summaries.first {
            $0.profile.id == profileID && $0.summary.id.lowercased() == automationID.lowercased()
        }.map { AutomationSummarySelection(profileID: $0.profile.id, summary: $0.summary) }
    }

    func loadAutomationNames() {
        if !automationCatalog.hasLoaded && !automationCatalog.isLoading { automationCatalog.reload() }
    }

    func automationName(profileID: String?, automationID: String) -> String {
        automationSelection(profileID: profileID, automationID: automationID)?.summary.name ?? "Automation"
    }
}

struct AutomationStartedByChip: View {
    let automationID: String
    @Environment(AppModel.self) private var model
    @State private var showingSource = false

    var body: some View {
        let profileID = model.profiles.selected?.id
        Button { showingSource = true } label: {
            HStack(spacing: 5) {
                Image(systemName: SessionRowMarker.automation.symbol)
                    .font(.system(size: 11, weight: .bold))
                    .accessibilityHidden(true)
                Text("Started by \(model.automationName(profileID: profileID, automationID: automationID))")
                    .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(Color.tronAccent)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(TronPillShape().fill(Color.tronAccent.opacity(0.16)))
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the source page")
        .task { model.loadAutomationNames() }
        .tronManagedSheet(isPresented: $showingSource, identity: "chat.automation-source.\(automationID)") {
            AutomationSourcePage(profileID: profileID, automationID: automationID, onDone: { showingSource = false })
        }
    }
}

private struct AutomationSourcePage: View {
    let profileID: String?
    let automationID: String
    let onDone: () -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        if let selection = model.automationSelection(profileID: profileID, automationID: automationID) {
            AutomationDetailView(selection: selection, onOpenSession: nil)
        } else {
            let catalog = model.automationCatalog
            let deleted = catalog.hasLoaded && catalog.buckets.contains { $0.id == (profileID ?? model.profiles.selected?.id) && $0.failure == nil }
            TronDashboardFilterSheet(title: deleted ? "Deleted Automation" : "Automation", accent: .tronAccent, onDone: onDone) {
                if !catalog.hasLoaded { TronSheetLoadingState(label: "Loading Automation…", accent: .tronAccent) }
            }
            .tronSheetFitReports(false)
            .task { model.loadAutomationNames() }
        }
    }
}
