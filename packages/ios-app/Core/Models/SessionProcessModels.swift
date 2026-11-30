import Foundation

extension SessionProcessExecutionMode {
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

extension SessionProcessState {
    package var isActive: Bool { switch self { case .queued, .running, .paused: true; default: false } }
    package var isTerminal: Bool { switch self { case .completed, .failed, .stopped, .rejected, .interrupted: true; default: false } }
    var isProblem: Bool { switch self { case .failed, .rejected, .interrupted: true; default: false } }
    package var displayName: String { rawValue == "unknown" ? "Unknown" : rawValue.capitalized }
}

extension SessionProcessLifecycle {
    package var isSettled: Bool { state.isTerminal || (state == .paused && terminalAt != nil) }
    package var isActiveWork: Bool { !isSettled && state.isActive }
}

extension SessionProcessActivity: Identifiable {
    package var id: String { processId }
}

extension SessionProcessHistoryPage {
    package static func admitted(_ value: WireJSON, _ path: String) throws -> Self {
        guard case .object(let object) = value, case .array? = object.value("activities") else {
            throw WireError(path: "\(path).activities", message: "a process history page without its activities")
        }
        let page = try decode(value, path)
        guard page.activities.count <= 50 else {
            throw WireError(path: "\(path).activities", message: "process history page exceeds 50 rows")
        }
        var seen = Set<String>()
        guard page.activities.allSatisfy({
            $0.kind == .subagent && SessionProcessAdmissionPolicy.admits($0) && seen.insert($0.processId).inserted
        }) else {
            throw WireError(path: "\(path).activities", message: "malformed or duplicate process history row")
        }
        guard SessionProcessAdmissionPolicy.encodedBytes(page.activities) <= SessionProcessAdmissionPolicy.maximumEncodedBytes else {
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
        return page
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

    package static func encodedBytes(_ activities: [SessionProcessActivity]) -> Int {
        activities.reduce(2) { $0 + $1.encode().utf8.count + 1 } - (activities.isEmpty ? 0 : 1)
    }

    package static func admits(_ process: SessionProcessActivity) -> Bool {
        guard boundedNonempty(process.processId, 512),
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
        guard process.encode().utf8.count <= maximumEncodedBytes else { return false }
        return true
    }

    package static func admitted(_ processes: [SessionProcessActivity]) -> [SessionProcessActivity] {
        var seen = Set<String>()
        return Array(processes
            .filter { $0.kind == .subagent && admits($0) && seen.insert($0.processId).inserted }
            .sorted(by: SessionProcessProjection.precedes)
            .prefix(maximumActivities))
    }

    package static func admits(_ overview: SessionProcessOverview) -> Bool {
        guard overview.revision >= 0,
              validTimestamp(overview.asOf),
              overview.nearestExpiry.map(validTimestamp) ?? true,
              boundedCount(overview.activeCount),
              boundedCount(overview.recentCount),
              boundedCount(overview.problemCount),
              admits(overview.omissions) else { return false }
        return true
    }

    package static func admits(_ delta: SessionProcessDelta) -> Bool {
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

    package static func admits(_ change: ProcessTranscriptChanged) -> Bool {
        guard boundedNonempty(change.leaseId, 256),
              change.processId.map({ boundedNonempty($0, 512) }) ?? true,
              change.revision.map({ boundedNonempty($0, 256) }) ?? true,
              change.total.map({ $0 >= 0 }) ?? true,
              change.leafEntryId.map({ boundedNonempty($0, 512) }) ?? true,
              change.reason.map({ bounded($0, maximumStringBytes) }) ?? true else { return false }
        return change.revision != nil || change.closed == true
    }

    private static func admits(_ lifecycle: SessionProcessLifecycle) -> Bool {
        lifecycle.sequence >= 0
            && validTimestamp(lifecycle.observedAt)
            && (lifecycle.producerUpdatedAt.map(validTimestamp) ?? true)
            && (lifecycle.terminalAt.map(validTimestamp) ?? true)
            && (lifecycle.recentUntil.map(validTimestamp) ?? true)
    }

    private static func admits(_ omissions: SessionProcessOverviewOmissions?) -> Bool {
        guard let omissions else { return true }
        return omissions.count >= 0 && omissions.count <= 2_048
            && omissions.bytes >= 0 && omissions.bytes <= maximumEncodedBytes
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
        package let active: [SessionProcessActivity]
        package let recent: [SessionProcessActivity]
    }

    package static func sections(_ activities: [SessionProcessActivity]) -> Sections {
        let admitted = SessionProcessAdmissionPolicy.admitted(activities)
        return Sections(
            active: admitted.filter { $0.visibility == .active },
            recent: admitted.filter { $0.visibility == .recent }
        )
    }

    package static func mountedActivity(
        selected: SessionProcessActivity,
        activities: [SessionProcessActivity]
    ) -> SessionProcessActivity? {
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

    package static func precedes(_ lhs: SessionProcessActivity, _ rhs: SessionProcessActivity) -> Bool {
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
