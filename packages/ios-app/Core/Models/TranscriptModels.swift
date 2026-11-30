import Foundation

extension ContentPart {
    package init(
        id: String,
        ordinal: Int,
        thinkingRunOrdinal: Int?,
        type: Kind,
        text: String?,
        attachment: Attachment?,
        redacted: Bool?,
        mimeType: String?,
        blobId: String?,
        toolCallId: String?,
        name: String?,
        arguments: JSONValue?
    ) {
        self.id = id
        self.ordinal = ordinal
        self.thinkingRunOrdinal = thinkingRunOrdinal
        self.type = type
        self.text = text
        self.attachment = attachment
        self.redacted = redacted
        self.mimeType = mimeType
        self.blobId = blobId
        self.toolCallId = toolCallId
        self.name = name
        label = nil
        self.arguments = arguments
        toolSegmentId = nil
        groupId = nil
        groupIndex = nil
        groupCount = nil
        groupFinalized = nil
    }
}

extension ContentPart {
    var admitted: Bool {
        if type == .thinking, thinkingRunOrdinal == nil { return false }
        if let toolSegmentId, type != .toolCall || toolSegmentId.isEmpty { return false }
        let identityFieldsPresent = [groupId != nil, groupIndex != nil, groupCount != nil]
        if identityFieldsPresent.contains(true) || groupFinalized == true {
            guard type == .toolCall, identityFieldsPresent.allSatisfy({ $0 }),
                  let groupId, !groupId.isEmpty, let groupIndex, groupIndex >= 0,
                  let groupCount, groupCount > 0, groupIndex < groupCount, groupFinalized == true else { return false }
        } else if groupFinalized == false, type != .toolCall {
            return false
        }
        return true
    }
}

private protocol TranscriptPayload: Codable, Hashable, Sendable {
    var id: String { get }
    var parentId: String? { get }
    var timestamp: String { get }
}

package enum ChatSemanticVisibility: String, Codable, Sendable { case visible, hidden }

private func admitsSemanticString(_ value: String, maximumBytes: Int) -> Bool {
    !value.isEmpty && value.utf8.count <= maximumBytes
        && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
}

package struct MessageTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    package let role: TranscriptItem.Role
    let presentationId: String
    package let content: [ContentPart]
    let provider: String?
    let modelId: String?
    package let thinkingLevel: String?
    let stopReason: String?
    let errorMessage: String?
    let errorInfo: UpstreamErrorInfo?
    package let toolCallId: String?
    let toolName: String?
    let toolLabel: String?
    let isError: Bool?
    package let nestedCalls: JSONValue?
    package let details: JSONValue?
    let display: DisplayProjection?
    package let usage: JSONValue?
    let startedAt: String?
    let completedAt: String?
    let durationMs: Int?
    let lastProgressAt: String?
    let progressSequence: Int?
    let toolSegmentId: String?
    let semantic: ChatSemanticMetadata?
    var extensionOrigin: ExtensionToolOrigin? = nil

    package init(
        id: String, parentId: String?, timestamp: String, kind: TranscriptItem.Kind, role: TranscriptItem.Role,
        presentationId: String, content: [ContentPart], provider: String? = nil, modelId: String? = nil,
        thinkingLevel: String? = nil, stopReason: String? = nil, errorMessage: String? = nil, errorInfo: UpstreamErrorInfo? = nil, toolCallId: String? = nil, toolName: String? = nil,
        toolLabel: String? = nil, isError: Bool? = nil, nestedCalls: JSONValue? = nil, details: JSONValue? = nil,
        display: DisplayProjection? = nil, usage: JSONValue? = nil, startedAt: String? = nil,
        completedAt: String? = nil, durationMs: Int? = nil, lastProgressAt: String? = nil,
        progressSequence: Int? = nil, toolSegmentId: String? = nil,
        semantic: ChatSemanticMetadata? = nil,
        extensionOrigin: ExtensionToolOrigin? = nil
    ) {
        self.id = id; self.parentId = parentId; self.timestamp = timestamp; self.kind = kind; self.role = role
        self.presentationId = presentationId; self.content = content; self.provider = provider; self.modelId = modelId
        self.thinkingLevel = thinkingLevel
        self.stopReason = stopReason; self.errorMessage = errorMessage; self.errorInfo = errorInfo; self.toolCallId = toolCallId; self.toolName = toolName
        self.toolLabel = toolLabel; self.isError = isError; self.nestedCalls = nestedCalls
        self.details = details; self.display = display
        self.usage = usage; self.startedAt = startedAt; self.completedAt = completedAt
        self.durationMs = durationMs; self.lastProgressAt = lastProgressAt; self.progressSequence = progressSequence
        self.toolSegmentId = toolSegmentId
        self.semantic = semantic
        self.extensionOrigin = extensionOrigin
    }
}

package struct BashTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let command: String
    let output: String
    let exitCode: Int?
    let cancelled: Bool
    let truncated: Bool
    let fullOutputPath: String?
    let excludeFromContext: Bool?
    let startedAt: String?
    let completedAt: String?
    let durationMs: Int?

    package init(
        id: String, parentId: String?, timestamp: String, kind: TranscriptItem.Kind,
        command: String, output: String, exitCode: Int?, cancelled: Bool, truncated: Bool,
        fullOutputPath: String?, excludeFromContext: Bool?, startedAt: String?, completedAt: String?,
        durationMs: Int?
    ) {
        self.id = id
        self.parentId = parentId
        self.timestamp = timestamp
        self.kind = kind
        self.command = command
        self.output = output
        self.exitCode = exitCode
        self.cancelled = cancelled
        self.truncated = truncated
        self.fullOutputPath = fullOutputPath
        self.excludeFromContext = excludeFromContext
        self.startedAt = startedAt
        self.completedAt = completedAt
        self.durationMs = durationMs
    }
}

package struct CustomMessageTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let customType: String
    let content: [ContentPart]
    let details: JSONValue?
    let semantic: ChatSemanticMetadata?
}

package struct CustomEntryTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let customType: String
    let data: JSONValue?
    let semantic: ChatSemanticMetadata?
}

package struct SummaryTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let presentationId: String?
    let summary: String
    let tokensBefore: Int?
    let details: JSONValue?
    let usage: JSONValue?
    let fromHook: Bool?

    package init(
        id: String, parentId: String?, timestamp: String, kind: TranscriptItem.Kind,
        presentationId: String?, summary: String, tokensBefore: Int?, details: JSONValue?,
        usage: JSONValue?, fromHook: Bool?
    ) {
        self.id = id
        self.parentId = parentId
        self.timestamp = timestamp
        self.kind = kind
        self.presentationId = presentationId
        self.summary = summary
        self.tokensBefore = tokensBefore
        self.details = details
        self.usage = usage
        self.fromHook = fromHook
    }
}

package struct ModelChangeTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let modelRef: ModelRef
}

package struct ThinkingChangeTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let level: String

    package init(id: String, parentId: String?, timestamp: String, kind: TranscriptItem.Kind, level: String) {
        self.id = id
        self.parentId = parentId
        self.timestamp = timestamp
        self.kind = kind
        self.level = level
    }
}

package struct LabelTranscriptItem: TranscriptPayload {
    let id: String
    let parentId: String?
    let timestamp: String
    let kind: TranscriptItem.Kind
    let targetId: String
    let label: String?

    package init(
        id: String, parentId: String?, timestamp: String, kind: TranscriptItem.Kind,
        targetId: String, label: String?
    ) {
        self.id = id
        self.parentId = parentId
        self.timestamp = timestamp
        self.kind = kind
        self.targetId = targetId
        self.label = label
    }
}
