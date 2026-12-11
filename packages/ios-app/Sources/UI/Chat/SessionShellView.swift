import SwiftUI
import TronMobileCore

enum SessionDashboardPresentationPolicy {
    static let initialLoadingPulseSize: CGFloat = 44

    static func showsInitialLoading(
        sessionCount: Int,
        selectedCatalogIsLoading: Bool,
        selectedConnectionState: GatewayConnectionState,
        serverStates: [DashboardServerConnectionState]
    ) -> Bool {
        guard sessionCount == 0 else { return false }
        let selectedIsConnecting: Bool
        switch selectedConnectionState {
        case .connecting, .reconnecting, .restarting:
            selectedIsConnecting = true
        case .unpaired, .connected, .unauthorized, .offline:
            selectedIsConnecting = false
        }
        let backgroundIsLoading = serverStates.contains {
            $0 == .connecting || $0 == .reconnecting || $0 == .restarting
        }
        return selectedCatalogIsLoading || selectedIsConnecting || backgroundIsLoading
    }
}

enum PushNavigationFailureAdmission {
    static func admits(requestID: Int, pendingRequestID: Int?) -> Bool {
        !Task.isCancelled && pendingRequestID == requestID
    }
}

enum PushNavigationPresentationPolicy {
    static func retainsCurrent(
        presented: AppModel.SessionNavigationRoute?,
        target: AppModel.SessionNavigationRoute
    ) -> Bool {
        presented?.showsConversation(of: target) == true
    }
}

struct SessionShellProfileRouteOwner {
    private var hasObservedProfile = false
    private var profileID: String?

    mutating func reconcile(
        profileID nextProfileID: String?,
        presentedSession: inout AppModel.SessionNavigationRoute?,
        presentationTarget: (String) -> AppModel.SessionPresentationTarget?,
        revoke: (AppModel.SessionPresentationTarget) -> Void
    ) {
        guard hasObservedProfile else {
            hasObservedProfile = true
            profileID = nextProfileID
            return
        }
        guard profileID != nextProfileID else { return }
        profileID = nextProfileID
        if let sessionID = presentedSession?.sessionID,
           let target = presentationTarget(sessionID) {
            revoke(target)
        }
        presentedSession = nil
    }
}

enum DashboardReturnSheet {
    case automations(AutomationSummarySelection?)
    case backgroundSource(BackgroundSource)
    case homeSection(HomeDashboardSections.Section)
    case decisions
    case homeChat(AppModel.SessionNavigationRoute, HomeSheetRoute)
}

struct SessionShellView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.tronPresentationActivityCoordinator) private var presentationActivityCoordinator
    @State private var dashboardHeader = DashboardHeaderState()
    @State private var showNewSession = false
    @State private var showSettings = false
    @State private var showingAutomations = false
    @State private var automationSelection: AutomationSummarySelection?
    @State private var returnPoint: (routeID: String, sheet: DashboardReturnSheet)?
    @State private var restoredHomeSheet: (routeID: String, sheet: HomeSheetRoute)?
    @State private var showingArtifacts = false
    @State private var presentedSession: AppModel.SessionNavigationRoute?
    @State private var sessionToDelete: CatalogSession?
    @State private var archiveConfirmation: SessionArchiveConfirmation?
    @State private var sessionToRename: CatalogSession?
    @State private var renameName = ""
    @State private var appSettings: AppLocalBehaviorSettings
    @State private var navigationOwner = DashboardNavigationOwner()
    @State private var routeReplacementOwner = SessionRouteReplacementOwner()
    @State private var mountedSessionRouteToken: PresentationSurfaceToken?
    @State private var profileRouteOwner = SessionShellProfileRouteOwner()
    private var serverFilter: DashboardServerFilterState { appSettings.dashboardFilter }
    @State private var openingSessionID: String?
    @State private var dashboardPresentation = DashboardPresentationSnapshot()
    @State private var dashboardPresentationIsActive = false
    @State private var dashboardProjectionIsActive = false
    @State private var dashboardReconcileTask: Task<Void, Never>?
    @State private var homeStatusSurfaceToken: PresentationSurfaceToken?
    @State private var mountedHomeChatRouteID: String?
    @State private var homeSectionSheet: HomeDashboardSections.Section?
    @State private var backgroundSource: BackgroundSource?
    @State private var showingDecisions = false
    @State private var openedArtifact: ArtifactEntry?
    private let pins = ArtifactPins.shared
    @State private var showingHomeUsageProviders = false
    @State private var homeRevealStart: Date?

    init() {
        let appSettings = AppLocalBehaviorSettings.shared
        _appSettings = State(initialValue: appSettings)
    }

    var body: some View {
        TronPresentationSurface(
            id: "dashboard", dependencies: [.sessionCatalog],
            onMount: { token in
                homeStatusSurfaceToken = token
                if let presentationActivityCoordinator {
                    model.mountHomeStatus(surfaceToken: token, activityCoordinator: presentationActivityCoordinator)
                }
            },
            onRetire: { token in
                model.unmountHomeStatus(surfaceToken: token)
                if homeStatusSurfaceToken == token { homeStatusSurfaceToken = nil }
            }
        ) {
            TronPresentationActivityReader { activity in
                dashboardSurface(activity: activity)
                    .onChange(of: activity.allowsPresentationPublication) { _, _ in
                        if let homeStatusSurfaceToken {
                            model.homeStatus.presentationActivityChanged(for: homeStatusSurfaceToken)
                        }
                    }
            }
        }
    }

    private func followHomeRoute() {
        guard let route = presentedSession, route.isHome,
              let profileID = model.profiles.selected?.id,
              let status = model.homeStatus.status,
              let next = try? model.followedHomeRoute(from: route, profileID: profileID, status: status) else { return }
        present(next)
    }

    private func dashboardSurface(activity: PresentationSurfaceActivity) -> some View {
        dashboardNavigation
            .onChange(of: model.homeStatus.status) { _, _ in followHomeRoute() }
            .tronManagedSheet(
                isPresented: $showNewSession,
                identity: "dashboard.new-session"
            ) {
                NewSessionSheet { route in
                    present(route)
                }
                    .tronTopBlur(.sheet)
            }
            .automationsSheet(isPresented: $showingAutomations, selection: $automationSelection, identity: "dashboard.automations",
                              onOpenSession: { openAutomationSession(profileID: $0, sessionID: $1, from: .automations(automationSelection)) })
            .tronManagedSheet(isPresented: $showingArtifacts, identity: "dashboard.artifacts") {
                ArtifactsSheet()
            }
            .tronManagedSheet(item: $openedArtifact, identity: { "dashboard.artifact.\($0.id)" }) {
                ArtifactViewer(entry: $0).tronSettingsVisualTheme(accent: .tronAccent)
            }
            .tronManagedSheet(
                isPresented: $showSettings,
                identity: "dashboard.settings"
            ) {
                SettingsView(onImported: { route in
                    showSettings = false
                    present(route)
                })
            }
            .tronManagedSheet(isPresented: $showingDecisions, identity: "dashboard.decisions") {
                DecisionCenterSheet(onOpenSession: { sessionID in
                    guard let profileID = model.profiles.selected?.id else { return }
                    Task { if let route = try? await model.navigationRoute(profileID: profileID, sessionID: sessionID) { present(route, returningTo: .decisions) } }
                }, onDone: { showingDecisions = false })
            }
            .tronManagedSheet(item: $homeSectionSheet, identity: { "dashboard.home-section.\($0.id)" }) { section in
                homeSectionRowsSheet(section)
            }
            .tronManagedSheet(item: $backgroundSource, identity: { "dashboard.background-source.\($0.id)" }) { source in
                BackgroundSourcePage(source: source, onOpenSession: { profileID, sessionID in
                    backgroundSource = nil
                    openAutomationSession(profileID: profileID, sessionID: sessionID, from: .backgroundSource(source))
                }, onDone: { backgroundSource = nil })
            }
            .tronManagedSheet(
                isPresented: $showingHomeUsageProviders,
                identity: "dashboard.home-usage-providers"
            ) {
                HomeUsageProvidersSheet(onDone: { showingHomeUsageProviders = false })
            }
            .tronManagedSheet(
                item: $sessionToDelete,
                identity: { "dashboard.delete.\($0.id)" }
            ) { session in
                TronConfirmationSheet(
                    title: "Delete \(session.title)?",
                    message: "This removes the canonical session from the Mac and cannot be undone.",
                    confirmTitle: "Delete",
                    destructiveGlyph: "trash",
                    icon: "trash",
                    onConfirm: { delete(session) }
                )
            }
            .sessionArchiveConfirmation($archiveConfirmation) { request in
                setArchived(request.session, archived: request.archived)
            }
            .tronTextEntrySheet(
                "Rename Session",
                isPresented: renameConfirmationPresented,
                text: $renameName,
                placeholder: "Session name"
            ) { value in
                guard let session = sessionToRename else { return }
                rename(session, name: value)
            }
            .onChange(of: model.profiles.selected?.id, initial: true) { previousProfileID, profileID in
                if previousProfileID != profileID {
                    routeReplacementOwner.invalidate()
                }
                var route = presentedSession
                profileRouteOwner.reconcile(
                    profileID: profileID,
                    presentedSession: &route,
                    presentationTarget: model.presentationTarget(for:),
                    revoke: model.revokePresentationIntake
                )
                if presentedSession != route {
                    returnPoint = nil
                    navigationOwner.invalidate()
                    routeReplacementOwner.invalidate()
                    presentedSession = route
                }
                if dashboardProjectionIsActive { scheduleDashboardReconciliation() }
            }
            .onChange(of: model.dashboardPresentationRevision, initial: true) { _, _ in
                guard dashboardProjectionIsActive else { return }
                scheduleDashboardReconciliation()
            }
            .onChange(of: model.profileRevision) { _, _ in
                guard dashboardProjectionIsActive else { return }
                scheduleDashboardReconciliation()
            }
            .onChange(of: activity, initial: true) { _, current in
                dashboardPresentationIsActive = current.allowsPresentationPublication
                dashboardProjectionIsActive = current.allowsPresentationPublication
                    || (homeSectionSheet != nil && current.allowsDataPublication)
                if dashboardProjectionIsActive {
                    scheduleDashboardReconciliation()
                } else {
                    dashboardReconcileTask?.cancel()
                    dashboardReconcileTask = nil
                }
            }
            .onDisappear {
                dashboardReconcileTask?.cancel()
                dashboardReconcileTask = nil
            }
            .task(id: activity.allowsPresentationPublication && model.connectionState == .connected ? model.settingsFreshness : nil) {
                guard activity.allowsPresentationPublication, model.connectionState == .connected else { return }
                model.resumeDeferredSessionCatalogRead()
                try? await model.refreshSettingsSnapshot(for: SettingsTarget.global.gatewayTarget)
                await pins.refresh(model)
            }
            .task(id: model.actionablePushNavigationRequest?.id) {
                guard let request = model.actionablePushNavigationRequest else { return }
                await presentPushNavigation(request)
            }
    }

    private var dashboardNavigation: some View {
        NavigationStack {
            sessionDashboardScreen
        }
        .tint(Color.tronAccent)
    }

    private func openAutomationSession(profileID: String, sessionID: String, from sheet: DashboardReturnSheet) {
        guard openingSessionID == nil else { return }
        openingSessionID = "\(profileID):\(sessionID)"
        let navigationIntent = navigationOwner.begin()
        Task { @MainActor in
            defer { openingSessionID = nil }
            do {
                let route = try await model.navigationRoute(profileID: profileID, sessionID: sessionID)
                guard navigationOwner.admit(navigationIntent), model.ownsNavigationRoute(route) else { return }
                showingAutomations = false
                present(route, returningTo: sheet)
            } catch is CancellationError {
                return
            } catch {
                model.presentError(error)
            }
        }
    }

    private var sessionDashboardScreen: some View {
        DashboardChrome(
            header: dashboardHeader,
            onOpenAutomations: { automationSelection = nil; showingAutomations = true },
            onOpenArtifacts: { showingArtifacts = true },
            actions: dashboardMenuActions,
            home: model.homeStatus.isAvailable
                ? DashboardHomeControl(state: HomeButtonIndicatorState(status: model.homeStatus.status), open: openHome)
                : nil
        ) {
            sessionDashboardContent
        }
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .navigationDestination(item: $presentedSession) { route in
            TronPresentationActivityReader { activity in
                ChatView(
                    sessionID: route.sessionID,
                    initialEditorText: route.editorText,
                    initialModel: route.initialModel,
                    initialHistoryEntryID: route.initialHistoryEntryID,
                    isHomeRoute: route.isHome,
                    onForkCreated: { present($0) },
                    onOpenFromHomeSheet: { present($0, returningTo: .homeChat(route, $1)) },
                    initialHomeSheet: restoredHomeSheet?.routeID == route.id ? restoredHomeSheet?.sheet : nil,
                    performanceSignposts: model.performanceSignposts
                )
                .onChange(of: activity.allowsPresentationPublication) { _, _ in
                    guard mountedHomeChatRouteID == route.id,
                          let token = mountedSessionRouteToken else { return }
                    model.homeStatus.presentationActivityChanged(for: token)
                }
            }
            .id(route.id)
            .tronPresentationSurface(
                id: "chat.\(route.id)", dependencies: [.session(route.sessionID)],
                onMount: { token in
                    guard presentedSession?.id == route.id else { return }
                    mountedSessionRouteToken = token
                    guard let profileID = model.profiles.selected?.id,
                          route.isHome || route.id == "\(profileID):\(route.sessionID)",
                          let presentationActivityCoordinator,
                          model.mountHomeStatusForChat(
                              surfaceToken: token,
                              activityCoordinator: presentationActivityCoordinator,
                              route: HomeChatRouteKey.forChat(sessionID: route.sessionID, isHome: route.isHome)
                          ) else { return }
                    mountedHomeChatRouteID = route.id
                },
                onRetire: { token in
                    if mountedSessionRouteToken == token { mountedSessionRouteToken = nil }
                    if mountedHomeChatRouteID == route.id {
                        mountedHomeChatRouteID = nil
                        model.unmountHomeStatus(surfaceToken: token)
                        if let homeStatusSurfaceToken, let presentationActivityCoordinator {
                            model.mountHomeStatus(
                                surfaceToken: homeStatusSurfaceToken,
                                activityCoordinator: presentationActivityCoordinator
                            )
                        }
                    }
                    let returning = returnPoint?.routeID == route.id ? returnPoint?.sheet : nil
                    if returning != nil { returnPoint = nil }
                    if restoredHomeSheet?.routeID == route.id { restoredHomeSheet = nil }
                    if !completeRouteReplacement(afterRetiring: route.id, token: token),
                       presentedSession == nil, let returning {
                        restore(returning)
                    }
                }
            )
        }
    }

    private func present(_ route: AppModel.SessionNavigationRoute, returningTo sheet: DashboardReturnSheet? = nil) {
        guard model.ownsNavigationRoute(route) else { return }
        returnPoint = sheet.map { (route.id, $0) }
        navigationOwner.invalidate()
        let current = presentedSession
        let action = routeReplacementOwner.request(
            current: current,
            currentToken: mountedSessionRouteToken,
            replacement: route
        )
        switch action {
        case .present(let admitted):
            presentedSession = current?.id == admitted.id ? current : admitted
        case .dismissCurrent:
            if let current,
               let target = model.presentationTarget(for: current.sessionID) {
                model.revokePresentationIntake(target)
            }
            var transaction = Transaction(animation: nil)
            transaction.disablesAnimations = true
            withTransaction(transaction) { presentedSession = nil }
        case .waitForRetirement:
            break
        }
    }

    private func restore(_ sheet: DashboardReturnSheet) {
        switch sheet {
        case .automations(let selection):
            automationSelection = selection
            showingAutomations = true
        case .backgroundSource(let source): backgroundSource = source
        case .homeSection(let section): homeSectionSheet = section
        case .decisions: showingDecisions = true
        case .homeChat(let route, let homeSheet):
            guard model.ownsNavigationRoute(route) else { return }
            restoredHomeSheet = (route.id, homeSheet)
            present(route)
        }
    }

    @discardableResult
    private func completeRouteReplacement(
        afterRetiring routeID: String,
        token: PresentationSurfaceToken
    ) -> Bool {
        guard let replacement = routeReplacementOwner.completeRetirement(
            routeID: routeID,
            token: token
        ) else { return false }
        Task { @MainActor in
            await Task.yield()
            guard presentedSession == nil,
                  model.ownsNavigationRoute(replacement) else { return }
            var transaction = Transaction(animation: nil)
            transaction.disablesAnimations = true
            withTransaction(transaction) { presentedSession = replacement }
        }
        return true
    }

    @MainActor
    private func presentPushNavigation(_ request: AppModel.PushNavigationRequest) async {
        navigationOwner.invalidate()
        routeReplacementOwner.invalidate()
        returnPoint = nil
        showNewSession = false
        showSettings = false
        showingAutomations = false
        showingArtifacts = false
        openedArtifact = nil

        do {
            let route = try await model.navigationRoute(for: request.tap)
            try Task.checkCancellation()
            guard model.pushNavigationRequest?.id == request.id,
                  model.ownsNavigationRoute(route) else { return }
            if !PushNavigationPresentationPolicy.retainsCurrent(presented: presentedSession, target: route) {
                present(route)
            }
            model.consumePushNavigation(request.id)
        } catch is CancellationError {
            return
        } catch {
            guard PushNavigationFailureAdmission.admits(
                requestID: request.id,
                pendingRequestID: model.pushNavigationRequest?.id
            ) else { return }
            model.consumePushNavigation(request.id)
            model.presentError(error)
        }
    }

    private var dashboardMenuActions: DashboardMenuActions {
        DashboardMenuActions(
            settings: { showSettings = true },
            creation: [.init(title: "New Session", symbol: "plus", perform: { showNewSession = true })]
        )
    }

    private var renameConfirmationPresented: Binding<Bool> {
        Binding(
            get: { sessionToRename != nil },
            set: { if !$0 { sessionToRename = nil } }
        )
    }

    private func beginRename(_ session: CatalogSession) {
        renameName = session.title
        sessionToRename = session
    }

    private func rename(_ session: CatalogSession, name value: String) {
        let name = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        Task {
            do { try await model.performOnOwningGateway(session) { try await model.renameSession(session.id, name: name) } }
            catch { model.presentError(error) }
            sessionToRename = nil
        }
    }

    private func delete(_ session: CatalogSession) {
        Task {
            do {
                try await model.performOnOwningGateway(session) { try await model.deleteSession(session.id) }
            } catch { model.presentError(error) }
            sessionToDelete = nil
        }
    }

    private func setArchived(_ session: CatalogSession, archived: Bool) {
        Task {
            do { try await model.setSessionArchived(session, archived: archived) }
            catch is CancellationError { return }
            catch { model.presentError(error) }
        }
    }

    private var hasArchived: Bool { (model.archivedSessionCount ?? 0) > 0 }

    private var isSessionDashboardInitiallyLoading: Bool {
        SessionDashboardPresentationPolicy.showsInitialLoading(
            sessionCount: dashboardPresentation.sessions.count,
            selectedCatalogIsLoading: model.sessionCatalogIsLoading,
            selectedConnectionState: model.connectionState,
            serverStates: model.dashboardServerSources.map(\.state)
        )
    }

    private var sessionDashboardContent: some View {
        ZStack {
            if isSessionDashboardInitiallyLoading {
                TronPulseLoadingIndicator(
                    accent: .tronAccent,
                    size: SessionDashboardPresentationPolicy.initialLoadingPulseSize
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Loading sessions")
                .tronDashboardInitialOffset()
                .transition(TronDashboardContentMotion.transition(reduceMotion: reduceMotion))
            } else {
                sessionList
                    .transition(TronDashboardContentMotion.transition(reduceMotion: reduceMotion))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(
            TronDashboardContentMotion.animation(reduceMotion: reduceMotion),
            value: isSessionDashboardInitiallyLoading
        )
    }

    private var sessionList: some View {
        let filtered = filteredSessions
        return List {
            Section {
                HomeUsageSummaryCard(onChooseProviders: { showingHomeUsageProviders = true })
                    .tronDashboardSectionReveal(order: 0, revealStart: homeRevealStart)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(SessionDashboardLayout.rowInsets)
                if model.supportsDecisions {
                    DecisionDashboardRow(page: model.decisionQueue.page, open: { showingDecisions = true })
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(SessionDashboardLayout.rowInsets)
                }
            }
            if let profileID = model.profiles.selected?.id, case let pinned = pins.entries(profileID: profileID), !pinned.isEmpty {
                Section {
                    ForEach(pinned) { pinnedArtifactRow($0, profileID: profileID) }
                } header: {
                    dashboardSectionHeader("Pinned")
                }
            }
            homeSections(filtered)
        }
        .listStyle(.plain)
        .environment(\.defaultMinListRowHeight, 38)
        .contentMargins(.bottom, 92)
        .tronCollectionSurface()
        .tronScrollEdgeChrome()
        .tronDashboardScroll(dashboardHeader, topMargin: 6)
        .animation(
            dashboardPresentationIsActive ? TronDashboardContentMotion.animation(reduceMotion: reduceMotion) : nil,
            value: dashboardPresentation
        )
        .animation(
            dashboardPresentationIsActive ? TronDashboardContentMotion.animation(reduceMotion: reduceMotion) : nil,
            value: filtered.map(\.dashboardID)
        )
        .task { homeRevealStart = Date() }
        .onDisappear { homeRevealStart = nil }
    }

    @ViewBuilder
    private func homeSections(_ filtered: [CatalogSession]) -> some View {
        let sections = HomeDashboardSections(sessions: filtered, hasArchived: hasArchived)
        let order = sections.revealOrder
        if let inProgressOrder = order[.inProgress] {
            Section {
                ForEach(sections.inProgress, id: \.dashboardID) { session in
                    sessionButton(session)
                        .tronDashboardSectionReveal(order: inProgressOrder, revealStart: homeRevealStart)
                }
            } header: {
                dashboardSectionHeader("In Progress")
                    .tronDashboardSectionReveal(order: inProgressOrder, revealStart: homeRevealStart)
            }
        }
        if let completedOrder = order[.completed] {
            cappedHomeSection(.completed,
                              rows: sections.completed, order: completedOrder,
                              hint: "Shows every recently completed Home worker")
        }
        if let otherOrder = order[.otherSessions] {
            cappedHomeSection(.otherSessions,
                              rows: sections.otherSessions, order: otherOrder,
                              viewsAll: hasArchived || !sections.backgroundSources.isEmpty,
                              hint: "Shows every other session, read or unread")
        }
        let recent = sections.recentBackgroundSources()
        if !recent.isEmpty {
            let backgroundOrder = (order.values.max() ?? 0) + 1
            Section {
                ForEach(recent.prefix(HomeDashboardLayout.sectionRowLimit)) { source in
                    Button { backgroundSource = source } label: { BackgroundSourceRow(source: source) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("home-background-source-\(source.id)")
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(SessionDashboardLayout.rowInsets)
                        .tronDashboardSectionReveal(order: backgroundOrder, revealStart: homeRevealStart)
                }
            } header: {
                dashboardSectionHeader("Background", viewAll: TronSectionHeaderAction(
                    title: "View All",
                    accessibilityLabel: "View all background sources",
                    hint: "Shows every source, including idle ones",
                    identifier: "home-background-view-all",
                    action: { homeSectionSheet = .otherSessions }
                ))
                .tronDashboardSectionReveal(order: backgroundOrder, revealStart: homeRevealStart)
            }
        }
    }

    private func cappedHomeSection(
        _ section: HomeDashboardSections.Section,
        rows: [CatalogSession],
        order: Int,
        viewsAll: Bool = false,
        hint: String
    ) -> some View {
        Section {
            ForEach(rows.prefix(HomeDashboardLayout.sectionRowLimit), id: \.dashboardID) { session in
                sessionButton(session)
                    .tronDashboardSectionReveal(order: order, revealStart: homeRevealStart)
            }
        } header: {
            dashboardSectionHeader(section.title, viewAll: viewsAll || rows.count > HomeDashboardLayout.sectionRowLimit ? TronSectionHeaderAction(
                title: "View All",
                accessibilityLabel: "View all sessions in \(section.title)",
                hint: hint,
                identifier: "home-\(section.rawValue)-view-all",
                action: { homeSectionSheet = section }
            ) : nil)
                .tronDashboardSectionReveal(order: order, revealStart: homeRevealStart)
        }
    }

    private func homeSectionRowsSheet(_ section: HomeDashboardSections.Section) -> some View {
        let sections = HomeDashboardSections(sessions: filteredSessions, hasArchived: hasArchived)
        return HomeSectionRowsSheet(
            section: section,
            rows: sections.sheetRows(section).map {
                HomeSectionRowsSheet.Row(session: $0, activity: dashboardPresentation.activity(for: $0))
            },
            backgroundSources: sections.backgroundSources,
            onOpenSource: { source in
                homeSectionSheet = nil
                backgroundSource = source
            },
            onOpen: { session in
                homeSectionSheet = nil
                openSession(session, from: .homeSection(section))
            },
            onUnarchive: { setArchived($0, archived: false) },
            onDelete: { delete($0) },
            onDone: { homeSectionSheet = nil }
        )
        .equatable()
    }

    private func dashboardSectionHeader(_ title: String, viewAll: TronSectionHeaderAction? = nil) -> some View {
        TronSectionHeader(action: viewAll) { Text(title) }
            .foregroundStyle(Color.tronAccent)
            .textCase(nil)
            .padding(.horizontal, SessionDashboardLayout.headerLeadingPadding)
            .padding(.top, SessionDashboardLayout.headerTopPadding)
            .padding(.bottom, SessionDashboardLayout.headerBottomPadding)
            .listRowInsets(SessionDashboardLayout.headerInsets)
    }

    private func openHome() {
        guard openingSessionID == nil,
              let profileID = model.profiles.selected?.id else { return }
        openingSessionID = "home:\(profileID)"
        let navigationIntent = navigationOwner.begin()
        let presentationToken = homeStatusSurfaceToken
        guard let authority = try? model.homeMutations.authority(profileID: profileID) else {
            openingSessionID = nil
            return
        }
        let ownsUnresolvedCommand = model.homeMutations.ownsUnresolvedCommand(profileID: profileID)
        let action = HomeOpenPolicy.action(
            for: model.homeStatus.status,
            hasUnresolvedCommand: ownsUnresolvedCommand
        )
        Task {
            defer { openingSessionID = nil }
            do {
                let status: HomeStatus
                switch action {
                case .open:
                    guard let currentStatus = model.homeStatus.status else { return }
                    status = currentStatus
                case .checkReceipt:
                    try await model.checkHomeControlCompletion(authority: authority)
                    return
                case .designate:
                    status = try await model.designateHomeAndRefreshStatus(authority: authority)
                case .unavailable:
                    return
                }
                let route = try model.navigationRouteForHome(profileID: profileID, status: status)
                guard navigationOwner.admit(navigationIntent),
                      model.profiles.selected?.id == profileID,
                      model.ownsNavigationRoute(route) else { return }
                present(route)
            } catch is CancellationError {
                return
            } catch {
                guard navigationOwner.admit(navigationIntent),
                      model.profiles.selected?.id == profileID,
                      presentationToken != nil,
                      homeStatusSurfaceToken == presentationToken else { return }
                model.presentError(error)
            }
        }
    }

    private func openSession(_ session: CatalogSession, from sheet: DashboardReturnSheet? = nil) {
        guard openingSessionID == nil else { return }
        openingSessionID = session.dashboardID
        let navigationIntent = navigationOwner.begin()
        Task {
            defer { openingSessionID = nil }
            do {
                let route = try await model.navigationRoute(for: session)
                guard navigationOwner.admit(navigationIntent),
                      model.ownsNavigationRoute(route) else { return }
                present(route, returningTo: sheet)
            } catch is CancellationError {
                return
            } catch {
                model.presentError(error)
            }
        }
    }

    private func sessionButton(_ session: CatalogSession) -> some View {
        Button {
            openSession(session)
        } label: {
            HistoricalSessionRow(
                session: session,
                activity: dashboardPresentation.activity(for: session),
                showsContext: true
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("session-row-\(session.dashboardID)")
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(SessionDashboardLayout.rowInsets)
        .transition(.opacity)
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            Button(
                session.isUnread ? "Mark Read" : "Mark Unread",
                systemImage: session.isUnread ? "circle" : "circle.fill"
            ) {
                Task {
                    do { try await model.setSessionUnread(session, unread: !session.isUnread) }
                    catch is CancellationError { return }
                    catch { model.presentError(error) }
                }
            }
            .tint(Color.gray)
            .accessibilityIdentifier("session-attention-action-\(session.dashboardID)")
        }
        .sessionRowTrailingSwipe(
            session: session,
            archiveIsAvailable: model.supportsSessionArchive(profileID: session.gatewayProfileID),
            onArchive: { archiveConfirmation = SessionArchiveConfirmation(session: session, archived: true) },
            onDelete: { sessionToDelete = session },
            onRename: { beginRename(session) }
        )
    }

    private func pinnedArtifactRow(_ entry: ArtifactEntry, profileID: String) -> some View {
        Button { openedArtifact = entry } label: {
            DashboardListRow(title: entry.title, subtitle: nil) {
                Image(systemName: entry.icon)
                    .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                    .foregroundStyle(Color.tronAccent)
            } trailing: {
                Text(TronListTime.short(iso: entry.updatedAt) ?? "")
                    .font(TronTypography.code(size: TronTypography.sizeCaption, weight: .medium).monospacedDigit())
                    .foregroundStyle(Color.tronTextMuted)
                    .lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the artifact. Swipe to unpin it.")
        .accessibilityIdentifier("pinned-artifact-\(entry.name)")
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(SessionDashboardLayout.rowInsets)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Unpin", systemImage: "pin.slash") { pins.toggle(entry, profileID: profileID) }
                .tint(Color.gray)
                .accessibilityIdentifier("pinned-artifact-unpin-\(entry.name)")
        }
    }

    private func scheduleDashboardReconciliation() {
        guard dashboardProjectionIsActive, dashboardReconcileTask == nil else { return }
        dashboardReconcileTask = Task { @MainActor in
            defer { dashboardReconcileTask = nil }
            do { try await DisplayFrameScheduler.displayLink.nextFrame() }
            catch { return }
            guard !Task.isCancelled, dashboardProjectionIsActive else { return }
            reconcileDashboardPresentation()
        }
    }

    private func reconcileDashboardPresentation() {
        let sessions = model.visibleSessions
        let nextPresentation = DashboardPresentationSnapshot(
            sessions: sessions,
            activityByDashboardID: Dictionary(uniqueKeysWithValues: sessions.map { session in
                (session.dashboardID, model.dashboardActivity(for: session))
            })
        )
        let sources = model.dashboardServerSources
        withAnimation(dashboardPresentationIsActive ? TronDashboardContentMotion.animation(reduceMotion: reduceMotion) : nil) {
            dashboardPresentation = nextPresentation
            appSettings.dashboardFilter.reconcile(profileIDs: sources.map(\.profileID))
        }
    }

    private var filteredSessions: [CatalogSession] {
        dashboardPresentation.sessions.filter { session in
            serverFilter.allows(
                session.gatewayProfileID,
                selectedProfileID: model.profiles.selected?.id
            )
        }
    }
}

enum SessionDashboardLayout {
    static let cardCornerRadius: CGFloat = 12
    static let rowContainerHorizontalInset: CGFloat = 16
    static let rowContentHorizontalPadding: CGFloat = 12
    static let iconColumnWidth: CGFloat = 18
    static let iconTextSpacing: CGFloat = 8
    static let headerIconSize: CGFloat = 14
    static let headerChevronSize: CGFloat = 10
    static let headerTopPadding: CGFloat = 10
    static let headerBottomPadding: CGFloat = 3
    static let expansionControlMinimumHeight: CGFloat = 44
    static let expansionControlTitleSize: CGFloat = 13
    static let disclosureRowFadeDuration: TimeInterval = 0.13
    static let disclosureMaximumStaggerDuration: TimeInterval = 0.06
    static let disclosureLayoutDelay: Duration = .milliseconds(180)
    static var headerLeadingPadding: CGFloat {
        rowContainerHorizontalInset + rowContentHorizontalPadding
    }
    static var headerInsets: EdgeInsets {
        EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0)
    }
    static var rowInsets: EdgeInsets {
        EdgeInsets(
            top: 2,
            leading: rowContainerHorizontalInset,
            bottom: 2,
            trailing: rowContainerHorizontalInset
        )
    }

    static var expansionControlLeadingPadding: CGFloat { rowContentHorizontalPadding }
    static var expansionControlTrailingPadding: CGFloat { rowContentHorizontalPadding }

    static func disclosureRowDelay(
        index: Int,
        itemCount: Int,
        isVisible: Bool
    ) -> TimeInterval {
        let boundedCount = max(itemCount, 1)
        let boundedIndex = min(max(index, 0), boundedCount - 1)
        let order = isVisible ? boundedIndex : boundedCount - boundedIndex - 1
        let step = boundedCount > 1
            ? disclosureMaximumStaggerDuration / Double(boundedCount - 1)
            : 0
        return Double(order) * step
    }

    static func disclosureRowAnimation(
        index: Int,
        itemCount: Int,
        isVisible: Bool
    ) -> Animation {
        .easeOut(duration: disclosureRowFadeDuration)
            .delay(disclosureRowDelay(index: index, itemCount: itemCount, isVisible: isVisible))
    }

    static func disclosureCollapseDelay(itemCount: Int) -> Duration {
        let stagger = itemCount > 1 ? disclosureMaximumStaggerDuration : 0
        let milliseconds = Int(((disclosureRowFadeDuration + stagger) * 1_000).rounded(.up))
        return .milliseconds(milliseconds)
    }
}

struct SessionListExpansionControls: View {
    let workspaceName: String
    let canShowLess: Bool
    let canShowMore: Bool
    let isEnabled: Bool
    let onShowLess: () -> Void
    let onShowMore: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 24))
        layout {
            if canShowMore {
                expansionButton(
                    title: "Show more",
                    symbolName: "chevron.down",
                    hint: "Shows 10 more older sessions in \(workspaceName)",
                    action: onShowMore
                )
                .transition(.opacity)
            }

            if canShowLess {
                expansionButton(
                    title: "Show less",
                    symbolName: "chevron.up",
                    hint: "Shows only the latest 10 sessions in \(workspaceName)",
                    action: onShowLess
                )
                .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, SessionDashboardLayout.expansionControlLeadingPadding)
        .padding(.trailing, SessionDashboardLayout.expansionControlTrailingPadding)
        .disabled(!isEnabled)
    }

    private func expansionButton(
        title: String,
        symbolName: String,
        hint: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: SessionDashboardLayout.iconTextSpacing) {
                Text(title)
                    .font(
                        TronTypography.sans(
                            size: SessionDashboardLayout.expansionControlTitleSize,
                            weight: .semibold
                        )
                    )
                Image(systemName: symbolName)
                    .font(TronTypography.sans(size: SessionDashboardLayout.headerChevronSize, weight: .bold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(Color.tronAccent)
            .frame(minHeight: SessionDashboardLayout.expansionControlMinimumHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .accessibilityLabel("\(title) sessions in \(workspaceName)")
        .accessibilityHint(hint)
    }
}

enum DashboardSessionIndicatorState: Hashable {
    case idleRead
    case idleUnread
    case active
    case waitingForUser
    case subagentsWorking
    case resuming
    case interrupted

    init(activity: DashboardSessionActivity, isUnread: Bool) {
        self = switch activity {
        case .idle: isUnread ? .idleUnread : .idleRead
        case .active: .active
        case .waitingForUser: .waitingForUser
        case .subagentsWorking: .subagentsWorking
        case .resuming: .resuming
        case .interrupted: .interrupted
        }
    }
}

@MainActor
enum DashboardSessionIndicatorPresentation {
    static let subagentOrbSize = TronTypography.sizeBody3
}

struct DashboardIndicatorSwap<State: Hashable, Content: View>: View {
    let state: State
    @ViewBuilder let content: (State) -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            content(state)
                .id(state)
                .transition(transition)
        }
        .animation(animation, value: state)
    }

    private var transition: AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(
            insertion: .scale(scale: 0.72).combined(with: .opacity),
            removal: .scale(scale: 1.14).combined(with: .opacity)
        )
    }

    private var animation: Animation {
        reduceMotion
            ? .easeOut(duration: 0.12)
            : .spring(response: 0.3, dampingFraction: 0.8)
    }
}

struct HistoricalSessionRow: View {
    let session: CatalogSession
    let activity: DashboardSessionActivity
    let showsContext: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isVisible = false

    var body: some View {
        let clock = DashboardActivityClock(updatedAt: session.updatedAt, paused: !PresentationClockPolicy.runs(
            surfaceActive: presentationActivity.allowsContinuousAnimation,
            sceneActive: scenePhase == .active,
            viewportVisible: isVisible
        ))
        TimelineView(clock) { timeline in
            row(relativeActivity: clock.label(relativeTo: max(timeline.date, .now)))
        }
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
    }

    private func row(relativeActivity: String) -> some View {
        let trailingStatus = activity == .waitingForUser ? "Waiting for you" : relativeActivity
        return DashboardListRow(
            title: session.title,
            subtitle: showsContext ? projectServerContext : nil
        ) {
            DashboardIndicatorSwap(state: indicatorState) { _ in sessionIndicator }
        } trailing: {
            HStack(spacing: 5) {
                if let origin = session.creationOrigin, !session.background {
                    TronStatusPill(text: "from \(model.backgroundSourceName(profileID: session.gatewayProfileID, automationID: origin.automationId))",
                                   accent: .tronAccent)
                        .fixedSize()
                        .task { model.loadAutomationNames() }
                } else if session.isAutomationCreated {
                    Image(systemName: BackgroundSourcePresentation.icon)
                        .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
                        .foregroundStyle(Color.tronAccent)
                        .accessibilityHidden(true)
                }
                if session.isFork {
                    Image(systemName: "arrow.triangle.branch")
                        .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
                        .foregroundStyle(Color.tronAccent)
                        .accessibilityHidden(true)
                }
                SessionRowRelativeTime(text: trailingStatus, isWaiting: activity == .waitingForUser)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(session.title)\(session.isAutomationCreated ? ", Automation-created session" : "")\(session.isFork ? ", forked session" : ""), \(activity.accessibilityDescription)\(session.isUnread ? ", unread" : ""), \(relativeActivity)")
    }

    private var indicatorState: DashboardSessionIndicatorState {
        DashboardSessionIndicatorState(activity: activity, isUnread: session.isUnread)
    }

    @ViewBuilder
    private var sessionIndicator: some View {
        switch indicatorState {
        case .subagentsWorking:
            ProcessActivityOrb(
                mode: .solving,
                size: DashboardSessionIndicatorPresentation.subagentOrbSize,
                isVisible: isVisible
            )
        case .active, .resuming:
            TronPulseLoadingIndicator(accent: .tronAccent, size: 18)
        case .waitingForUser:
            Image(systemName: "questionmark.bubble.fill")
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAmber)
        case .interrupted:
            Image(systemName: "exclamationmark.circle")
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAmber)
        case .idleUnread:
            Image(systemName: session.isHomeWorker ? "checkmark.circle.fill" : "circle.fill")
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAccent.opacity(0.82))
        case .idleRead:
            Image(systemName: session.isHomeWorker ? "checkmark.circle" : "circle")
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAccent.opacity(0.82))
        }
    }

    private var projectServerContext: String {
        let project = URL(fileURLWithPath: session.cwd).lastPathComponent
        let projectName = project.isEmpty ? session.cwd : project
        let serverName = session.gatewayProfileLabel.flatMap { label in
            label.isEmpty ? nil : label
        } ?? "Unknown server"
        return "\(projectName) · \(serverName)"
    }
}

private extension DashboardSessionActivity {
    var accessibilityDescription: String {
        switch self {
        case .idle: "idle"
        case .active: "active"
        case .waitingForUser: "waiting for you"
        case .subagentsWorking: "subagents working"
        case .resuming: "resuming"
        case .interrupted: "interrupted"
        }
    }
}
