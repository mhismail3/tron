import SwiftUI
import TronMobileCore

enum HomeHistoryMode: Identifiable, Hashable {
    case context
    case search(HomeHistorySearch)
    case chapters
    case chapter(HomeChapterSummary)
    case transcript(HomeChapterSummary)
    case message(String)

    var id: String {
        switch self {
        case .context: "context"
        case .search: "search"
        case .chapters: "chapters"
        case .chapter(let chapter): "chapter-\(chapter.ordinal)"
        case .transcript(let chapter): "transcript-\(chapter.ordinal)"
        case .message(let id): "message-\(id)"
        }
    }

    var title: String {
        switch self {
        case .context: "History"
        case .search: "Search"
        case .chapters: "Chapters"
        case .chapter(let chapter): "Chapter \(chapter.ordinal)"
        case .transcript(let chapter): "Chapter \(chapter.ordinal) transcript"
        case .message: "Message"
        }
    }
}

struct HomeHistoryBrowser: View {
    let mode: HomeHistoryMode
    let profileID: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronSettingsVisualTheme) private var theme
    @PresentationState private var store = FeedStore<HomeSheetContent, HomeSheetReadQuery, ReadIdentity>()
    @PresentationState private var child: HomeHistoryMode?
    @PresentationState private var query = HomeHistoryBrowser.previewQuery
    @PresentationState private var submitted = HomeHistoryBrowser.previewQuery
    @PresentationState private var source: HomeHistorySourceKind?
    @PresentationState private var routes = ChatTranscriptSheetRouteOwner()

    private struct ReadIdentity: PresentationReadIdentity, Hashable {
        let admission: HomeSheetReadIdentity
        let key: String
        func retainsContent(from previous: Self) -> Bool {
            admission.retainsContent(from: previous.admission) && key == previous.key
        }
    }

    private var searchKey: String { "\(submitted)|\(source?.rawValue ?? "")" }
    private var identity: ReadIdentity? {
        model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token).map { ReadIdentity(admission: $0, key: searchKey) }
    }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var accent: Color { theme?.accent ?? .tronPrimary }
    private var awaitsQuery: Bool { if case .search = mode { submitted.isEmpty } else { false } }

    private var initialQuery: HomeSheetReadQuery {
        switch mode {
        case .context: .history
        case .search: .historySearch(submitted, source: source, cursor: nil)
        case .chapters: .chapters
        case .chapter(let chapter): .chapterEvents(chapter.ordinal, before: nil)
        case .transcript(let chapter): .chapterTranscript(chapter.ordinal, before: nil)
        case .message(let id): .historyRead(id)
        }
    }

    private var searchPages: [HomeHistorySearchPage] { store.pages.compactMap { if case .historySearch(let page) = $0.page { page } else { nil } } }
    private var eventPages: [HomeChapterEvents] {
        store.pages.compactMap { if case .chapterEvents(let page) = $0.page { page } else { nil } }.sorted { $0.start < $1.start }
    }
    private var transcriptPages: [HomeChapterTranscript] {
        store.pages.compactMap { if case .chapterTranscript(let page) = $0.page { page } else { nil } }.sorted { $0.start < $1.start }
    }

    private var next: HomeSheetReadQuery? {
        switch mode {
        case .search: searchPages.last?.nextCursor.map { .historySearch(submitted, source: source, cursor: $0) }
        case .chapter(let chapter): eventPages.first.flatMap { $0.start > 0 ? .chapterEvents(chapter.ordinal, before: $0.start) : nil }
        case .transcript(let chapter): transcriptPages.first.flatMap { $0.start > 0 ? .chapterTranscript(chapter.ordinal, before: $0.start) : nil }
        default: nil
        }
    }

    private struct LoadKey: Hashable { let identity: ReadIdentity?; let active: Bool }

    var body: some View {
        NavigationStack {
            content
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if case .context = mode, case .history(let history)? = store.pages.first?.page {
                        ToolbarItemGroup(placement: .topBarLeading) {
                            toolbarButton("magnifyingglass", label: "Search history", id: "home-history-open-search") { child = .search(history.search) }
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
                        Button { dismiss() } label: {
                            Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                        }.accessibilityLabel("Done").accessibilityIdentifier("home-history-done-\(mode.id)")
                    }
                }
        }
        .task(id: LoadKey(identity: identity, active: active)) {
            guard active, let identity, !awaitsQuery else { store.suspend(); return }
            guard let request = store.request(for: identity) else { return }
            await load(request, identity: identity)
        }
        .onPresentationRetire { store.suspend() }
        .tronManagedSheet(item: $child, identity: { "home.\(profileID).history.\($0.id)" }) {
            HomeHistoryBrowser(mode: $0, profileID: profileID).tronSettingsVisualTheme(accent: accent)
        }
        .tronTopBlur(.sheet)
        .tint(accent)
    }

    private func toolbarButton(_ symbol: String, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
        }
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    @ViewBuilder private var content: some View {
        if case .search(let index) = mode {
            searchContent(index)
        } else if let error = store.error, !store.hasPage {
            TronPlaceholderState(title: "History could not be read", detail: error, icon: "exclamationmark.triangle", actionTitle: "Retry") { retry() }
                .tronSheetContentInsets()
        } else if !store.hasPage {
            TronSheetLoadingState(label: "Loading history…", accent: accent)
        } else {
            loaded
        }
    }

    @ViewBuilder private var loaded: some View {
        switch mode {
        case .context: contextList
        case .chapters: chaptersContent
        case .chapter(let chapter): chapterEvents(chapter)
        case .transcript: transcriptContent
        case .message: messageView
        case .search: EmptyView()
        }
    }

    @ViewBuilder private var contextList: some View {
        if case .history(let history)? = store.pages.first?.page {
            HomeHistoryEventList(events: history.window.items, identifier: "home-history-list",
                                 empty: "Nothing in context yet", open: openEvent) {
                HomeHistoryBudget(window: history.window, accent: accent)
            }
        }
    }

    @ViewBuilder private var chaptersContent: some View {
        if case .chapters(let list)? = store.pages.first?.page { chapterList(list) }
    }

    private func chapterEvents(_ chapter: HomeChapterSummary) -> some View {
        let events: [HomeHistoryEvent] = eventPages.flatMap { $0.events }
        let total: Int = eventPages.first?.total ?? 0
        let caption = HomeChapterPresentation.dateRange(chapter) + " · " + total.formatted() + " messages"
        let earlier: (() -> Void)? = next == nil ? nil : { loadMore() }
        return HomeHistoryEventList(events: events, identifier: "home-history-chapter", empty: "This chapter holds no messages",
                                    loadEarlier: earlier, loadingEarlier: store.loading, open: openEvent) {
            TronSettingsCaption(caption)
        }
    }

    private var transcriptContent: some View {
        let earlier: (() -> Void)? = next == nil ? nil : { loadMore() }
        return HomeChapterTranscriptView(pages: transcriptPages, routes: routes, loadEarlier: earlier, loading: store.loading)
    }

    @ViewBuilder private var messageView: some View {
        if case .historyContext(let context)? = store.pages.first?.page { messageContent(context) }
    }

    private func openEvent(_ event: HomeHistoryEvent) { child = .message(event.id) }

    private func chapterList(_ list: HomeChapterList) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                TronSettingsCaption("Newest first. Open a chapter for its messages; sealed chapters keep a read-only transcript.")
                ForEach(list.chapters.reversed()) { chapter in
                    TronFeedCard {
                        TronListButton(HomeChapterPresentation.rowContent(chapter, accent: HomeChapterPresentation.accent(chapter.state)),
                                       identifier: "home-chapter-\(chapter.ordinal)") { child = .chapter(chapter) }
                    }
                }
            }
            .tronSheetContentInsets(top: 4)
        }
        .tronScrollEdgeChrome()
    }

    private func messageContent(_ context: HomeHistoryContext) -> some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    TronSettingsCaption("From \(HomeHistoryPresentation.source(context.source)). Neighbouring messages are above and below.")
                    ForEach(context.events) { event in
                        if event.id == context.cited {
                            HomeHistoryEventRow(event: event, expanded: true, open: nil).id(event.id)
                        } else {
                            HomeHistoryEventRow(event: event, open: { child = .message(event.id) }).id(event.id)
                        }
                    }
                }
                .tronSheetContentInsets(top: 4)
            }
            .tronScrollEdgeChrome()
            .onAppear { reader.scrollTo(context.cited, anchor: .center) }
        }
    }

    private func searchContent(_ index: HomeHistorySearch) -> some View {
        let page = searchPages.first
        let hits = searchPages.flatMap(\.hits)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 6) {
                TronSearchBar(text: $query, prompt: "Search everything Home can read", accent: accent, focusOnAppear: submitted.isEmpty)
                    .onSubmit { submitted = query.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .accessibilityIdentifier("home-history-search-field")
                HomeHistorySourceChips(sources: index.sources, page: page, selection: $source)
                if let status = HomeHistoryPresentation.status(index.status) { TronSettingsCaption(status) }
                if submitted.isEmpty {
                    TronSettingsCaption("Searches every message: your chats with Home, task workers, subagents and other chats.")
                } else if let error = store.error, page == nil {
                    TronSettingsNotice(message: error, retry: retry)
                } else if let page {
                    TronSettingsCaption(page.total == 0 ? "No matches" : "\(page.total.formatted())\(page.capped ? "+" : "") matches, best first")
                    ForEach(hits, id: \.id) { hit in
                        HomeHistoryEventRow(event: HomeHistoryEvent(id: hit.id, at: hit.at, actor: hit.actor, kind: hit.kind, text: hit.snippet),
                                            source: hit.source, absoluteTime: true, open: { child = .message(hit.id) })
                    }
                    if next != nil {
                        TronPaginationButton(label: "More matches", loadingLabel: "Loading…", icon: "arrow.down", isLoading: store.loading, accent: accent, action: loadMore)
                            .frame(maxWidth: .infinity)
                    }
                } else {
                    TronLoadingState(label: "Searching…").frame(maxWidth: .infinity, minHeight: 60)
                }
            }
            .tronSheetContentInsets(top: 4)
        }
        .scrollDismissesKeyboard(.interactively)
        .tronScrollEdgeChrome()
    }

    private func load(_ request: FeedStore<HomeSheetContent, HomeSheetReadQuery, ReadIdentity>.Request, identity: ReadIdentity) async {
        let initial = initialQuery
        await store.load(request, identity: identity, isCurrent: { active && self.identity == identity }) { cursor in
            try await model.readHomeSheet(cursor ?? initial, identity: identity.admission, isCurrent: { active && self.identity == identity })
        }
    }

    private func loadMore() {
        guard active, let identity, store.identity == identity, !store.loading, let next else { return }
        Task { await load(.append(next), identity: identity) }
    }

    private func retry() {
        guard active, !store.loading, let identity else { return }
        Task { await load(store.failed ?? .reset, identity: identity) }
    }

    static var previewQuery: String {
        #if HOSTED_TEST
        HostedLaunch.arguments.contains("-history-search-preview") ? "gate" : ""
        #else
        ""
        #endif
    }
}

struct HomeHistoryBudget: View {
    let window: HomeHistoryWindow
    let accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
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
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface(accent: accent, cornerRadius: 14, tintOpacity: 0.10)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("home-history-window")
    }
}

@MainActor
enum HomeHistoryActorStyle {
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

    static func icon(_ actor: HomeHistoryActor) -> String {
        switch actor {
        case .you: "person.fill"
        case .home: "house.fill"
        case .worker: "checklist"
        case .subagent: "person.2.fill"
        case .agent: "bubble.left.fill"
        case .automation: "clock.arrow.2.circlepath"
        case .gateway: "server.rack"
        }
    }

    static func tint(_ actor: HomeHistoryActor) -> Double {
        switch variant {
        case 2: 0.24
        case 3: actor == .you ? 0.28 : 0.05
        default: 0.12
        }
    }

    static var variant: Int {
        #if HOSTED_TEST
        HostedLaunch.arguments.compactMap { $0.hasPrefix("-history-tint-") ? Int($0.dropFirst(14)) : nil }.first ?? 1
        #else
        1
        #endif
    }
}

struct HomeHistoryEventRow: View {
    let event: HomeHistoryEvent
    var source: HomeHistorySourceKind? = nil
    var absoluteTime = false
    var expanded = false
    let open: (() -> Void)?

    private var tone: Color { HomeHistoryActorStyle.tone(event.actor) }
    private var actor: String { HomeHistoryPresentation.actor(event.actor) }
    private var kind: String? { HomeHistoryPresentation.kind(event.kind, actor: event.actor) }
    private var time: String? {
        guard let at = event.at, let date = GatewayTimestamp.parse(at) else { return nil }
        return absoluteTime ? TronListTime.short(date) : date.formatted(date: .omitted, time: .shortened)
    }

    var body: some View {
        Button { open?() } label: { face }
            .buttonStyle(.plain)
            .disabled(open == nil)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([actor, kind, source.map(HomeHistoryPresentation.source), time].compactMap { $0 }.joined(separator: ", "))
            .accessibilityValue(HomeChapterPresentation.topicPreview(event.text, limit: 200))
            .accessibilityAddTraits(open == nil ? [] : .isButton)
            .accessibilityAction { open?() }
            .accessibilityIdentifier("home-history-event-\(event.id)")
    }

    private var face: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: HomeHistoryActorStyle.icon(event.actor))
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(tone)
                .frame(width: 20, height: 18)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .center, spacing: 6) {
                    Text(actor)
                        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                        .foregroundStyle(tone)
                        .lineLimit(1)
                    if let kind { TronListTagPill(tag: TronListTag(text: kind)) }
                    if let source { TronListTagPill(tag: TronListTag(text: HomeHistoryPresentation.source(source))) }
                    Spacer(minLength: 4)
                    if let time {
                        Text(time).font(TronTypography.bodySM).foregroundStyle(Color.tronTextMuted).monospacedDigit().lineLimit(1).fixedSize()
                    }
                }
                if expanded {
                    TronMarkdownView(text: event.text, streaming: false)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("home-reading-text")
                } else {
                    Text(HomeChapterPresentation.topicPreview(event.text, limit: 200))
                        .font(TronTypography.sans(size: TronTypography.sizeBody))
                        .foregroundStyle(Color.tronTextPrimary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface(accent: tone, cornerRadius: 14, tintOpacity: HomeHistoryActorStyle.tint(event.actor), respectsSettingsTheme: false)
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

struct HomeHistoryDaySection: Identifiable {
    let id: String
    let title: String
    let events: [HomeHistoryEvent]

    static func group(_ events: [HomeHistoryEvent], now: Date = .now) -> [HomeHistoryDaySection] {
        var days: [HomeHistoryDaySection] = []
        for event in events {
            let date = event.at.flatMap(GatewayTimestamp.parse)
            let key = date.map { $0.formatted(.iso8601.year().month().day()) } ?? "undated"
            if days.last?.id == key {
                days[days.count - 1] = HomeHistoryDaySection(id: key, title: days[days.count - 1].title, events: days[days.count - 1].events + [event])
            } else {
                days.append(HomeHistoryDaySection(id: key, title: date.map { title($0, now: now) } ?? "Undated", events: [event]))
            }
        }
        return days
    }

    static func title(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "Yesterday" }
        let sameYear = calendar.isDate(date, equalTo: now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.weekday(.abbreviated).month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
    }
}

struct HomeHistoryEventList<Header: View>: View {
    let events: [HomeHistoryEvent]
    let identifier: String
    let empty: String
    var loadEarlier: (() -> Void)? = nil
    var loadingEarlier = false
    let open: (HomeHistoryEvent) -> Void
    @ViewBuilder let header: () -> Header
    @Environment(\.tronSettingsVisualTheme) private var theme

    var body: some View {
        let days = HomeHistoryDaySection.group(events)
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6, pinnedViews: [.sectionHeaders]) {
                    header()
                    if let loadEarlier {
                        TronPaginationButton(label: "Earlier messages", loadingLabel: "Loading earlier…", icon: "arrow.up",
                                             isLoading: loadingEarlier, accent: theme?.accent ?? .tronPrimary, action: loadEarlier)
                            .frame(maxWidth: .infinity)
                    }
                    if events.isEmpty {
                        TronPlaceholderState(title: empty, icon: "text.bubble")
                    }
                    ForEach(days) { day in
                        Section {
                            ForEach(day.events) { event in
                                HomeHistoryEventRow(event: event, open: { open(event) }).id(event.id)
                            }
                        } header: {
                            HomeHistoryDayHeader(title: day.title, count: day.events.count)
                        }
                    }
                }
                .tronSheetContentInsets(top: 4)
                .padding(.trailing, scrubs ? 14 : 0)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .tronScrollEdgeChrome()
            .overlay(alignment: .trailing) {
                if scrubs {
                    HomeHistoryScrubber(events: events) { reader.scrollTo($0, anchor: .center) }
                }
            }
            .accessibilityIdentifier(identifier)
        }
    }

    private var scrubs: Bool { events.count > 40 }
}

struct HomeHistoryDayHeader: View {
    let title: String
    let count: Int

    var body: some View {
        HStack(spacing: 6) {
            Text(title).font(TronTypography.sheetSectionHeader).foregroundStyle(Color.tronTextPrimary)
            Text(count.formatted()).font(TronTypography.bodySM).foregroundStyle(Color.tronTextMuted).monospacedDigit()
        }
        .padding(.horizontal, 10).padding(.vertical, 4)
        .glassEffect(.regular, in: Capsule())
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

struct HomeHistoryScrubber: View {
    let events: [HomeHistoryEvent]
    let jump: (String) -> Void
    @State private var fraction: Double? = HomeHistoryScrubber.preview
    @State private var day: String?

    var body: some View {
        GeometryReader { proxy in
            let height = max(proxy.size.height, 1)
            ZStack(alignment: .topTrailing) {
                Capsule().fill(Color.tronTextPrimary.opacity(fraction == nil ? 0.14 : 0.28))
                    .frame(width: 4).frame(maxHeight: .infinity).padding(.trailing, 6)
                if let fraction, let event = event(at: fraction) {
                    HStack(spacing: 8) {
                        Text(label(event))
                            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                            .foregroundStyle(Color.tronTextPrimary).monospacedDigit()
                            .padding(.horizontal, 12).padding(.vertical, 7)
                            .glassEffect(.regular, in: Capsule())
                            .fixedSize()
                        Circle().fill(Color.tronTextPrimary.opacity(0.85)).frame(width: 12, height: 12).padding(.trailing, 2)
                    }
                    .offset(y: fraction * height - 16)
                }
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                let next = min(max(value.location.y / height, 0), 1)
                fraction = next
                guard let event = event(at: next) else { return }
                jump(event.id)
                let key = event.at.map { String($0.prefix(10)) }
                if key != day { day = key; TronHaptics.shared.play(.selectionChanged) }
            }.onEnded { _ in fraction = nil; day = nil })
        }
        .frame(width: fraction == nil ? 22 : 240)
        .padding(.vertical, 56)
        .accessibilityHidden(true)
        .background { Color.clear.accessibilityElement().accessibilityIdentifier("home-history-scrubber") }
    }

    private func event(at fraction: Double) -> HomeHistoryEvent? {
        guard !events.isEmpty else { return nil }
        return events[min(events.count - 1, Int(fraction * Double(events.count - 1)))]
    }

    private func label(_ event: HomeHistoryEvent) -> String {
        guard let date = event.at.flatMap(GatewayTimestamp.parse) else { return "Undated" }
        return "\(HomeHistoryDaySection.title(date)) · \(date.formatted(date: .omitted, time: .shortened))"
    }

    static var preview: Double? {
        #if HOSTED_TEST
        HostedLaunch.arguments.contains("-history-scrub-preview") ? 0.38 : nil
        #else
        nil
        #endif
    }
}

struct HomeHistorySourceChips: View {
    let sources: [HomeHistorySource]
    let page: HomeHistorySearchPage?
    @Binding var selection: HomeHistorySourceKind?
    @Environment(\.tronSettingsVisualTheme) private var theme

    var body: some View {
        let accent = theme?.accent ?? .tronPrimary
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                chip("All", count: page.map(\.total) ?? sources.reduce(0) { $0 + $1.messages }, selected: selection == nil, accent: accent) { selection = nil }
                ForEach(sources) { source in
                    let count = page.map { page in page.bySource.first { $0.kind == source.kind }?.count ?? 0 } ?? source.messages
                    chip(HomeHistoryPresentation.source(source.kind), count: count, selected: selection == source.kind, accent: accent) {
                        selection = selection == source.kind ? nil : source.kind
                    }
                }
            }
            .padding(.vertical, 2)
        }
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("home-history-source-chips")
    }

    private func chip(_ title: String, count: Int, selected: Bool, accent: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title).font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                Text(count.formatted(.number.notation(.compactName))).font(TronTypography.bodySM).monospacedDigit().opacity(0.75)
            }
            .foregroundStyle(selected ? accent : Color.tronTextSecondary)
            .padding(.horizontal, 12).frame(minHeight: 32)
            .glassEffect(.regular.tint(accent.opacity(selected ? 0.22 : 0.0)).interactive(), in: Capsule())
        }
        .buttonStyle(.plain)
        .frame(minHeight: 44)
        .accessibilityLabel("\(title), \(count.formatted())")
        .accessibilityAddTraits(selected ? .isSelected : [])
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
