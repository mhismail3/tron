import Foundation

private func admitsSemanticString(_ value: String, maximumBytes: Int) -> Bool {
    !value.isEmpty && value.utf8.count <= maximumBytes
        && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
}

extension ChatOrigin {
    var admitted: Bool {
        ownerId.map({ admitsSemanticString($0, maximumBytes: 256) }) ?? true
            && title.map({ admitsSemanticString($0, maximumBytes: 512) }) ?? true
    }
}

extension ChatSemanticMetadata {
    var admitted: Bool {
        sequence >= 0 && origin.admitted
            && submittedText.map({ $0.utf8.count <= 192 * 1_024 }) ?? true
            && invocationId.map({ admitsSemanticString($0, maximumBytes: 256) }) ?? true
            && operationId.map({ admitsSemanticString($0, maximumBytes: 256) }) ?? true
            && resourceInvocations.map({ !$0.isEmpty && $0.count <= ComposerResourceInvocation.maximumMessageResources
                && $0.allSatisfy(\.isTransportValid) }) ?? true
    }
}

extension TranscriptForkBoundary {
    package var admitted: Bool { !inheritedAnchorId.isEmpty && inheritedAnchorId.utf8.count <= 512 && gapOrdinal >= 0 }
}

extension DisplayProjection: Identifiable {
    package var id: String { displayId }

    package var admitted: Bool {
        let expected = DisplayPresentationPolicy.eligibleSurfaces(for: kind, artifactSize: artifact?.size)
        let hasOneSource = [artifact != nil, remoteURL != nil, liveView != nil].filter { $0 }.count == 1
        guard revision == 1,
              Self.admits(displayId, minimum: 1, maximum: 200),
              Self.admits(title, minimum: 1, maximum: 256),
              caption.map({ Self.admits($0, minimum: 1, maximum: 4_096) }) ?? true,
              Self.admits(altText, minimum: 1, maximum: 2_048),
              Self.admits(fallbackText, minimum: 1, maximum: 4_096),
              eligibleSurfaces == expected,
              hasOneSource,
              (liveView != nil) == kind.isLive,
              liveView.map({ $0.isValid && $0.isNative == (kind == .nativeLive) }) ?? true else { return false }
        if let artifact {
            guard Self.admits(artifact.id, minimum: 1, maximum: 200),
                  UUID(uuidString: artifact.id) != nil,
                  Self.admits(artifact.name, minimum: 1, maximum: 160),
                  !artifact.name.contains("/"), !artifact.name.contains("\\"),
                  Self.admits(artifact.mimeType, minimum: 1, maximum: 200),
                  artifact.size > 0, artifact.size <= DisplayPresentationPolicy.maximumArtifactBytes,
                  artifact.kind.rawValue == kind.rawValue,
                  kind != .webpage, kind != .hls else { return false }
        }
        if let markdownImages {
            guard kind == .markdown, (1...16).contains(markdownImages.count),
                  Set(markdownImages.map(\.destination)).count == markdownImages.count,
                  markdownImages.allSatisfy({ image in
                      let artifact = image.artifact
                      return Self.admits(image.destination, minimum: 1, maximum: 4_096)
                          && UUID(uuidString: artifact.id) != nil
                          && Self.admits(artifact.name, minimum: 1, maximum: 160)
                          && !artifact.name.contains("/") && !artifact.name.contains("\\")
                          && Self.admits(artifact.mimeType, minimum: 1, maximum: 200)
                          && artifact.kind == .image && artifact.size > 0 && artifact.size <= 25 * 1_024 * 1_024
                  }),
                  markdownImages.reduce(0, { $0 + $1.artifact.size }) <= 25 * 1_024 * 1_024 else { return false }
        }
        if let remoteURL {
            guard (kind == .webpage || kind == .hls),
                  Self.admits(remoteURL, minimum: 1, maximum: 8_192),
                  DisplayRemoteURLPolicy.admits(remoteURL) else { return false }
        }
        return true
    }

    private static func admits(_ value: String, minimum: Int, maximum: Int) -> Bool {
        let bytes = value.utf8.count
        return bytes >= minimum && bytes <= maximum
            && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
    }
}

extension ContentPart: Identifiable {
    package enum Kind: String, Sendable { case text, thinking, image, toolCall }

    package var type: Kind {
        switch self {
        case .text: .text
        case .thinking: .thinking
        case .image: .image
        case .toolCall: .toolCall
        }
    }

    package var id: String {
        switch self {
        case let .text(x, _, _, _),
             let .thinking(x, _, _, _, _),
             let .image(x, _, _, _),
             let .toolCall(x, _, _, _, _, _, _, _, _, _, _): x
        }
    }
    package var ordinal: Int {
        switch self {
        case let .text(_, x, _, _),
             let .thinking(_, x, _, _, _),
             let .image(_, x, _, _),
             let .toolCall(_, x, _, _, _, _, _, _, _, _, _): x
        }
    }
    package var text: String? {
        switch self {
        case let .text(_, _, x, _),
             let .thinking(_, _, _, x, _): x
        default: nil
        }
    }
    package var attachment: ContentPartTextAttachment? {
        switch self {
        case let .text(_, _, _, x): x
        default: nil
        }
    }
    package var thinkingRunOrdinal: Int? {
        switch self {
        case let .thinking(_, _, x, _, _): x
        default: nil
        }
    }
    package var redacted: Bool? {
        switch self {
        case let .thinking(_, _, _, _, x): x
        default: nil
        }
    }
    package var mimeType: String? {
        switch self {
        case let .image(_, _, x, _): x
        default: nil
        }
    }
    package var blobId: String? {
        switch self {
        case let .image(_, _, _, x): x
        default: nil
        }
    }
    package var toolCallId: String? {
        switch self {
        case let .toolCall(_, _, x, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var name: String? {
        switch self {
        case let .toolCall(_, _, _, x, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var label: String? {
        switch self {
        case let .toolCall(_, _, _, _, x, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var arguments: JsonValue? {
        switch self {
        case let .toolCall(_, _, _, _, _, x, _, _, _, _, _): x
        default: nil
        }
    }
    package var toolSegmentId: String? {
        switch self {
        case let .toolCall(_, _, _, _, _, _, x, _, _, _, _): x
        default: nil
        }
    }
    package var groupId: String? {
        switch self {
        case let .toolCall(_, _, _, _, _, _, _, x, _, _, _): x
        default: nil
        }
    }
    package var groupIndex: Int? {
        switch self {
        case let .toolCall(_, _, _, _, _, _, _, _, x, _, _): x
        default: nil
        }
    }
    package var groupCount: Int? {
        switch self {
        case let .toolCall(_, _, _, _, _, _, _, _, _, x, _): x
        default: nil
        }
    }
    package var groupFinalized: Bool? {
        switch self {
        case let .toolCall(_, _, _, _, _, _, _, _, _, _, x): x
        default: nil
        }
    }

    var admitted: Bool {
        guard toolSegmentId.map({ !$0.isEmpty }) ?? true else { return false }
        guard let groupId else { return groupIndex == nil && groupCount == nil && groupFinalized != true }
        guard !groupId.isEmpty, let groupIndex, groupIndex >= 0,
              let groupCount, groupCount > 0, groupIndex < groupCount else { return false }
        return groupFinalized == true
    }
}

extension TranscriptItem: Identifiable {
    package enum Kind: String, Sendable {
        case message, bash, customMessage, customEntry, compaction, branchSummary, modelChange, thinkingChange, label
    }

    package var kind: Kind {
        switch self {
        case .message: .message
        case .bash: .bash
        case .customMessage: .customMessage
        case .customEntry: .customEntry
        case .compaction: .compaction
        case .branchSummary: .branchSummary
        case .modelChange: .modelChange
        case .thinkingChange: .thinkingChange
        case .label: .label
        }
    }

    package var parentId: String? {
        switch self {
        case let .message(_, p, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .bash(_, p, _, _, _, _, _, _, _, _, _, _, _, _), let .customMessage(_, p, _, _, _, _, _, _),
             let .customEntry(_, p, _, _, _, _), let .compaction(_, p, _, _, _, _, _, _, _, _),
             let .branchSummary(_, p, _, _, _, _, _, _, _, _), let .modelChange(_, p, _, _, _),
             let .thinkingChange(_, p, _, _, _), let .label(_, p, _, _, _, _): p.value
        }
    }

    package var presentationId: String {
        switch self {
        case let .message(_, _, _, _, _, presentationId, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): presentationId
        case let .compaction(id, _, _, _, presentationId, _, _, _, _, _), let .branchSummary(id, _, _, _, presentationId, _, _, _, _, _): presentationId ?? id
        default: id
        }
    }

    package var text: String {
        content?.compactMap { part in
            if case let .text(_, _, text, attachment) = part, attachment == nil { return text }
            return nil
        }.joined() ?? summary ?? output ?? ""
    }

    package var id: String {
        switch self {
        case let .message(x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .bash(x, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .customMessage(x, _, _, _, _, _, _, _),
             let .customEntry(x, _, _, _, _, _),
             let .compaction(x, _, _, _, _, _, _, _, _, _),
             let .branchSummary(x, _, _, _, _, _, _, _, _, _),
             let .modelChange(x, _, _, _, _),
             let .thinkingChange(x, _, _, _, _),
             let .label(x, _, _, _, _, _): x
        }
    }
    package var timestamp: String {
        switch self {
        case let .message(_, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .bash(_, _, x, _, _, _, _, _, _, _, _, _, _, _),
             let .customMessage(_, _, x, _, _, _, _, _),
             let .customEntry(_, _, x, _, _, _),
             let .compaction(_, _, x, _, _, _, _, _, _, _),
             let .branchSummary(_, _, x, _, _, _, _, _, _, _),
             let .modelChange(_, _, x, _, _),
             let .thinkingChange(_, _, x, _, _),
             let .label(_, _, x, _, _, _): x
        }
    }
    package var semantic: ChatSemanticMetadata? {
        switch self {
        case let .message(_, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .bash(_, _, _, x, _, _, _, _, _, _, _, _, _, _),
             let .customMessage(_, _, _, x, _, _, _, _),
             let .customEntry(_, _, _, x, _, _),
             let .compaction(_, _, _, x, _, _, _, _, _, _),
             let .branchSummary(_, _, _, x, _, _, _, _, _, _),
             let .modelChange(_, _, _, x, _),
             let .thinkingChange(_, _, _, x, _),
             let .label(_, _, _, x, _, _): x
        }
    }
    package var role: TranscriptItemMessageRole? {
        switch self {
        case let .message(_, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var content: [ContentPart]? {
        switch self {
        case let .message(_, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .customMessage(_, _, _, _, _, x, _, _): x
        default: nil
        }
    }
    package var provider: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var modelId: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var thinkingLevel: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var stopReason: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var errorMessage: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var errorInfo: UpstreamErrorInfo? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var toolCallId: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var toolName: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var toolLabel: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var isError: Bool? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var nestedCalls: NestedToolCallsProjection? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var details: JsonValue? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _, _),
             let .customMessage(_, _, _, _, _, _, x, _),
             let .compaction(_, _, _, _, _, _, _, x, _, _),
             let .branchSummary(_, _, _, _, _, _, _, x, _, _): x
        default: nil
        }
    }
    package var view: ToolView? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _),
             let .customMessage(_, _, _, _, _, _, _, x): x
        default: nil
        }
    }
    package var display: DisplayProjection? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var usage: JsonValue? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _, _),
             let .compaction(_, _, _, _, _, _, _, _, x, _),
             let .branchSummary(_, _, _, _, _, _, _, _, x, _): x
        default: nil
        }
    }
    package var startedAt: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _, _),
             let .bash(_, _, _, _, _, _, _, _, _, _, _, x, _, _): x
        default: nil
        }
    }
    package var completedAt: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _, _),
             let .bash(_, _, _, _, _, _, _, _, _, _, _, _, x, _): x
        default: nil
        }
    }
    package var durationMs: Int? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _, _),
             let .bash(_, _, _, _, _, _, _, _, _, _, _, _, _, x): x
        default: nil
        }
    }
    package var lastProgressAt: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var progressSequence: Int? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var extensionOrigin: ExtensionToolOrigin? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _, _): x
        default: nil
        }
    }
    package var toolSegmentId: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _, _): x
        default: nil
        }
    }
    package var groupId: String? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _, _): x
        default: nil
        }
    }
    package var groupIndex: Int? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _, _): x
        default: nil
        }
    }
    package var groupCount: Int? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x, _): x
        default: nil
        }
    }
    package var groupFinalized: Bool? {
        switch self {
        case let .message(_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, x): x
        default: nil
        }
    }
    package var command: String? {
        switch self {
        case let .bash(_, _, _, _, x, _, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var output: String? {
        switch self {
        case let .bash(_, _, _, _, _, x, _, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var exitCode: Int? {
        switch self {
        case let .bash(_, _, _, _, _, _, x, _, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var cancelled: Bool? {
        switch self {
        case let .bash(_, _, _, _, _, _, _, x, _, _, _, _, _, _): x
        default: nil
        }
    }
    package var truncated: Bool? {
        switch self {
        case let .bash(_, _, _, _, _, _, _, _, x, _, _, _, _, _): x
        default: nil
        }
    }
    package var fullOutputPath: String? {
        switch self {
        case let .bash(_, _, _, _, _, _, _, _, _, x, _, _, _, _): x
        default: nil
        }
    }
    package var excludeFromContext: Bool? {
        switch self {
        case let .bash(_, _, _, _, _, _, _, _, _, _, x, _, _, _): x
        default: nil
        }
    }
    package var customType: String? {
        switch self {
        case let .customMessage(_, _, _, _, x, _, _, _),
             let .customEntry(_, _, _, _, x, _): x
        default: nil
        }
    }
    package var customData: JsonValue? {
        switch self {
        case let .customEntry(_, _, _, _, _, x): x
        default: nil
        }
    }
    package var summary: String? {
        switch self {
        case let .compaction(_, _, _, _, _, x, _, _, _, _),
             let .branchSummary(_, _, _, _, _, x, _, _, _, _): x
        default: nil
        }
    }
    package var tokensBefore: Int? {
        switch self {
        case let .compaction(_, _, _, _, _, _, x, _, _, _),
             let .branchSummary(_, _, _, _, _, _, x, _, _, _): x
        default: nil
        }
    }
    package var fromHook: Bool? {
        switch self {
        case let .compaction(_, _, _, _, _, _, _, _, _, x),
             let .branchSummary(_, _, _, _, _, _, _, _, _, x): x
        default: nil
        }
    }
    package var modelRef: ModelRef? {
        switch self {
        case let .modelChange(_, _, _, _, x): x
        default: nil
        }
    }
    package var level: String? {
        switch self {
        case let .thinkingChange(_, _, _, _, x): x
        default: nil
        }
    }
    package var targetId: String? {
        switch self {
        case let .label(_, _, _, _, x, _): x
        default: nil
        }
    }
    package var label: String? {
        switch self {
        case let .label(_, _, _, _, _, x): x
        default: nil
        }
    }

    package var admitted: Bool {
        switch self {
        case .message:
            guard !presentationId.isEmpty, Self.admits(content ?? []),
                  semantic?.admitted ?? true, extensionOrigin?.admitted ?? true,
                  toolSegmentId.map({ role == .toolResult && !$0.isEmpty }) ?? true else { return false }
            guard let display = display else { return true }
            return display.admitted && role == .toolResult
                && (toolName == "display" || (toolName == "agent_browser" && display.kind == .browserLive))
        case .customMessage: return Self.admits(content ?? []) && semantic?.admitted ?? true
        case .customEntry: return semantic?.admitted ?? true
        case let .compaction(_, _, _, _, presentationId, _, _, _, _, _), let .branchSummary(_, _, _, _, presentationId, _, _, _, _, _): return presentationId.map({ !$0.isEmpty && $0.utf8.count <= 200 }) ?? true
        default: return true
        }
    }

    private static func admits(_ content: [ContentPart]) -> Bool {
        let ordinals = content.map(\.ordinal)
        return content.allSatisfy(\.admitted) && ordinals.allSatisfy({ $0 >= 0 }) && Set(ordinals).count == ordinals.count
            && content.allSatisfy({ ($0.thinkingRunOrdinal ?? 0) >= 0 }) && validToolGroups(in: content)
    }

    private static func validToolGroups(in content: [ContentPart]) -> Bool {
        let grouped = Dictionary(grouping: content.compactMap { part in
            part.groupId == nil ? nil : part
        }, by: { $0.groupId! })
        for parts in grouped.values {
            guard let expectedCount = parts.first?.groupCount,
                  parts.allSatisfy({ $0.groupCount == expectedCount && $0.toolSegmentId == parts.first?.toolSegmentId }),
                  parts.count == expectedCount,
                  Set(parts.compactMap(\.groupIndex)) == Set(0..<expectedCount) else { return false }
            let positions = parts.compactMap { part in
                content.firstIndex(where: { $0.id == part.id })
            }
            guard let first = positions.min(), positions.count == expectedCount,
                  positions.sorted() == Array(first..<(first + expectedCount)) else { return false }
        }
        return true
    }
}
