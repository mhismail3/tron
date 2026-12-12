import Foundation

package struct SessionHistoryPresentation: Hashable, Sendable {
    package let sessionID: String
    package let phase: SessionPhase
    package let stats: SessionStats
    package let leafEntryId: String?

    package init(_ snapshot: SessionSnapshot) {
        sessionID = snapshot.sessionId
        phase = snapshot.phase
        stats = snapshot.stats
        leafEntryId = snapshot.leafEntryId
    }
}

package struct SessionQueuePresentation: Hashable, Sendable {
    package let sessionID: String
    package let runtimeGeneration: String
    package let revision: Int
    package let items: [QueuedMessageState]

    package init(_ snapshot: SessionSnapshot) {
        sessionID = snapshot.sessionId
        runtimeGeneration = snapshot.runtimeGeneration
        revision = snapshot.queueRevision
        items = snapshot.queuedItems
    }
}

package struct SessionToolDetailSource: Hashable, Sendable {
    package let sessionID: String
    package let runtimeGeneration: String
    package let phase: SessionPhase
    package let acceptsQueuedPrompts: Bool?
    package let activeToolSegmentId: String?
    package let executions: [ToolExecutionState]
    package let durationAnchors: [String: ToolDurationSampleAnchor]
    package let canonical: [TranscriptItem]
    package let streaming: TranscriptItem?

    package init(_ snapshot: SessionSnapshot, durationAnchors: [String: ToolDurationSampleAnchor]) {
        sessionID = snapshot.sessionId
        self.durationAnchors = durationAnchors
        runtimeGeneration = snapshot.runtimeGeneration
        phase = snapshot.phase
        acceptsQueuedPrompts = snapshot.acceptsQueuedPrompts
        activeToolSegmentId = snapshot.activeToolSegmentId
        executions = snapshot.toolExecutions
        streaming = snapshot.streaming.flatMap { item in
            item.content?.contains { $0.type == .toolCall } == true ? item : nil
        }
        canonical = snapshot.transcript.suffix(SessionSnapshot.maximumTranscriptItems).filter {
            $0.role == .toolResult || $0.content?.contains { $0.type == .toolCall } == true
        }
    }
}
