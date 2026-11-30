import Foundation

package enum PresentedProcessKind: String, Codable, CaseIterable, Sendable {
    case command, subagent
    package init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder).decodeWire(SessionProcessKind.decode)
        guard let kind = Self(rawValue: value.rawValue) else { throw WireError(path: "$", message: "unknown process kind") }
        self = kind
    }
}

package enum PresentedProcessExecutionMode: String, Codable, CaseIterable, Sendable {
    case foreground, background, synchronous, asynchronous, unknown
    package init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder).decodeWire(SessionProcessExecutionMode.decode)
        guard let mode = Self(rawValue: value.rawValue) else { throw WireError(path: "$", message: "unknown process execution mode") }
        self = mode
    }
    package var displayName: String {
        switch self {
        case .foreground: "Foreground"
        case .background: "Background"
        case .synchronous: "Synchronous"
        case .asynchronous: "Asynchronous"
        case .unknown: ""
        }
    }
}

package enum PresentedProcessSource: String, Codable, CaseIterable, Sendable {
    case mainAssistant, delegatedAgent, admittedExtension
    package init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder).decodeWire(SessionProcessSource.decode)
        guard let source = Self(rawValue: value.rawValue) else { throw WireError(path: "$", message: "unknown process source") }
        self = source
    }
}

package enum SessionProcessLifecycleState: String, Codable, CaseIterable, Sendable {
    case queued, running, paused, completed, failed, stopped, rejected, interrupted, unknown

    package init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder).decodeWire(SessionProcessState.decode)
        guard let state = Self(rawValue: value.rawValue) else { throw WireError(path: "$", message: "unknown process state") }
        self = state
    }

    package var isActive: Bool { switch self { case .queued, .running, .paused: true; default: false } }
    package var isTerminal: Bool { switch self { case .completed, .failed, .stopped, .rejected, .interrupted: true; default: false } }
    var isProblem: Bool { switch self { case .failed, .rejected, .interrupted: true; default: false } }
    package var displayName: String { rawValue == "unknown" ? "Unknown" : rawValue.capitalized }
}

package enum PresentedProcessAttention: String, Codable, CaseIterable, Sendable {
    case none, activeLongRunning, needsAttention

    package init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder).decodeWire(SessionProcessAttention.decode)
        guard let attention = Self(rawValue: value.rawValue) else { throw WireError(path: "$", message: "unknown process attention") }
        self = attention
    }
}

package enum PresentedProcessVisibility: String, Codable, CaseIterable, Sendable {
    case active, recent, historical, unknown
    package init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder).decodeWire(SessionProcessVisibility.decode)
        guard let visibility = Self(rawValue: value.rawValue) else { throw WireError(path: "$", message: "unknown process visibility") }
        self = visibility
    }
}

package struct PresentedProcessLifecycle: Codable, Hashable, Sendable {
    let version: Int
    package let state: SessionProcessLifecycleState
    let attention: PresentedProcessAttention
    package let sequence: Int
    let observedAt: String
    let producerUpdatedAt: String?
    package let terminalAt: String?
    package let recentUntil: String?

    package init(
        version: Int = 1,
        state: SessionProcessLifecycleState,
        attention: PresentedProcessAttention = .none,
        sequence: Int,
        observedAt: String,
        producerUpdatedAt: String? = nil,
        terminalAt: String? = nil,
        recentUntil: String? = nil
    ) {
        self.version = version
        self.state = state
        self.attention = attention
        self.sequence = sequence
        self.observedAt = observedAt
        self.producerUpdatedAt = producerUpdatedAt
        self.terminalAt = terminalAt
        self.recentUntil = recentUntil
    }

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            try Self(wire: SessionProcessLifecycle.decode(input, path))
        }
    }

    package init(wire value: SessionProcessLifecycle) throws {
        guard let state = SessionProcessLifecycleState(rawValue: value.state.rawValue),
              let attention = PresentedProcessAttention(rawValue: value.attention.rawValue) else {
            throw WireError(path: "$", message: "invalid process lifecycle projection")
        }
        self.init(state: state, attention: attention, sequence: value.sequence, observedAt: value.observedAt,
                  producerUpdatedAt: value.producerUpdatedAt, terminalAt: value.terminalAt,
                  recentUntil: value.recentUntil)
    }

    package var isSettled: Bool {
        state.isTerminal || (state == .paused && terminalAt != nil)
    }

    package var isActiveWork: Bool { !isSettled && state.isActive }
}

package struct PresentedProcessActivity: Codable, Hashable, Identifiable, Sendable {
    let version: Int
    package let processId: String
    package let kind: PresentedProcessKind
    package let executionMode: PresentedProcessExecutionMode
    let source: PresentedProcessSource
    let parentProcessId: String?
    package let lifecycle: PresentedProcessLifecycle
    package let visibility: PresentedProcessVisibility
    package let startedAt: String?
    package let title: String
    let command: String?
    package let currentTool: String?
    package let currentPathBasename: String?
    package let model: String?
    package let thinking: String?
    package let outputTail: String?
    package let outputTruncated: Bool
    package let durationMs: Int?
    package private(set) var durationSampleAnchor = ToolDurationSampleAnchor(uptime: ProcessInfo.processInfo.systemUptime)
    package let toolCount: Int?
    package let turnCount: Int?
    package let childCount: Int?
    package let toolCallId: String?
    package let runId: String?
    package let childSessionRef: String?

    package var id: String { processId }

    package init(
        version: Int = 1,
        processId: String,
        kind: PresentedProcessKind,
        executionMode: PresentedProcessExecutionMode,
        source: PresentedProcessSource,
        parentProcessId: String? = nil,
        lifecycle: PresentedProcessLifecycle,
        visibility: PresentedProcessVisibility,
        startedAt: String? = nil,
        title: String,
        command: String? = nil,
        currentTool: String? = nil,
        currentPathBasename: String? = nil,
        model: String? = nil,
        thinking: String? = nil,
        outputTail: String? = nil,
        outputTruncated: Bool = false,
        durationMs: Int? = nil,
        toolCount: Int? = nil,
        turnCount: Int? = nil,
        childCount: Int? = nil,
        toolCallId: String? = nil,
        runId: String? = nil,
        childSessionRef: String? = nil,
        durationSampleAnchor: ToolDurationSampleAnchor = ToolDurationSampleAnchor(uptime: ProcessInfo.processInfo.systemUptime)
    ) {
        self.version = version
        self.processId = processId
        self.kind = kind
        self.executionMode = executionMode
        self.source = source
        self.parentProcessId = parentProcessId
        self.lifecycle = lifecycle
        self.visibility = visibility
        self.startedAt = startedAt
        self.title = title
        self.command = command
        self.currentTool = currentTool
        self.currentPathBasename = currentPathBasename
        self.model = model
        self.thinking = thinking
        self.outputTail = outputTail
        self.outputTruncated = outputTruncated
        self.durationMs = durationMs
        self.durationSampleAnchor = durationSampleAnchor
        self.toolCount = toolCount
        self.turnCount = turnCount
        self.childCount = childCount
        self.toolCallId = toolCallId
        self.runId = runId
        self.childSessionRef = childSessionRef
    }

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            try Self(wire: SessionProcessActivity.decode(input, path))
        }
    }

    package init(wire value: SessionProcessActivity) throws {
        guard let kind = PresentedProcessKind(rawValue: value.kind.rawValue),
              let mode = PresentedProcessExecutionMode(rawValue: value.executionMode.rawValue),
              let source = PresentedProcessSource(rawValue: value.source.rawValue),
              let visibility = PresentedProcessVisibility(rawValue: value.visibility.rawValue) else {
            throw WireError(path: "$", message: "invalid process activity projection")
        }
        self.init(processId: value.processId, kind: kind, executionMode: mode, source: source,
                  parentProcessId: value.parentProcessId, lifecycle: try PresentedProcessLifecycle(wire: value.lifecycle),
                  visibility: visibility, startedAt: value.startedAt, title: value.title, command: value.command,
                  currentTool: value.currentTool, currentPathBasename: value.currentPathBasename,
                  model: value.model, thinking: value.thinking, outputTail: value.outputTail,
                  outputTruncated: value.outputTruncated, durationMs: value.durationMs,
                  toolCount: value.toolCount, turnCount: value.turnCount, childCount: value.childCount,
                  toolCallId: value.toolCallId, runId: value.runId, childSessionRef: value.childSessionRef)
    }

    func retainingDurationSample(from previous: Self?) -> Self {
        guard let previous,
              processId == previous.processId, runId == previous.runId, startedAt == previous.startedAt,
              lifecycle.state == .running, previous.lifecycle.state == .running,
              durationMs != nil, durationMs == previous.durationMs else { return self }
        var result = self
        result.durationSampleAnchor = previous.durationSampleAnchor
        return result
    }

    private enum CodingKeys: String, CodingKey {
        case version, processId, kind, executionMode, source, parentProcessId, lifecycle, visibility,
             startedAt, title, command, currentTool, currentPathBasename, model, thinking, outputTail, outputTruncated,
             durationMs, toolCount, turnCount, childCount, toolCallId, runId, childSessionRef
    }
}

package struct SessionProcessOmissions: Codable, Hashable, Sendable {
    package let count: Int
    package let bytes: Int
    package let reason: String

    package init(count: Int, bytes: Int, reason: String) {
        self.count = count
        self.bytes = bytes
        self.reason = reason
    }

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            Self(wire: try SessionProcessOverviewOmissions.decode(input, path))
        }
    }

    package init(wire value: SessionProcessOverviewOmissions) {
        self.init(count: value.count, bytes: value.bytes, reason: value.reason.rawValue)
    }
}

package enum PresentedProcessOverviewVisibility: String, Codable, CaseIterable, Sendable {
    case hidden, active, recent

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            let value = try SessionProcessOverviewVisibility.decode(input, path)
            guard let visibility = Self(rawValue: value.rawValue) else {
                throw WireError(path: path, message: "unknown process overview visibility")
            }
            return visibility
        }
    }
}

package struct PresentedProcessOverview: Codable, Hashable, Sendable {
    let version: Int
    package let revision: Int
    let asOf: String
    package let activeCount: Int
    package let recentCount: Int
    let problemCount: Int
    package let visibility: PresentedProcessOverviewVisibility
    let nearestExpiry: String?
    let omissions: SessionProcessOmissions?

    init(
        version: Int = 1,
        revision: Int,
        asOf: String,
        activeCount: Int,
        recentCount: Int,
        problemCount: Int,
        visibility: PresentedProcessOverviewVisibility,
        nearestExpiry: String? = nil,
        omissions: SessionProcessOmissions? = nil
    ) {
        self.version = version
        self.revision = revision
        self.asOf = asOf
        self.activeCount = activeCount
        self.recentCount = recentCount
        self.problemCount = problemCount
        self.visibility = visibility
        self.nearestExpiry = nearestExpiry
        self.omissions = omissions
    }

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            try Self(wire: SessionProcessOverview.decode(input, path))
        }
    }

    package init(wire value: SessionProcessOverview) throws {
        guard let visibility = PresentedProcessOverviewVisibility(rawValue: value.visibility.rawValue) else {
            throw WireError(path: "$", message: "invalid process overview projection")
        }
        self.init(revision: value.revision, asOf: value.asOf, activeCount: value.activeCount,
                  recentCount: value.recentCount, problemCount: value.problemCount, visibility: visibility,
                  nearestExpiry: value.nearestExpiry, omissions: value.omissions.map(SessionProcessOmissions.init(wire:)))
    }
}

package struct PresentedProcessDelta: Codable, Hashable, Sendable {
    package let activity: PresentedProcessActivity?
    package let removedProcessIds: [String]?
    package let processRevision: Int
    let processAsOf: String
    package let overview: PresentedProcessOverview

    package init(activity: PresentedProcessActivity?, removedProcessIds: [String]?, processRevision: Int,
                 processAsOf: String, overview: PresentedProcessOverview) {
        self.activity = activity
        self.removedProcessIds = removedProcessIds
        self.processRevision = processRevision
        self.processAsOf = processAsOf
        self.overview = overview
    }

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            let value = try SessionProcessDelta.decode(input, path)
            return try Self(activity: value.activity.map(PresentedProcessActivity.init(wire:)),
                            removedProcessIds: value.removedProcessIds, processRevision: value.processRevision,
                            processAsOf: value.processAsOf, overview: PresentedProcessOverview(wire: value.overview))
        }
    }
}

package struct PresentedProcessTranscriptChanged: Codable, Hashable, Sendable {
    package let leaseId: String
    let processId: String?
    package let revision: String?
    let total: Int?
    let leafEntryId: String?
    package let closed: Bool?
    let reason: String?

    package init(
        leaseId: String, processId: String?, revision: String?, total: Int?,
        leafEntryId: String?, closed: Bool?, reason: String?
    ) {
        self.leaseId = leaseId
        self.processId = processId
        self.revision = revision
        self.total = total
        self.leafEntryId = leafEntryId
        self.closed = closed
        self.reason = reason
    }

    package init(from decoder: Decoder) throws {
        self = try JSONValue(from: decoder).decodeWire { input, path in
            let value = try ProcessTranscriptChanged.decode(input, path)
            return Self(leaseId: value.leaseId, processId: value.processId, revision: value.revision,
                        total: value.total, leafEntryId: value.leafEntryId, closed: value.closed, reason: value.reason)
        }
    }
}

extension SessionProcessHistoryPage {
    package static func admitted(_ value: WireJSON, _ path: String) throws -> (page: Self, activities: [PresentedProcessActivity]) {
        guard case .object(let object) = value, case .array? = object.value("activities") else {
            throw WireError(path: "\(path).activities", message: "a process history page without its activities")
        }
        let page = try decode(value, path)
        guard page.activities.count <= 50 else {
            throw WireError(path: "\(path).activities", message: "process history page exceeds 50 rows")
        }
        var seen = Set<String>()
        let activities = try page.activities.map(PresentedProcessActivity.init(wire:))
        guard activities.allSatisfy({
            $0.kind == .subagent && SessionProcessAdmissionPolicy.admits($0) && seen.insert($0.processId).inserted
        }) else {
            throw WireError(path: "\(path).activities", message: "malformed or duplicate process history row")
        }
        guard ((try? JSONEncoder.gateway.encode(activities))?.count ?? .max) <= SessionProcessAdmissionPolicy.maximumEncodedBytes else {
            throw WireError(path: "\(path).activities", message: "process history page exceeds byte bound")
        }
        guard !page.historyRevision.isEmpty, page.historyRevision.utf8.count <= 128 else {
            throw WireError(path: "\(path).historyRevision", message: "invalid process history revision")
        }
        if let cursor = page.nextCursor, cursor.isEmpty || cursor.utf8.count > 256 {
            throw WireError(path: "\(path).nextCursor", message: "invalid process history cursor")
        }
        if let omissions = page.omissions, omissions.count < 0 || omissions.bytes < 0
            || omissions.bytes > SessionProcessAdmissionPolicy.maximumEncodedBytes {
            throw WireError(path: "\(path).omissions", message: "invalid process history omissions")
        }
        return (page, activities)
    }
}

package enum SessionProcessAdmissionPolicy {
    package static let historyCapability = "process-history.v1"
    package static let transcriptCapability = "process-transcript.v2"
    package static let transcriptAbortCapability = "process-transcript-abort.v1"
    static let maximumActivities = 32
    static let maximumRemovedProcessIDs = 32
    static let maximumOverviewCount = 2_080
    static let maximumStringBytes = 2_048
    static let maximumOutputBytes = 32 * 1_024
    package static let maximumEncodedBytes = 256 * 1_024

    package static func admits(_ process: PresentedProcessActivity) -> Bool {
        guard process.version == 1,
              boundedNonempty(process.processId, 512),
              process.parentProcessId.map({ boundedNonempty($0, 512) }) ?? true,
              boundedNonempty(process.title, maximumStringBytes),
              process.command.map({ bounded($0, maximumStringBytes, newlines: true) }) ?? true,
              process.startedAt.map(validTimestamp) ?? true,
              process.currentTool.map({ bounded($0, maximumStringBytes) }) ?? true,
              process.currentPathBasename.map(validBasename) ?? true,
              process.model.map({ boundedNonempty($0, maximumStringBytes) }) ?? true,
              process.thinking.map({ boundedNonempty($0, 128) }) ?? true,
              process.outputTail.map({ bounded($0, maximumOutputBytes, newlines: true) }) ?? true,
              process.toolCallId.map({ boundedNonempty($0, maximumStringBytes) }) ?? true,
              process.runId.map({ boundedNonempty($0, 512) }) ?? true,
              process.childSessionRef.map({ boundedNonempty($0, 512) && !$0.contains("/") && !$0.contains("\\") }) ?? true,
              [process.durationMs, process.toolCount, process.turnCount, process.childCount]
                .allSatisfy({ $0.map { $0 >= 0 } ?? true }),
              admits(process.lifecycle) else { return false }
        switch process.kind {
        case .subagent:
            guard process.executionMode == .synchronous || process.executionMode == .asynchronous,
                  process.command == nil else { return false }
        case .command:
            guard process.executionMode == .foreground,
                  process.source == .mainAssistant,
                  process.command != nil else { return false }
        }
        if let startedAt = process.startedAt,
           let started = GatewayTimestamp.parse(startedAt),
           let observed = GatewayTimestamp.parse(process.lifecycle.observedAt), observed < started { return false }
        guard let encoded = try? JSONEncoder.gateway.encode(process), encoded.count <= maximumEncodedBytes else { return false }
        return true
    }

    package static func admitted(_ processes: [PresentedProcessActivity]) -> [PresentedProcessActivity] {
        var seen = Set<String>()
        return Array(processes
            .filter { $0.kind == .subagent && admits($0) && seen.insert($0.processId).inserted }
            .sorted(by: SessionProcessProjection.precedes)
            .prefix(maximumActivities))
    }

    package static func admits(_ overview: PresentedProcessOverview) -> Bool {
        guard overview.version == 1,
              overview.revision >= 0,
              validTimestamp(overview.asOf),
              overview.nearestExpiry.map(validTimestamp) ?? true,
              boundedCount(overview.activeCount),
              boundedCount(overview.recentCount),
              boundedCount(overview.problemCount),
              admits(overview.omissions) else { return false }
        return true
    }

    package static func admits(_ delta: PresentedProcessDelta) -> Bool {
        let removals = delta.removedProcessIds ?? []
        guard delta.processRevision >= 0,
              validTimestamp(delta.processAsOf),
              delta.overview.revision == delta.processRevision,
              delta.overview.asOf == delta.processAsOf,
              admits(delta.overview),
              removals.count <= maximumRemovedProcessIDs,
              Set(removals).count == removals.count,
              removals.allSatisfy({ boundedNonempty($0, 512) }),
              delta.activity != nil || !removals.isEmpty else { return false }
        return delta.activity.map(admits) ?? true
    }

    package static func admitsSnapshotFacts(_ snapshot: SessionSnapshot) -> Bool {
        guard let overview = snapshot.processOverview else {
            return snapshot.processActivities == nil
        }
        let activities = snapshot.processActivities ?? []
        guard admits(overview), activities.count <= maximumActivities,
              activities.allSatisfy(admits) else { return false }
        return true
    }

    package static func admits(_ change: PresentedProcessTranscriptChanged) -> Bool {
        guard boundedNonempty(change.leaseId, 256),
              change.processId.map({ boundedNonempty($0, 512) }) ?? true,
              change.revision.map({ boundedNonempty($0, 256) }) ?? true,
              change.total.map({ $0 >= 0 }) ?? true,
              change.leafEntryId.map({ boundedNonempty($0, 512) }) ?? true,
              change.reason.map({ bounded($0, maximumStringBytes) }) ?? true else { return false }
        return change.revision != nil || change.closed == true
    }

    private static func admits(_ lifecycle: PresentedProcessLifecycle) -> Bool {
        lifecycle.version == 1 && lifecycle.sequence >= 0
            && validTimestamp(lifecycle.observedAt)
            && (lifecycle.producerUpdatedAt.map(validTimestamp) ?? true)
            && (lifecycle.terminalAt.map(validTimestamp) ?? true)
            && (lifecycle.recentUntil.map(validTimestamp) ?? true)
    }

    private static func admits(_ omissions: SessionProcessOmissions?) -> Bool {
        guard let omissions else { return true }
        return omissions.count >= 0 && omissions.count <= 2_048
            && omissions.bytes >= 0 && omissions.bytes <= maximumEncodedBytes
            && ["count", "bytes", "countAndBytes"].contains(omissions.reason)
    }

    private static func boundedCount(_ value: Int) -> Bool {
        value >= 0 && value <= maximumOverviewCount
    }

    private static func validTimestamp(_ value: String) -> Bool {
        bounded(value, 128) && GatewayTimestamp.parse(value) != nil
    }

    private static func validBasename(_ value: String) -> Bool {
        boundedNonempty(value, maximumStringBytes) && !value.contains("/") && !value.contains("\\")
    }

    private static func boundedNonempty(_ value: String, _ bytes: Int) -> Bool {
        !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && bounded(value, bytes)
    }

    private static func bounded(_ value: String, _ bytes: Int, newlines: Bool = false) -> Bool {
        value.utf8.count <= bytes && !value.unicodeScalars.contains { scalar in
            if scalar.value == 0x0a || scalar.value == 0x0d { return !newlines }
            return scalar.value < 0x20 || (0x7f...0x9f).contains(scalar.value)
        }
    }
}

package enum SessionProcessProjection {
    package struct Sections: Equatable, Sendable {
        package let active: [PresentedProcessActivity]
        package let recent: [PresentedProcessActivity]
    }

    package static func sections(_ activities: [PresentedProcessActivity]) -> Sections {
        let admitted = SessionProcessAdmissionPolicy.admitted(activities)
        return Sections(
            active: admitted.filter { $0.visibility == .active },
            recent: admitted.filter { $0.visibility == .recent }
        )
    }

    package static func mountedActivity(
        selected: PresentedProcessActivity,
        activities: [PresentedProcessActivity]
    ) -> PresentedProcessActivity? {
        let admitted = SessionProcessAdmissionPolicy.admitted(activities)
        if let exact = admitted.first(where: { $0.processId == selected.processId }) { return exact }
        guard selected.kind == .subagent,
              let toolCallID = selected.toolCallId,
              let runID = selected.runId else { return nil }
        let successors = admitted.filter {
            $0.kind == .subagent
                && $0.toolCallId == toolCallID
                && $0.runId == runID
                && $0.processId != selected.processId
        }
        return successors.count == 1 ? successors[0] : nil
    }

    package static func precedes(_ lhs: PresentedProcessActivity, _ rhs: PresentedProcessActivity) -> Bool {
        let lhsBucket = lhs.visibility == .active ? 0 : 1
        let rhsBucket = rhs.visibility == .active ? 0 : 1
        if lhsBucket != rhsBucket { return lhsBucket < rhsBucket }
        let lhsProblem = lhs.lifecycle.attention == .needsAttention || lhs.lifecycle.state.isProblem
        let rhsProblem = rhs.lifecycle.attention == .needsAttention || rhs.lifecycle.state.isProblem
        if lhsProblem != rhsProblem { return lhsProblem }
        let lhsTime = lhs.visibility == .active
            ? (lhs.startedAt ?? "")
            : (lhs.lifecycle.terminalAt ?? lhs.lifecycle.observedAt)
        let rhsTime = rhs.visibility == .active
            ? (rhs.startedAt ?? "")
            : (rhs.lifecycle.terminalAt ?? rhs.lifecycle.observedAt)
        if lhsTime != rhsTime { return lhsTime > rhsTime }
        return lhs.processId < rhs.processId
    }
}
