import SwiftUI
import TronMobileCore

struct HomeTaskHistorySheet: View {
    let taskID: String
    let profileID: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronSettingsVisualTheme) private var theme
    @PresentationState private var store = FeedStore<HomeSheetContent, HomeSheetReadQuery, HomeSheetReadIdentity>()
    @PresentationState private var child: HomeSheetDestination?

    private var identity: HomeSheetReadIdentity? { model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token) }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var accent: Color { theme?.accent ?? .tronAccent }
    private var canAct: Bool { active && identity != nil && store.identity == identity }
    private var pages: [HomeTaskHistoryPage] { store.pages.compactMap { if case .taskHistory(let page) = $0.page { page } else { nil } } }
    private var next: HomeSheetReadQuery? { pages.last?.nextCursor.map { .taskHistory(taskID, cursor: $0) } }

    private var tail: TronFeedTail {
        if let error = store.error { return .failed(error) }
        if store.loading { return .loading }
        guard store.hasPage, next == nil else { return .idle }
        return rows.isEmpty ? .idle : .end("First operation")
    }

    private struct HistoryRow: Identifiable { let item: HomeTaskHistoryItem; let position: Int; var id: String { item.id } }
    private var rows: [HistoryRow] {
        var seen = Set<String>()
        return pages.flatMap(\.items).filter { seen.insert($0.id).inserted }.enumerated().map { HistoryRow(item: $1, position: $0 + 1) }
    }

    private struct LoadKey: Hashable { let identity: HomeSheetReadIdentity?; let active: Bool }

    var body: some View {
        NavigationStack {
            Group {
                if store.hasPage, store.error == nil, !store.loading, next == nil, rows.isEmpty {
                    TronFeedEmptyState(identifier: "home-task-history-viewport") { header } placeholder: { EmptyView() }
                } else if store.hasPage {
                    TronFeed(items: rows, identifier: "home-task-history-viewport", ordinal: \.position,
                             total: pages.first?.total, tail: tail, loadMore: loadMore, retry: retry) {
                        header
                    } row: { row($0.item) }
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                            caption
                            if let error = store.error { TronSettingsNotice(message: error, retry: retry) }
                            else { TronSheetLoadingState(label: "Loading Home…", accent: accent) }
                        }
                        .tronSheetContentInsets(top: 4)
                    }
                    .tronScrollEdgeChrome()
                    .accessibilityIdentifier("home-task-history-viewport")
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(action: reload) {
                        TronToolbarTextLabel("Reload", systemImage: "arrow.clockwise", isWorking: store.loading)
                            .tronToolbarAction(accent: accent)
                    }.disabled(!active || store.loading || identity == nil)
                }
                ToolbarItem(placement: .principal) { TronSheetTitle(title: HomeSheetDestination.taskHistory(taskID).title, accent: accent) }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                    }.accessibilityLabel("Done").accessibilityIdentifier("home-sheet-done-task-history")
                }
            }
            .task(id: LoadKey(identity: identity, active: active)) {
                guard active, let identity else { store.suspend(); return }
                if let request = store.request(for: identity) { await load(request, identity: identity) }
            }
            .onChange(of: active) { _, active in if !active { store.suspend() } }
            .onPresentationRetire { store.suspend() }
            .tronManagedSheet(item: $child, identity: { "home.\(profileID).\($0.id)" }) {
                HomeSheet(destination: $0, profileID: profileID).tronSettingsVisualTheme(accent: accent)
            }
        }
    }

    private var caption: some View {
        TronSettingsCaption("Newest first across every resume. States describe each operation now, not its phase at check-in time.")
            .containerValue(\.tronSettingsSection, false)
    }

    @ViewBuilder private var header: some View {
        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
            caption
            if pages.contains(where: { !$0.complete }) {
                TronSettingsCaption("Some older nested check-ins may be unavailable. Available records are shown without reconstruction.")
            }
            if rows.isEmpty { TronPlaceholderState(title: "No check-ins", detail: "No progress history is available for this task.", icon: "clock.arrow.circlepath") }
        }
        .padding(.bottom, 4)
    }

    @ViewBuilder private func row(_ item: HomeTaskHistoryItem) -> some View {
        if let checkin = item.checkin {
            let flags = [checkin.blocker != nil ? "Blocked" : nil].compactMap { $0 }
            TronListCard(TronListRowContent(title: checkin.step,
                subtext: "Done: \(checkin.done)\nNext: \(checkin.next)",
                tags: ([item.operationLabel, item.stateLabel] + flags).map { TronListTag(text: $0) },
                timestamp: TronListTime.short(iso: item.at), accessibilityValueOverride: "Recorded \(item.at)"), identifier: item.id) {
                    guard canAct else { return }; child = .checkin(item)
                }
        } else {
            TronFeedCard {
                TronListRow(TronListRowContent(title: item.operationLabel, subtext: item.stateLabel,
                    timestamp: TronListTime.short(iso: item.at)))
                    .overlay(alignment: .topTrailing) {
                        Image(systemName: "arrow.trianglehead.clockwise")
                            .font(.system(size: TronListMetrics.iconSize, weight: .medium))
                            .foregroundStyle(Color.tronAccent)
                            .padding(.top, TronListMetrics.verticalPadding)
                            .padding(.trailing, TronListMetrics.horizontalPadding)
                            .accessibilityHidden(true)
                    }
                    .accessibilityIdentifier(item.id)
            }
        }
    }

    private func load(_ request: FeedStore<HomeSheetContent, HomeSheetReadQuery, HomeSheetReadIdentity>.Request,
                      identity: HomeSheetReadIdentity) async {
        await store.load(request, identity: identity, isCurrent: { active && self.identity == identity }) { cursor in
            try await model.readHomeSheet(cursor ?? .taskHistory(taskID, cursor: nil), identity: identity,
                                          isCurrent: { active && self.identity == identity })
        }
    }

    private func loadMore() {
        guard active, let identity, store.identity == identity, !store.loading, store.error == nil, let next else { return }
        Task { await load(.append(next), identity: identity) }
    }

    private func reload() {
        guard active, !store.loading, let identity else { return }
        Task { await load(.reset, identity: identity) }
    }

    private func retry() {
        guard active, !store.loading, let identity else { return }
        Task { await load(store.failed ?? .reset, identity: identity) }
    }
}

extension HomeTaskPresentation {
    static func status(_ row: HomeTaskSummary) -> TronListStatus {
        switch row.lifecycle {
        case .pending: return row.pendingGrant ? TronListStatus(text: "Needs Input", tone: .tronAmber) : TronListStatus(text: "Pending", tone: .tronSlate)
        case .active:
            return row.waitingFor == nil ? TronListStatus(text: "Running", tone: .tronEmerald, live: true)
                : TronListStatus(text: "Waiting", tone: .tronAmber)
        case .terminal:
            return switch row.outcome.value {
            case .final: TronListStatus(text: "Completed", tone: .tronSuccess)
            case .limited: TronListStatus(text: "Limited", tone: .tronAmber)
            case .interrupted, .needsInput: TronListStatus(text: "Stopped", tone: .tronSlate)
            case .progress: TronListStatus(text: "Partial", tone: .tronAmber)
            case .unknown, nil: TronListStatus(text: "Finished", tone: .tronSlate)
            }
        }
    }

    static func status(_ task: TaskStatusResult, row: HomeTaskSummary?) -> TronListStatus {
        if let row, row.lifecycle == task.lifecycle, task.lifecycle != .terminal { return status(row) }
        let outcome = task.terminalEvidence.value?.outcome
        return TronListStatus(text: stateLabel(lifecycle: task.lifecycle, outcome: outcome), tone: TaskDetailView.taskAccent(task.lifecycle, outcome: outcome))
    }

    static func subtext(_ row: HomeTaskSummary) -> String? {
        if let wait = row.waitingFor { return waitText(wait) }
        if let checkin = row.checkins.last {
            if row.lifecycle != .terminal, let blocker = checkin.blocker, !blocker.isEmpty { return "\(checkin.step) — blocked: \(blocker)" }
            return checkin.next.isEmpty ? checkin.step : "\(checkin.step) — next: \(checkin.next)"
        }
        if row.pendingGrant { return "Waiting for a grant" }
        return nil
    }

    static func waitText(_ wait: HomeTaskWaitFor) -> String {
        if wait.decision != nil { return "Waiting for a decision" }
        if let task = wait.task { return wait.until == .heavyDone ? "Waiting for \(task) to finish its heavy run" : "Waiting for \(task) to settle" }
        return "Waiting for a heavy slot"
    }

    static func rowContent(_ row: HomeTaskSummary, now: Date = .now) -> TronListRowContent {
        TronListRowContent(title: title(title: row.title, briefText: nil, project: row.project), status: status(row),
                           subtext: subtext(row), tags: row.project.isEmpty ? [] : [TronListTag(text: row.project)],
                           timestamp: TronListTime.short(milliseconds: row.updatedAt, now: now))
    }
}
