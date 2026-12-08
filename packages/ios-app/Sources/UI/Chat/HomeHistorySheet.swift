import SwiftUI
import TronMobileCore

enum HomeHistoryMode: Identifiable, Hashable {
    case context
    case chapters
    case chapter(HomeChapterSummary)
    case transcript(HomeChapterSummary)
    case message(HomeHistoryEvent, complete: Bool)

    var id: String {
        switch self {
        case .context: "context"
        case .chapters: "chapters"
        case .chapter(let chapter): "chapter-\(chapter.ordinal)"
        case .transcript(let chapter): "transcript-\(chapter.ordinal)"
        case .message(let event, _): "message-\(event.id)"
        }
    }

    var title: String {
        switch self {
        case .context: "History"
        case .chapters: "Chapters"
        case .chapter(let chapter): "Chapter \(chapter.ordinal)"
        case .transcript(let chapter): "Chapter \(chapter.ordinal) transcript"
        case .message: "Message"
        }
    }

    var initialQuery: HomeSheetReadQuery? {
        switch self {
        case .context: .history
        case .chapters: .chapters
        case .chapter(let chapter): .chapterEvents(chapter.ordinal, before: nil)
        case .transcript(let chapter): .chapterTranscript(chapter.ordinal, before: nil)
        case .message(let event, let complete): complete ? nil : .historyRead(event.id)
        }
    }
}

private struct HomeHistoryReadIdentity: PresentationReadIdentity, Hashable {
    let admission: HomeSheetReadIdentity
    let key: String
    func retainsContent(from previous: Self) -> Bool {
        admission.retainsContent(from: previous.admission) && key == previous.key
    }
}

private struct HomeHistoryLoadKey: Hashable { let identity: HomeHistoryReadIdentity?; let active: Bool }

struct HomeHistoryBrowser: View {
    private typealias Store = FeedStore<HomeSheetContent, HomeSheetReadQuery, HomeHistoryReadIdentity>
    var mode = HomeHistoryMode.context
    let profileID: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronSettingsVisualTheme) private var theme
    @PresentationState private var store = Store()
    @PresentationState private var results = Store()
    @PresentationState private var child: HomeHistoryMode?
    @PresentationState private var searching = false
    @PresentationState private var query = ""
    @PresentationState private var submitted = ""
    @PresentationState private var source: HomeHistorySourceKind?
    @PresentationState private var routes = ChatTranscriptSheetRouteOwner()
    @PresentationState private var openings: [String: String] = [:]

    private var accent: Color { theme?.accent ?? .tronPrimary }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var admission: HomeSheetReadIdentity? { model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token) }
    private var identity: HomeHistoryReadIdentity? { admission.map { HomeHistoryReadIdentity(admission: $0, key: mode.id) } }
    private var searchIdentity: HomeHistoryReadIdentity? {
        admission.map { HomeHistoryReadIdentity(admission: $0, key: "search|\(submitted)|\(source?.rawValue ?? "")") }
    }

    private var history: HomeHistory? { if case .history(let history)? = store.pages.first?.page { history } else { nil } }
    private var searchPages: [HomeHistorySearchPage] { results.pages.compactMap { if case .historySearch(let page) = $0.page { page } else { nil } } }
    private var eventPages: [HomeChapterEvents] {
        store.pages.compactMap { if case .chapterEvents(let page) = $0.page { page } else { nil } }.sorted { $0.start < $1.start }
    }
    private var transcriptPages: [HomeChapterTranscript] {
        store.pages.compactMap { if case .chapterTranscript(let page) = $0.page { page } else { nil } }.sorted { $0.start < $1.start }
    }

    private var next: HomeSheetReadQuery? {
        switch mode {
        case .chapter(let chapter): eventPages.first.flatMap { $0.start > 0 ? .chapterEvents(chapter.ordinal, before: $0.start) : nil }
        case .transcript(let chapter): transcriptPages.first.flatMap { $0.start > 0 ? .chapterTranscript(chapter.ordinal, before: $0.start) : nil }
        default: nil
        }
    }
    private var nextMatches: HomeSheetReadQuery? {
        searchPages.last?.nextCursor.map { .historySearch(submitted, source: source, cursor: $0) }
    }

    var body: some View {
        NavigationStack {
            page
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if case .context = mode {
                        ToolbarItem(placement: .topBarLeading) {
                            toolbarButton("book.pages", label: "Chapters", id: "home-history-open-chapters") { child = .chapters }
                        }
                    }
                    if case .chapter(let chapter) = mode, chapter.state == .sealed, chapter.sessionPresent {
                        ToolbarItem(placement: .topBarLeading) {
                            toolbarButton("text.page", label: "Full transcript", id: "home-history-transcript") { child = .transcript(chapter) }
                        }
                    }
                    ToolbarItem(placement: .principal) { TronSheetTitle(title: mode.title, accent: accent) }
                    ToolbarItem(placement: .confirmationAction) {
                        toolbarButton("checkmark", label: "Done", id: "home-history-done-\(mode.id)") { dismiss() }
                    }
                }
        }
        .task(id: HomeHistoryLoadKey(identity: identity, active: active)) {
            guard active, let identity, let initial = mode.initialQuery else { store.suspend(); return }
            guard let request = store.request(for: identity) else { return }
            await load(store, request, identity: identity, initial: initial)
        }
        .onPresentationRetire { store.suspend(); results.suspend() }
        .tronManagedSheet(item: $child, identity: { "home.\(profileID).history.\($0.id)" }) {
            HomeHistoryBrowser(mode: $0, profileID: profileID).tronSettingsVisualTheme(accent: accent)
        }
        .tronTopBlur(.sheet)
        .tint(accent)
    }

    @ViewBuilder private var page: some View {
        if case .context = mode {
            content
                .tronSheetSearch(text: $query, isPresented: $searching, prompt: "Search everything Home can read", scope: $source,
                                 scopes: [TronSheetSearchScope(label: "All", value: nil)] + (history?.search.sources ?? []).map {
                                     TronSheetSearchScope(label: HomeHistoryPresentation.source($0.kind), value: Optional($0.kind))
                                 }, placement: .topBarLeading) {
                    searchList
                }
                .task(id: query) {
                    let next = query.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !next.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
                    if !Task.isCancelled { submitted = next }
                }
                .onChange(of: searching) { _, now in if !now { submitted = ""; query = "" } }
                .task(id: HomeHistoryLoadKey(identity: submitted.isEmpty ? nil : searchIdentity, active: active && searching)) {
                    guard active, searching, !submitted.isEmpty, let identity = searchIdentity else { results.suspend(); return }
                    guard let request = results.request(for: identity) else { return }
                    await load(results, request, identity: identity, initial: .historySearch(submitted, source: source, cursor: nil))
                }
        } else {
            content
        }
    }

    @ViewBuilder private var content: some View {
        if case .message(let event, true) = mode {
            messageContent(event, source: nil)
        } else if let error = store.error, !store.hasPage {
            TronPlaceholderState(title: "History could not be read", detail: error, icon: "exclamationmark.triangle", actionTitle: "Retry") {
                retry(store, initial: mode.initialQuery)
            }
            .tronSheetContentInsets()
        } else if !store.hasPage {
            TronSheetLoadingState(label: "Loading history…", accent: accent)
        } else {
            switch mode {
            case .context: contextList
            case .chapters: chapterList
            case .chapter(let chapter): chapterEvents(chapter)
            case .transcript:
                HomeChapterTranscriptView(pages: transcriptPages, routes: routes, loadEarlier: next == nil ? nil : { loadMore() }, loading: store.loading)
            case .message: citedMessage
            }
        }
    }

    @ViewBuilder private var contextList: some View {
        if let history {
            eventList(history.window.items, identifier: "home-history-list", empty: "Nothing in context yet", complete: true) {
                HomeHistoryBudget(window: history.window, accent: accent)
            }
        }
    }

    private func chapterEvents(_ chapter: HomeChapterSummary) -> some View {
        let total = eventPages.first?.total ?? 0
        return eventList(eventPages.flatMap(\.events), identifier: "home-history-chapter", empty: "This chapter holds no messages", complete: false) {
            TronSettingsCaption(HomeChapterPresentation.dateRange(chapter) + " · " + total.formatted() + " messages")
            if next != nil {
                TronPaginationButton(label: "Earlier messages", loadingLabel: "Loading earlier…", icon: "arrow.up",
                                     isLoading: store.loading, accent: accent, action: loadMore)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private func eventList<Header: View>(_ events: [HomeHistoryEvent], identifier: String, empty: String, complete: Bool,
                                         @ViewBuilder header: () -> Header) -> some View {
        let header = header()
        return HomeHistoryFeed(identifier: identifier) {
            header
            if events.isEmpty { TronPlaceholderState(title: empty, icon: "text.bubble") }
            ForEach(HomeHistoryDaySection.group(events)) { day in
                TronListSectionHeader(title: day.title, count: day.events.count)
                    .padding(.top, TronListMetrics.sectionGap - TronListMetrics.feedGap)
                ForEach(day.events) { event in
                    eventCard(event) { child = .message(event, complete: complete) }
                }
            }
        }
    }

    private func eventCard(_ event: HomeHistoryEvent, source: HomeHistorySourceKind? = nil, absoluteTime: Bool = false,
                           open: @escaping () -> Void) -> some View {
        TronListCard(HomeHistoryRows.content(event, source: source, absoluteTime: absoluteTime),
                     identifier: "home-history-event-\(event.id)", action: open)
    }

    private var chapterList: some View {
        HomeHistoryFeed(identifier: "home-history-chapters") {
            TronSettingsCaption("Newest first. Sealed chapters keep a read-only transcript.")
            ForEach(chapters.reversed()) { chapter in
                TronListCard(HomeChapterPresentation.rowContent(chapter, opening: openings[chapter.sessionId]),
                             identifier: "home-chapter-\(chapter.ordinal)") {
                    child = .chapter(chapter)
                }
                .task(id: chapter.sessionId) { await loadOpening(chapter) }
            }
        }
    }

    private var chapters: [HomeChapterSummary] {
        if case .chapters(let list)? = store.pages.first?.page { list.chapters } else { [] }
    }

    @ViewBuilder private var citedMessage: some View {
        if case .historyContext(let context)? = store.pages.first?.page, let cited = context.events.first(where: { $0.id == context.cited }) {
            messageContent(cited, source: context.source)
        }
    }

    private func messageContent(_ event: HomeHistoryEvent, source: HomeHistorySourceKind?) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                TronFeedCard { TronListRow(HomeHistoryRows.header(event, source: source)) }
                TronMarkdownView(text: event.text, streaming: false)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 4)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("home-history-text-\(event.id)")
            }
            .tronSheetContentInsets(top: 4)
        }
        .tronScrollEdgeChrome()
    }

    private var searchList: some View {
        let page = searchPages.first
        return HomeHistoryFeed(identifier: "home-history-results") {
            if let status = history.flatMap({ HomeHistoryPresentation.status($0.search.status) }) {
                TronSettingsCaption(status)
            }
            if submitted.isEmpty {
                TronSettingsCaption("Searches every message: your chats with Home, task workers, subagents and other chats.")
            } else if let error = results.error, page == nil {
                TronSettingsNotice(message: error) { retry(results, initial: .historySearch(submitted, source: source, cursor: nil)) }
            } else if let page {
                TronSettingsCaption(page.total == 0 ? "No matches" : "\(page.total.formatted())\(page.capped ? "+" : "") matches, best first")
                ForEach(searchPages.flatMap(\.hits), id: \.id) { hit in
                    let event = HomeHistoryEvent(id: hit.id, at: hit.at, actor: hit.actor, kind: hit.kind, text: hit.snippet)
                    eventCard(event, source: hit.source, absoluteTime: true) { child = .message(event, complete: false) }
                }
                if nextMatches != nil {
                    TronPaginationButton(label: "More matches", loadingLabel: "Loading…", icon: "arrow.down",
                                         isLoading: results.loading, accent: accent, action: loadMoreMatches)
                        .frame(maxWidth: .infinity)
                }
            } else {
                TronLoadingState(label: "Searching…").frame(maxWidth: .infinity, minHeight: 60)
            }
        }
    }

    private func toolbarButton(_ symbol: String, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
        }
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func load(_ store: Store, _ request: Store.Request, identity: HomeHistoryReadIdentity, initial: HomeSheetReadQuery) async {
        await store.load(request, identity: identity, isCurrent: { active && (self.identity == identity || self.searchIdentity == identity) }) { cursor in
            try await model.readHomeSheet(cursor ?? initial, identity: identity.admission, isCurrent: { active })
        }
    }

    private func loadOpening(_ chapter: HomeChapterSummary) async {
        guard openings[chapter.sessionId] == nil, active, let admission else { return }
        do {
            let read = try await model.readHomeSheet(.chapterEvents(chapter.ordinal, before: 10), identity: admission, isCurrent: { active })
            guard !Task.isCancelled, case .chapterEvents(let page) = read else { return }
            let first = page.events.first { $0.actor == .you } ?? page.events.first
            openings[chapter.sessionId] = first.map { HomeChapterPresentation.topicPreview($0.text, limit: 240) } ?? ""
        } catch is CancellationError {
        } catch {
            openings[chapter.sessionId] = ""
        }
    }

    private func loadMore() {
        guard active, let identity, store.identity == identity, !store.loading, let next, let initial = mode.initialQuery else { return }
        Task { await load(store, .append(next), identity: identity, initial: initial) }
    }

    private func loadMoreMatches() {
        guard active, let identity = searchIdentity, results.identity == identity, !results.loading, let nextMatches else { return }
        Task { await load(results, .append(nextMatches), identity: identity, initial: .historySearch(submitted, source: source, cursor: nil)) }
    }

    private func retry(_ store: Store, initial: HomeSheetReadQuery?) {
        guard active, !store.loading, let initial, let identity = store === results ? searchIdentity : identity else { return }
        Task { await load(store, store.failed ?? .reset, identity: identity, initial: initial) }
    }
}

private struct HomeHistoryFeed<Content: View>: View {
    let identifier: String
    @ViewBuilder let content: () -> Content
    @Environment(\.tronSheetFitsContent) private var fits

    var body: some View {
        ScrollView {
            TronFeedStack(eager: fits) { content() }
                .tronSheetContentInsets(top: 4)
        }
        .tronScrollEdgeChrome()
        .accessibilityIdentifier(identifier)
    }
}

struct HomeHistoryBudget: View {
    let window: HomeHistoryWindow
    let accent: Color

    var body: some View {
        TronFeedCard {
            VStack(alignment: .leading, spacing: TronListMetrics.lineGap) {
                HStack(alignment: .firstTextBaseline) {
                    Text(HomeHistoryPresentation.tokens(window))
                        .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                        .foregroundStyle(Color.tronTextPrimary)
                    Spacer(minLength: 8)
                    Text(window.turns == 1 ? "1 turn" : "\(window.turns.formatted()) turns")
                        .font(TronTypography.bodySM).foregroundStyle(Color.tronTextMuted).monospacedDigit()
                }
                if let budget = window.budget {
                    ProgressView(value: Double(min(window.tokens, budget)), total: Double(budget)).tint(accent)
                }
                Text("Home reads these word for word on every request. Older history is in Chapters and Search.")
                    .font(TronTypography.settingsRowSubtext).foregroundStyle(Color.tronTextSecondary)
            }
            .padding(.horizontal, TronListMetrics.horizontalPadding)
            .padding(.vertical, TronListMetrics.verticalPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("home-history-window")
    }
}

@MainActor
enum HomeHistoryRows {
    static func tone(_ actor: HomeHistoryActor) -> Color {
        switch actor {
        case .you: .tronPrimary
        case .home: .tronBlue
        case .worker: .tronSteel
        case .subagent: .tronSubagent
        case .agent: .tronIndigo
        case .automation: .tronAutomation
        case .gateway: .tronSlate
        }
    }

    static func content(_ event: HomeHistoryEvent, source: HomeHistorySourceKind?, absoluteTime: Bool) -> TronListRowContent {
        TronListRowContent(title: HomeChapterPresentation.topicPreview(event.text, limit: 240), preview: true,
                           status: role(event), tags: tags(event, source: source), timestamp: time(event, absolute: absoluteTime),
                           accessibilityHint: "Opens the whole message")
    }

    static func header(_ event: HomeHistoryEvent, source: HomeHistorySourceKind?) -> TronListRowContent {
        TronListRowContent(title: time(event, absolute: true) ?? "Undated",
                           status: role(event), tags: tags(event, source: source))
    }

    private static func role(_ event: HomeHistoryEvent) -> TronListStatus {
        TronListStatus(text: HomeHistoryPresentation.actor(event.actor), tone: tone(event.actor))
    }

    private static func tags(_ event: HomeHistoryEvent, source: HomeHistorySourceKind?) -> [TronListTag] {
        [HomeHistoryPresentation.kind(event.kind, actor: event.actor), source.map { "in \(HomeHistoryPresentation.source($0))" }]
            .compactMap { $0 }.map { TronListTag(text: $0) }
    }

    private static func time(_ event: HomeHistoryEvent, absolute: Bool) -> String? {
        guard let at = event.at, let date = GatewayTimestamp.parse(at) else { return nil }
        return absolute ? TronListTime.short(date) : date.formatted(date: .omitted, time: .shortened)
    }
}

struct HomeHistoryDaySection: Identifiable {
    let id: String
    let title: String
    let events: [HomeHistoryEvent]

    static func group(_ events: [HomeHistoryEvent], now: Date = .now) -> [HomeHistoryDaySection] {
        let calendar = Calendar.current
        var keys: [Date?] = []
        var grouped: [[HomeHistoryEvent]] = []
        for event in events {
            let day = event.at.flatMap(GatewayTimestamp.parse).map { calendar.startOfDay(for: $0) }
            if let last = keys.last, last == day { grouped[grouped.count - 1].append(event) }
            else { keys.append(day); grouped.append([event]) }
        }
        return zip(keys, grouped).enumerated().map { index, pair in
            HomeHistoryDaySection(id: "\(index)-\(pair.0?.timeIntervalSince1970 ?? -1)", title: pair.0.map { title($0, now: now) } ?? "Undated", events: pair.1)
        }
    }

    static func title(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "Yesterday" }
        let sameYear = calendar.isDate(date, equalTo: now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.weekday(.abbreviated).month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
    }
}

struct HomeChapterTranscriptView: View {
    let pages: [HomeChapterTranscript]
    let routes: ChatTranscriptSheetRouteOwner
    let loadEarlier: (() -> Void)?
    let loading: Bool

    var body: some View {
        let items = pages.flatMap(\.items)
        let presentation = ChatTranscriptProjectionKernel.readOnlyTranscript(
            items, transcriptStart: pages.first?.start ?? 0, transcriptTotal: pages.last?.total ?? items.count, isActive: false)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: ChatTranscriptLayoutConstants.rowSpacing) {
                TronSettingsCaption("Read-only. A sealed chapter refuses changes.")
                if let loadEarlier {
                    TronPaginationButton(label: "Load earlier messages", loadingLabel: "Loading earlier…", icon: "arrow.up",
                                         isLoading: loading, accent: .tronPrimary, action: loadEarlier)
                        .frame(maxWidth: .infinity)
                }
                ForEach(presentation.timeline.items) { item in
                    ReadOnlySubagentTranscriptRow(item: item, preparedText: .empty, toolPayloads: presentation.toolPayloads)
                        .environment(\.chatTranscriptSheetRoutes, routes)
                        .environment(\.tronSettingsVisualTheme, nil)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .tronScrollEdgeChrome()
        .modifier(ChatTranscriptSheetHost(routes: routes))
        .accessibilityIdentifier("home-chapter-transcript")
    }
}
