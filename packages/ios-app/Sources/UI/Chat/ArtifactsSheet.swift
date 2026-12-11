import SwiftUI
import TronMobileCore
import WebKit

struct ArtifactEntry: Codable, Equatable, Identifiable {
    let name: String
    let title: String
    let updatedAt: String
    let url: URL
    var day: String?
    var id: String { url.absoluteString }
    var icon: String { day == nil ? "square.grid.2x2" : "doc.text" }
}

struct ArtifactsListing: Decodable {
    let tools: [ArtifactEntry]
    let reports: [ArtifactEntry]
}

@MainActor @Observable final class ArtifactPins {
    static let shared = ArtifactPins(defaults: .standard)
    static let key = "dashboard.artifactPins.v1"

    private struct Pin: Codable, Equatable {
        let profileID: String
        let entry: ArtifactEntry
    }

    @ObservationIgnored private let defaults: UserDefaults
    private var pins: [Pin] {
        didSet { if pins != oldValue, let data = try? JSONEncoder().encode(pins) { defaults.set(data, forKey: Self.key) } }
    }

    init(defaults: UserDefaults) {
        self.defaults = defaults
        pins = defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode([Pin].self, from: $0) } ?? []
    }

    func entries(profileID: String?) -> [ArtifactEntry] { pins.filter { $0.profileID == profileID }.map(\.entry) }

    func contains(_ entry: ArtifactEntry, profileID: String?) -> Bool {
        pins.contains { $0.profileID == profileID && $0.entry.url.path == entry.url.path }
    }

    func toggle(_ entry: ArtifactEntry, profileID: String) {
        if contains(entry, profileID: profileID) {
            pins.removeAll { $0.profileID == profileID && $0.entry.url.path == entry.url.path }
        } else {
            pins.append(Pin(profileID: profileID, entry: entry))
        }
    }

    func reconcile(_ listing: ArtifactsListing, profileID: String) {
        let listed = Dictionary((listing.tools + listing.reports).map { ($0.url.path, $0) }, uniquingKeysWith: { first, _ in first })
        pins = pins.compactMap { pin in
            pin.profileID == profileID ? listed[pin.entry.url.path].map { Pin(profileID: profileID, entry: $0) } : pin
        }
    }

    func refresh(_ model: AppModel) async {
        guard let profileID = model.profiles.selected?.id, !entries(profileID: profileID).isEmpty,
              let listing: ArtifactsListing = try? await model.client.request("artifacts.list", EmptyParams()),
              model.profiles.selected?.id == profileID else { return }
        reconcile(listing, profileID: profileID)
    }
}

@MainActor enum ArtifactsPresentation {
    struct Item: Identifiable {
        enum Kind { case header(String, Int), tool(ArtifactEntry), report(ArtifactEntry) }
        let id: String
        let kind: Kind
        let position: Int
    }

    enum Section: String, CaseIterable { case apps = "Apps", tools = "Tools", reports = "Reports" }

    static func matches(_ title: String, _ query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return needle.isEmpty || title.localizedCaseInsensitiveContains(needle)
    }

    static func items(tools: [ArtifactEntry], reports: [ArtifactEntry], section: Section?, query: String) -> [Item] {
        let tools = section == nil || section == .tools ? tools.filter { matches($0.title, query) } : []
        let reports = section == nil || section == .reports ? reports.filter { matches($0.title, query) } : []
        var items: [Item] = []
        var position = 0
        if !tools.isEmpty {
            items.append(Item(id: "header-tools", kind: .header("Tools", tools.count), position: 1))
            for tool in tools { position += 1; items.append(Item(id: tool.id, kind: .tool(tool), position: position)) }
        }
        var days: [(String, [ArtifactEntry])] = []
        for report in reports {
            let day = report.day ?? ""
            if days.last?.0 == day { days[days.count - 1].1.append(report) } else { days.append((day, [report])) }
        }
        for (day, group) in days {
            items.append(Item(id: "header-day-\(day)", kind: .header(dayTitle(day), group.count), position: position + 1))
            for report in group { position += 1; items.append(Item(id: report.id, kind: .report(report), position: position)) }
        }
        return items
    }

    static func dayTitle(_ day: String) -> String {
        let now = Date.now
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, let date = Calendar.current.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])) else { return day }
        if Calendar.current.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = Calendar.current.date(byAdding: .day, value: -1, to: now), Calendar.current.isDate(date, inSameDayAs: yesterday) { return "Yesterday" }
        let sameYear = Calendar.current.isDate(date, equalTo: now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.weekday(.abbreviated).month(.abbreviated).day()
                                       : .dateTime.weekday(.abbreviated).month(.abbreviated).day().year())
    }

    static func toolRow(_ tool: ArtifactEntry) -> TronListRowContent {
        TronListRowContent(leading: .icon(tool.icon, .tronAccent), title: tool.title,
                           timestamp: TronListTime.short(iso: tool.updatedAt),
                           accessibilityHint: "Opens the tool. Touch and hold to open it in Safari or pin it to the dashboard.")
    }

    static let apps = [App(id: "lip-reading-lab", title: "Lip Reading Lab", subtext: "Silent dictation from the front camera")]

    struct App: Identifiable {
        let id: String
        let title: String
        let subtext: String
    }

    static func appRow(_ app: App) -> TronListRowContent {
        TronListRowContent(leading: .icon("apps.iphone", .tronAccent), title: app.title, subtext: app.subtext,
                           accessibilityHint: "Opens the app on this iPhone.")
    }

    static func reportRow(_ report: ArtifactEntry) -> TronListRowContent {
        let updated = GatewayTimestamp.parse(report.updatedAt)
        let sameDay = updated.map { String(format: "%04d-%02d-%02d", Calendar.current.component(.year, from: $0),
            Calendar.current.component(.month, from: $0), Calendar.current.component(.day, from: $0)) == report.day } ?? false
        return TronListRowContent(leading: .icon(report.icon, .tronAccent), title: report.title,
                           timestamp: sameDay ? updated?.formatted(date: .omitted, time: .shortened) : updated.map { "Updated \(TronListTime.short($0))" },
                           accessibilityHint: "Opens the report. Touch and hold to open it in Safari or pin it to the dashboard.")
    }
}

struct ArtifactsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @PresentationState private var store = FeedStore<ArtifactsListing, Int, ReadIdentity>()
    @PresentationState private var opened: ArtifactEntry?
    @PresentationState private var openedApp = false
    @PresentationState private var section: ArtifactsPresentation.Section?
    @PresentationState private var searching = false
    @PresentationState private var query = ""
    private let pins = ArtifactPins.shared

    private struct ReadIdentity: PresentationReadIdentity, Hashable {
        let knowledge: KnowledgePresentationIdentity
        func retainsContent(from previous: Self) -> Bool { knowledge.profileID == previous.knowledge.profileID }
    }
    private struct LoadKey: Hashable { let identity: ReadIdentity; let active: Bool }

    private var identity: ReadIdentity { ReadIdentity(knowledge: model.knowledgePresentationIdentity) }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    private var listing: ArtifactsListing? { store.pages.first?.page }
    private var items: [ArtifactsPresentation.Item] {
        listing.map { ArtifactsPresentation.items(tools: $0.tools, reports: $0.reports, section: section, query: query) } ?? []
    }
    private var apps: [ArtifactsPresentation.App] {
        section == nil || section == .apps ? ArtifactsPresentation.apps.filter { ArtifactsPresentation.matches($0.title, query) } : []
    }
    private var isEmpty: Bool {
        guard let listing else { return false }
        return listing.tools.isEmpty && listing.reports.isEmpty && store.error == nil && !store.loading
    }
    private var tail: TronFeedTail {
        if let error = store.error, store.hasPage { return .failed(error) }
        return store.loading ? .loading : .idle
    }

    var body: some View {
        NavigationStack {
            Group {
                if isEmpty {
                    TronFeedEmptyState(identifier: "artifacts-viewport") { caption } placeholder: {
                        TronPlaceholderState(title: "No artifacts yet", detail: "Tools and reports Tron makes for you appear here.", icon: "doc.richtext")
                            .accessibilityIdentifier("artifacts-empty")
                    }
                } else if listing != nil {
                    feed.tronSheetSearch(text: $query, isPresented: $searching, prompt: "Search artifacts", placement: .topBarLeading)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                            caption
                            if let error = store.error {
                                TronSettingsNotice(message: "Artifacts could not be loaded. \(error)", retry: retry)
                                    .accessibilityIdentifier("artifacts-error")
                            } else {
                                placeholder
                            }
                        }
                        .tronSheetContentInsets(top: 4)
                    }
                    .tronScrollEdgeChrome()
                    .accessibilityIdentifier("artifacts-viewport")
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if listing != nil, !searching {
                    ToolbarItem(placement: .topBarLeading) {
                        TronFilterMenu(isFiltered: section != nil, identifier: "artifacts-filter", value: section?.rawValue ?? "All artifacts") {
                            TronFilterPicker(title: "Section", selection: $section, options: [("All artifacts", nil)]
                                + ArtifactsPresentation.Section.allCases.map { ($0.rawValue, Optional($0)) })
                        }
                    }
                }
                ToolbarItem(placement: .principal) { TronSheetTitle(title: "Artifacts", accent: .tronAccent) }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: .tronAccent)
                    }.accessibilityLabel("Done")
                }
            }
            .task(id: LoadKey(identity: identity, active: active)) {
                guard active else { store.suspend(); return }
                guard let request = store.request(for: identity) else { return }
                await load(request)
            }
            .onChange(of: active) { _, active in if !active { store.suspend() } }
            .onPresentationRetire { store.suspend() }
            .tronManagedSheet(item: $opened, identity: { "artifacts.open.\($0.id)" }) { ArtifactViewer(entry: $0) }
            .tronManagedSheet(isPresented: $openedApp, identity: "artifacts.app.lip-reading-lab") { NavigationStack { LipLabView() } }
        }
        .tronTopBlur(.sheet)
        .tronSettingsVisualTheme(accent: .tronAccent).tint(.tronAccent)
    }

    private var placeholder: some View {
        TronLoadingPlaceholder(label: "Loading artifacts") {
            VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                TronListSectionHeader(title: "Tools", count: 0)
                ForEach(0..<2, id: \.self) { _ in
                    TronFeedCard { TronListRow(TronListRowContent(leading: .icon("square.grid.2x2", .tronAccent), title: "Artifact title", timestamp: "Today")) }
                }
                TronListSectionHeader(title: "Today", count: 0)
                    .padding(.top, TronListMetrics.sectionGap - TronListMetrics.feedGap)
                TronFeedCard { TronListRow(TronListRowContent(leading: .icon("doc.text", .tronAccent), title: "Report title", timestamp: "Today")) }
            }
        }
        .accessibilityIdentifier("artifacts-placeholder")
    }

    private var feed: some View {
        TronFeed(items: items, identifier: "artifacts-viewport", ordinal: \.position,
                 total: items.filter { if case .header = $0.kind { return false }; return true }.count, tail: tail,
                 loadMore: {}, retry: retry) {
            caption
        } row: { row($0) }
    }

    private var caption: some View {
        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
            TronSettingsCaption("Apps run natively on this iPhone. Tools stay current and are ordered by last update. Reports are one-off pages, newest day first.")
                .containerValue(\.tronSettingsSection, false)
            if !apps.isEmpty {
                TronListSectionHeader(title: "Apps", count: apps.count)
                    .accessibilityIdentifier("artifacts-header-apps")
                ForEach(apps) { app in
                    TronListCard(ArtifactsPresentation.appRow(app), identifier: "artifact-app-\(app.id)", action: { if active { openedApp = true } })
                }
                Color.clear.frame(height: TronListMetrics.sectionGap - 2 * TronListMetrics.feedGap)
            }
            if !isEmpty, items.isEmpty, apps.isEmpty {
                TronPlaceholderState(title: "No matches", detail: "Change the filter or search to show more artifacts.", icon: TronSymbol.filter)
            }
        }
    }

    @ViewBuilder private func row(_ item: ArtifactsPresentation.Item) -> some View {
        switch item.kind {
        case .header(let title, let count):
            TronListSectionHeader(title: title, count: count)
                .padding(.top, item.position > 1 ? TronListMetrics.sectionGap - TronListMetrics.feedGap : 0)
                .accessibilityIdentifier("artifacts-\(item.id)")
        case .tool(let entry): card(entry, ArtifactsPresentation.toolRow(entry))
        case .report(let entry): card(entry, ArtifactsPresentation.reportRow(entry))
        }
    }

    private func card(_ entry: ArtifactEntry, _ content: TronListRowContent) -> some View {
        TronListCard(content, identifier: "artifact-row-\(entry.name)", action: { if active, store.identity == identity { opened = entry } }) {
            Button("Open in Safari", systemImage: "safari") { openURL(entry.url) }
            if let profileID = model.profiles.selected?.id {
                let pinned = pins.contains(entry, profileID: profileID)
                Button(pinned ? "Unpin from Dashboard" : "Pin to Dashboard", systemImage: pinned ? "pin.slash" : "pin") {
                    pins.toggle(entry, profileID: profileID)
                }
            }
        }
    }

    private func load(_ request: FeedStore<ArtifactsListing, Int, ReadIdentity>.Request) async {
        let identity = identity
        let loaded = await store.load(request, identity: identity, isCurrent: { active && self.identity == identity }) { _ in
            try await model.client.request("artifacts.list", EmptyParams())
        }
        if loaded, let listing, let profileID = identity.knowledge.profileID { pins.reconcile(listing, profileID: profileID) }
    }

    private func retry() {
        guard active, !store.loading else { return }
        Task { await load(store.failed ?? .reset) }
    }
}

extension ArtifactEntry {
    func sharedFile() async throws -> URL {
        let (data, response) = try await URLSession.shared.data(from: url)
        if let status = (response as? HTTPURLResponse)?.statusCode, !(200..<300).contains(status) {
            throw URLError(.badServerResponse, userInfo: [NSLocalizedDescriptionKey: "The Mac answered HTTP \(status)."])
        }
        let name = title.components(separatedBy: CharacterSet(charactersIn: "/\\:")).joined(separator: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(path: "\(name.isEmpty || name.hasPrefix(".") ? self.name : name).html")
        try data.write(to: file)
        return file
    }

    static func activityController(sharing file: URL) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        return controller
    }
}

struct ArtifactViewer: View {
    let entry: ArtifactEntry
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    private let pins = ArtifactPins.shared
    @PresentationState private var failure: (title: String, detail: String)?
    @PresentationState private var sharing = false

    var body: some View {
        TronDocumentSheet(title: entry.title, menuActions: actions) {
            if let failure {
                TronPlaceholderState(title: failure.title, detail: failure.detail, icon: "exclamationmark.triangle")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ArtifactWebView(url: entry.url, external: { openURL($0) }) { failure = ("The page could not be opened", $0) }
                    .tronDocumentTopBlurSurface()
            }
        }
    }

    private var actions: [TronDocumentSheetAction] {
        var actions = [
            TronDocumentSheetAction(title: "Open in Safari", systemImage: "safari", action: { openURL(entry.url) }),
            TronDocumentSheetAction(title: "Share", systemImage: "square.and.arrow.up", action: share),
        ]
        if let profileID = model.profiles.selected?.id {
            let pinned = pins.contains(entry, profileID: profileID)
            actions.append(TronDocumentSheetAction(title: pinned ? "Unpin from Dashboard" : "Pin to Dashboard",
                                                   systemImage: pinned ? "pin.slash" : "pin",
                                                   action: { pins.toggle(entry, profileID: profileID) }))
        }
        return actions
    }

    private func share() {
        guard !sharing else { return }
        sharing = true
        Task {
            defer { sharing = false }
            do {
                let file = try await entry.sharedFile()
                let controller = ArtifactEntry.activityController(sharing: file)
                guard var presenter = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first?.rootViewController
                else { controller.completionWithItemsHandler?(nil, false, nil, nil); throw URLError(.cannotOpenFile) }
                while let next = presenter.presentedViewController, !next.isBeingDismissed { presenter = next }
                controller.popoverPresentationController?.sourceView = presenter.view
                presenter.present(controller, animated: true)
            } catch {
                failure = ("The page could not be shared", error.localizedDescription)
            }
        }
    }
}

struct ArtifactWebView: UIViewRepresentable {
    let url: URL
    let external: @MainActor (URL) -> Void
    let failed: @MainActor (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(origin: url, external: external, failed: failed) }

    static func captureDecision(_ type: WKMediaCaptureType) -> WKPermissionDecision {
        type == .microphone ? .prompt : .deny
    }

    func makeUIView(context: Context) -> TronTopBlurWebView {
        let view = TronTopBlurWebView(frame: .zero, configuration: WKWebViewConfiguration())
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.accessibilityIdentifier = "artifact-viewer"
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: TronTopBlurWebView, context: Context) {
        view.reportTopBlur(to: context.environment.tronTopBlurFeed)
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let origin: URL
        let external: @MainActor (URL) -> Void
        let failed: @MainActor (String) -> Void
        private var committed = false
        init(origin: URL, external: @escaping @MainActor (URL) -> Void, failed: @escaping @MainActor (String) -> Void) {
            self.origin = origin; self.external = external; self.failed = failed
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            guard let target = navigationAction.request.url else { return decisionHandler(.cancel) }
            let inside = target.scheme == origin.scheme && target.host == origin.host && target.port == origin.port
            if inside || target.scheme == "about" || navigationAction.targetFrame?.isMainFrame == false { return decisionHandler(.allow) }
            if navigationAction.navigationType == .linkActivated { external(target) }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { committed = true }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
            report(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
            report(error)
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if navigationAction.targetFrame == nil { webView.load(navigationAction.request) }
            return nil
        }

        func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                     type: WKMediaCaptureType, decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) {
            decisionHandler(ArtifactWebView.captureDecision(type))
        }

        private func report(_ error: any Error) {
            guard !committed, (error as NSError).code != NSURLErrorCancelled else { return }
            failed(error.localizedDescription)
        }
    }
}
