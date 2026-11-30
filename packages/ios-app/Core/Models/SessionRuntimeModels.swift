import Foundation

package struct ExtensionActivityDelta: Hashable, Sendable {
    package let activity: ExtensionRunActivity
    package let liveActivityRevision: Int
    package let extensionActivityAsOf: String

    package static func decode(_ v: WireJSON, _ p: String = "$") throws -> Self {
        let o = try wObj(v, p)
        func field(_ key: String) throws -> WireJSON {
            guard let value = o.value(key) else { throw WireError(path: p + "." + key, message: "missing") }
            return value
        }
        return Self(activity: try ExtensionRunActivity.decode(try field("activity"), p + ".activity"),
                    liveActivityRevision: try wInt(try field("liveActivityRevision"), p + ".liveActivityRevision", nat: false),
                    extensionActivityAsOf: try wStr(try field("extensionActivityAsOf"), p + ".extensionActivityAsOf"))
    }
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

private let compactionThinkingLevels: Set<String> = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

private func admitsCompaction(reserveTokens: Int, keepRecentTokens: Int, instructions: String,
                              model: ModelRef?, effectiveThinkingLevel: Nullable<ResolvedCompactionConfigurationRequestedThinkingLevel>) -> Bool {
    (1_024...1_000_000).contains(reserveTokens) && (0...1_000_000).contains(keepRecentTokens)
        && instructions.utf16.count <= 4_000
        && (effectiveThinkingLevel.value != nil || model == nil)
}

extension ResolvedCompactionConfiguration {
    var isValid: Bool {
        admitsCompaction(reserveTokens: reserveTokens, keepRecentTokens: keepRecentTokens, instructions: instructions,
                         model: model, effectiveThinkingLevel: effectiveThinkingLevel)
    }
}

extension CompactionPolicyProjectionActive {
    var isValid: Bool {
        admitsCompaction(reserveTokens: reserveTokens, keepRecentTokens: keepRecentTokens, instructions: instructions,
                         model: model, effectiveThinkingLevel: effectiveThinkingLevel)
    }
}

extension SessionConfigurationBlocker {
    package var message: String {
        switch self {
        case .running: "Stop the session before changing its configuration."
        case .queued: "Clear or finish queued work before changing configuration."
        case .settling: "Finishing the session. Configuration will be available shortly."
        case .mutation: "Another session change is finishing."
        case .interaction: "Complete the session’s pending interaction first."
        case .unavailable: "Session configuration is temporarily unavailable."
        }
    }
}

extension SessionSnapshot {
    package static let maximumQueuedMessages = 32
    package static let maximumTranscriptItems = 512

    package var displayedQueuedMessages: [QueuedMessageState] {
        queuedItems.filter { $0.semantic?.direction != .hiddenInternal }
    }
}

extension ResourceInvocation {
    var isTransportValid: Bool { ComposerResourceInvocation(self).isTransportValid }

    package init(_ invocation: ComposerResourceInvocation) {
        self.init(source: ResourceInvocationSource(rawValue: invocation.source.rawValue)!, name: invocation.name, arguments: invocation.arguments)
    }
}

extension SessionTranscriptDelta {
    package static let maximumReplacements = 16

    package static func validated(_ v: WireJSON, _ p: String) throws -> Self {
        func keys(_ value: WireJSON?) -> Set<String> {
            guard case .object(let object)? = value else { return [] }
            return Set(object.entries.map(\.0))
        }
        guard keys(v) == ["cut", "replaced", "snapshot"],
              case .object(let object) = v,
              keys(object.value("cut")) == ["baseTranscriptStart", "baseLeafEntryId", "transcriptStart"],
              case .array(let replaced)? = object.value("replaced"), replaced.count <= maximumReplacements,
              replaced.allSatisfy({ keys($0) == ["index", "item"] }) else {
            throw WireError(path: p, message: "session.transcriptDelta has an invalid shape")
        }
        return try decode(v, p)
    }

    package func applied(to current: SessionSnapshot) -> SessionSnapshot? {
        let baseTotal = snapshot.transcriptStart, total = snapshot.transcriptTotal, currentStart = current.transcriptStart
        guard current.sessionId == snapshot.sessionId,
              current.runtimeGeneration == snapshot.runtimeGeneration,
              currentStart == cut.baseTranscriptStart,
              current.transcriptTotal == baseTotal,
              currentStart + current.transcript.count == baseTotal,
              current.leafEntryId == cut.baseLeafEntryId.value,
              cut.transcriptStart >= cut.baseTranscriptStart,
              cut.transcriptStart <= baseTotal,
              replaced.count <= Self.maximumReplacements,
              baseTotal + snapshot.transcript.count == total else { return nil }
        var retained = Array(current.transcript.dropFirst(cut.transcriptStart - cut.baseTranscriptStart))
        for replacement in replaced {
            let (offset, overflow) = replacement.index.subtractingReportingOverflow(cut.transcriptStart)
            guard !overflow, offset >= 0, offset < retained.count,
                  retained[offset].id == replacement.item.id else { return nil }
            retained[offset] = replacement.item
        }
        var next = snapshot
        next.transcript = retained + snapshot.transcript
        next.transcriptStart = cut.transcriptStart
        return next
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

    package init(_ invocation: ResourceInvocation) {
        self.init(source: Source(rawValue: invocation.source.rawValue)!, name: invocation.name, arguments: invocation.arguments)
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
        let start = snapshot.transcriptStart, total = snapshot.transcriptTotal
        guard start >= 0, total >= start else { return false }
        let (end, overflow) = start.addingReportingOverflow(snapshot.transcript.count)
        return !overflow && end == total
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
        return active.isValid
            && (snapshot.phase == .compacting || snapshot.phase == .retrying || snapshot.phase == .running)
    }

    private static func admitsContextWindowPolicy(_ snapshot: SessionSnapshot) -> Bool {
        guard let policy = snapshot.contextWindowPolicy else { return true }
        guard policy.model == snapshot.model,
              !policy.model.provider.isEmpty, policy.model.provider.utf8.count <= 480,
              !policy.model.id.isEmpty, policy.model.id.utf8.count <= 1_200,
              [policy.minimum, policy.maximum, policy.default, policy.effective, policy.override.value ?? 1].allSatisfy({ $0 > 0 }) else { return false }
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
        _ resources: [ResourceInvocation]?,
        text: String,
        attachmentCount: Int
    ) -> Bool {
        guard attachmentCount >= 0 else { return false }
        guard let resources else { return true }
        return !resources.isEmpty && resources.count <= ComposerResourceInvocation.maximumMessageResources
            && resources.allSatisfy { $0.source != .extension && $0.arguments.isEmpty && $0.isTransportValid }
            && Set(resources.map { "\($0.source.rawValue):\($0.name)" }).count == resources.count
    }
}

package struct SessionContextPresentation: Hashable, Sendable {
    package let runtimeGeneration: String
    package let sessionID: String
    package let phase: SessionPhase
    package let configurationBlocker: SessionConfigurationBlocker?
    package var configurationLockedReason: String? { configurationBlocker?.message ?? (phase.isActive ? "Stop the session before changing its configuration." : nil) }
    package let operationKind: SessionOperationStateKind?
    package let compactionQueued: Bool
    package let contextUsage: SessionSnapshotContextUsage?
    package let stats: SessionStats
    package let lastTranscriptKind: TranscriptItem.Kind?
    package let automaticCompactionEnabled: Bool
    package let processOverview: SessionProcessOverview?
    package let model: ModelRef?
    package let thinkingLevel: String
    package let availableThinkingLevels: [String]
    package let name: String?
    package let cwd: String
    package let diagnostics: [SessionSnapshotDiagnosticsItem]
    package let contextWindowPolicy: ContextWindowPolicy?
    package let archivedAt: String?

    package init(_ snapshot: SessionSnapshot) {
        runtimeGeneration = snapshot.runtimeGeneration
        sessionID = snapshot.sessionId
        phase = snapshot.phase
        configurationBlocker = snapshot.configurationBlocker.value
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
                  node.parentId.value.map({ !$0.isEmpty && $0.utf8.count <= maximumStringBytes }) ?? true,
                  !node.timestamp.isEmpty,
                  node.timestamp.utf8.count <= maximumTimestampBytes,
                  GatewayTimestamp.parse(node.timestamp) != nil,
                  node.label.map({ !$0.isEmpty && $0.utf8.count <= maximumStringBytes }) ?? true,
                  node.preview.utf8.count <= maximumStringBytes,
                  node.bookmarkTargetId.map({ !$0.isEmpty && $0.utf8.count <= maximumStringBytes }) ?? true,
                  node.depth >= 0,
                  node.childCount >= 0,
                  identities.insert(node.id).inserted else {
                throw invalidTree()
            }
        }
        guard nodes.reduce(2, { $0 + $1.encode().utf8.count + 1 }) <= maximumEncodedBytes + 1 else {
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
