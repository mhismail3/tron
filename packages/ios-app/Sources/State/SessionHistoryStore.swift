import Foundation
import Observation
import TronMobileCore

struct SessionHistoryCursor: Codable, Hashable, Sendable {
    let ordinal: Int
    let entryId: String
    let direction: String
}

struct SessionHistoryPage: Codable, Sendable {
    let runtimeGeneration: String
    let nodes: [SessionTreeNode]
    let older: SessionHistoryCursor?
    let newer: SessionHistoryCursor?
    let totalEntries: Int

    private enum CodingKeys: String, CodingKey { case runtimeGeneration, nodes, older, newer, totalEntries }

    init(runtimeGeneration: String, nodes: [SessionTreeNode], older: SessionHistoryCursor?,
         newer: SessionHistoryCursor?, totalEntries: Int) {
        self.runtimeGeneration = runtimeGeneration
        self.nodes = nodes
        self.older = older
        self.newer = newer
        self.totalEntries = totalEntries
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        runtimeGeneration = try container.decode(String.self, forKey: .runtimeGeneration)
        nodes = try container.decode([JSONValue].self, forKey: .nodes).map { try $0.decodeWire(SessionTreeNode.decode) }
        older = try container.decodeIfPresent(SessionHistoryCursor.self, forKey: .older)
        newer = try container.decodeIfPresent(SessionHistoryCursor.self, forKey: .newer)
        totalEntries = try container.decode(Int.self, forKey: .totalEntries)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(runtimeGeneration, forKey: .runtimeGeneration)
        try container.encode(try nodes.map { try JSONValue.wire($0.encode()) }, forKey: .nodes)
        try container.encodeIfPresent(older, forKey: .older)
        try container.encodeIfPresent(newer, forKey: .newer)
        try container.encode(totalEntries, forKey: .totalEntries)
    }

    var entryRange: ClosedRange<Int>? {
        guard !nodes.isEmpty, totalEntries >= nodes.count else { return nil }
        let upper: Int
        if let newer {
            guard newer.ordinal >= 0, newer.ordinal < totalEntries else { return nil }
            upper = newer.ordinal + 1
        } else { upper = totalEntries }
        guard upper >= nodes.count else { return nil }
        return (upper - nodes.count + 1)...upper
    }

    func admitted(runtime: String, cursor: SessionHistoryCursor? = nil) throws -> Self {
        guard runtimeGeneration == runtime, nodes.count <= 100, totalEntries >= nodes.count else {
            throw SessionHistoryReadError.invalidPage
        }
        _ = try SessionTreePolicy.admit(nodes)
        if nodes.isEmpty {
            guard totalEntries == 0, older == nil, newer == nil, cursor == nil else { throw SessionHistoryReadError.invalidPage }
        } else {
            guard let range = entryRange,
                  older?.ordinal == (range.lowerBound > 1 ? range.lowerBound - 1 : nil),
                  newer?.ordinal == (range.upperBound < totalEntries ? range.upperBound - 1 : nil) else {
                throw SessionHistoryReadError.invalidPage
            }
        }
        for (cursor, direction, node) in [(older, "older", nodes.last), (newer, "newer", nodes.first)] {
            if let cursor {
                guard cursor.direction == direction, cursor.ordinal >= 0, cursor.ordinal < totalEntries,
                      cursor.entryId == node?.id else { throw SessionHistoryReadError.invalidPage }
            }
        }
        if let cursor {
            guard cursor.ordinal >= 0, cursor.ordinal < Int.max,
                  cursor.direction == "older" || cursor.direction == "newer" else { throw SessionHistoryReadError.invalidPage }
            if cursor.direction == "older" {
                guard newer?.ordinal == cursor.ordinal - 1 else { throw SessionHistoryReadError.invalidPage }
            } else {
                guard cursor.ordinal < Int.max, older?.ordinal == cursor.ordinal + 1 else { throw SessionHistoryReadError.invalidPage }
            }
        }
        return self
    }
}

struct SessionHistoryEntryPage: Codable, Sendable {
    let runtimeGeneration: String
    let entryId: String
    let text: String
    let offset: Int
    let nextOffset: Int?
    let previousOffset: Int?
    let totalCharacters: Int
    let metadata: JSONValue

    func admitted(runtime: String, entry: String, requestedOffset: Int) throws -> Self {
        guard runtimeGeneration == runtime, entryId == entry, offset == requestedOffset,
              offset >= 0, offset <= Int.max - 24_000, text.utf16.count <= 24_000, totalCharacters >= offset + text.utf16.count,
              (try? JSONEncoder.gateway.encode(metadata).count).map({ $0 <= 32_000 }) == true,
              nextOffset == (offset + text.utf16.count < totalCharacters ? offset + text.utf16.count : nil),
              nextOffset == nil || nextOffset! > offset,
              previousOffset == nil ? offset == 0 : previousOffset! >= 0 && previousOffset! < offset else { throw SessionHistoryReadError.invalidPage }
        return self
    }
}

enum SessionHistoryReadError: LocalizedError {
    case invalidPage
    var errorDescription: String? { "History changed or returned an invalid page. Reload to try again." }
}

struct SessionHistoryReadIdentity: Hashable, Sendable {
    let profileID: String
    let target: SessionPresentationIdentity
    let runtimeGeneration: String
    let reconciliationGeneration: Int

    @MainActor static func current(model: AppModel, sessionID: String) -> Self? {
        guard model.connectionState == .connected, !model.isReconcilingForeground,
              let profile = model.selectedGatewayProfileID(),
              let target = model.presentationTarget(for: sessionID), model.hasMountedSessionAuthority(target),
              let snapshot = model.authoritativeSnapshot(for: sessionID) else { return nil }
        return Self(profileID: profile, target: target, runtimeGeneration: snapshot.runtimeGeneration,
                    reconciliationGeneration: model.foregroundReconciliationGeneration)
    }
}

typealias SessionHistoryStore = FeedStore<SessionHistoryPage, SessionHistoryCursor, SessionHistoryReadIdentity>

extension FeedStore where Page == SessionHistoryPage, Cursor == SessionHistoryCursor, Identity == SessionHistoryReadIdentity {
    @discardableResult
    func load(_ request: Request, identity: SessionHistoryReadIdentity,
              request send: @Sendable (String, JSONValue) async throws -> JSONValue,
              isCurrent: @MainActor () -> Bool) async -> Bool {
        await load(request, identity: identity, isCurrent: isCurrent) { cursor in
            var params: [String: JSONValue] = ["sessionId": .string(identity.target.sessionID),
                "runtimeGeneration": .string(identity.runtimeGeneration)]
            if let cursor { params["cursor"] = try JSONValue.encode(cursor) }
            let raw = try await send("session.history.list", .object(params))
            return try raw.decode(SessionHistoryPage.self).admitted(runtime: identity.runtimeGeneration, cursor: cursor)
        }
    }
}

@MainActor @Observable
final class SessionHistoryEntryStore {
    private(set) var page: SessionHistoryEntryPage?
    private(set) var loading = false
    private(set) var error: String?
    private var generation = 0
    private var identity: SessionHistoryReadIdentity?
    private var entryID: String?
    private var requestedOffset = 0

    init(initialPage: SessionHistoryEntryPage? = nil) {
        page = initialPage
        requestedOffset = initialPage?.offset ?? 0
    }

    static func node(for page: SessionHistoryEntryPage) -> SessionTreeNode {
        let metadata = page.metadata.objectValue ?? [:]
        let role = metadata["role"]?.stringValue.flatMap(TranscriptItemMessageRole.init(rawValue:))
        return SessionTreeNode(
            id: page.entryId, parentId: metadata["parentId"]?.stringValue.map(Nullable.nonNull) ?? .null,
            timestamp: metadata["timestamp"]?.stringValue ?? "1970-01-01T00:00:00Z",
            kind: metadata["type"]?.stringValue.flatMap(SessionTreeNodeKind.init(rawValue:)) ?? .message, label: nil,
            preview: String(page.text.prefix(SessionHistoryPreview.maximumCharacters)), role: role,
            depth: 0, childCount: 0, isCurrentPath: true
        )
    }

    static func fullText(identity: SessionHistoryReadIdentity, entryID: String,
                         request: @Sendable (String, JSONValue) async throws -> JSONValue) async throws -> String {
        var text = ""
        var offset: Int? = 0
        for _ in 0..<40 {
            guard let current = offset else { break }
            let raw = try await request("session.history.entry", .object([
                "sessionId": .string(identity.target.sessionID), "runtimeGeneration": .string(identity.runtimeGeneration),
                "entryId": .string(entryID), "offset": .number(Double(current))
            ]))
            let page = try raw.decode(SessionHistoryEntryPage.self).admitted(runtime: identity.runtimeGeneration, entry: entryID, requestedOffset: current)
            text += page.text
            offset = page.nextOffset
        }
        return text
    }

    func suspend() { generation &+= 1; loading = false }

    func load(identity: SessionHistoryReadIdentity, entryID: String, offset: Int,
              request: @Sendable (String, JSONValue) async throws -> JSONValue,
              isCurrent: @MainActor () -> Bool) async {
        guard !Task.isCancelled, isCurrent() else { return }
        guard !loading || self.identity != identity || self.entryID != entryID || requestedOffset != offset else { return }
        requestedOffset = offset
        generation &+= 1
        let ticket = generation
        if self.identity != identity || self.entryID != entryID { page = nil }
        self.identity = identity; self.entryID = entryID
        loading = true; error = nil
        do {
            let raw = try await request("session.history.entry", .object([
                "sessionId": .string(identity.target.sessionID), "runtimeGeneration": .string(identity.runtimeGeneration),
                "entryId": .string(entryID), "offset": .number(Double(offset))
            ]))
            guard !Task.isCancelled, ticket == generation, isCurrent() else { return }
            page = try raw.decode(SessionHistoryEntryPage.self).admitted(runtime: identity.runtimeGeneration, entry: entryID, requestedOffset: offset)
            loading = false
        } catch {
            guard !Task.isCancelled, ticket == generation, isCurrent() else { return }
            self.error = error.localizedDescription; loading = false
        }
    }
}
