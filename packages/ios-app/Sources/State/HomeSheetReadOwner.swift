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

extension HomeHistory {
    static func validated(_ value: JSONValue) throws -> Self {
        let history = try value.decodeWire(Self.decode)
        let window = history.window
        guard (window.budget ?? 1) > 0, window.tokens >= 0, window.turns >= 0, window.turns <= window.items.count, window.items.count <= 10_000,
              window.items.allSatisfy({ !$0.id.isEmpty && $0.id.utf8.count <= 200 }),
              history.search.sources.count <= 4, Set(history.search.sources.map(\.kind)).count == history.search.sources.count,
              history.search.sources.allSatisfy({ $0.sessions >= 0 && $0.messages >= 0 }) else { throw invalidHomeRead() }
        return history
    }
}

extension HomeHistorySource: Identifiable {
    package var id: String { kind.rawValue }
}

enum HomeHistoryTab: String, CaseIterable {
    case context = "In context"
    case chapters = "Chapters"
    case search = "Search"
}

enum HomeHistoryPresentation {
    static func searchable(_ history: HomeHistory) -> Int { history.search.sources.reduce(0) { $0 + $1.messages } }

    static func row(_ history: HomeHistory) -> String {
        let turns = history.window.turns == 1 ? "1 turn" : "\(history.window.turns.formatted()) turns"
        return "\(turns) in context · \(tokens(history.window)) · "
            + "\(searchable(history).formatted()) searchable messages"
    }

    static func tokens(_ window: HomeHistoryWindow) -> String {
        window.budget.map { "\(window.tokens.formatted()) of \($0.formatted()) tokens" } ?? "\(window.tokens.formatted()) tokens"
    }

    static func speaker(_ speaker: HomeHistorySpeaker) -> String {
        switch speaker {
        case .maintainer: "You"
        case .home: "Home"
        case .event: "Event"
        }
    }

    static func kind(_ kind: HomeHistorySourceKind) -> (title: String, icon: String) {
        switch kind {
        case .home: ("Home", "house")
        case .worker: ("Task workers", "checklist")
        case .subagent: ("Subagents", "person.2")
        case .chat: ("Chats", "bubble.left.and.bubble.right")
        }
    }

    static func status(_ status: HomeHistorySearchStatus) -> String {
        switch status {
        case .ready: "Index ready"
        case .building: "Index building"
        case .unavailable: "Index unavailable"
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

    static func limitPercent(_ chapter: HomeChapterSummary, limits: HomeChapterListLimits) -> Int? {
        guard let bytes = chapter.bytes, let entries = chapter.entries else { return nil }
        let soft = max(ratio(bytes, limits.softBytes), ratio(entries, limits.softEntries))
        return soft < 100 ? soft : max(ratio(bytes, limits.hardBytes), ratio(entries, limits.hardEntries))
    }

    static func contentsLines(_ contents: HomeChapterContents) -> [(icon: String, text: String)] {
        let messages = contents.userMessages, replies = contents.homeReplies, delegated = contents.tasksDelegated
        return [("person", "\(messages.formatted()) \(messages == 1 ? "user message" : "user messages")"),
                ("house", "\(replies.formatted()) Home \(replies == 1 ? "reply" : "replies")"),
                ("checklist", "\(delegated.formatted()) \(delegated == 1 ? "task" : "tasks") delegated")]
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

    static func sizeLine(_ chapter: HomeChapterSummary, limits: HomeChapterListLimits) -> String {
        guard let bytes = chapter.bytes, let entries = chapter.entries else { return "Not measured" }
        let size = "\(entries.formatted()) entries · \(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .binary))"
        let soft = max(ratio(bytes, limits.softBytes), ratio(entries, limits.softEntries))
        guard soft < 100 else {
            let hard = max(ratio(bytes, limits.hardBytes), ratio(entries, limits.hardEntries))
            return "\(size) · \(hard)% of hard limit"
        }
        return "\(size) · \(soft)% of soft limit"
    }

    private static func ratio(_ value: Int, _ limit: Int) -> Int {
        guard limit > 0 else { return 0 }
        return Int((Double(value) / Double(limit) * 100).rounded())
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
    case tasks(String?, filter: HomeTaskFilter = .open), task(String), permissions
    case taskHistory(String, cursor: String?)
    case history
    case profile
}

enum HomeSheetContent {
    case manage(HomeManageDTO)
    case tasks(HomeTaskPage?, HomeStatus), task(HomeTaskStatusResult?, HomeStatus), permissions(HomeTaskPermissionsDTO?, HomeStatus)
    case taskHistory(HomeTaskHistoryPage)
    case history(HomeHistory, HomeChapterList)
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
