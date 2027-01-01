#if HOSTED_TEST
import Foundation
import TronMobileCore

actor SnapshotCacheFixtureGateway {
    static let transcriptMarker = "ASSISTANT_TRANSCRIPT_NOT_A_CACHE_DOCUMENT"
    static let time = "2026-01-01T00:00:00Z"
    private weak var socket: SnapshotCacheFixtureSocket?
    let offline: Bool
    let pageWithoutSessions: Bool
    let capabilities: [String]
    private(set) var params: [String: JSONValue] = [:]
    private(set) var sent: [String: [JSONValue?]] = [:]
    private var failures: [String: [JSONValue]] = [:]
    init(offline: Bool, pageWithoutSessions: Bool = false, capabilities: [String] = ["sessions.v1", "session-archive.v1"]) {
        self.offline = offline
        self.pageWithoutSessions = pageWithoutSessions
        self.capabilities = capabilities
    }
    func record(_ method: String, _ value: JSONValue?) { params[method] = value; sent[method, default: []].append(value) }
    func fail(_ method: String, with errors: [JSONValue]) { failures[method] = errors }
    func failure(_ method: String) -> JSONValue? { failures[method]?.isEmpty == false ? failures[method]!.removeFirst() : nil }
    private var openSnapshot = SnapshotCacheFixtureGateway.snapshot()
    private var openBase: SessionSnapshot?
    private(set) var opens = 0
    func attach(_ socket: SnapshotCacheFixtureSocket) { self.socket = socket }
    func serveOpen(_ snapshot: SessionSnapshot, deltaFrom base: SessionSnapshot? = nil) { openSnapshot = snapshot; openBase = base }
    func deliver(_ frame: Data) async { await socket?.deliver(frame) }

    static func row(name: String = "Before summary", archived: Bool = false) -> CatalogSession {
        CatalogSession(SessionSummary(id: archived ? "cache-archived" : "cache-live", name: name, cwd: "/fixture/cache",
            parentSessionId: nil, createdAt: time, updatedAt: time, messageCount: 1,
            firstMessage: "A summary, not a transcript", phase: .idle, summaryRevision: 1,
            archivedAt: archived ? time : nil))
    }

    func summary() async throws {
        let update = SessionSummaryUpdate(sessionId: "cache-live", summaryRevision: 2, phase: .idle,
            name: "After summary", updatedAt: Self.time, messageCount: 2,
            firstMessage: "A summary, not a transcript")
        try await socket?.deliver(JSONEncoder.gateway.encode(JSONValue.object([
            "type": .string("event"), "topic": .string("session.summary"), "sessionId": .string("cache-live"),
            "payload": try JSONValue.wire(update.encode())])))
    }

    func response(_ method: String) throws -> JSONValue? {
        switch method {
        case "session.list":
            if offline { return nil }
            if pageWithoutSessions { return .object(["listRevision": .number(2), "projectionToken": .string("cache:2")]) }
            return .object(["sessions": .array([try JSONValue.wire(Self.row().summary.encode())]), "nextCursor": .null,
                "listRevision": .number(1), "projectionToken": .string("cache:1"), "archivedCount": .number(7)])
        case "session.open":
            opens += 1
            var opened: [String: JSONValue] = ["syncToken": .string("cache-sync"), "subscriptionToken": .string("cache-subscription"),
                                               "completionRevision": .number(0)]
            if let openBase, openBase.transcriptKey != nil,
               params[method]?.objectValue?["transcriptKey"]?.stringValue == openBase.transcriptKey {
                opened["transcriptDelta"] = try Self.transcriptDelta(base: openBase, next: openSnapshot)
            } else {
                opened["session"] = try JSONValue.wire(openSnapshot.encode())
            }
            return .object(opened)
        case "session.sync": return .object(["synchronized": .bool(true)])
        case "home.prompt": return .object(["operationId": .string("home-operation-\(sent[method]?.count ?? 0)")])
        case "session.close": return .object(["closed": .bool(true)])
        case "session.commands": return .object(["commands": .array([])])
        case "session.attention.read":
            return .object(["completionRevision": .number(0), "attentionRevision": .number(0), "isUnread": .bool(false)])
        case "mac.replace.plan":
            return .object(["path": .string("full"), "reason": .string("Full signed build"), "revision": .string(String(repeating: "a", count: 40)),
                "migrations": .array([.string("budget-task")]), "startable": .bool(true)])
        case "push.registration.upsert":
            return .object(["available": .bool(true), "registered": .bool(true), "deviceRegistered": .bool(true),
                "enabledDeviceCount": .number(1), "relayOrigin": params[method]?.objectValue?["relayOrigin"] ?? .null])
        case "mac.replace.start":
            return .object(["operationId": .string("fixture"), "outcome": .string("started"), "path": .string("full"), "reason": .string("Full signed build")])
        default: return .object([:])
        }
    }

    static func transcriptDelta(base: SessionSnapshot, next: SessionSnapshot, replaced: [(Int, TranscriptItem)] = []) throws -> JSONValue {
        var sparse = next
        sparse.transcript = Array(next.transcript.dropFirst(base.transcriptTotal - next.transcriptStart))
        sparse.transcriptStart = base.transcriptTotal
        return .object([
            "cut": .object(["baseTranscriptStart": .number(Double(base.transcriptStart)),
                            "baseLeafEntryId": base.leafEntryId.map(JSONValue.string) ?? .null,
                            "transcriptStart": .number(Double(next.transcriptStart))]),
            "replaced": .array(try replaced.map { .object(["index": .number(Double($0.0)), "item": try JSONValue.wire($0.1.encode())]) }),
            "snapshot": try JSONValue.wire(sparse.encode()),
        ])
    }

    static func snapshot(phase: SessionPhase = .idle) -> SessionSnapshot {
        let message = TranscriptItem.message(id: "cache-message", parentId: .null, timestamp: time, semantic: nil, role: .assistant,
            presentationId: "cache-message", content: [.text(id: "cache-text", ordinal: 0, text: transcriptMarker, attachment: nil)],
            provider: nil, modelId: nil, thinkingLevel: nil, stopReason: nil, errorMessage: nil, errorInfo: nil,
            toolCallId: nil, toolName: nil, toolLabel: nil, isError: nil, nestedCalls: nil, details: nil, display: nil, view: nil, usage: nil,
            startedAt: nil, completedAt: nil, durationMs: nil, lastProgressAt: nil, progressSequence: nil, extensionOrigin: nil,
            toolSegmentId: nil, groupId: nil, groupIndex: nil, groupCount: nil, groupFinalized: nil)
        return SessionSnapshot(sessionId: "cache-live", runtimeGeneration: "fixture", revision: 1, eventSequence: 1,
            phase: phase, acceptsQueuedPrompts: true, configurationBlocker: .null, name: "Before summary", cwd: "/fixture/cache",
            thinkingLevel: "off", availableThinkingLevels: [],
            stats: SessionStats(userMessages: 0, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 1,
                tokens: .init(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0), cost: 0),
            queueRevision: 0, queuedItems: [], automaticCompactionEnabled: true, transcript: [message],
            transcriptStart: 0, transcriptTotal: 1, leafEntryId: "cache-message",
            toolExecutions: [], liveActivityRevision: 0, extensionActivityAsOf: time,
            extensionPresentation: ExtensionPresentationState(version: .v3,
                hostEpoch: "fixture", revision: 1, capabilities: [], diagnostics: [],
                semanticState: .init(statuses: WireMap([]), statusOwners: WireMap([]), working: .init(visible: false, indicator: .init(kind: .default_, frames: [])),
                    widgets: [], toolsExpanded: false, editorRevision: 0, editorText: ""),
                surfaces: [], pendingInteractions: []), diagnostics: [])
    }
}

actor SnapshotCacheFixtureSocket: GatewaySocketConnection {
    private let gateway: SnapshotCacheFixtureGateway
    private var frames: [Data] = []
    private var receiver: CheckedContinuation<Data, Error>?
    private var hello = false
    private var closed = false
    init(gateway: SnapshotCacheFixtureGateway) {
        self.gateway = gateway
    }
    func send(_ data: Data) async throws {
        let request = try JSONDecoder.gateway.decode(JSONValue.self, from: data).objectValue ?? [:]
        guard let id = request["id"]?.stringValue, let method = request["method"]?.stringValue else { return }
        await gateway.record(method, request["params"])
        if let error = await gateway.failure(method) {
            deliver(try JSONEncoder.gateway.encode(JSONValue.object([
                "type": .string("response"), "id": .string(id), "ok": .bool(false), "error": error])))
            return
        }
        guard let result = try await gateway.response(method) else { return }
        deliver(try JSONEncoder.gateway.encode(JSONValue.object([
            "type": .string("response"), "id": .string(id), "ok": .bool(true), "result": result])))
    }
    func receive() async throws -> Data {
        if !hello {
            hello = true
            await gateway.attach(self)
            let capabilities = String(decoding: try JSONEncoder().encode(gateway.capabilities), as: UTF8.self)
            return Data(#"{"type":"hello","gatewayVersion":"fixture","piVersion":"fixture","protocolVersion":\#(TronGatewayProtocolContract.protocolVersion),"minProtocolVersion":\#(TronGatewayProtocolContract.minimumProtocolVersion),"machineId":"cache-fixture-machine","machineName":"Cache fixture","gatewayChannel":"stable","capabilities":\#(capabilities),"limits":\#(HostedGatewayLimits.json)}"#.utf8)
        }
        if !frames.isEmpty { return frames.removeFirst() }
        if closed || Task.isCancelled { throw CancellationError() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { receiver = $0 }
        } onCancel: { Task { await self.cancelReceive() } }
    }
    func deliver(_ data: Data) {
        if let receiver { self.receiver = nil; receiver.resume(returning: data) }
        else { frames.append(data) }
    }
    private func cancelReceive() { receiver?.resume(throwing: CancellationError()); receiver = nil }
    func ping() async throws { if closed { throw CancellationError() } }
    func leave() async { await close() }
    func close() async { closed = true; frames.removeAll(); cancelReceive() }
}

actor SnapshotCacheFixtureDelay {
    nonisolated let entries: AsyncStream<Void>
    private let entered: AsyncStream<Void>.Continuation
    private var armed = false
    private var waiters: [UUID: CheckedContinuation<Void, Error>] = [:]
    init() { (entries, entered) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1)) }
    func arm() { armed = true }
    func sleep(_ duration: Duration) async throws {
        guard armed, duration == SnapshotCachePolicy.summaryCheckpointDelay else {
            try await MonotonicClock.continuous.sleep(duration); return
        }
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled { continuation.resume(throwing: CancellationError()) }
                else { waiters[id] = continuation; entered.yield(()) }
            }
        } onCancel: { Task { await self.cancel(id) } }
    }
    private func cancel(_ id: UUID) { waiters.removeValue(forKey: id)?.resume(throwing: CancellationError()) }
    func release() {
        armed = false
        let pending = waiters.values; waiters.removeAll()
        pending.forEach { $0.resume(throwing: CancellationError()) }
    }
}

final class SnapshotCacheFixtureSaveGate: PerformanceSignposting, @unchecked Sendable {
    let entries: AsyncStream<Void>
    let completions: AsyncStream<Void>
    private let entered: AsyncStream<Void>.Continuation
    private let completed: AsyncStream<Void>.Continuation
    private let condition = NSCondition()
    private var armed = false
    private var released = true
    init() {
        (entries, entered) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        (completions, completed) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
    }
    func arm() { condition.lock(); armed = true; released = false; condition.unlock() }
    func release() { condition.lock(); armed = false; released = true; condition.broadcast(); condition.unlock() }
    func begin(_ operation: PerformanceOperation) -> PerformanceInterval {
        let interval = SystemPerformanceSignposts.shared.begin(operation)
        if case .cacheSave = operation {
            condition.lock()
            if armed {
                armed = false
                entered.yield(())
                while !released { condition.wait() }
            }
            condition.unlock()
        }
        return interval
    }
    func end(_ interval: PerformanceInterval, result: PerformanceResult, metrics: PerformanceMetrics) {
        SystemPerformanceSignposts.shared.end(interval, result: result, metrics: metrics)
        if case .cacheSave = interval.operation { completed.yield(()) }
    }
}
#endif
