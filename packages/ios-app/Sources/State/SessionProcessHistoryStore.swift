import Foundation
import Observation
import TronMobileCore

enum SessionProcessHistoryProjection {
    static func appending(
        _ existing: [SessionProcessActivity],
        _ incoming: [SessionProcessActivity],
        limit: Int
    ) -> [SessionProcessActivity] {
        guard limit > 0 else { return [] }
        var result = Array(existing.prefix(limit))
        var seen = Set(result.map(\.processId))
        for activity in incoming where result.count < limit {
            guard activity.kind == .subagent,
                  SessionProcessAdmissionPolicy.admits(activity),
                  seen.insert(activity.processId).inserted else { continue }
            result.append(activity)
        }
        result.sort(by: SessionProcessProjection.precedes)
        return result
    }
}

@MainActor
@Observable
final class SessionProcessHistoryStore {
    enum Status: Equatable, Sendable {
        case idle, loading, loaded, unavailable, disconnected, conflict, failed(String)
    }

    private let client: GatewayClient
    private var pageGeneration = 0
    private var detailGenerationCounter = 0
    private var pageTask: Task<Void, Never>?
    private var detailTask: Task<Void, Never>?
    private var retainedHistoryBytes = 0
    private var seenCursors = Set<String>()
    private var seenProcessIDs = Set<String>()

    private(set) var status: Status = .idle
    private(set) var sessionID: String?
    private(set) var presentationGeneration: Int?
    private(set) var historyRevision: String?
    private(set) var processes: [SessionProcessActivity] = []
    private var retainedPageCount = 0
    private(set) var detail: SessionProcessActivity?
    private(set) var detailGeneration: Int?
    private(set) var detailRouteID: String?
    private(set) var nextCursor: String?

    init(client: GatewayClient) { self.client = client }

    func reset(sessionID: String, presentationGeneration: Int) {
        pageGeneration &+= 1
        detailGenerationCounter &+= 1
        pageTask?.cancel(); pageTask = nil
        detailTask?.cancel(); detailTask = nil
        self.sessionID = sessionID
        self.presentationGeneration = presentationGeneration
        historyRevision = nil
        processes.removeAll()
        retainedPageCount = 0
        retainedHistoryBytes = 0
        detail = nil
        detailGeneration = nil
        detailRouteID = nil
        nextCursor = nil
        seenCursors.removeAll()
        seenProcessIDs.removeAll()
        status = .idle
    }

    func suspendPendingWork() {
        pageGeneration &+= 1
        pageTask?.cancel()
        pageTask = nil
        detailGenerationCounter &+= 1
        detailTask?.cancel()
        detailTask = nil
        if status == .loading {
            status = processes.isEmpty ? .idle : .loaded
        }
    }

    func loadInitialPageIfNeeded(sessionID: String, presentationGeneration: Int) {
        guard historyRevision == nil else { return }
        loadNext(sessionID: sessionID, presentationGeneration: presentationGeneration)
    }

    func loadNext(sessionID: String, presentationGeneration: Int) {
        guard self.sessionID == sessionID,
              self.presentationGeneration == presentationGeneration,
              pageTask == nil,
              status != .conflict,
              historyRevision == nil || nextCursor != nil else { return }
        pageGeneration &+= 1
        let generation = pageGeneration
        let cursor = nextCursor
        status = .loading
        pageTask = Task { [weak self, client] in
            defer {
                Task { @MainActor [weak self] in
                    guard let self, self.pageGeneration == generation else { return }
                    self.pageTask = nil
                }
            }
            do {
                struct Params: Encodable {
                    let sessionId: String
                    let cursor: String?
                    let limit: Int
                    let kind = "subagent"
                }
                let page = try GatewayResponseDecoding.decode(
                    try await client.requestValue(
                        "session.processHistory.list",
                        Params(sessionId: sessionID, cursor: cursor, limit: 50)
                    ),
                    method: "session.processHistory.list",
                    SessionProcessHistoryPage.admitted
                )
                let activities = page.activities
                guard !Task.isCancelled else { return }
                await MainActor.run { [weak self] in
                    guard let self,
                          self.pageGeneration == generation,
                          self.sessionID == sessionID,
                          self.presentationGeneration == presentationGeneration else { return }
                    if let installedRevision = self.historyRevision,
                       installedRevision != page.historyRevision {
                        self.status = .conflict
                        return
                    }
                    if let cursor {
                        guard self.seenCursors.insert(cursor).inserted,
                              page.nextCursor != cursor else {
                            self.status = .conflict
                            return
                        }
                    }
                    let incomingIDs = activities.map(\.processId)
                    guard Set(incomingIDs).count == incomingIDs.count,
                          incomingIDs.allSatisfy({ self.seenProcessIDs.insert($0).inserted }) else {
                        self.status = .conflict
                        return
                    }
                    let bytes = SessionProcessAdmissionPolicy.encodedBytes(activities)
                    guard self.retainedPageCount < Self.maximumRetainedPages,
                          self.seenProcessIDs.count <= Self.maximumRetainedItems,
                          self.retainedHistoryBytes <= Self.maximumRetainedBytes - bytes else {
                        self.nextCursor = nil
                        self.status = .loaded
                        return
                    }
                    self.historyRevision = page.historyRevision
                    self.processes = SessionProcessHistoryProjection.appending(
                        self.processes,
                        activities,
                        limit: Self.maximumRetainedItems
                    )
                    self.retainedPageCount += 1
                    self.retainedHistoryBytes += bytes
                    self.nextCursor = page.nextCursor
                    self.status = .loaded
                }
            } catch is CancellationError {
                return
            } catch {
                await MainActor.run { [weak self] in
                    guard let self, self.pageGeneration == generation else { return }
                    if let failure = error as? GatewayFailure, failure.code == "disconnected" {
                        self.status = .disconnected
                    } else if let failure = error as? GatewayFailure,
                              failure.code == "conflict", failure.retryable {
                        self.status = .conflict
                    } else if let failure = error as? GatewayFailure,
                              ["not_found", "unavailable", "unsupported"].contains(failure.code) {
                        self.status = .unavailable
                    } else {
                        self.status = .failed(error.localizedDescription)
                    }
                }
            }
        }
    }

    func retryReload(sessionID: String, presentationGeneration: Int) {
        guard self.sessionID == sessionID,
              self.presentationGeneration == presentationGeneration else { return }
        pageTask?.cancel(); pageTask = nil
        detailTask?.cancel(); detailTask = nil
        pageGeneration &+= 1
        detailGenerationCounter &+= 1
        historyRevision = nil
        processes.removeAll()
        retainedPageCount = 0
        retainedHistoryBytes = 0
        detail = nil
        detailGeneration = nil
        detailRouteID = nil
        nextCursor = nil
        seenCursors.removeAll()
        seenProcessIDs.removeAll()
        status = .idle
        loadNext(sessionID: sessionID, presentationGeneration: presentationGeneration)
    }

    func loadDetail(
        sessionID: String,
        processID: String,
        presentationGeneration: Int,
        routeID: String
    ) {
        guard self.sessionID == sessionID,
              self.presentationGeneration == presentationGeneration else { return }
        detailTask?.cancel()
        detailGenerationCounter &+= 1
        let generation = detailGenerationCounter
        let revision = historyRevision
        detail = nil; detailGeneration = nil; detailRouteID = nil
        detailTask = Task { [weak self, client] in
            defer {
                Task { @MainActor [weak self] in
                    guard let self, self.detailGenerationCounter == generation else { return }
                    self.detailTask = nil
                }
            }
            do {
                struct Params: Encodable { let sessionId, processId: String; let historyRevision: String? }
                let value = try await client.requestValue(
                    "session.processHistory.get",
                    Params(sessionId: sessionID, processId: processID, historyRevision: revision)
                )
                let activity = try GatewayResponseDecoding.decode(
                    value.objectValue?["activity"] ?? .null,
                    method: "session.processHistory.get",
                    SessionProcessActivity.decode
                )
                guard !Task.isCancelled else { return }
                await MainActor.run { [weak self] in
                    guard let self,
                          self.detailGenerationCounter == generation,
                          self.sessionID == sessionID,
                          self.presentationGeneration == presentationGeneration,
                          self.historyRevision == revision,
                          activity.processId == processID,
                          activity.kind == .subagent,
                          SessionProcessAdmissionPolicy.admits(activity) else { return }
                    self.detail = activity
                    self.detailGeneration = generation
                    self.detailRouteID = routeID
                }
            } catch { }
        }
    }

    private static let maximumRetainedPages = 8
    private static let maximumRetainedItems = 400
    private static let maximumRetainedBytes = 2 * 1_024 * 1_024
}
