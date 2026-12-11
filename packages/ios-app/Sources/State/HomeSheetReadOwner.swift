import Foundation
import Observation
import TronMobileCore

func isHomeDigest(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

extension HomeChapterSummary: Identifiable {
    package var id: Int { ordinal }
    var valid: Bool {
        !sessionId.isEmpty && sessionId.utf8.count <= 512 && ordinal > 0
            && [createdAt, sealedAt ?? ""].allSatisfy { $0.utf8.count <= 64 }
            && (bytes ?? 0) >= 0 && (entries ?? 0) >= 0
            && (contents.map(\.valid) ?? true)
    }
}

extension HomeChapterContents {
    var valid: Bool {
        [userMessages, homeReplies, tasksDelegated].allSatisfy { $0 >= 0 }
    }
}

extension HomeChapterList {
    static func validated(_ value: JSONValue) throws -> Self {
        let list = try value.decodeWire(Self.decode)
        guard !list.homeId.isEmpty, list.homeId.utf8.count <= 200, list.generation >= 0,
              list.limits.softBytes > 0, list.limits.softEntries > 0,
              list.limits.hardBytes >= list.limits.softBytes, list.limits.hardEntries >= list.limits.softEntries,
              !list.chapters.isEmpty, list.chapters.count <= 100_000,
              list.chapters.allSatisfy(\.valid),
              zip(list.chapters, list.chapters.dropFirst()).allSatisfy({ $0.ordinal < $1.ordinal }) else {
            throw invalidHomeRead()
        }
        return list
    }
}

extension HomeHistoryEvent: Identifiable {
    var valid: Bool { !id.isEmpty && id.utf8.count <= 200 && (at?.utf8.count ?? 0) <= 64 }
}

extension HomeHistory {
    static func validated(_ value: JSONValue) throws -> Self {
        let history = try value.decodeWire(Self.decode)
        let window = history.window
        guard (window.budget ?? 1) > 0, window.tokens >= 0, window.turns >= 0, window.turns <= window.items.count, window.items.count <= 10_000,
              window.items.allSatisfy(\.valid),
              history.search.sources.count <= 4, Set(history.search.sources.map(\.kind)).count == history.search.sources.count,
              history.search.sources.allSatisfy({ $0.sessions >= 0 && $0.messages >= 0 }) else { throw invalidHomeRead() }
        return history
    }
}

extension HomeHistorySearchPage {
    static func validated(_ value: JSONValue) throws -> Self {
        let page = try value.decodeWire(Self.decode)
        guard page.total >= 0, page.hits.count <= 100, page.bySource.count <= 4, page.bySource.allSatisfy({ $0.count >= 0 }),
              page.hits.allSatisfy({ !$0.id.isEmpty && $0.id.utf8.count <= 200 }),
              Set(page.hits.map(\.id)).count == page.hits.count else { throw invalidHomeRead() }
        return page
    }
}

extension HomeHistoryContext {
    static func validated(_ value: JSONValue) throws -> Self {
        let context = try value.decodeWire(Self.decode)
        guard context.events.count <= 21, context.events.allSatisfy(\.valid),
              context.events.contains(where: { $0.id == context.cited }) else { throw invalidHomeRead() }
        return context
    }
}

extension HomeChapterEvents {
    static func validated(_ value: JSONValue) throws -> Self {
        let page = try value.decodeWire(Self.decode)
        guard page.ordinal > 0, page.start >= 0, page.start + page.events.count <= page.total, page.events.count <= 500,
              page.events.allSatisfy(\.valid) else { throw invalidHomeRead() }
        return page
    }
}

extension HomeChapterTranscript {
    static func validated(_ value: JSONValue) throws -> Self {
        let page = try value.decodeWire(Self.decode)
        guard page.start >= 0, page.end >= page.start, page.total >= page.end, page.end - page.start == page.items.count,
              SessionSnapshotTranscriptAdmissionPolicy.admitsPage(page.items) else { throw invalidHomeRead() }
        return page
    }
}

extension HomeHistorySource: Identifiable {
    package var id: String { kind.rawValue }
}

enum HomeHistoryPresentation {
    static func searchable(_ history: HomeHistory) -> Int { history.search.sources.reduce(0) { $0 + $1.messages } }

    static func row(_ history: HomeHistory) -> String {
        let turns = history.window.turns == 1 ? "1 turn" : "\(history.window.turns.formatted()) turns"
        return "\(turns) · \(searchable(history).formatted(.number.notation(.compactName))) messages"
    }

    static func tokens(_ window: HomeHistoryWindow) -> String {
        window.budget.map { "\(window.tokens.formatted()) of \($0.formatted()) tokens" } ?? "\(window.tokens.formatted()) tokens"
    }

    static func source(_ kind: HomeHistorySourceKind) -> String {
        switch kind {
        case .home: "Home"
        case .worker: "Workers"
        case .subagent: "Subagents"
        case .chat: "Chats"
        }
    }

    static func actor(_ actor: HomeHistoryActor) -> String {
        switch actor {
        case .you: "You"
        case .home: "Home"
        case .worker: "Worker"
        case .subagent: "Subagent"
        case .agent: "Agent"
        case .automation: "Automation"
        case .gateway: "Gateway"
        }
    }

    static func kind(_ kind: HomeHistoryEventKind?, actor: HomeHistoryActor) -> String? {
        switch kind {
        case nil, .message?: nil
        case .brief?: "Brief"
        case .checkin?: "Check-in"
        case .taskResult?: "Task result"
        case .trigger?: "Trigger"
        case .steer?: "Steer"
        case .reminder?: "Reminder"
        case .settings?: "Settings"
        case .subagentNotice?: actor == .subagent ? nil : "Subagent"
        case .automationRun?: actor == .automation ? nil : "Automation"
        case .pending?: "Pending"
        case .decision?: "Decision"
        }
    }

    static func status(_ status: HomeHistorySearchStatus) -> String? {
        switch status {
        case .ready: nil
        case .building: "The index is still building; recent messages may be missing."
        case .unavailable: "Search is unavailable on this Mac."
        }
    }
}

extension HomeContextProjection {
    var breakdown: HomeContextBreakdown? {
        guard case .availableTrue(_, _, _, _, _, _, let breakdown, _, _) = self else { return nil }
        return breakdown
    }

    static func statesOpen(_ activation: JSONValue?) -> Bool {
        guard let object = activation?.objectValue, object["available"] == .bool(true) else { return true }
        return object["activationOpen"]?.boolValue != nil
    }

    static func validated(_ value: JSONValue) throws -> Self {
        let context = try value.decodeWire(Self.decode)
        guard statesOpen(value) else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Available activation must state whether it is open"))
        }
        if let breakdown = context.breakdown {
            guard breakdown.sections.count <= 6, breakdown.effectiveTokens >= 0, breakdown.contextWindow > 0,
                  breakdown.sections.allSatisfy({ $0.tokens >= 0 && ($0.count ?? 0) >= 0 }),
                  Set(breakdown.sections.map(\.id)).count == breakdown.sections.count else { throw invalidHomeRead() }
        }
        return context
    }
}

struct HomeManageDTO: Equatable, Sendable {
    let status: HomeStatus
    let context: HomeContextProjection
    let history: HomeHistory
    let tasks: HomeTaskPage?
    var profile: HomeProfileList? = nil
}

struct HomeProfileChange: Encodable, Equatable, Sendable {
    enum Action: String, Encodable, Sendable { case confirm, refine, supersede, retire }
    let action: Action
    let id: String
    let expectedRevision: String
    var text: String? = nil
    var kind: String? = nil
    var reason: String? = nil
}

struct HomeProfileChangeResultDTO: Decodable, Sendable {
    struct Change: Decodable, Sendable { let changeId: String }
    let changes: [Change]
}

extension HomeProfileListItem: Identifiable {
    var valid: Bool {
        !id.isEmpty && id.utf8.count <= 200 && !revisionId.isEmpty && revisionId.utf8.count <= 200
            && !path.isEmpty && path.utf8.count <= 131 && text.utf16.count <= 4096 && [createdAt, updatedAt].allSatisfy { $0.utf8.count <= 64 }
    }
}

extension HomeProfileList {
    var active: [HomeProfileListItem] { items.filter { $0.status == .active } }

    static func validated(_ value: JSONValue) throws -> Self {
        let list = try value.decodeWire(Self.decode)
        guard list.unclassified >= 0, list.items.count <= 10_000, list.items.allSatisfy(\.valid),
              Set(list.items.map(\.id)).count == list.items.count else { throw invalidHomeRead() }
        return list
    }
}

enum HomeChapterPresentation {
    static func topicPreview(_ topic: String, limit: Int = 140) -> String {
        let line = topic.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: #"^(?:[-*+]|\d+[.)]|#{1,6})\s+"#, with: "", options: .regularExpression) }
            .filter { !$0.isEmpty }.joined(separator: " ")
        let plain = MarkdownPresentation.Inline(source: line).attributedString.map { String($0.characters) } ?? line
        guard plain.count > limit else { return plain }
        let prefix = String(plain.prefix(limit))
        let cut = prefix.lastIndex(of: " ").map { String(prefix[..<$0]) } ?? prefix
        return cut.trimmingCharacters(in: .punctuationCharacters.union(.whitespaces)) + "…"
    }

    static func stateLabel(_ state: HomeChapterSummaryState) -> String {
        switch state {
        case .active: "Active"
        case .sealed: "Sealed"
        case .reserved: "Reserved"
        case .materializing: "Materializing"
        }
    }

    static func dateRange(_ chapter: HomeChapterSummary) -> String {
        guard let start = GatewayTimestamp.parse(chapter.createdAt) else { return "Dates unavailable" }
        let style = Date.FormatStyle.dateTime.day().month(.abbreviated).year()
        guard let sealed = chapter.sealedAt else { return "Since \(start.formatted(style))" }
        guard let end = GatewayTimestamp.parse(sealed) else { return "Dates unavailable" }
        let from = start.formatted(style)
        let to = end.formatted(style)
        return from == to ? from : "\(from) – \(to)"
    }
}

private func invalidHomeRead() -> GatewayFailure {
    GatewayFailure(code: "invalid_response", message: "Home returned an invalid bounded page. Reload from the first page.", retryable: false, details: nil)
}

struct HomeSheetReadIdentity: Hashable {
    let profileID: String
    let connectionID: Int
    let lifecycleGeneration: Int
    let surfaceToken: PresentationSurfaceToken
}

enum HomeSheetReadQuery: Hashable, Sendable {
    case manage
    case tasks(TaskOwner, String?, filter: HomeTaskFilter = .all), task(TaskOwner, String), permissions
    case taskText(TaskOwner, String, TaskTextKind, offset: Int), taskSpend(TaskOwner)
    case taskHistory(String, cursor: String?)
    case history
    case chapters
    case historySearch(String, source: HomeHistorySourceKind?, cursor: String?)
    case historyRead(String)
    case chapterEvents(Int, before: Int?)
    case chapterTranscript(Int, before: Int?)
    case profile
}

enum HomeSheetContent {
    case manage(HomeManageDTO)
    case tasks(HomeTaskPage?, HomeStatus?), task(TaskStatusResult?, HomeStatus?), permissions(HomeTaskPermissionsDTO?, HomeStatus)
    case taskText(TaskTextPage), taskSpend(TaskSpendTotal)
    case taskHistory(HomeTaskHistoryPage)
    case history(HomeHistory)
    case chapters(HomeChapterList)
    case historySearch(HomeHistorySearchPage)
    case historyContext(HomeHistoryContext)
    case chapterEvents(HomeChapterEvents)
    case chapterTranscript(HomeChapterTranscript)
    case profile(HomeProfileList)
}

@MainActor @Observable
final class HomeSheetReadOwner {
    struct Read: Equatable {
        let requestID: UUID
        let loadID: UUID
        let identity: HomeSheetReadIdentity
    }
    enum State {
        case idle, loading(Read, HomeSheetContent?), loaded(Read, HomeSheetContent), failed(Read, String)
    }
    private(set) var state: State = .idle
    @ObservationIgnored private var inFlight: Read?

    func retire() { state = .idle; inFlight = nil }

    func retireLoading() {
        inFlight = nil
        if case .loading(let read, let installed) = state {
            state = installed.map { .loaded(read, $0) } ?? .idle
        }
    }

    func holds(requestID: UUID, identity: HomeSheetReadIdentity) -> Bool {
        if case .loaded(let read, _) = state { return read.requestID == requestID && read.identity == identity }
        return false
    }

    func load(requestID: UUID, identity: HomeSheetReadIdentity, coordinator: PresentationActivityCoordinator,
              isCurrent: @escaping @MainActor () -> Bool,
              fetch: @escaping @MainActor () async throws -> HomeSheetContent) async {
        guard isCurrent(), coordinator.activity(for: identity.surfaceToken).allowsPresentationPublication else {
            retire(); return
        }
        let installed: HomeSheetContent?
        if case .loaded(let previous, let content) = state, previous.requestID == requestID, identity.retainsContent(from: previous.identity) {
            installed = content
        } else { installed = nil }
        let read = Read(requestID: requestID, loadID: UUID(), identity: identity)
        if case .failed(let previous, _) = state, previous.requestID == requestID, identity.retainsContent(from: previous.identity) {
        } else { state = .loading(read, installed) }
        inFlight = read
        let outcome: Result<HomeSheetContent, Error>
        do { outcome = .success(try await fetch()) }
        catch { outcome = .failure(error) }
        guard inFlight == read else { return }
        inFlight = nil
        guard !Task.isCancelled, isCurrent(), coordinator.activity(for: identity.surfaceToken).allowsPresentationPublication else {
            retireLoading(); return
        }
        switch outcome {
        case .success(let content): state = .loaded(read, content)
        case .failure(let error):
            if error is CancellationError { retire() }
            else { state = .failed(read, error.localizedDescription) }
        }
    }
}
