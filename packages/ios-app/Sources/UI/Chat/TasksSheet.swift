import SwiftUI
import TronMobileCore

struct TasksSheet: View {
    let owner: TaskOwner
    let profileID: String
    var onOpenSession: ((String) -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronSettingsVisualTheme) private var theme
    @PresentationState private var store = FeedStore<HomeSheetContent, HomeSheetReadQuery, ReadIdentity>()
    @PresentationState private var spend: TaskSpendTotal?
    @PresentationState private var spendStale = true
    @PresentationState private var selected: HomeTaskSummary?
    @PresentationState private var filter: HomeTaskFilter = .all
    @PresentationState private var deferredMore = false
    @PresentationState private var polling = false

    private struct ReadIdentity: PresentationReadIdentity, Hashable {
        let admission: HomeSheetReadIdentity
        let filter: HomeTaskFilter
        func retainsContent(from previous: Self) -> Bool {
            admission.retainsContent(from: previous.admission) && filter == previous.filter
        }
    }
    private var identity: ReadIdentity? {
        model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token).map { ReadIdentity(admission: $0, filter: filter) }
    }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var accent: Color { theme?.accent ?? .tronAccent }
    private var canAct: Bool { active && identity != nil && store.identity == identity }
    private var pages: [HomeTaskPage] { store.pages.compactMap { if case .tasks(let page?, _) = $0.page { page } else { nil } } }
    private var homeStatus: HomeStatus? { if case .tasks(_, let status) = store.pages.first?.page { status } else { nil } }
    private var next: HomeSheetReadQuery? { pages.last?.nextCursor.map { .tasks(owner, $0, filter: filter) } }

    private struct Row: Identifiable { let row: HomeTaskSummary; let position: Int; var id: String { row.id } }
    private var rows: [Row] {
        var seen = Set<String>()
        return pages.flatMap(\.items).filter { seen.insert($0.id).inserted }.enumerated().map { Row(row: $1, position: $0 + 1) }
    }

    private var tail: TronFeedTail {
        if let error = store.error { return .failed(error) }
        if store.loading, !polling { return .loading }
        guard store.hasPage, next == nil, let first = rows.last?.row else { return .idle }
        return .end("First task · \(TronListTime.short(milliseconds: first.createdAt))")
    }

    private struct LoadKey: Hashable { let identity: ReadIdentity?; let active: Bool }

    var body: some View {
        NavigationStack {
            Group {
                if store.hasPage, store.error == nil, !store.loading || polling, next == nil, rows.isEmpty {
                    TronFeedEmptyState(identifier: "\(owner.idPrefix)-tasks-viewport") { captions } placeholder: { placeholders }
                } else if store.hasPage {
                    TronFeed(items: rows, identifier: "\(owner.idPrefix)-tasks-viewport", ordinal: \.position, total: rows.count, totalIsExact: next == nil,
                             tail: tail, loadMore: loadMore, retry: retry) {
                        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) { captions; placeholders }.padding(.bottom, 4)
                    } row: { item in
                        TronListCard(HomeTaskPresentation.rowContent(item.row), identifier: "\(owner.idPrefix)-task-\(item.row.taskId)") {
                            guard canAct else { return }; selected = item.row
                        }
                    }
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                            captions
                            if let error = store.error { TronSettingsNotice(message: error, retry: retry) }
                            else { TronSheetLoadingState(label: "Loading tasks…", accent: accent) }
                        }
                        .tronSheetContentInsets(top: 4)
                    }
                    .tronScrollEdgeChrome()
                    .accessibilityIdentifier("\(owner.idPrefix)-tasks-viewport")
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    TronFilterMenu(isFiltered: filter != .all, identifier: "\(owner.idPrefix)-tasks-filter", value: filter.title) {
                        TronFilterPicker(title: "Tasks", selection: $filter, options: HomeTaskFilter.allCases.map { ($0.title, $0) })
                    }
                    .disabled(!active || identity == nil)
                }
                ToolbarItem(placement: .principal) { TronSheetTitle(title: "Tasks", accent: accent) }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                    }.accessibilityLabel("Done").accessibilityIdentifier("\(owner.idPrefix)-sheet-done-tasks")
                }
            }
            .task(id: LoadKey(identity: identity, active: active)) {
                guard active, let identity else { store.suspend(); return }
                deferredMore = false
                polling = false
                spendStale = true
                var request = store.request(for: identity)
                while !Task.isCancelled {
                    if let request { await load(request, identity: identity) }
                    if spendStale, case .taskSpend(let total)? = try? await model.readHomeSheet(.taskSpend(owner), identity: identity.admission,
                                                                                                isCurrent: { active && self.identity == identity }) {
                        spendStale = false; spend = total
                    }
                    polling = false
                    guard !Task.isCancelled else { return }
                    if deferredMore, !store.loading { deferredMore = false; loadMore() }
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    request = store.pages.count == 1 && store.failed == nil ? .refresh(0) : nil
                    polling = request != nil
                }
            }
            .onChange(of: active) { _, active in if !active { store.suspend() } }
            .onPresentationRetire { store.suspend() }
            .tronManagedSheet(item: $selected, identity: { "tasks.\(owner.wire).\($0.id)" }, onDismiss: { spendStale = true }) {
                TaskSheet(owner: owner, row: $0, profileID: profileID, onOpenSession: onOpenSession)
                    .tronSettingsVisualTheme(accent: accent)
            }
        }
    }

    @ViewBuilder private var captions: some View {
        let scope = filter == .open ? "In progress." : filter == .finished ? "Finished work." : "All work."
        let spent = spend.flatMap { $0.tasks > 0 ? " All \($0.tasks.formatted()) tasks used \(HomeTaskPresentation.spendText($0))." : nil } ?? ""
        TronSettingsCaption("Newest first. \(scope) Open a task for its brief, worker\(owner == .home ? ", history" : "") and output.\(spent)")
            .containerValue(\.tronSettingsSection, false)
    }

    @ViewBuilder private var placeholders: some View {
        if let status = homeStatus, !status.admitsTaskReads {
            TronPlaceholderState(title: "Task recovery needed", detail: status.taskRecovery.refusalReason ?? status.reason ?? "Task recovery is unavailable on this Gateway.", icon: "exclamationmark.triangle")
        }
        if rows.isEmpty, homeStatus?.admitsTaskReads != false {
            if case .session = owner, filter == .all {
                TronPlaceholderState(title: "No child tasks", detail: "Workers this session starts appear here.", icon: "checklist")
            } else {
                TronPlaceholderState(title: "No tasks", detail: filter == .open ? "No work is in progress. Finished work is in the filter." : "No tasks in this filter.", icon: "checklist")
            }
        }
    }

    private func load(_ request: FeedStore<HomeSheetContent, HomeSheetReadQuery, ReadIdentity>.Request, identity: ReadIdentity) async {
        await store.load(request, identity: identity, isCurrent: { active && self.identity == identity }) { cursor in
            try await model.readHomeSheet(cursor ?? .tasks(owner, nil, filter: filter), identity: identity.admission,
                                          isCurrent: { active && self.identity == identity })
        }
    }

    private func loadMore() {
        if polling { deferredMore = true; return }
        guard active, let identity, store.identity == identity, !store.loading, store.error == nil, let next else { return }
        Task { await load(.append(next), identity: identity) }
    }

    private func retry() {
        guard active, !store.loading, let identity else { return }
        Task { await load(store.failed ?? .reset, identity: identity) }
    }
}

struct TaskSheet: View {
    let owner: TaskOwner
    let row: HomeTaskSummary
    let profileID: String
    var onOpenSession: ((String) -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronSettingsVisualTheme) private var theme
    @PresentationState private var reader = HomeSheetReadOwner()
    @PresentationState private var requestID = UUID()
    @PresentationState private var reading: HomeTextReading?
    @PresentationState private var output: TaskTextKind?
    @PresentationState private var checkins = false
    @PresentationState private var steering = false
    @PresentationState private var resuming = false
    @PresentationState private var stopping = false
    @PresentationState private var draft = ""
    @PresentationState private var working = false
    @PresentationState private var failure: String?

    private var identity: HomeSheetReadIdentity? { model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token) }
    private var accent: Color { theme?.accent ?? .tronAccent }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var loaded: (task: TaskStatusResult?, status: HomeStatus?)? {
        guard case .loaded(let read, .task(let task, let status)) = reader.state, read.identity == identity, read.requestID == requestID else { return nil }
        return (task, status)
    }
    private var canControl: Bool { active && !working && loaded?.task != nil }
    private var homeMutationsIdle: Bool {
        !model.homeMutations.isRunning(profileID: profileID) && !model.homeMutations.ownsUnresolvedCommand(profileID: profileID)
    }
    private struct LoadKey: Hashable { let identity: HomeSheetReadIdentity?; let request: UUID; let active: Bool }

    var body: some View {
        NavigationStack {
            ScrollView {
                TronSettingsSections(alignment: .leading, spacing: 18) { content }.tronSheetContentInsets()
            }
            .tronScrollEdgeChrome()
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if onOpenSession != nil, let worker = loaded.map({ $0.task?.sessionId.value }) ?? row.sessionId.value {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { onOpenSession?(worker) } label: {
                            TronToolbarTextLabel("Open Session", systemImage: "arrow.up.right.square")
                        }
                        .tronToolbarAction(accent: accent)
                        .accessibilityLabel("Open session")
                        .accessibilityIdentifier("\(owner.idPrefix)-task-open-session")
                    }
                }
                ToolbarItem(placement: .principal) { TronSheetTitle(title: "Tasks", accent: accent) }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                    }
                    .accessibilityLabel("Done")
                    .accessibilityIdentifier("\(owner.idPrefix)-sheet-done-task")
                }
            }
        }
        .task(id: LoadKey(identity: identity, request: requestID, active: active)) {
            guard active, let identity, let coordinator else { reader.retireLoading(); return }
            let current = requestID
            if reader.holds(requestID: current, identity: identity) { return }
            await reader.load(requestID: current, identity: identity, coordinator: coordinator,
                              isCurrent: { self.identity == identity && self.requestID == current }) {
                try await model.readHomeSheet(.task(owner, row.taskId), identity: identity, isCurrent: { self.requestID == current && self.active })
            }
        }
        .tronManagedSheet(item: $reading, identity: { "tasks.\(owner.wire).reading.\($0.id)" }) {
            HomeTextReader(reading: $0).tronSettingsVisualTheme(accent: accent)
        }
        .tronManagedSheet(item: $output, identity: { "tasks.\(owner.wire).\(row.taskId).\($0.id)" }) {
            TaskTextSheet(owner: owner, taskID: row.taskId, kind: $0, profileID: profileID).tronSettingsVisualTheme(accent: accent)
        }
        .tronManagedSheet(isPresented: $checkins, identity: "tasks.\(owner.wire).\(row.taskId).checkins") {
            HomeTaskHistorySheet(taskID: row.taskId, profileID: profileID).tronSettingsVisualTheme(accent: accent)
        }
        .tronManagedSheet(isPresented: $stopping, identity: "tasks.\(owner.wire).\(row.taskId).stop") {
            TronConfirmationSheet(title: "Stop this task?", message: "The worker stops now and the task settles as stopped. Resume continues it later.",
                                  confirmTitle: "Stop", destructiveGlyph: "stop.fill", icon: "stop.fill", onConfirm: { control(.stop) })
        }
        .tronTextEntrySheet("Steer Task", isPresented: $steering, text: $draft, placeholder: "Message for the worker", confirmTitle: "Send") {
            control(.steer($0))
        }
        .tronTextEntrySheet("Resume Task", isPresented: $resuming, text: $draft, placeholder: "Answer or new instructions (optional)",
                            confirmTitle: "Resume", allowsEmpty: true) {
            let text = $0.trimmingCharacters(in: .whitespacesAndNewlines)
            control(.resume(text.isEmpty ? nil : text))
        }
        .onPresentationRetire { reader.retire() }
    }

    @ViewBuilder private var content: some View {
        switch reader.state {
        case .idle, .loading(_, nil):
            TronSheetLoadingState(label: "Loading task…", accent: accent)
        case .failed(_, let message):
            TronPlaceholderState(title: "Task could not be read", detail: message, icon: "exclamationmark.triangle", actionTitle: "Reload") { reload() }
        case .loaded(let read, let content), .loading(let read, .some(let content)):
            if read.identity == identity, case .task(let task, let status) = content {
                if let status, !status.admitsTaskReads {
                    TronPlaceholderState(title: "Task recovery needed", detail: status.taskRecovery.refusalReason ?? status.reason ?? "Task recovery is unavailable on this Gateway.", icon: "exclamationmark.triangle")
                }
                if let task {
                    TaskDetailView(task: task, idPrefix: owner.idPrefix, status: HomeTaskPresentation.status(task, row: row), accent: accent, open: { reading = $0 },
                                   viewCheckins: owner == .home ? { checkins = true } : nil)
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("\(owner.idPrefix)-task-detail")
                    outputGroup(task)
                    controlGroup(task)
                    if let status { redeliverGroup(task, status: status) }
                }
                if let failure { TronPlaceholderState(title: "Task control", detail: failure, icon: "exclamationmark.triangle") }
            } else {
                TronSheetLoadingState(label: "Loading task…", accent: accent)
            }
        }
    }

    private func outputGroup(_ task: TaskStatusResult) -> some View {
        TronSettingsGroup("Output") {
            VStack(spacing: 0) {
                actionRow(TaskTextKind.report.title, subtitle: task.lifecycle == .terminal ? "The settled result" : "Available when the task settles",
                          icon: TaskTextKind.report.icon, id: "\(owner.idPrefix)-task-report", enabled: task.lifecycle == .terminal) { output = .report }
                TronSettingsDivider(accent: accent)
                actionRow(TaskTextKind.transcript.title, subtitle: "The worker's messages and tool calls", icon: TaskTextKind.transcript.icon,
                          id: "\(owner.idPrefix)-task-transcript", enabled: task.sessionId != .null) { output = .transcript }
            }
        }
    }

    @ViewBuilder private func controlGroup(_ task: TaskStatusResult) -> some View {
        if task.operationId != .null, task.lifecycle != .pending {
            TronSettingsGroup("Control") {
                VStack(spacing: 0) {
                    if task.lifecycle == .active {
                        actionRow("Steer", subtitle: "Send the worker a message", icon: "arrow.turn.down.right", id: "\(owner.idPrefix)-task-steer",
                                  enabled: canControl) { draft = ""; steering = true }
                        TronSettingsDivider(accent: accent)
                        actionRow("Stop", icon: "stop.circle", destructive: true, id: "\(owner.idPrefix)-task-stop", enabled: canControl) { stopping = true }
                    } else {
                        actionRow("Resume", subtitle: "Continue this task in its worker session", icon: "play.circle", id: "\(owner.idPrefix)-task-resume",
                                  enabled: canControl) { draft = ""; resuming = true }
                    }
                }
            }
        }
    }

    @ViewBuilder private func redeliverGroup(_ task: TaskStatusResult, status: HomeStatus) -> some View {
        if model.homeMutations.ownsUnresolvedCommand(profileID: profileID) {
            TronPlaceholderState(title: "Home change unresolved", detail: "Check completion; do not repeat the change.", icon: "clock")
            TronGlassCard {
                actionRow("Check completion", icon: "arrow.clockwise", id: "\(owner.idPrefix)-task-check-completion", enabled: active && !working) { checkCompletion() }
            }
        } else if status.enabled, let homeID = status.homeId, let route = status.routeGeneration,
                  let wake = task.wake.value, wake.canRedeliver, wake.routeGeneration != route {
            TronSettingsGroup("Redeliver", detail: "Deliver this unadmitted result to the current Home. This does not replay the task.") {
                actionRow("Redeliver result", icon: "arrow.uturn.forward", id: "\(owner.idPrefix)-task-redeliver", enabled: canControl && homeMutationsIdle) {
                    redeliver(.redeliver(taskID: task.taskId, homeID: homeID, routeGeneration: route))
                }
            }
        }
    }

    private func actionRow(_ title: String, subtitle: String? = nil, icon: String, destructive: Bool = false, id: String,
                           enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            TronSettingsRow(icon: icon, title: title, subtitle: subtitle, accent: destructive ? .tronError : accent,
                            titleColor: destructive ? .tronError : .tronPrimary)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(id)
    }

    private func reload() { requestID = UUID() }

    private func control(_ control: TaskControl) {
        guard canControl, let identity, let task = loaded?.task, let operationID = task.operationId.value else { return }
        perform(identity) { try await model.controlTask(control, owner: owner, taskID: task.taskId, operationID: operationID, identity: identity) }
    }

    private func redeliver(_ command: HomeMutationCoordinator.Command) {
        guard canControl, homeMutationsIdle, let identity, let authority = try? model.homeMutations.authority(profileID: profileID) else { return }
        perform(identity) { try await model.performHomeControl(command, authority: authority) }
    }

    private func checkCompletion() {
        guard active, let identity, let authority = try? model.homeMutations.authority(profileID: profileID) else { return }
        perform(identity) { try await model.checkHomeControlCompletion(authority: authority) }
    }

    private func perform(_ admitted: HomeSheetReadIdentity, _ operation: @escaping @MainActor () async throws -> Void) {
        let intent = requestID
        working = true
        Task { @MainActor in
            defer { working = false }
            do {
                try await operation()
                guard identity == admitted, requestID == intent, active else { return }
                failure = nil; reload()
            } catch {
                guard identity == admitted, requestID == intent, active, !(error is CancellationError) else { return }
                failure = error.localizedDescription
            }
        }
    }
}

struct TaskTextSheet: View {
    let owner: TaskOwner
    let taskID: String
    let kind: TaskTextKind
    let profileID: String
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @PresentationState private var store = FeedStore<HomeSheetContent, HomeSheetReadQuery, HomeSheetReadIdentity>()

    private var identity: HomeSheetReadIdentity? { model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token) }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var pages: [TaskTextPage] { store.pages.compactMap { if case .taskText(let page) = $0.page { page } else { nil } } }
    private var text: String { pages.map(\.text).joined() }
    private var next: HomeSheetReadQuery? { pages.last?.nextOffset.value.map { .taskText(owner, taskID, kind, offset: $0) } }
    private struct LoadKey: Hashable { let identity: HomeSheetReadIdentity?; let active: Bool }

    var body: some View {
        TronDocumentSheet(title: kind.title) {
            ScrollView {
                VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                    if !store.hasPage, store.error == nil {
                        TronSheetLoadingState(label: "Loading \(kind.title.lowercased())…", accent: .tronAccent)
                    } else if store.hasPage, text.isEmpty {
                        TronPlaceholderState(title: kind == .report ? "No report yet" : "No messages yet",
                                             detail: pages.first?.settled == false && kind == .report ? "The report appears when the task settles." : nil,
                                             icon: kind.icon)
                    } else if kind == .report {
                        TronMarkdownView(text: text, streaming: false).textSelection(.enabled)
                    } else {
                        Text(text).font(TronTypography.codeContent).foregroundStyle(Color.tronPrimary).textSelection(.enabled)
                    }
                    if let error = store.error {
                        TronSettingsNotice(message: error, retry: { advance(store.failed ?? .reset) })
                    } else if let next {
                        TronFeedStateRow(tail: store.loading ? .loading : .idle).onAppear { advance(.append(next)) }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .tronSheetContentInsets()
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("\(owner.idPrefix)-task-\(kind.rawValue)-text")
            }
            .tronScrollEdgeChrome()
        }
        .task(id: LoadKey(identity: identity, active: active)) {
            guard active, let identity else { store.suspend(); return }
            if let request = store.request(for: identity) { await load(request, identity: identity) }
        }
        .onPresentationRetire { store.suspend() }
    }

    private func advance(_ request: FeedStore<HomeSheetContent, HomeSheetReadQuery, HomeSheetReadIdentity>.Request) {
        guard active, let identity, !store.loading else { return }
        Task { await load(request, identity: identity) }
    }

    private func load(_ request: FeedStore<HomeSheetContent, HomeSheetReadQuery, HomeSheetReadIdentity>.Request, identity: HomeSheetReadIdentity) async {
        await store.load(request, identity: identity, isCurrent: { active && self.identity == identity }) { cursor in
            try await model.readHomeSheet(cursor ?? .taskText(owner, taskID, kind, offset: 0), identity: identity,
                                          isCurrent: { active && self.identity == identity })
        }
    }
}
