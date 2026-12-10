import SwiftUI
import TronMobileCore

struct BackgroundSource: Identifiable, Equatable {
    let profileID: String?
    let automationID: String
    let runs: [CatalogSession]

    var id: String { "\(profileID ?? ""):\(automationID)" }
    var latest: CatalogSession? { runs.first }

    func isRecent(now: Date) -> Bool {
        guard let latest, let date = GatewayTimestamp.parse(latest.updatedAt) else { return false }
        return now.timeIntervalSince(date) <= BackgroundSourcePresentation.recentWindow
    }

    static func group(_ sessions: [CatalogSession]) -> [BackgroundSource] {
        let created = sessions.filter { $0.kind == .user && $0.isAutomationCreated }
        let grouped = Dictionary(grouping: created) { "\($0.gatewayProfileID ?? ""):\($0.creationOrigin!.automationId.lowercased())" }
        return grouped.values.compactMap { runs -> BackgroundSource? in
            let ordered = runs.sorted { $0.createdAt > $1.createdAt }
            guard let first = ordered.first, ordered.contains(where: \.background) else { return nil }
            return BackgroundSource(profileID: first.gatewayProfileID, automationID: first.creationOrigin!.automationId, runs: ordered)
        }
        .sorted { ($0.latest?.updatedAt ?? "") > ($1.latest?.updatedAt ?? "") }
    }
}

enum BackgroundRunState {
    case running, finished, failed

    init(session: CatalogSession, run: AutomationRunState?) {
        if session.phase.isActive || run?.isInFlight == true { self = .running }
        else if run == .failed || run == .outcomeUnknown || (run == nil && session.phase == .interrupted) { self = .failed }
        else { self = .finished }
    }

    var label: String {
        switch self {
        case .running: "Running"
        case .finished: "Finished"
        case .failed: "Failed"
        }
    }
}

enum BackgroundSourcePresentation {
    static let recentWindow: TimeInterval = 3 * 86_400
    static let icon = "clock.arrow.circlepath"

    static func time(_ value: String, now: Date = .now) -> String {
        guard let date = GatewayTimestamp.parse(value) else { return "" }
        let time = date.formatted(date: .omitted, time: .shortened)
        return Calendar.current.isDate(date, inSameDayAs: now) ? time : "\(TronDateSections.day(date, now: now)) \(time)"
    }

    static func runTitle(_ session: CatalogSession, source: String) -> String {
        guard let date = GatewayTimestamp.parse(session.createdAt) else { return source }
        return "\(source) · \(date.formatted(date: .omitted, time: .shortened))"
    }
}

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

    func backgroundSourceName(profileID: String?, automationID: String) -> String {
        automationSelection(profileID: profileID, automationID: automationID)?.summary.name ?? "Automation"
    }
}

struct BackgroundRunStateGlyph: View {
    let state: BackgroundRunState

    var body: some View {
        switch state {
        case .running:
            TronPulseLoadingIndicator(accent: .tronAccent, size: 14)
        case .finished:
            Image(systemName: "checkmark")
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .bold))
                .foregroundStyle(Color.tronAccent)
        case .failed:
            Circle().fill(Color.tronError).frame(width: 8, height: 8)
        }
    }
}

struct BackgroundSourceRow: View {
    let source: BackgroundSource
    @Environment(AppModel.self) private var model

    var body: some View {
        let name = model.backgroundSourceName(profileID: source.profileID, automationID: source.automationID)
        let summary = model.automationSelection(profileID: source.profileID, automationID: source.automationID)?.summary
        let state = source.latest.map { BackgroundRunState(session: $0, run: summary?.currentRun?.state ?? summary?.lastRun?.state) } ?? .finished
        let time = source.latest.map { BackgroundSourcePresentation.time($0.createdAt) } ?? ""
        DashboardListRow(title: name, subtitle: nil) {
            Image(systemName: BackgroundSourcePresentation.icon)
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAccent)
        } trailing: {
            HStack(spacing: 8) {
                Text(time)
                    .font(TronTypography.code(size: TronTypography.sizeCaption, weight: .medium).monospacedDigit())
                    .foregroundStyle(Color.tronTextMuted)
                    .lineLimit(1)
                BackgroundRunStateGlyph(state: state)
                    .frame(width: 14, height: 14)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name), background, last run \(time), \(state.label)")
        .task { model.loadAutomationNames() }
    }
}

struct BackgroundSourcePage: View {
    let source: BackgroundSource
    let onOpenSession: (@MainActor (String, String) -> Void)?
    let onDone: () -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        if let selection = model.automationSelection(profileID: source.profileID, automationID: source.automationID) {
            AutomationDetailView(selection: selection, onOpenSession: onOpenSession)
        } else {
            BackgroundRunsSheet(source: source, onOpenSession: onOpenSession, onDone: onDone)
                .tronSheetFitReports(false)
                .task { model.loadAutomationNames() }
        }
    }
}

private struct BackgroundRunsSheet: View {
    let source: BackgroundSource
    let onOpenSession: (@MainActor (String, String) -> Void)?
    let onDone: () -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        let catalog = model.automationCatalog
        let profileID = source.profileID ?? model.profiles.selected?.id
        let deleted = catalog.hasLoaded && catalog.buckets.contains { $0.id == profileID && $0.failure == nil }
        TronDashboardFilterSheet(
            title: deleted ? "Deleted Automation" : "Automation",
            accent: .tronAccent,
            onDone: onDone
        ) {
            if !catalog.hasLoaded { TronSheetLoadingState(label: "Loading Automation…", accent: .tronAccent) }
            let groups = TronDateSections.group(source.runs, date: { GatewayTimestamp.parse($0.createdAt) },
                                                title: { TronDateSections.day($0) })
            ForEach(groups) { group in
                TronListSectionHeader(title: group.title, count: group.items.count)
                ForEach(group.items, id: \.dashboardID) { session in
                    Button {
                        onOpenSession?(session.gatewayProfileID ?? model.profiles.selected?.id ?? "", session.id)
                    } label: {
                        BackgroundRunRow(session: session, state: BackgroundRunState(session: session, run: nil))
                    }
                    .buttonStyle(.plain)
                    .disabled(onOpenSession == nil)
                }
            }
        }
    }
}

struct BackgroundRunRow: View {
    let session: CatalogSession
    let state: BackgroundRunState

    var body: some View {
        DashboardListRow(
            title: [GatewayTimestamp.parse(session.createdAt)?.formatted(date: .omitted, time: .shortened),
                    session.background ? nil : "continued in chat"].compactMap { $0 }.joined(separator: " · "),
            subtitle: session.lastReply
        ) {
            BackgroundRunStateGlyph(state: state)
        } trailing: { EmptyView() }
    }
}

struct BackgroundStartedByChip: View {
    let automationID: String
    @Environment(AppModel.self) private var model
    @State private var showingSource = false

    var body: some View {
        let profileID = model.profiles.selected?.id
        Button { showingSource = true } label: {
            HStack(spacing: 5) {
                Image(systemName: BackgroundSourcePresentation.icon)
                    .font(.system(size: 11, weight: .bold))
                    .accessibilityHidden(true)
                Text("Started by \(model.backgroundSourceName(profileID: profileID, automationID: automationID))")
                    .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(Color.tronAccent)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Capsule().fill(Color.tronAccent.opacity(0.16)))
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the source page")
        .task { model.loadAutomationNames() }
        .tronManagedSheet(isPresented: $showingSource, identity: "chat.background-source.\(automationID)") {
            BackgroundSourcePage(
                source: BackgroundSource(profileID: profileID, automationID: automationID, runs: []),
                onOpenSession: nil,
                onDone: { showingSource = false }
            )
        }
    }
}
