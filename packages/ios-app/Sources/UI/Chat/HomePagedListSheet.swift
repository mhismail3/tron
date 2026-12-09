import SwiftUI
import TronMobileCore

struct HomePagedListSheet: View {
    let destination: HomeSheetDestination
    let profileID: String
    var onOpenSession: ((String) -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronSettingsVisualTheme) private var theme
    @PresentationState private var store = FeedStore<HomeSheetContent, HomeSheetReadQuery, ReadIdentity>()
    @PresentationState private var child: HomeSheetDestination?
    @PresentationState private var filter: HomeTaskFilter = .all
    @PresentationState private var deferredMore = false
    @PresentationState private var polling = false

    private struct ReadIdentity: PresentationReadIdentity, Hashable {
        let admission: HomeSheetReadIdentity
        let filter: HomeTaskFilter?
        func retainsContent(from previous: Self) -> Bool {
            admission.retainsContent(from: previous.admission) && filter == previous.filter
        }
    }
    private var identity: ReadIdentity? {
        model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token).map {
            ReadIdentity(admission: $0, filter: isTaskList ? filter : nil)
        }
    }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var accent: Color { theme?.accent ?? .tronPrimary }
    private var isHistory: Bool { if case .taskHistory = destination { true } else { false } }
    private var isTaskList: Bool { if case .tasks = destination { true } else { false } }
    private var identifier: String { isHistory ? "home-task-history" : "home-tasks" }
    private var quietPoll: Bool { isTaskList && polling }
    private var canAct: Bool { active && identity != nil && store.identity == identity }

    private var taskPages: [HomeTaskPage] { store.pages.compactMap { if case .tasks(let page?, _) = $0.page { page } else { nil } } }
    private var historyPages: [HomeTaskHistoryPage] { store.pages.compactMap { if case .taskHistory(let page) = $0.page { page } else { nil } } }
    private var taskStatus: HomeStatus? { if case .tasks(_, let status) = store.pages.first?.page { status } else { nil } }

    private var next: HomeSheetReadQuery? {
        if case .taskHistory(let id) = destination, let cursor = historyPages.last?.nextCursor { return .taskHistory(id, cursor: cursor) }
        if isTaskList, let cursor = taskPages.last?.nextCursor { return .tasks(cursor, filter: filter) }
        return nil
    }

    private var tail: TronFeedTail {
        if let error = store.error { return .failed(error) }
        if store.loading, !quietPoll { return .loading }
        guard store.hasPage, next == nil else { return .idle }
        if isHistory { return historyRows.isEmpty ? .idle : .end("First operation") }
        guard let first = taskRows.last?.row else { return .idle }
        return .end("First task · \(TronListTime.short(milliseconds: first.createdAt))")
    }

    private struct HistoryRow: Identifiable { let item: HomeTaskHistoryItem; let position: Int; var id: String { item.id } }
    private var historyRows: [HistoryRow] {
        var seen = Set<String>()
        return historyPages.flatMap(\.items).filter { seen.insert($0.id).inserted }.enumerated().map { HistoryRow(item: $1, position: $0 + 1) }
    }
    private struct TaskRow: Identifiable { let row: HomeTaskSummary; let position: Int; var id: String { row.id } }

    private var taskRows: [TaskRow] {
        var seen = Set<String>()
        return taskPages.flatMap(\.items).filter { seen.insert($0.id).inserted }.enumerated().map { TaskRow(row: $1, position: $0 + 1) }
    }

    private struct LoadKey: Hashable { let identity: ReadIdentity?; let active: Bool }

    var body: some View {
        NavigationStack {
            Group {
                if store.hasPage, isEmpty {
                    TronFeedEmptyState(identifier: "\(identifier)-viewport") { captions } placeholder: { placeholders }
                } else if store.hasPage {
                    if isHistory {
                        TronFeed(items: historyRows, identifier: "\(identifier)-viewport", ordinal: \.position,
                                 total: historyPages.first?.total, tail: tail, loadMore: loadMore, retry: retry) {
                            header
                        } row: { historyRow($0.item) }
                    } else {
                        TronFeed(items: taskRows, identifier: "\(identifier)-viewport", ordinal: \.position,
                                 total: taskRows.count, totalIsExact: next == nil, tail: tail, loadMore: loadMore, retry: retry) {
                            header
                        } row: { taskRow($0.row) }
                    }
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                            captions
                            if let error = store.error { TronSettingsNotice(message: error, retry: retry) }
                            else { TronSheetLoadingState(label: "Loading Home…", accent: accent) }
                        }
                        .tronSheetContentInsets(top: 4)
                    }
                    .tronScrollEdgeChrome()
                    .accessibilityIdentifier("\(identifier)-viewport")
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isHistory {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(action: reload) {
                            TronToolbarTextLabel("Reload", systemImage: "arrow.clockwise", isWorking: store.loading)
                                .tronToolbarAction(accent: accent)
                        }.disabled(!active || store.loading || identity == nil)
                    }
                }
                if isTaskList {
                    ToolbarItem(placement: .topBarLeading) {
                        Menu {
                            ForEach(HomeTaskFilter.allCases, id: \.self) { option in
                                Button { filter = option } label: {
                                    Label(option.title, systemImage: filter == option ? "checkmark" : option.symbol)
                                }
                            }
                        } label: { Image(systemName: "line.3.horizontal.decrease.circle").tronToolbarAction(accent: accent) }
                        .menuOrder(.fixed)
                        .accessibilityLabel("Task filter: \(filter.title)")
                        .accessibilityIdentifier("home-tasks-filter")
                        .disabled(!active || identity == nil)
                    }
                }
                ToolbarItem(placement: .principal) { TronSheetTitle(title: destination.title, accent: accent) }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                    }.accessibilityLabel("Done").accessibilityIdentifier("home-sheet-done-\(destination.id)")
                }
            }
            .task(id: LoadKey(identity: identity, active: active)) {
                guard active, let identity else { store.suspend(); return }
                deferredMore = false
                polling = false
                var request = store.request(for: identity)
                while !Task.isCancelled {
                    if let request { await load(request, identity: identity) }
                    polling = false
                    guard isTaskList, !Task.isCancelled else { return }
                    if deferredMore, !store.loading { deferredMore = false; loadMore() }
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    request = store.pages.count == 1 && store.failed == nil ? .refresh(0) : nil
                    polling = request != nil
                }
            }
            .onChange(of: active) { _, active in if !active { store.suspend() } }
            .onPresentationRetire { store.suspend() }
            .tronManagedSheet(item: $child, identity: { "home.\(profileID).\($0.id)" }) {
                HomeSheet(destination: $0, profileID: profileID, onOpenSession: onOpenSession)
                    .tronSettingsVisualTheme(accent: accent)
            }
        }
    }

    @ViewBuilder private var captions: some View {
        TronSettingsCaption(isHistory ? "Newest first across every resume. States describe each operation now, not its phase at check-in time."
            : "Newest first. \(filter == .open ? "In progress." : filter == .finished ? "Finished work." : "All work.") Open a task for its brief, worker and history.").containerValue(\.tronSettingsSection, false)
    }

    private var isEmpty: Bool {
        store.error == nil && (!store.loading || quietPoll) && next == nil && (isHistory ? historyRows.isEmpty : taskRows.isEmpty)
    }

    @ViewBuilder private var header: some View {
        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
            captions
            if isHistory, historyPages.contains(where: { !$0.complete }) {
                TronSettingsCaption("Some older nested check-ins may be unavailable. Available records are shown without reconstruction.")
            }
            placeholders
        }
        .padding(.bottom, 4)
    }

    @ViewBuilder private var placeholders: some View {
        if let status = taskStatus, !status.available || status.taskRecovery != .availableTrue {
            TronPlaceholderState(title: "Task recovery needed", detail: status.taskRecovery.refusalReason ?? status.reason ?? "Task recovery is unavailable on this Gateway.", icon: "exclamationmark.triangle")
        }
        if isTaskList, taskRows.isEmpty, taskStatus?.admitsTaskReads != false {
            TronPlaceholderState(title: "No tasks", detail: filter == .open ? "No work is in progress. Finished work is in the filter." : "No tasks in this filter.", icon: "checklist")
        }
        if isHistory, historyRows.isEmpty { TronPlaceholderState(title: "No check-ins", detail: "No progress history is available for this task.", icon: "clock.arrow.circlepath") }
    }

    private func taskRow(_ row: HomeTaskSummary) -> some View {
        TronListCard(HomeTaskPresentation.rowContent(row), identifier: "home-task-\(row.taskId)") {
            guard canAct else { return }; child = .task(row)
        }
    }

    @ViewBuilder private func historyRow(_ item: HomeTaskHistoryItem) -> some View {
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
                            .foregroundStyle(Color.tronPrimary)
                            .padding(.top, TronListMetrics.verticalPadding)
                            .padding(.trailing, TronListMetrics.horizontalPadding)
                            .accessibilityHidden(true)
                    }
                    .accessibilityIdentifier(item.id)
            }
        }
    }

    private func load(_ request: FeedStore<HomeSheetContent, HomeSheetReadQuery, ReadIdentity>.Request,
                      identity: ReadIdentity) async {
        let initial: HomeSheetReadQuery = isTaskList ? .tasks(nil, filter: filter) : destination.initialQuery
        await store.load(request, identity: identity, isCurrent: { active && self.identity == identity }) { cursor in
            try await model.readHomeSheet(cursor ?? initial, identity: identity.admission,
                                          isCurrent: { active && self.identity == identity })
        }
    }

    private func loadMore() {
        if quietPoll { deferredMore = true; return }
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

    static func status(_ task: HomeTaskStatusResult, row: HomeTaskSummary?) -> TronListStatus {
        if let row, row.lifecycle == task.lifecycle, task.lifecycle != .terminal { return status(row) }
        let outcome = task.terminalEvidence.value?.outcome
        return TronListStatus(text: stateLabel(lifecycle: task.lifecycle, outcome: outcome), tone: HomeTaskDetailView.taskAccent(task.lifecycle, outcome: outcome))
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
