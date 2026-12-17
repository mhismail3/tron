import SwiftUI
import TronMobileCore

enum HomeSheetDestination: Identifiable {
    case manage
    case controls
    case history
    case profile
    case profileItem(HomeProfileListItem)
    case tasks
    case taskHistory(String)
    case checkin(HomeTaskHistoryItem)

    var id: String {
        switch self {
        case .manage: "manage"
        case .controls: "controls"
        case .history: "history"
        case .profile: "profile"
        case .profileItem: "profile-item"
        case .tasks: "tasks"
        case .taskHistory: "task-history"
        case .checkin: "checkin"
        }
    }

    var title: String {
        switch self {
        case .manage: "Home"
        case .controls: "Manage Home"
        case .history: "History"
        case .profile, .profileItem: "Profile"
        case .tasks: "Tasks"
        case .taskHistory: "Check-ins"
        case .checkin: "Check-in"
        }
    }

    var initialQuery: HomeSheetReadQuery {
        switch self {
        case .manage, .controls: .manage
        case .history, .checkin: .history
        case .profile, .profileItem: .profile
        case .tasks: .tasks(.home, nil)
        case .taskHistory(let id): .taskHistory(id, cursor: nil)
        }
    }

    var isRoot: Bool {
        if case .manage = self { true } else { false }
    }

    var isManage: Bool {
        switch self { case .manage, .controls: true; default: false }
    }

    var loadsPage: Bool {
        switch self { case .checkin: false; default: true }
    }
}

struct HomeControlAdmission {
    let identity: HomeSheetReadIdentity
    let coordinator: PresentationActivityCoordinator
    let authority: HomeMutationCoordinator.Authority
}

struct HomeSheetRoute: Identifiable {
    let profileID: String
    let sessionID: String
    let destination: HomeSheetDestination
    var id: String { "home.\(profileID).\(destination.id)" }
}

struct HomeSheetRequest: Hashable {
    var id = UUID()
    let query: HomeSheetReadQuery
}

struct HomeSheetTaskID: Hashable {
    let identity: HomeSheetReadIdentity?
    let active: Bool
    let request: HomeSheetRequest
}

struct HomeSheet: View {
    let destination: HomeSheetDestination
    let profileID: String
    var sessionID: String?
    var onOpenSession: ((String) -> Void)?
    var onChanged: (() -> Void)?
    @Environment(AppModel.self) var model
    @Environment(\.dismiss) var dismiss
    @Environment(\.tronPresentationActivityCoordinator) var coordinator
    @Environment(\.tronPresentationSurfaceToken) var token
    @Environment(\.tronPresentationActivity) var activity
    @PresentationState var owner = HomeSheetReadOwner()
    @PresentationState var request: HomeSheetRequest
    @PresentationState var childDestination: HomeSheetDestination?
    @PresentationState var reading: HomeTextReading?
    @Environment(\.tronSettingsVisualTheme) private var visualTheme
    @PresentationState private var returnsFromBrowsing = false
    @PresentationState private var sliderPresentation = ConfigurationSliderPresentation()
    @PresentationState var profileEdit = HomeProfileEditState()
    @PresentationState var profileFilter = HomeProfileFilter()
    @PresentationState var profileSearching = false
    @PresentationState var profileQuery = ""
    @PresentationState var pendingControl: HomeManagePendingControl?
    @PresentationState var controlFailure: String?
    @PresentationState var showsArtifacts = false
    @PresentationState var showsSettings = false
    @PresentationState var showsInstructions = false
    @PresentationState var showsAutomations = false
    @PresentationState var automationSelection: AutomationSummarySelection?
    @PresentationState var showsMacTerminal = false
    #if HOSTED_TEST
    @Environment(\.hostedHomeActionProbe) var hostedActionProbe
    #endif

    init(destination: HomeSheetDestination, profileID: String, sessionID: String? = nil,
         onOpenSession: ((String) -> Void)? = nil, onChanged: (() -> Void)? = nil) {
        self.destination = destination
        self.profileID = profileID
        self.sessionID = sessionID
        self.onOpenSession = onOpenSession
        self.onChanged = onChanged
        _request = PresentationState(wrappedValue: HomeSheetRequest(query: destination.initialQuery))
    }

    var identity: HomeSheetReadIdentity? { model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token) }
    var accent: Color { visualTheme?.accent ?? .tronAccent }
    var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    var body: some View {
        Group {
            if case .tasks = destination {
                TasksSheet(owner: .home, profileID: profileID, onOpenSession: onOpenSession)
            } else if case .taskHistory(let taskID) = destination {
                HomeTaskHistorySheet(taskID: taskID, profileID: profileID)
            } else if case .checkin(let item) = destination {
                HomeTaskCheckinSheet(item: item)
            } else if case .history = destination {
                HomeHistoryBrowser(profileID: profileID)
            } else {
                NavigationStack { sheetContent }
            }
        }
        .tronTopBlur(.sheet)
        .environment(\.tronSettingsVisualTheme, visualTheme ?? TronSettingsVisualTheme(accent: .tronAccent))
        .tint(accent)
        .onPresentationRetire { owner.retire() }
    }

    private var sheetContent: some View {
        Group {
            if let list = profileList {
                profileFeed(list)
                    .tronSheetSearch(text: $profileQuery, isPresented: $profileSearching, prompt: "Search notes and areas",
                                     placement: .topBarLeading, actions: profileFilterMenu(list))
            } else {
                ScrollView {
                    TronSettingsSections(alignment: .leading, spacing: 18) {
                        content
                    }
                    .tronSheetContentInsets()
                }
                .tronScrollEdgeChrome()
            }
        }
        .environment(\.tronSettingsSecondaryTextSizeAdjustment, SessionSummaryTypography.metadataSizeAdjustment)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if case .manage = destination {
                ToolbarItem(placement: .topBarLeading) { MacTerminalToolbarButton(id: "home-mac-terminal") { showsMacTerminal = true } }
            }
            ToolbarItem(placement: .principal) { TronSheetTitle(title: destination.title, accent: accent) }
            ToolbarItem(placement: .confirmationAction) {
                Button {
                    if let editor = sliderPresentation.session {
                        _ = sliderPresentation.beginClosing(editor)
                    } else {
                        dismiss()
                    }
                } label: {
                    Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                }
                .accessibilityLabel("Done")
                .accessibilityIdentifier("home-sheet-done-\(destination.id)")
            }
        }
        .tronConfigurationSliderHost(sliderPresentation)
        .environment(\.configurationSliderSignposts, model.performanceSignposts)
        .task(id: HomeSheetTaskID(identity: identity, active: active, request: request)) {
            guard destination.loadsPage else { return }
            guard active, let identity, let coordinator else { owner.retireLoading(); return }
            let query = request.query
            let requestID = request.id
            if owner.holds(requestID: requestID, identity: identity) {
                if refreshesBehindChildren, !returnsFromBrowsing { } else {
                    returnsFromBrowsing = false
                    return
                }
            }
            await owner.load(requestID: requestID, identity: identity, coordinator: coordinator,
                             isCurrent: { self.identity == identity && self.request.id == requestID }) {
                try await fetch(query: query, identity: identity, requestID: requestID)
            }
        }
        .tronManagedSheet(item: $childDestination, identity: { "home.\(profileID).\($0.id)" }) { child in
            HomeSheet(destination: child, profileID: profileID, sessionID: sessionID, onOpenSession: onOpenSession,
                      onChanged: { returnsFromBrowsing = false; onChanged?() })
                .tronSettingsVisualTheme(accent: accent)
        }
        .tronManagedSheet(item: $reading, identity: { "home.\(profileID).reading.\($0.id)" }) { reading in
            HomeTextReader(reading: reading).tronSettingsVisualTheme(accent: accent)
        }
        .tronManagedSheet(item: $pendingControl, identity: { "home.\(profileID).\($0.id)-confirmation" }) { pending in
            controlConfirmation(pending)
        }
        .homeManageSheets(self, presents: destination.isRoot)
        #if HOSTED_TEST
        .onAppear { if case .controls = destination { hostedActionProbe?.pause = { performControl(.pauseMemory) } } }
        #endif
    }

    @ViewBuilder private var content: some View {
        switch destination {
        case .profileItem(let item): profileItemDetail(loadedProfileItem(item))
        default:
            loadedContent
        }
    }

    private var profileList: HomeProfileList? {
        guard case .profile = destination else { return nil }
        switch owner.state {
        case .loaded(let read, .profile(let list)), .loading(let read, .some(.profile(let list))):
            return read.identity.profileID == profileID && read.identity.surfaceToken == token ? list : nil
        default: return nil
        }
    }

    @ViewBuilder private var loadedContent: some View {
        switch owner.state {
        case .idle, .loading(_, nil):
            if destination.isManage { manageSheet(nil) }
            else { TronSheetLoadingState(label: "Loading Home…", accent: accent) }
        case .failed(_, let error):
            TronPlaceholderState(title: "Home could not be read", detail: error, icon: "exclamationmark.triangle",
                                 actionTitle: "Reload") { reload() }
        case .loaded(let read, let content), .loading(let read, .some(let content)):
            if read.identity.profileID == profileID && read.identity.surfaceToken == token {
                switch content {
                case .manage(let manage): manageSheet(manage)
                case .profile, .tasks, .task, .taskHistory, .permissions, .taskText, .taskSpend, .history, .chapters, .historySearch, .historyContext, .chapterEvents, .chapterTranscript: EmptyView()
                }
            } else if destination.isManage {
                manageSheet(nil)
            } else {
                TronSheetLoadingState(label: "Waiting for Home…", accent: accent)
            }
        }
    }

    private func fetch(query: HomeSheetReadQuery, identity: HomeSheetReadIdentity, requestID: UUID) async throws -> HomeSheetContent {
        try await model.readHomeSheet(query, identity: identity, isCurrent: { self.request.id == requestID && self.active })
    }

    func reload() {
        request = HomeSheetRequest(query: destination.initialQuery)
    }

    func present(_ child: HomeSheetDestination) {
        switch child {
        case .history, .profile, .profileItem: returnsFromBrowsing = true
        default: returnsFromBrowsing = false
        }
        childDestination = child
    }

    private var refreshesBehindChildren: Bool {
        switch destination { case .manage, .controls, .profile: true; default: false }
    }

    func refreshAfterMutation() {
        request = HomeSheetRequest(query: destination.initialQuery)
    }
}

struct HomeTextReading: Identifiable, Hashable {
    let id: String
    let title: String
    let text: String
}

struct HomeTextReader: View {
    let reading: HomeTextReading
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var preparation = ChatDetailDocumentPreparation() // view-local: per-mount Markdown preparation, retired on disappear and prepared again on mount

    var body: some View {
        TronDocumentSheet(title: reading.title) {
            Group {
                if let document = preparation.document, document.source == reading.text {
                    ScrollView {
                        TronMarkdownView(document: document, streaming: false)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .tronSheetEndsWithText()
                            .tronSheetContentInsets()
                            .accessibilityElement(children: .contain)
                            .accessibilityIdentifier("home-reading-text")
                            .onChange(of: preparation.revision, initial: true) { _, _ in preparation.mounted(record: record) }
                    }
                } else {
                    TronSheetLoadingState(label: "Preparing \(reading.title)…")
                }
            }
            .tronScrollEdgeChrome()
        }
        .task(id: PresentationActivityTaskID(source: reading.text, presentationActive: presentationActivity.allowsPresentationPublication)) {
            let activity = presentationActivity
            await preparation.load(source: reading.text, isCurrent: {
                presentationActivity == activity && activity.allowsPresentationPublication
            }, record: record)
        }
        .onDisappear { preparation.retire(record: record) }
    }

    private func record(_ message: String) {
        model.lifecycleRecordDiagnostic(event: "detail.preparation", message: "surface=reading \(message)")
    }
}
