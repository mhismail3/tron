import Foundation
import TronMobileCore

enum ToolExecutionStatePolicy {
    static func newest(
        _ current: ToolExecutionState,
        _ candidate: ToolExecutionState
    ) -> ToolExecutionState {
        shouldReplace(current, with: candidate) ? mergingLiveEvidence(from: current, into: candidate) : current
    }

    static func mergingLiveEvidence(
        from current: ToolExecutionState,
        currentAnchor: ToolDurationSampleAnchor? = nil,
        into candidate: ToolExecutionState,
        candidateUptime: TimeInterval? = nil
    ) -> ToolExecutionState {
        let candidateOutput = nonempty(candidate.output)
        let output = candidateOutput ?? current.output
        let outputTruncated = candidateOutput == nil
            ? current.outputTruncated
            : (candidate.outputTruncated == true ? true : nil)
        let durationMs = reconciledDuration(
            current: current, currentAnchor: currentAnchor, candidate: candidate, candidateUptime: candidateUptime
        )
        return ToolExecutionState(
            toolCallId: candidate.toolCallId,
            toolName: candidate.toolName,
            order: candidate.order,
            status: candidate.status,
            arguments: candidate.arguments,
            partialResult: candidate.partialResult ?? current.partialResult,
            result: candidate.result ?? current.result,
            nestedCalls: candidate.nestedCalls ?? current.nestedCalls,
            output: output,
            outputTruncated: outputTruncated,
            isError: candidate.isError,
            startedAt: current.startedAt,
            updatedAt: candidate.updatedAt,
            lastProgressAt: candidate.lastProgressAt ?? current.lastProgressAt,
            completedAt: candidate.completedAt ?? current.completedAt,
            durationMs: durationMs,
            progressSequence: candidate.progressSequence,
            extensionOrigin: candidate.extensionOrigin ?? current.extensionOrigin,
            extensionActivity: candidate.extensionActivity ?? (candidate.status == .running ? current.extensionActivity : nil),
            liveActivityRevision: candidate.liveActivityRevision ?? current.liveActivityRevision,
            extensionActivityAsOf: candidate.extensionActivityAsOf ?? current.extensionActivityAsOf,
            toolSegmentId: candidate.toolSegmentId ?? current.toolSegmentId,
            groupId: candidate.groupId ?? current.groupId,
            groupIndex: candidate.groupIndex ?? current.groupIndex,
            groupCount: candidate.groupCount ?? current.groupCount,
            groupFinalized: candidate.groupFinalized ?? current.groupFinalized
        )
    }

    static func shouldReplace(
        _ current: ToolExecutionState,
        with candidate: ToolExecutionState
    ) -> Bool {
        if let currentSequence = current.progressSequence,
           let candidateSequence = candidate.progressSequence,
           currentSequence != candidateSequence {
            return candidateSequence > currentSequence
        }
        if current.updatedAt != candidate.updatedAt { return candidate.updatedAt > current.updatedAt }
        return statusRank(candidate.status) >= statusRank(current.status)
    }

    static func orderedBefore(_ left: ToolExecutionState, _ right: ToolExecutionState) -> Bool {
        if left.groupFinalized == true, right.groupFinalized == true,
           left.groupId == right.groupId,
           let leftIndex = left.groupIndex, let rightIndex = right.groupIndex,
           leftIndex != rightIndex {
            return leftIndex < rightIndex
        }
        if let leftOrder = left.order, let rightOrder = right.order, leftOrder != rightOrder {
            return leftOrder < rightOrder
        }
        if left.order != nil, right.order == nil { return true }
        if left.order == nil, right.order != nil { return false }
        return left.toolCallId < right.toolCallId
    }

    private static func reconciledDuration(
        current: ToolExecutionState,
        currentAnchor: ToolDurationSampleAnchor?,
        candidate: ToolExecutionState,
        candidateUptime: TimeInterval?
    ) -> Int? {
        var currentDuration = current.durationMs
        if current.status == .running, candidate.status == .running,
           let sampled = currentDuration, let currentAnchor, let candidateUptime {
            currentDuration = currentAnchor.advancing(sampled, toUptime: candidateUptime)
        }
        return maximumDuration(currentDuration, candidate.durationMs)
    }

    private static func maximumDuration(_ current: Int?, _ candidate: Int?) -> Int? {
        switch (current, candidate) {
        case let (current?, candidate?): Swift.max(0, Swift.max(current, candidate))
        case let (current?, nil): max(0, current)
        case let (nil, candidate?): max(0, candidate)
        case (nil, nil): nil
        }
    }

    private static func nonempty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }

    private static func statusRank(_ status: ToolExecutionState.Status) -> Int {
        switch status {
        case .running: 0
        case .completed, .failed: 1
        }
    }
}
