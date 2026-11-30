import Foundation

package struct ContextUsage: Codable, Hashable, Sendable {
    package let tokens: Int?
    package let contextWindow: Int
    package let percent: Double?
}

package struct ExtensionActivityDelta: Codable, Hashable, Sendable {
    package let activity: ExtensionRunActivity
    package let liveActivityRevision: Int
    package let extensionActivityAsOf: String
}

package struct ToolDurationSampleAnchor: Hashable, Sendable {
    package let uptime: TimeInterval

    package init(uptime: TimeInterval) {
        self.uptime = uptime
    }

    package func advancing(_ milliseconds: Int, toUptime currentUptime: TimeInterval) -> Int {
        let baseline = max(0, milliseconds)
        let delta = (currentUptime - uptime) * 1_000
        guard delta.isFinite, delta > 0 else { return baseline }
        let rounded = delta.rounded()
        guard rounded < Double(Int.max - baseline) else { return Int.max }
        return baseline + Int(rounded)
    }

    package static func == (_: Self, _: Self) -> Bool { true }
    package func hash(into _: inout Hasher) {}
}

package struct RuntimeDiagnostic: Codable, Hashable, Sendable {
    package let type: String
    package let message: String
}

package struct CompactionConfiguration: Codable, Hashable, Sendable {
    let enabled: Bool
    package let reserveTokens: Int
    package let keepRecentTokens: Int
    let thinkingLevel: String
    package let instructions: String
    let source: [String: String]
    package let model: ModelRef?
    package let requestedThinkingLevel: String
    package let effectiveThinkingLevel: String?
    let reason: String?

    package init(
        enabled: Bool, reserveTokens: Int, keepRecentTokens: Int, thinkingLevel: String,
        instructions: String, source: [String: String], model: ModelRef?, requestedThinkingLevel: String,
        effectiveThinkingLevel: String?, reason: String?
    ) {
        self.enabled = enabled
        self.reserveTokens = reserveTokens
        self.keepRecentTokens = keepRecentTokens
        self.thinkingLevel = thinkingLevel
        self.instructions = instructions
        self.source = source
        self.model = model
        self.requestedThinkingLevel = requestedThinkingLevel
        self.effectiveThinkingLevel = effectiveThinkingLevel
        self.reason = reason
    }

    var isValid: Bool {
        let levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
        return (1_024...1_000_000).contains(reserveTokens)
            && (0...1_000_000).contains(keepRecentTokens)
            && (thinkingLevel == "inherit" || levels.contains(thinkingLevel))
            && levels.contains(requestedThinkingLevel)
            && (effectiveThinkingLevel.map { levels.contains($0) } ?? (model == nil))
            && instructions.utf16.count <= 4_000
            && Set(source.keys) == Set(["enabled", "reserveTokens", "keepRecentTokens", "thinkingLevel", "instructions"])
            && source.values.allSatisfy { ["session", "global", "project", "default"].contains($0) }
    }
}

package struct ComposerResourceInvocation: Codable, Equatable, Hashable, Sendable {
    package enum Source: String, Codable, Sendable { case skill, prompt, `extension` }
    static let maximumNameBytes = 512
    package static let maximumArgumentBytes = 5_000

    package let source: Source
    package let name: String
    package let arguments: String

    package var isExtensionCommand: Bool { source == .extension }

    package static let maximumMessageResources = 16

    package static func admitsMessageResources(_ resources: [ComposerResourceInvocation]) -> Bool {
        !resources.isEmpty && resources.count <= maximumMessageResources
            && resources.allSatisfy { $0.source != .extension && $0.arguments.isEmpty && $0.isTransportValid }
            && Set(resources.map { "\($0.source.rawValue):\($0.name)" }).count == resources.count
    }

    package init(source: Source, name: String, arguments: String) {
        self.source = source
        self.name = name
        self.arguments = arguments
    }
    package var isTransportValid: Bool {
        !name.isEmpty
            && name.utf8.count <= Self.maximumNameBytes
            && !name.contains(where: \.isWhitespace)
            && arguments.utf8.count <= Self.maximumArgumentBytes
            && !arguments.unicodeScalars.contains(where: { scalar in
                (scalar.value < 0x20 && ![0x09, 0x0a, 0x0d].contains(scalar.value))
                    || scalar.value == 0x7f
            })
    }
}

package enum SessionSnapshotTranscriptAdmissionPolicy {
    static let maximumItemIdentityUTF8Bytes = 512

    package static func admit(_ snapshot: SessionSnapshot) -> Bool {
        guard snapshot.forkBoundary?.admitted ?? true,
              snapshot.toolExecutions.allSatisfy(\.admitted),
              snapshot.extensionActivities?.allSatisfy(\.source.admitted) ?? true,
              snapshot.queuedItems.allSatisfy({ $0.semantic?.admitted ?? true }),
              snapshot.pendingPrompt?.semantic?.admitted ?? true,
              admitsContextWindowPolicy(snapshot),
              admitsCompactionPolicy(snapshot),
              admitsItems(snapshot.transcript),
              snapshot.streaming.map(admitsItem) ?? true,
              snapshot.activeToolSegmentId.map({
                  !$0.isEmpty && $0.utf8.count <= maximumItemIdentityUTF8Bytes
                      && snapshot.phase == .running
                      && snapshot.acceptsQueuedPrompts != false
              }) ?? true else { return false }
        switch (snapshot.transcriptStart, snapshot.transcriptTotal) {
        case (nil, nil):
            return true
        case let (start?, total?):
            guard start >= 0, total >= start else { return false }
            let (end, overflow) = start.addingReportingOverflow(snapshot.transcript.count)
            return !overflow && end == total
        default:
            return false
        }
    }

    package static func admitsPage(_ items: [TranscriptItem]) -> Bool {
        admitsItems(items)
    }

    package static func admitsItem(_ item: TranscriptItem) -> Bool {
        item.admitted && !item.id.isEmpty && item.id.utf8.count <= maximumItemIdentityUTF8Bytes
    }

    private static func admitsCompactionPolicy(_ snapshot: SessionSnapshot) -> Bool {
        guard let policy = snapshot.compactionPolicy else { return true }
        guard policy.next.isValid, policy.next.model == snapshot.model,
              (1_024...1_000_000).contains(policy.currentBudgets.reserveTokens),
              (0...1_000_000).contains(policy.currentBudgets.keepRecentTokens),
              policy.warning.map({ $0.utf8.count <= 4_096 }) ?? true else { return false }
        guard let active = policy.active else { return true }
        return active.isValid && ["manual", "threshold", "overflow"].contains(active.reason ?? "")
            && (snapshot.phase == .compacting || snapshot.phase == .retrying || snapshot.phase == .running)
    }

    private static func admitsContextWindowPolicy(_ snapshot: SessionSnapshot) -> Bool {
        guard let policy = snapshot.contextWindowPolicy else { return true }
        guard policy.model == snapshot.model,
              !policy.model.provider.isEmpty, policy.model.provider.utf8.count <= 480,
              !policy.model.id.isEmpty, policy.model.id.utf8.count <= 1_200,
              [policy.minimum, policy.maximum, policy.default, policy.effective, policy.override ?? 1].allSatisfy({ $0 > 0 }),
              ["model", "global", "project", "session"].contains(policy.source) else { return false }
        if let warning = policy.warning { return warning.utf8.count <= 4_096 }
        return true
    }

    private static func admitsItems(_ items: [TranscriptItem]) -> Bool {
        guard items.count <= SessionSnapshot.maximumTranscriptItems,
              items.allSatisfy(admitsItem) else { return false }
        return Set(items.map(\.id)).count == items.count
    }
}

package enum SessionSnapshotQueueAdmissionPolicy {
    package static func admit(_ snapshot: SessionSnapshot) -> Bool {
        let queued = snapshot.queuedItems
        guard queued.count <= SessionSnapshot.maximumQueuedMessages else { return false }
        let ids = queued.map(\.id)
        guard ids.allSatisfy({ !$0.isEmpty }), Set(ids).count == ids.count else { return false }
        guard queued.allSatisfy({ message in
            admits(
                message.resourceInvocations,
                text: message.text,
                attachmentCount: message.attachmentCount
            )
        }) else { return false }
        guard let pending = snapshot.pendingPrompt else { return true }
        return admits(
            pending.resourceInvocations,
            text: pending.text,
            attachmentCount: pending.attachmentCount
        )
    }

    private static func admits(
        _ resources: [ComposerResourceInvocation]?,
        text: String,
        attachmentCount: Int
    ) -> Bool {
        guard attachmentCount >= 0 else { return false }
        guard let resources else { return true }
        return ComposerResourceInvocation.admitsMessageResources(resources)
    }
}

package struct SessionContextPresentation: Hashable, Sendable {
    package let runtimeGeneration: String
    package let sessionID: String
    package let phase: SessionPhase
    package let configurationBlocker: SessionConfigurationBlocker
    package var configurationLockedReason: String? { configurationBlocker.message ?? (phase.isActive ? "Stop the session before changing its configuration." : nil) }
    package let operationKind: SessionOperationState.Kind?
    package let compactionQueued: Bool
    package let contextUsage: ContextUsage?
    package let stats: SessionStats
    package let lastTranscriptKind: TranscriptItem.Kind?
    package let automaticCompactionEnabled: Bool
    package let processOverview: PresentedProcessOverview?
    package let model: ModelRef?
    package let thinkingLevel: String
    package let availableThinkingLevels: [String]
    package let name: String?
    package let cwd: String
    package let diagnostics: [RuntimeDiagnostic]
    package let contextWindowPolicy: ContextWindowPolicy?
    package let archivedAt: String?

    package init(_ snapshot: SessionSnapshot) {
        runtimeGeneration = snapshot.runtimeGeneration
        sessionID = snapshot.sessionId
        phase = snapshot.phase
        configurationBlocker = snapshot.configurationBlocker
        operationKind = snapshot.operation?.kind
        compactionQueued = snapshot.compactionQueued == true
        contextUsage = snapshot.contextUsage
        stats = snapshot.stats
        lastTranscriptKind = snapshot.transcript.last?.kind
        automaticCompactionEnabled = snapshot.automaticCompactionEnabled
        processOverview = snapshot.processOverview
        model = snapshot.model
        thinkingLevel = snapshot.thinkingLevel
        availableThinkingLevels = snapshot.availableThinkingLevels
        name = snapshot.name
        cwd = snapshot.cwd
        diagnostics = snapshot.diagnostics
        contextWindowPolicy = snapshot.contextWindowPolicy
        archivedAt = snapshot.archivedAt
    }
}

package struct SessionEventEnvelope: Codable, Hashable, Sendable {
    package let runtimeGeneration: String
    package let eventSequence: Int
    package let revision: Int
    package let data: JSONValue
}

package enum SessionTreePolicy {
    static let maximumNodes = 1_000
    static let maximumStringBytes = 8_192
    static let maximumTimestampBytes = 64
    static let maximumEncodedBytes = 700_000

    package static func admit(_ nodes: [SessionTreeNode]) throws -> [SessionTreeNode] {
        guard nodes.count <= maximumNodes else { throw invalidTree() }
        var identities = Set<String>()
        identities.reserveCapacity(nodes.count)
        for node in nodes {
            guard !node.id.isEmpty,
                  node.id.utf8.count <= maximumStringBytes,
                  node.parentId.map({ !$0.isEmpty && $0.utf8.count <= maximumStringBytes }) ?? true,
                  !node.timestamp.isEmpty,
                  node.timestamp.utf8.count <= maximumTimestampBytes,
                  GatewayTimestamp.parse(node.timestamp) != nil,
                  !node.kind.isEmpty,
                  node.kind.utf8.count <= maximumStringBytes,
                  node.label.map({ !$0.isEmpty && $0.utf8.count <= maximumStringBytes }) ?? true,
                  node.preview.utf8.count <= maximumStringBytes,
                  node.bookmarkTargetId.map({ !$0.isEmpty && $0.utf8.count <= maximumStringBytes }) ?? true,
                  node.depth >= 0,
                  node.childCount >= 0,
                  identities.insert(node.id).inserted else {
                throw invalidTree()
            }
        }
        guard let encoded = try? JSONEncoder.gateway.encode(nodes),
              encoded.count <= maximumEncodedBytes else {
            throw invalidTree()
        }
        return nodes
    }

    private static func invalidTree() -> GatewayFailure {
        GatewayFailure(
            code: "invalid_response",
            message: "The session tree from the Mac is invalid or too large.",
            retryable: true,
            details: nil
        )
    }
}
