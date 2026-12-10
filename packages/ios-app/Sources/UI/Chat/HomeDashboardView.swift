import SwiftUI
import TronMobileCore

enum HomeDashboardLayout {
    static let sectionRowLimit = 5
}

struct HomeDashboardSections: Equatable {
    let inProgress: [CatalogSession]
    let completed: [CatalogSession]
    let otherSessions: [CatalogSession]
    let backgroundSources: [BackgroundSource]
    let hasArchived: Bool

    init(sessions: [CatalogSession], hasArchived: Bool) {
        self.hasArchived = hasArchived
        let settled = { (session: CatalogSession) in !(session.phase.isActive || session.waitingForUser) }
        inProgress = sessions.filter { $0.isHomeWorker && !settled($0) }
        completed = sessions.filter { $0.isHomeWorker && settled($0) }
        otherSessions = sessions.filter { $0.kind == .user && !$0.isHomeWorker && !$0.background }
        backgroundSources = BackgroundSource.group(sessions)
    }

    func recentBackgroundSources(now: Date = .now) -> [BackgroundSource] {
        backgroundSources.filter { $0.isRecent(now: now) }
    }

    enum Section: String, Hashable, Identifiable {
        case inProgress = "in-progress", completed, otherSessions = "other-sessions"
        var id: String { rawValue }
        var title: String {
            switch self {
            case .inProgress: "In Progress"
            case .completed: "Recently Completed"
            case .otherSessions: "Other Sessions"
            }
        }
    }

    func sheetRows(_ section: Section) -> [CatalogSession] {
        switch section {
        case .inProgress: inProgress
        case .completed: completed
        case .otherSessions: otherSessions
        }
    }

    var revealOrder: [Section: Int] {
        var order: [Section: Int] = [:]
        for (section, rows) in [(Section.inProgress, inProgress), (.completed, completed), (.otherSessions, otherSessions)]
        where !rows.isEmpty || (section == .otherSessions && hasArchived) {
            order[section] = order.count + 1
        }
        return order
    }
}

struct HomeSectionRowsSheet: View, Equatable {
    struct Row: Equatable {
        let session: CatalogSession
        let activity: DashboardSessionActivity
    }

    let section: HomeDashboardSections.Section
    let rows: [Row]
    var backgroundSources: [BackgroundSource] = []
    var onOpenSource: (BackgroundSource) -> Void = { _ in }
    let onOpen: (CatalogSession) -> Void
    let onUnarchive: (CatalogSession) -> Void
    let onDelete: (CatalogSession) -> Void
    let onDone: () -> Void
    @PresentationState private var query = ""
    @PresentationState private var searching = false
    @PresentationState private var unarchiving: SessionArchiveConfirmation?
    @PresentationState private var deleting: CatalogSession?
    @PresentationState private var tab = HomeSectionTab.chats
    @AppStorage(OtherSessionsLayout.key) private var layout = OtherSessionsLayout.recent

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.section == rhs.section && lhs.rows == rhs.rows && lhs.backgroundSources == rhs.backgroundSources
    }

    var body: some View {
        TronDashboardFilterSheet(
            title: section.title,
            accent: .tronAccent,
            onDone: onDone,
            search: TronSheetSearchField(text: $query, isPresented: $searching, prompt: "Search titles"),
            leadingActions: {
                if section == .otherSessions {
                    Button { layout = layout == .byProject ? .recent : .byProject } label: {
                        Image(systemName: layout == .byProject ? "folder" : "clock")
                            .font(TronTypography.buttonSM)
                            .contentTransition(.symbolEffect(.replace))
                    }
                    .tronToolbarAction(accent: .tronAccent)
                    .accessibilityLabel("Layout")
                    .accessibilityValue(layout == .byProject ? "By Project" : "Recent")
                    .accessibilityHint(layout == .byProject ? "Shows the most recent sessions first" : "Groups sessions by project and server")
                    .accessibilityIdentifier("home-other-sessions-layout")
                }
            }
        ) {
            if section == .otherSessions {
                TronSegmentedControl(options: HomeSectionTab.allCases.map { ($0.rawValue, $0) }, selection: $tab)
            }
            if section == .otherSessions && tab == .background {
                backgroundList
            } else {
                if rows.isEmpty {
                    TronPlaceholderState(
                        title: "No sessions",
                        detail: "There are no sessions in this section on the selected servers.",
                        icon: "bubble.left.and.bubble.right",
                        accent: .tronAccent
                    )
                }
                list(rows, dated: section == .completed)
                archived(nil)
            }
        } results: {
            let visible = SessionTitleSearch.filter(rows, query: query) { $0.session.title }
            if visible.isEmpty, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                TronPlaceholderState(
                    title: "No matches",
                    detail: "No session title matches “\(query.trimmingCharacters(in: .whitespacesAndNewlines))”.",
                    icon: "magnifyingglass",
                    accent: .tronAccent
                )
            }
            list(visible)
            backgroundMatches(query)
            archived(query)
        }
        .sessionArchiveConfirmation($unarchiving) { onUnarchive($0.session) }
        .tronManagedSheet(item: $deleting, identity: { "home-section.delete.\($0.id)" }) { session in
            TronConfirmationSheet(
                title: "Delete \(session.title)?",
                message: "This removes the canonical session from the Mac and cannot be undone.",
                confirmTitle: "Delete",
                destructiveGlyph: "trash",
                icon: "trash",
                onConfirm: { onDelete(session) }
            )
        }
    }

    @ViewBuilder private var backgroundList: some View {
        if backgroundSources.isEmpty {
            TronPlaceholderState(
                title: "No background sources",
                detail: "Automation runs you have not typed in appear here.",
                icon: BackgroundSourcePresentation.icon,
                accent: .tronAccent
            )
        }
        LazyVStack(alignment: .leading, spacing: TronSpacing.md) {
            ForEach(backgroundSources) { source in
                Button { onOpenSource(source) } label: { BackgroundSourceRow(source: source) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("home-background-source-\(source.id)")
            }
        }
    }

    @ViewBuilder private func backgroundMatches(_ query: String) -> some View {
        let runs = section == .otherSessions
            ? SessionTitleSearch.filter(backgroundSources.flatMap(\.runs).filter(\.background), query: query) { $0.title }
            : []
        if !runs.isEmpty {
            LazyVStack(alignment: .leading, spacing: TronSpacing.md) {
                TronListSectionHeader(title: "Background", count: runs.count)
                    .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
                ForEach(runs, id: \.dashboardID) { session in
                    Button { onOpen(session) } label: {
                        HistoricalSessionRow(session: session, activity: .idle, showsContext: true)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    @ViewBuilder private func archived(_ query: String?) -> some View {
        if section == .otherSessions {
            ArchivedSessionsSection(
                query: query,
                onOpen: onOpen,
                onUnarchive: { unarchiving = SessionArchiveConfirmation(session: $0, archived: false) },
                onDelete: { deleting = $0 }
            )
        }
    }

    @ViewBuilder private func list(_ rows: [Row], dated: Bool = false) -> some View {
        if section == .otherSessions && layout == .byProject {
            OtherSessionsProjectGroups(rows: rows, row: row)
        } else {
            LazyVStack(alignment: .leading, spacing: TronSpacing.md) {
                if dated {
                    let groups = TronDateSections.group(rows, date: { GatewayTimestamp.parse($0.session.updatedAt) },
                                                        title: { TronDateSections.recency($0) })
                    ForEach(groups) { group in
                        TronListSectionHeader(title: group.title, count: group.items.count)
                            .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
                            .padding(.top, group.id == groups.first?.id ? 0 : TronListMetrics.sectionGap - TronSpacing.md)
                        ForEach(group.items, id: \.session.dashboardID, content: row)
                    }
                } else {
                    ForEach(rows, id: \.session.dashboardID, content: row)
                }
            }
        }
    }

    private func row(_ row: Row) -> some View {
        Button {
            onOpen(row.session)
        } label: {
            HistoricalSessionRow(session: row.session, activity: row.activity,
                                 showsContext: !(section == .otherSessions && layout == .byProject))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("home-\(section.rawValue)-sheet-row-\(row.session.dashboardID)")
    }
}

enum HomeSectionTab: String, CaseIterable, Hashable {
    case chats = "Chats", background = "Background"
}

enum OtherSessionsLayout: String {
    case byProject, recent
    static let key = "dashboard.otherSessions.layout.v1"
}

struct OtherSessionsProjectGroups<RowContent: View>: View {
    let rows: [HomeSectionRowsSheet.Row]
    let row: (HomeSectionRowsSheet.Row) -> RowContent
    @Environment(AppModel.self) private var model
    @State private var disclosure = TronDisclosureState()
    @State private var expansion = SessionListSessionExpansion(pageSize: AppLocalBehaviorSettings.shared.dashboardChatsPerProject)
    @State private var projectSettings: ProjectSettingsRoute?

    var body: some View {
        let rowsByID = Dictionary(rows.map { ($0.session.dashboardID, $0) }, uniquingKeysWith: { first, _ in first })
        let groups = SessionListWorkspaceGroup.groups(from: rows.map(\.session)).sorted {
            $0.path.localizedCaseInsensitiveCompare($1.path) == .orderedAscending
        }
        LazyVStack(alignment: .leading, spacing: TronSpacing.md) {
            ForEach(groups) { group in
                let visibleSessions = expansion.visibleSessions(in: group)
                let canShowMore = expansion.canViewMore(groupID: group.id, totalCount: group.sessions.count)
                let canShowLess = expansion.canViewLess(groupID: group.id, totalCount: group.sessions.count)
                let hasExpansionControls = canShowMore || canShowLess
                let disclosureItemCount = visibleSessions.count + (hasExpansionControls ? 1 : 0)
                let rowsAreVisible = disclosure.areRowsVisible(group.id)
                let paginationTransition = expansion.transition(for: group.id)

                header(group, itemCount: disclosureItemCount)
                if disclosure.shouldRenderRows(group.id) {
                    ForEach(Array(visibleSessions.enumerated()), id: \.element.dashboardID) { index, session in
                        let paginationRowIsVisible = expansion.isRowVisible(groupID: group.id, index: index)
                        if let item = rowsByID[session.dashboardID] {
                            row(item)
                                .opacity(paginationRowIsVisible ? 1 : 0)
                                .animation(
                                    paginationRowAnimation(transition: paginationTransition, index: index, isVisible: paginationRowIsVisible),
                                    value: paginationRowIsVisible
                                )
                                .opacity(rowsAreVisible ? 1 : 0)
                                .animation(
                                    SessionDashboardLayout.disclosureRowAnimation(index: index, itemCount: disclosureItemCount, isVisible: rowsAreVisible),
                                    value: rowsAreVisible
                                )
                        }
                    }
                    if hasExpansionControls {
                        SessionListExpansionControls(
                            workspaceName: group.displayName,
                            canShowLess: canShowLess,
                            canShowMore: canShowMore,
                            isEnabled: !expansion.isTransitioning(groupID: group.id),
                            onShowLess: { beginPaginationHide(group) },
                            onShowMore: { beginPaginationReveal(group) }
                        )
                        .opacity(rowsAreVisible ? 1 : 0)
                        .animation(
                            SessionDashboardLayout.disclosureRowAnimation(index: visibleSessions.count, itemCount: disclosureItemCount, isVisible: rowsAreVisible),
                            value: rowsAreVisible
                        )
                    }
                }
            }
        }
        .onChange(of: groups.map { "\($0.id)#\($0.sessions.count)" }, initial: true) {
            expansion.updatePageSize(AppLocalBehaviorSettings.shared.dashboardChatsPerProject)
            expansion.reconcile(groupCounts: Dictionary(groups.map { ($0.id, $0.sessions.count) }, uniquingKeysWith: { first, _ in first }))
            disclosure.reconcile(groupIDs: Set(groups.map(\.id)))
        }
        .tronManagedSheet(item: $projectSettings, identity: { "other-sessions.project-settings.\($0.id)" }) { route in
            ProjectSettingsSheet(route: route)
        }
    }

    private func header(_ group: SessionListWorkspaceGroup, itemCount: Int) -> some View {
        let isExpanded = disclosure.isExpanded(group.id)
        return Button {
            toggle(group.id, itemCount: itemCount)
        } label: {
            HStack(spacing: SessionDashboardLayout.iconTextSpacing) {
                Image(systemName: isExpanded ? "folder.fill" : "folder")
                    .font(TronTypography.sans(size: SessionDashboardLayout.headerIconSize, weight: .semibold))
                    .frame(width: SessionDashboardLayout.iconColumnWidth, height: SessionDashboardLayout.iconColumnWidth)
                    .contentTransition(.symbolEffect(.replace))
                Text(group.name)
                    .font(TronTypography.code(size: TronTypography.sizeBodyLG, weight: .bold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: SessionDashboardLayout.iconTextSpacing)
                if let serverName = group.profileLabel, !serverName.isEmpty {
                    Text(serverName)
                        .font(TronTypography.code(size: TronTypography.sizeBodySM))
                        .foregroundStyle(Color.tronPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                TronDisclosureChevron(isExpanded: isExpanded, size: SessionDashboardLayout.headerChevronSize)
            }
            .foregroundStyle(Color.tronAccent)
            .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
            .padding(.top, SessionDashboardLayout.headerTopPadding)
            .padding(.bottom, SessionDashboardLayout.headerBottomPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .animation(TronDisclosureLayout.expansionAnimation, value: isExpanded)
        }
        .buttonStyle(.plain)
        .contextMenu {
            if !group.path.isEmpty, let profileID = group.profileID ?? model.selectedGatewayProfileID() {
                Button("Project Settings", systemImage: "folder.badge.gearshape") {
                    projectSettings = ProjectSettingsRoute(cwd: group.path, profileID: profileID)
                }
            }
        }
        .accessibilityLabel(group.displayName)
        .accessibilityValue(isExpanded ? "expanded" : "collapsed")
        .accessibilityHint(isExpanded ? "Double tap to hide sessions" : "Double tap to show sessions")
        .accessibilityIdentifier("other-sessions-group-\(group.id)")
    }

    private func toggle(_ groupID: String, itemCount: Int) {
        let transition: TronDisclosureTransition
        switch disclosure.toggleDirection(for: groupID) {
        case .collapse:
            transition = disclosure.beginToggle(groupID)
        case .expand:
            transition = withAnimation(TronDisclosureLayout.expansionAnimation) { disclosure.beginToggle(groupID) }
        }
        Task { @MainActor in
            let delay = transition.direction == .collapse
                ? SessionDashboardLayout.disclosureCollapseDelay(itemCount: itemCount)
                : SessionDashboardLayout.disclosureLayoutDelay
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            if transition.direction == .collapse {
                _ = withAnimation(TronDisclosureLayout.expansionAnimation) { disclosure.complete(transition) }
            } else {
                disclosure.complete(transition)
            }
        }
    }

    private func paginationRowAnimation(transition: SessionListPaginationTransition?, index: Int, isVisible: Bool) -> Animation? {
        guard let transition, index >= transition.stableCount else { return nil }
        return SessionDashboardLayout.disclosureRowAnimation(
            index: index - transition.stableCount, itemCount: transition.affectedCount, isVisible: isVisible
        )
    }

    private func beginPaginationReveal(_ group: SessionListWorkspaceGroup) {
        guard let transition = withAnimation(TronDisclosureLayout.expansionAnimation, {
            expansion.beginRevealMore(groupID: group.id, totalCount: group.sessions.count)
        }) else { return }
        Task { @MainActor in
            try? await Task.sleep(for: SessionDashboardLayout.disclosureLayoutDelay)
            guard !Task.isCancelled, expansion.beginRevealRows(transition) else { return }
            try? await Task.sleep(for: SessionDashboardLayout.disclosureCollapseDelay(itemCount: transition.affectedCount))
            guard !Task.isCancelled else { return }
            expansion.finish(transition)
        }
    }

    private func beginPaginationHide(_ group: SessionListWorkspaceGroup) {
        guard let transition = expansion.beginShowLess(groupID: group.id, totalCount: group.sessions.count) else { return }
        Task { @MainActor in
            try? await Task.sleep(for: SessionDashboardLayout.disclosureCollapseDelay(itemCount: transition.affectedCount))
            guard !Task.isCancelled else { return }
            _ = withAnimation(TronDisclosureLayout.expansionAnimation) { expansion.finish(transition) }
        }
    }
}

enum HomeButtonIndicatorState: Hashable {
    case resting
    case working
    case waitingForUser

    init(status: HomeStatus?) {
        if status?.waitingForUser == true {
            self = .waitingForUser
        } else if status?.phase == .active {
            self = .working
        } else {
            self = .resting
        }
    }

    var accessibilityValue: String {
        switch self {
        case .resting: "Ready"
        case .working: "Working"
        case .waitingForUser: "Waiting for you"
        }
    }
}

struct HomeButtonIndicator: View {
    let state: HomeButtonIndicatorState
    let accent: Color

    var body: some View {
        switch state {
        case .resting:
            Image("TronLogoVector")
                .renderingMode(.template)
                .resizable()
                .scaledToFit()
                .frame(width: 34, height: 34)
                .foregroundStyle(accent)
        case .working:
            ProcessActivityOrb(mode: .solving, size: 30, accent: accent)
        case .waitingForUser:
            Image(systemName: "questionmark.bubble.fill")
                .font(TronTypography.sans(size: 22, weight: .semibold))
                .foregroundStyle(Color.tronAmber)
        }
    }
}
