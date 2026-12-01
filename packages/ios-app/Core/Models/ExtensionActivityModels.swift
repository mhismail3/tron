import Foundation

extension ExtensionRunLifecycleState {
    var isTerminal: Bool { switch self { case .completed, .failed, .stopped, .rejected: true; default: false } }
    var isCurrent: Bool { switch self { case .queued, .running, .paused: true; default: false } }
    var displayName: String { rawValue == "unknown" ? "Unknown" : rawValue.capitalized }
}

extension ExtensionRunLifecycle {
    package var isTerminal: Bool { state.isTerminal }
}

extension ExtensionRunStatus {
    var displayName: String {
        switch self {
        case .running: "Running"
        case .completed: "Completed"
        case .failed: "Failed"
        }
    }
}

extension ExtensionRunChild: Identifiable {
    var displayStateName: String { lifecycle?.displayName ?? status.displayName }
}

extension ExtensionRunActivity: Identifiable {
    package var stableID: String { activityId ?? id }
    package var isLive: Bool { lifecycle?.state.isCurrent ?? (status == .running) }
    var displayStateName: String { lifecycle?.state.displayName ?? status.displayName }
}

extension ExtensionToolOrigin {
    var admitted: Bool {
        !source.isEmpty && source.utf8.count <= 8_192
            && !source.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f })
            && owner.map({ !$0.source.isEmpty && $0.source.utf8.count <= 8_192 }) ?? true
    }
}

extension ToolExecutionState: Identifiable {
    package var id: String { toolCallId }

    package var admitted: Bool {
        guard toolSegmentId.map({ !$0.isEmpty }) ?? true, extensionOrigin?.admitted ?? true,
              extensionActivity?.source.admitted ?? true else { return false }
        let fields = [groupId != nil, groupIndex != nil, groupCount != nil, groupFinalized != nil]
        guard fields.contains(true) else { return true }
        guard fields.allSatisfy({ $0 }), let groupId, !groupId.isEmpty, let groupIndex, groupIndex >= 0,
              let groupCount, groupCount > 0, groupIndex < groupCount else { return false }
        return groupFinalized == true
    }
}

package enum ExtensionActivityAdmissionPolicy {
    static let maximumActivities = 32
    static let maximumChildren = 32
    static let maximumDescendants = 64
    static let maximumDepth = 3
    static let maximumStringBytes = 2_048
    static let maximumEncodedBytes = 256 * 1_024

    package static func admits(_ activity: ExtensionRunActivity) -> Bool {
        var descendantBudget = maximumDescendants
        guard validID(activity.id, maximum: 512),
              activity.activityId.map({ validID($0, maximum: 512) }) ?? true,
              activity.runId.map({ validID($0, maximum: 512) }) ?? true,
              validID(activity.toolCallId, maximum: maximumStringBytes),
              boundedNonEmpty(activity.title, 512),
              validTimestamp(activity.startedAt), validTimestamp(activity.updatedAt),
              validSource(activity.source),
              activity.mode.map({ bounded($0, 256) }) ?? true,
              activity.completedAt.map(validTimestamp) ?? true,
              activity.lastActivityAt.map(validTimestamp) ?? true,
              activity.currentTool.map({ bounded($0, maximumStringBytes) }) ?? true,
              activity.currentToolStartedAt.map(validTimestamp) ?? true,
              activity.currentPath.map({ bounded($0, maximumStringBytes) }) ?? true,
              activity.output.map({ bounded($0, 32 * 1_024, newlines: true) }) ?? true,
              nonnegative(activity.toolCount), nonnegative(activity.turnCount),
              nonnegative(activity.durationMs), activity.children.count <= maximumChildren else { return false }
        for child in activity.children {
            guard admits(child, depth: 0, budget: &descendantBudget) else { return false }
        }
        if let lifecycle = activity.lifecycle {
            guard lifecycle.sequence >= 0,
                  bounded(lifecycle.observedAt, 128), GatewayTimestamp.parse(lifecycle.observedAt) != nil,
                  lifecycle.producerUpdatedAt.map({ bounded($0, 128) && GatewayTimestamp.parse($0) != nil }) ?? true,
                  lifecycle.terminalAt.map({ bounded($0, 128) && GatewayTimestamp.parse($0) != nil }) ?? true,
                  lifecycle.recentUntil.map({ bounded($0, 128) && GatewayTimestamp.parse($0) != nil }) ?? true,
                  lifecycle.remainingMs.map({ $0 >= 0 }) ?? true else { return false }
        }
        var childIDs = Set<String>()
        guard activity.children.allSatisfy({ child in
            childIDs.insert(child.id).inserted
        }) else { return false }
        guard activity.encode().utf8.count <= maximumEncodedBytes else { return false }
        return true
    }

    package static func admitted(_ activities: [ExtensionRunActivity], preserving protectedIDs: Set<String> = []) -> [ExtensionRunActivity] {
        var seen = Set<String>()
        var result = activities.filter { activity in
            admits(activity) && seen.insert(activity.stableID).inserted
        }
        guard result.count > maximumActivities else { return result }
        let protected = Array(result.filter { protectedIDs.contains($0.stableID) }.prefix(maximumActivities))
        let others = result.filter { !protectedIDs.contains($0.stableID) }
        result = protected + Array(others.prefix(max(0, maximumActivities - protected.count)))
        return result
    }

    static func admitsDelta(_ delta: ExtensionActivityDelta) -> Bool {
        delta.liveActivityRevision >= 0
            && validTimestamp(delta.extensionActivityAsOf)
            && admits(delta.activity)
    }

    static func admitsToolFacts(_ tool: ToolExecutionState) -> Bool {
        guard tool.admitted, (tool.liveActivityRevision == nil) == (tool.extensionActivityAsOf == nil) else { return false }
        if let revision = tool.liveActivityRevision, revision < 0 { return false }
        if let asOf = tool.extensionActivityAsOf, !validTimestamp(asOf) { return false }
        return tool.extensionActivity != nil || (tool.liveActivityRevision == nil && tool.extensionActivityAsOf == nil)
    }

    package static func admitsSnapshotFacts(_ snapshot: SessionSnapshot) -> Bool {
        guard snapshot.liveActivityRevision >= 0, validTimestamp(snapshot.extensionActivityAsOf) else { return false }
        if let activities = snapshot.extensionActivities,
           admitted(activities).count != activities.filter(admits).count {
            return false
        }
        guard let omissions = snapshot.extensionActivityOmissions else { return true }
        return omissions.count >= 0 && omissions.count <= 2_048
            && omissions.bytes >= 0
            && omissions.bytes <= maximumEncodedBytes
    }

    private static func admits(_ owner: ExtensionOwner) -> Bool {
        validID(owner.id, maximum: 512) && boundedNonEmpty(owner.title, 512)
            && boundedNonEmpty(owner.source, maximumStringBytes)
    }

    private static func admits(_ child: ExtensionRunChild, depth: Int, budget: inout Int) -> Bool {
        guard depth < maximumDepth, validID(child.id, maximum: 512), boundedNonEmpty(child.label, 512),
              child.task.map({ bounded($0, maximumStringBytes) }) ?? true,
              child.lastActivityAt.map(validTimestamp) ?? true,
              child.currentTool.map({ bounded($0, maximumStringBytes) }) ?? true,
              child.currentToolStartedAt.map(validTimestamp) ?? true,
              child.currentPath.map({ bounded($0, maximumStringBytes) }) ?? true,
              child.output.map({ bounded($0, 32 * 1_024, newlines: true) }) ?? true,
              nonnegative(child.toolCount), nonnegative(child.turnCount), nonnegative(child.durationMs),
              (child.children ?? []).count <= maximumChildren else { return false }
        budget -= 1
        guard budget >= 0 else { return false }
        var childIDs = Set<String>()
        guard (child.children ?? []).allSatisfy({ child in childIDs.insert(child.id).inserted }) else { return false }
        for nested in child.children ?? [] {
            guard admits(nested, depth: depth + 1, budget: &budget) else { return false }
        }
        return true
    }

    private static func validID(_ value: String, maximum: Int) -> Bool {
        boundedNonEmpty(value, maximum)
    }

    private static func boundedNonEmpty(_ value: String, _ bytes: Int) -> Bool {
        !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && bounded(value, bytes)
    }

    private static func validTimestamp(_ value: String) -> Bool {
        bounded(value, 128) && GatewayTimestamp.parse(value) != nil
    }

    private static func validSource(_ source: ExtensionToolOrigin) -> Bool {
        guard boundedNonEmpty(source.source, maximumStringBytes), source.owner.map(admits) ?? true else { return false }
        return source.owner != nil || !source.source.contains(where: { $0 == "/" || $0 == "\\" })
    }

    private static func bounded(_ value: String, _ bytes: Int, newlines: Bool = false) -> Bool {
        value.utf8.count <= bytes && !value.unicodeScalars.contains { scalar in
            if scalar.value == 0x0a || scalar.value == 0x0d { return !newlines }
            return scalar.value < 0x20 || (0x7f...0x9f).contains(scalar.value)
        }
    }
    private static func nonnegative(_ value: Int?) -> Bool { value.map { $0 >= 0 } ?? true }
}
