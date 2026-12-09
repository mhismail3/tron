import SwiftUI
import TronMobileCore

private struct ChatMessageGrowthIdentity: Equatable, Sendable {
    let partCount: Int
    let lastPartID: String?
    let textUTF16Length: Int
    let thinkingSegmentCount: Int
    let errorUTF16Length: Int
    let showsFooter: Bool

    init(parts: [ChatMessagePart], errorMessage: String?, showsFooter: Bool) {
        partCount = parts.count
        lastPartID = parts.last?.id
        textUTF16Length = parts.reduce(into: 0) { total, part in
            let addition = switch part {
            case .content(let content):
                content.text?.utf16.count ?? 0
            case .thinking(let run):
                run.segments.reduce(into: 0) { count, segment in
                    count = Self.addingWithoutOverflow(count, segment.text.utf16.count)
                }
            }
            total = Self.addingWithoutOverflow(total, addition)
        }
        thinkingSegmentCount = parts.reduce(into: 0) { total, part in
            guard case .thinking(let run) = part else { return }
            total = Self.addingWithoutOverflow(total, run.segments.count)
        }
        errorUTF16Length = errorMessage?.utf16.count ?? 0
        self.showsFooter = showsFooter
    }

    private static func addingWithoutOverflow(_ lhs: Int, _ rhs: Int) -> Int {
        lhs > Int.max - rhs ? Int.max : lhs + rhs
    }
}

enum UserPromptPresentationPolicy {
    static func visibleText(_ text: String?, hasAttachments: Bool = false) -> String? {
        guard let text,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !(hasAttachments && ChatAttachmentEnvelopePolicy.isBounded(text)) else { return nil }
        return text
    }
}

enum AutomationPromptPresentationPolicy {
    static let originTitle = "Automation"
    static let operationNamespace = "automation:"

    static func visibleText(_ item: TranscriptItem) -> String? {
        UserPromptPresentationPolicy.visibleText(
            item.text
        )
    }

    static func admits(_ item: TranscriptItem) -> Bool {
        guard item.kind == .message,
              item.role == .user,
              let semantic = item.semantic,
              semantic.direction == .inboundContext,
              semantic.contextEffect == .modelInput,
              semantic.delivery == .stored,
              semantic.visibility == .visible,
              semantic.kind == .prompt || semantic.kind == .resourcePrompt,
              semantic.origin.kind == .gateway,
              semantic.origin.confidence == .boundary,
              let ownerId = semantic.origin.ownerId,
              UUID(uuidString: ownerId) != nil,
              let invocationId = semantic.invocationId,
              UUID(uuidString: invocationId) != nil,
              let operationId = semantic.operationId,
              operationId.hasPrefix(operationNamespace),
              UUID(uuidString: String(operationId.dropFirst(operationNamespace.count))) != nil else { return false }
        return true
    }
}

enum TranscriptRowPresentationPolicy {
    static func rendersRow(for item: TranscriptItem) -> Bool {
        switch item.kind {
        case .message, .bash, .customMessage: true
        case .customEntry: item.semantic?.kind == .command
        case .compaction, .branchSummary, .modelChange, .thinkingChange, .label: false
        }
    }
}

private struct ChatProvidersKey: EnvironmentKey {
    static let defaultValue: [String: ProviderSummary] = [:]
}

extension EnvironmentValues {
    var chatProviders: [String: ProviderSummary] {
        get { self[ChatProvidersKey.self] }
        set { self[ChatProvidersKey.self] = newValue }
    }
}

enum ChatModelAttribution {
    static func providerName(_ provider: String, providers: [String: ProviderSummary]) -> String {
        providers[provider]?.displayName ?? ModelDisplayFormatting.provider(provider)
    }

    static func reference(_ model: ModelRef, providers: [String: ProviderSummary]) -> String {
        "\(providerName(model.provider, providers: providers)) / \(model.displayName)"
    }

    static func text(provider: String, model: String, thinkingLevel: String?, providers: [String: ProviderSummary]) -> String {
        let physical = reference(ModelRef(provider: provider, id: model), providers: providers)
        guard let thinkingLevel, !thinkingLevel.isEmpty else { return physical }
        return "\(physical) · \(ThinkingLevelPresentation.title(thinkingLevel))"
    }
}

private struct ModelAttributionFooter: View {
    @Environment(\.chatProviders) private var providers
    let provider: String
    let model: String
    let thinkingLevel: String?

    var body: some View {
        Text(ChatModelAttribution.text(provider: provider, model: model, thinkingLevel: thinkingLevel,
                                       providers: providers))
            .font(TronFont.mono(10))
            .foregroundStyle(Color.tronTextSecondary)
    }
}

struct TranscriptRow: View, Equatable {
    let item: TranscriptItem
    var streaming = false
    var toolResults: [String: TranscriptItem] = [:]
    var rendersToolCalls = true
    var projectedMessageParts: [ChatMessagePart]? = nil
    var preparedText: ChatTextPreparationSnapshot = .empty
    var showsMessageFooter = true

    var body: some View {
        VStack(alignment: isTrailingSessionMessage ? .trailing : .leading, spacing: 4) {
            switch item.kind {
            case .message:
                if item.role == .assistant {
                    ChatIncrementalContentGrowthHost(
                        identity: ChatMessageGrowthIdentity(
                            parts: displayedMessageParts,
                            errorMessage: item.errorMessage,
                            showsFooter: showsMessageFooter
                        ),
                        streaming: streaming
                    ) {
                        message
                    }
                } else {
                    message
                }
            case .bash:
                ToolCard(data: ChatToolPresentation(
                    id: item.id,
                    title: "bash",
                    toolName: "bash",
                    subtitle: item.cancelled == true ? "Cancelled" : "Exit \(item.exitCode.map(String.init) ?? "—")",
                    request: .object(["command": .string(item.command ?? "")]),
                    response: nil,
                    content: item.output ?? "",
                    fallbackContent: nil,
                    error: false,
                    startedAt: item.startedAt,
                    completedAt: item.completedAt,
                    durationMs: item.durationMs,
                    lastProgressAt: item.completedAt,
                    progressSequence: nil,
                    outputTruncated: item.truncated == true
                ))
            case .customMessage:
                InboundProducerMessageView(item: item)
            case .customEntry:
                if item.semantic?.kind == .command {
                    CommandLifecycleView(item: item)
                } else if let notification = ChatNotificationPresentation.canonical(item, globalOrdinal: nil) {
                    ChatNotificationView(presentation: notification)
                } else {
                    EmptyView()
                }
            case .compaction, .branchSummary, .modelChange, .thinkingChange, .label:
                if let notification = ChatNotificationPresentation.canonical(item, globalOrdinal: nil) {
                    ChatNotificationView(presentation: notification)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: isTrailingSessionMessage ? .trailing : .leading)
    }

    private var isTrailingSessionMessage: Bool {
        item.role == .user || item.semantic?.direction == .inboundContext
    }

    @ViewBuilder private var message: some View {
        if item.role == .toolResult {
            ToolCard(data: ChatToolPresentation(
                id: item.toolCallId ?? item.id,
                title: item.toolLabel ?? item.toolName ?? "Tool result",
                toolName: item.toolName,
                subtitle: item.isError == true ? "Failed" : "Completed",
                request: nil,
                response: item.details.map(JSONValue.init),
                content: item.text,
                fallbackContent: item.text.isEmpty ? item.details.map(JSONValue.init) : nil,
                error: item.isError == true,
                startedAt: item.startedAt,
                completedAt: item.completedAt ?? item.timestamp,
                durationMs: item.durationMs,
                lastProgressAt: item.lastProgressAt,
                progressSequence: item.progressSequence,
                display: item.display,
                extensionOrigin: item.extensionOrigin,
                toolSegmentId: item.toolSegmentId
            ))
        } else if AutomationPromptPresentationPolicy.admits(item) {
            AutomationPromptMessageView(item: item)
        } else if InboundEventPresentation.isGatewayPrompt(item) {
            VStack(alignment: .trailing, spacing: 4) {
                CanonicalResourceChips(owner: item.id, resources: (item.semantic?.resourceInvocations ?? []).map(ComposerResourceInvocation.init))
                if !displayedAttachments.isEmpty {
                    attachmentStrip
                }
                InboundProducerMessageView(item: item)
            }
        } else {
            VStack(alignment: item.role == .user ? .trailing : .leading, spacing: 4) {
                CanonicalResourceChips(owner: item.id, resources: (item.semantic?.resourceInvocations ?? []).map(ComposerResourceInvocation.init))
                if !displayedAttachments.isEmpty {
                    attachmentStrip
                }
                ForEach(displayedMessageParts) { presentation in
                    switch presentation {
                    case .thinking(let run):
                        ThinkingBlock(
                            segments: run.segments,
                            traceIdentity: ChatThinkingTraceContent.identity(owner: item, run: run),
                            preparedText: preparedText,
                            label: preparedText.hiddenThinkingLabel,
                            animatesInsertion: streaming
                        )
                        .id(run.id)
                    case .content(let part):
                        switch part.type {
                        case .text:
                            if part.attachment != nil {
                                EmptyView()
                            } else if item.role == .user {
                                if let text = UserPromptPresentationPolicy.visibleText(
                                    part.text,
                                    hasAttachments: !displayedAttachments.isEmpty
                                ) {
                                    ChatUserPromptContent(text: text)
                                }
                            } else {
                                MarkdownText(
                                    text: part.text ?? "",
                                    document: preparedText.markdownDocument(
                                        identity: ChatTextPreparationKey.content(part),
                                        source: part.text ?? ""
                                    ),
                                    streaming: streaming
                                )
                                .environment(
                                    \.chatAnnotationSource,
                                    item.role == .assistant
                                        ? ChatAnnotationSource(itemID: item.id, partID: part.id)
                                        : nil
                                )
                            }
                        case .thinking:
                            EmptyView()
                        case .image:
                            EmptyView()
                        case .toolCall:
                            if rendersToolCalls {
                                if let callID = part.toolCallId, let result = toolResults[callID] {
                                    ToolCard(data: ChatToolPresentation(
                                        id: callID,
                                        title: part.label ?? result.toolLabel ?? part.name ?? result.toolName ?? "Tool",
                                        toolName: part.name ?? result.toolName,
                                        subtitle: result.isError == true ? "Failed" : "Completed",
                                        request: part.arguments.map(JSONValue.init),
                                        response: result.details.map(JSONValue.init),
                                        content: result.text,
                                        fallbackContent: result.text.isEmpty ? result.details.map(JSONValue.init) : nil,
                                        error: result.isError == true,
                                        startedAt: result.startedAt ?? item.timestamp,
                                        completedAt: result.completedAt ?? result.timestamp,
                                        durationMs: result.durationMs,
                                        lastProgressAt: result.lastProgressAt,
                                        progressSequence: result.progressSequence,
                                        display: result.display,
                                        extensionOrigin: result.extensionOrigin,
                                        toolSegmentId: part.toolSegmentId ?? result.toolSegmentId,
                                        groupId: part.groupId,
                                        groupIndex: part.groupIndex,
                                        groupCount: part.groupCount,
                                        groupFinalized: part.groupFinalized
                                    ))
                                } else {
                                    ToolCard(
                                        title: part.label ?? part.name ?? "Tool",
                                        subtitle: "Invocation",
                                        content: "",
                                        request: part.arguments.map(JSONValue.init),
                                        fallbackContent: part.arguments.map(JSONValue.init)
                                    )
                                }
                            }
                        }
                    }
                }
                if let modelAttribution {
                    ModelAttributionFooter(provider: modelAttribution.provider, model: modelAttribution.model,
                                           thinkingLevel: item.thinkingLevel)
                }
            }
            .padding(.horizontal, item.role == .user ? 0 : 2)
            .frame(
                maxWidth: .infinity,
                alignment: item.role == .user ? .topTrailing : .topLeading
            )
        }
    }

    var modelAttribution: (provider: String, model: String)? {
        guard !streaming, showsMessageFooter,
              item.role == .assistant,
              displayedMessageParts.contains(where: { part in
                  if case .content(let content) = part {
                      return content.type == .text && !(content.text ?? "").isEmpty
                  }
                  return false
              }),
              let provider = item.provider,
              let modelName = item.modelId else { return nil }
        return (provider, modelName)
    }

    private var displayedMessageParts: [ChatMessagePart] {
        projectedMessageParts ?? ChatTranscriptPresentation.messageParts(in: item)
    }

    private var displayedAttachments: [ContentPart] {
        displayedMessageParts.compactMap { part in
            guard case .content(let content) = part,
                  content.type == .image || content.attachment != nil else { return nil }
            return content
        }
    }

    private var displayedImages: [TranscriptImageChip.GalleryItem] {
        displayedAttachments.compactMap { part in
            guard part.type == .image, let blobID = part.blobId else { return nil }
            return TranscriptImageChip.GalleryItem(partID: part.id, blobID: blobID)
        }
    }

    private var attachmentStrip: some View {
        ChatChipStrip(alignment: item.role == .user ? .trailing : .leading) {
            ForEach(displayedAttachments) { part in
                if part.type == .image, let id = part.blobId {
                    TranscriptImageChip(partID: part.id, blobID: id, gallery: displayedImages)
                } else if let attachment = part.attachment {
                    TranscriptFileChip(
                        partID: part.id,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        size: attachment.size,
                        blobID: part.blobId
                    )
                }
            }
        }
        .padding(.vertical, item.role == .user ? 3 : 0)
        .accessibilityLabel("Prompt attachments")
    }

}

struct BoundedTrailingContentLayout: Layout {
    struct Cache {
        var intrinsicSize: CGSize?
        var fittedWidth: CGFloat?
        var fittedSize: CGSize?
    }

    let maxWidth: CGFloat

    func makeCache(subviews: Subviews) -> Cache { Cache() }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache = Cache()
    }

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout Cache
    ) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        return measurement(
            availableWidth: min(maxWidth, proposal.width ?? maxWidth),
            subview: subview,
            cache: &cache
        )
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout Cache
    ) {
        guard let subview = subviews.first else { return }
        let fitted = measurement(
            availableWidth: min(maxWidth, bounds.width),
            subview: subview,
            cache: &cache
        )
        subview.place(
            at: CGPoint(x: bounds.maxX - fitted.width, y: bounds.minY),
            anchor: .topLeading,
            proposal: ProposedViewSize(width: fitted.width, height: fitted.height)
        )
    }

    private func measurement(
        availableWidth: CGFloat,
        subview: LayoutSubview,
        cache: inout Cache
    ) -> CGSize {
        let intrinsic: CGSize
        if let cached = cache.intrinsicSize {
            intrinsic = cached
        } else {
            intrinsic = subview.sizeThatFits(.unspecified)
            cache.intrinsicSize = intrinsic
        }
        let width = UserPromptTextLayoutPolicy.boundedContainerWidth(
            intrinsic: intrinsic.width,
            proposed: availableWidth,
            maximum: maxWidth
        )
        if cache.fittedWidth == width, let fitted = cache.fittedSize {
            return fitted
        }
        let measured = subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
        let fitted = CGSize(width: min(width, ceil(measured.width)), height: measured.height)
        cache.fittedWidth = width
        cache.fittedSize = fitted
        return fitted
    }
}

struct UserPromptGlassModifier: ViewModifier {
    let accent: Color

    init(accent: Color = .tronPrimary) {
        self.accent = accent
    }

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(
            cornerRadius: ChatPromptContainerStyle.cornerRadius,
            style: .continuous
        )
        BoundedTrailingContentLayout(maxWidth: UserPromptTextLayoutPolicy.maximumWidth) {
            content.fixedSize(horizontal: false, vertical: true)
        }
        .glassEffect(
            .regular.tint(accent.opacity(ChatPromptContainerStyle.tintOpacity)),
            in: shape
        )
    }
}

private struct ThinkingBlock: View {
    let segments: [ChatThinkingSegment]
    let traceIdentity: String
    let preparedText: ChatTextPreparationSnapshot
    let label: String?
    let animatesInsertion: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chatTranscriptSheetRoutes) private var sheetRoutes

    @State private var contentHeight: CGFloat = 0
    @State private var referenceHeight: CGFloat = 0
    @State private var hasMeasuredTrace = false

    init(
        segments: [ChatThinkingSegment],
        traceIdentity: String,
        preparedText: ChatTextPreparationSnapshot,
        label: String?,
        animatesInsertion: Bool
    ) {
        self.segments = segments
        self.traceIdentity = traceIdentity
        self.preparedText = preparedText
        self.label = label
        self.animatesInsertion = animatesInsertion
    }

    private var isOverflowing: Bool {
        ChatThinkingTraceLayoutPolicy.isOverflowing(
            contentHeight: contentHeight,
            maximumHeight: referenceHeight
        )
    }

    var body: some View {
        let inline = preparedInline
        VStack(alignment: .leading, spacing: 0) {
            if let label, !label.isEmpty {
                Text(label)
                    .font(TronFont.body(11, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            traceViewport(inline: inline)
                .contentShape(Rectangle())
                .onTapGesture { openDetails() }
                #if HOSTED_TEST
                .modifier(HostedToolActionProbeModifier(
                    id: "thinking-detail:\(traceIdentity)",
                    action: openDetails
                ))
                #endif
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibleParagraph)
        .accessibilityAddTraits(admitsDetailAction ? .isButton : [])
        .accessibilityHint(admitsDetailAction ? "Double-tap to view the full thinking trace" : "")
    }

    private func openDetails() {
        guard isOverflowing, let sheetRoutes else { return }
        sheetRoutes.present(.thinkingTrace(ChatThinkingTraceSheetRoute(
            identity: traceIdentity,
            opened: ChatThinkingTraceContent(
                segments: segments,
                preparedText: preparedText,
                streaming: animatesInsertion
            )
        )))
    }

    private var admitsDetailAction: Bool {
        isOverflowing && sheetRoutes != nil
    }

    private var accessibleParagraph: String {
        let paragraph = segments.map(\.text).joined(separator: " ")
        guard let label, !label.isEmpty else { return paragraph }
        return "\(label). \(paragraph)"
    }

    private func traceViewport(inline: MarkdownPresentation.Inline) -> some View {
        ThinkingTailLayout(contentHeight: contentHeight) {
            paragraph(inline: inline)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured in
                    installMeasurement(&contentHeight, measured)
                }
            referenceLines
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured in
                    installMeasurement(&referenceHeight, measured)
                }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .animation(
            reduceMotion || !hasMeasuredTrace
                ? nil
                : ChatMotion.streamingResize,
            value: animatedTraceMotion
        )
        .clipped()
        .mask(tailMask)
        .onChange(of: contentHeight, initial: true) { _, measured in
            guard measured > 0, !hasMeasuredTrace else { return }
            hasMeasuredTrace = true
        }
        .accessibilityHidden(true)
    }

    private var animatedTraceMotion: CGSize {
        guard contentHeight > 0, referenceHeight > 0 else { return .zero }
        let viewport = ChatThinkingTraceLayoutPolicy.viewportHeight(
            contentHeight: contentHeight,
            maximumHeight: referenceHeight
        )
        return CGSize(
            width: viewport,
            height: ChatThinkingTraceLayoutPolicy.tailOffset(
                contentHeight: contentHeight,
                viewportHeight: viewport
            )
        )
    }

    private func installMeasurement(_ storage: inout CGFloat, _ measured: CGFloat) {
        guard ChatThinkingTraceLayoutPolicy.admitsMeasurement(
            current: storage,
            candidate: measured
        ) else { return }
        storage = measured
    }

    private var referenceLines: some View {
        Text(Array(
            repeating: "Ag",
            count: ChatThinkingTraceLayoutPolicy.maximumLines
        ).joined(separator: "\n"))
        .font(TronFont.body(12))
        .italic()
        .lineSpacing(0)
        .fixedSize(horizontal: false, vertical: true)
        .hidden()
        .allowsHitTesting(false)
    }

    @ViewBuilder
    private var tailMask: some View {
        if ChatThinkingTraceLayoutPolicy.showsEarlierContent(
            contentHeight: contentHeight,
            maximumHeight: referenceHeight
        ) {
            let fadeHeight = min(20, max(1, viewportHeight * 0.35))
            LinearGradient(
                stops: [
                    .init(color: .black.opacity(0.38), location: 0),
                    .init(color: .black, location: min(1, fadeHeight / max(1, viewportHeight))),
                    .init(color: .black, location: 1)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        } else {
            Color.black
        }
    }

    private var viewportHeight: CGFloat {
        ChatThinkingTraceLayoutPolicy.viewportHeight(
            contentHeight: contentHeight,
            maximumHeight: referenceHeight
        )
    }

    private func paragraph(inline: MarkdownPresentation.Inline) -> some View {
        ChatStreamingInlineText(
            inline: inline,
            identity: traceIdentity,
            baseColor: Color.tronTextSecondary,
            streaming: animatesInsertion
        )
        .font(TronFont.body(12))
        .italic()
        .lineSpacing(0)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var preparedInline: MarkdownPresentation.Inline {
        ChatThinkingTraceContent.inline(of: segments, preparedText: preparedText)
    }
}

private struct ThinkingTailLayout: Layout, Animatable {
    var contentHeight: CGFloat

    var animatableData: CGFloat {
        get { contentHeight }
        set { contentHeight = newValue }
    }

    struct Cache {
        var width: CGFloat?
        var paragraphHeight: CGFloat?
        var referenceHeight: CGFloat?
    }

    func makeCache(subviews: Subviews) -> Cache { Cache() }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache = Cache()
    }

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout Cache
    ) -> CGSize {
        let width = proposal.width ?? Self.naturalWidth(subviews)
        let measured = measure(width: width, subviews: subviews, cache: &cache)
        return CGSize(width: width, height: viewportHeight(measured))
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout Cache
    ) {
        let measured = measure(width: bounds.width, subviews: subviews, cache: &cache)
        let viewport = viewportHeight(measured)
        subviews[0].place(
            at: CGPoint(
                x: bounds.minX,
                y: bounds.minY - ChatThinkingTraceLayoutPolicy.tailOffset(
                    contentHeight: contentHeight(measured),
                    viewportHeight: viewport
                )
            ),
            anchor: .topLeading,
            proposal: ProposedViewSize(width: bounds.width, height: measured.paragraph)
        )
        guard subviews.count > 1 else { return }
        subviews[1].place(
            at: CGPoint(x: bounds.minX, y: bounds.minY),
            anchor: .topLeading,
            proposal: ProposedViewSize(width: bounds.width, height: measured.reference)
        )
    }

    private func viewportHeight(_ measured: (paragraph: CGFloat, reference: CGFloat)) -> CGFloat {
        ChatThinkingTraceLayoutPolicy.viewportHeight(
            contentHeight: contentHeight(measured),
            maximumHeight: measured.reference
        )
    }

    private func contentHeight(_ measured: (paragraph: CGFloat, reference: CGFloat)) -> CGFloat {
        contentHeight > 0 ? contentHeight : measured.paragraph
    }

    private func measure(
        width: CGFloat,
        subviews: Subviews,
        cache: inout Cache
    ) -> (paragraph: CGFloat, reference: CGFloat) {
        if cache.width == width,
           let paragraph = cache.paragraphHeight,
           let reference = cache.referenceHeight {
            return (paragraph, reference)
        }
        let measurement = ProposedViewSize(width: width, height: nil)
        let paragraph = subviews[0].sizeThatFits(measurement).height
        let reference = subviews.count > 1
            ? subviews[1].sizeThatFits(measurement).height
            : 0
        cache.width = width
        cache.paragraphHeight = paragraph
        cache.referenceHeight = reference
        return (paragraph, reference)
    }

    private static func naturalWidth(_ subviews: Subviews) -> CGFloat {
        subviews.map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
    }
}

struct ThinkingTraceDetailSheet: View {
    let inline: MarkdownPresentation.Inline
    let identity: String
    let streaming: Bool
    @Environment(\.dismiss) private var dismiss

    private let title = "Thinking"
    private static let traceID = "thinking-detail-trace"

    var body: some View {
        NavigationStack {
            ScrollView(.vertical, showsIndicators: true) {
                ScrollViewReader { proxy in
                    VStack(alignment: .leading, spacing: 12) {
                        ChatStreamingInlineText(
                            inline: inline,
                            identity: "detail:\(identity)",
                            baseColor: Color.tronTextSecondary,
                            streaming: false
                        )
                        .font(TronTypography.body)
                        .foregroundStyle(Color.tronTextSecondary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .id(Self.traceID)
                    }
                    .padding(TronSpacing.xlarge)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
                    .onAppear {
                        guard streaming else { return }
                        proxy.scrollTo(Self.traceID, anchor: .bottom)
                    }
                    .onChange(of: inline.source) { _, _ in
                        guard streaming else { return }
                        var transaction = Transaction()
                        transaction.animation = nil
                        withTransaction(transaction) {
                            proxy.scrollTo(Self.traceID, anchor: .bottom)
                        }
                    }
                }
            }
            .defaultScrollAnchor(.top)
            .tronScrollEdgeChrome()
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: title, accent: .tronPrimary)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: .tronPrimary)
                    }
                    .accessibilityLabel("Done")
                }
            }
        }
        .tronTopBlur(.sheet)
    }
}

private struct MarkdownText: View {
    let text: String
    let document: MarkdownPresentation.Document?
    let streaming: Bool

    @ViewBuilder var body: some View {
        if let document { TronMarkdownView(document: document, streaming: streaming) }
        else { TronMarkdownView(text: text, streaming: streaming) }
    }
}

struct TranscriptImageChip: View {
    private struct LoadKey: Hashable {
        let identity: ChatMediaIdentity?
        let attempt: Int
    }

    struct GalleryItem {
        let partID: String
        let blobID: String
    }

    private struct PreviewRequest: Identifiable {
        let id = UUID()
        let pages: [AttachmentImagePage]
    }

    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    let partID: String
    let blobID: String
    var gallery: [GalleryItem] = []
    @State private var thumbnail: UIImage?
    @State private var thumbnailIdentity: ChatMediaIdentity?
    @State private var previewRequest: PreviewRequest?
    @State private var failedLoadKey: LoadKey?
    @State private var loadAttempt = 0

    private var identity: ChatMediaIdentity? {
        model.chatMediaIdentity(blobID: blobID)
    }

    private var selectionIdentity: ChatMediaIdentity? { model.chatMediaDestinationIdentity(blobID: blobID) }

    private var currentThumbnail: UIImage? {
        guard let identity = selectionIdentity else { return nil }
        if thumbnailIdentity == identity, let thumbnail { return thumbnail }
        return model.chatMedia.cachedThumbnail(for: identity)
    }

    private var loadKey: LoadKey {
        LoadKey(identity: identity, attempt: loadAttempt)
    }

    private var loadFailed: Bool {
        failedLoadKey == loadKey
    }

    var body: some View {
        Button {
            if let currentThumbnail, let identity = selectionIdentity {
                previewRequest = PreviewRequest(pages: galleryPages(selected: identity, thumbnail: currentThumbnail))
            } else if loadFailed {
                loadAttempt &+= 1
            }
        } label: {
            Group {
                if let currentThumbnail {
                    Image(uiImage: currentThumbnail)
                        .resizable()
                        .scaledToFill()
                } else if loadFailed {
                    ZStack {
                        Color.tronBlue.opacity(0.10)
                        Image(systemName: "arrow.clockwise")
                            .font(TronTypography.buttonSM)
                            .foregroundStyle(Color.tronBlue)
                    }
                } else {
                    ZStack {
                        Color.tronBlue.opacity(0.10)
                        TronPulseLoadingIndicator(accent: .tronBlue, size: 18)
                    }
                }
            }
            .frame(width: 64, height: 64)
            .clipped()
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .glassEffect(
            .regular.tint(Color.tronBlue.opacity(0.18)),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityLabel(loadFailed ? "Image attachment unavailable, retry" : "Image attachment")
        .task(id: PresentationActivityTaskID(
            source: loadKey,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) {
            guard presentationActivity.allowsPresentationPublication else { return }
            let requestedKey = loadKey
            guard let identity = requestedKey.identity else {
                failedLoadKey = requestedKey
                return
            }
            guard thumbnailIdentity != identity || thumbnail == nil else { return }
            do {
                let loaded = try await model.chatMedia.thumbnail(for: identity)
                guard !Task.isCancelled, self.identity == identity else { return }
                thumbnail = loaded
                thumbnailIdentity = identity
                if failedLoadKey == requestedKey { failedLoadKey = nil }
            } catch {
                guard !Task.isCancelled, loadKey == requestedKey else { return }
                failedLoadKey = requestedKey
            }
        }
        .onChange(of: selectionIdentity) { _, _ in previewRequest = nil }
        .accessibilityHint(currentThumbnail == nil ? "Loads the unavailable image again" : "Opens a photo preview")
        .tronManagedSheet(
            item: $previewRequest,
            instance: partID,
            identity: { "chat.image-preview.\($0.id)" }
        ) { request in
            AttachmentImagePreviewSheet(pages: request.pages, selection: partID)
                .onDisappear { if previewRequest?.id == request.id { previewRequest = nil } }
        }
    }

    private func galleryPages(selected identity: ChatMediaIdentity, thumbnail: UIImage) -> [AttachmentImagePage] {
        let own = AttachmentImagePage(id: partID, source: .remote(identity, placeholder: thumbnail))
        guard gallery.count > 1 else { return [own] }
        return gallery.compactMap { item in
            guard item.partID != partID else { return own }
            guard let sibling = model.chatMediaDestinationIdentity(blobID: item.blobID) else { return nil }
            return AttachmentImagePage(id: item.partID, source: .remote(sibling, placeholder: model.chatMedia.cachedThumbnail(for: sibling)))
        }
    }
}

struct TranscriptFileChip: View {
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    let partID: String
    let name: String
    let mimeType: String
    let size: Int?
    let blobID: String?
    @State private var thumbnail: UIImage?
    @State private var thumbnailIdentity: ChatMediaIdentity?
    @State private var previewRequest: FilePreviewRequest?

    private struct FilePreviewRequest: Identifiable {
        let id = UUID()
        let identity: ChatMediaIdentity?
    }

    private var identity: ChatMediaIdentity? {
        blobID.flatMap { model.chatMediaIdentity(blobID: $0) }
    }

    private var selectionIdentity: ChatMediaIdentity? {
        blobID.flatMap { model.chatMediaDestinationIdentity(blobID: $0) }
    }

    private var currentThumbnail: UIImage? {
        guard let identity else { return nil }
        if thumbnailIdentity == identity, let thumbnail { return thumbnail }
        return model.chatMedia.cachedThumbnail(for: identity)
    }

    var body: some View {
        Button {
            previewRequest = FilePreviewRequest(identity: selectionIdentity)
        } label: {
            AttachmentThumbnailSurface(image: currentThumbnail, name: name, mimeType: mimeType)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("File attachment, \(name), \(detail)")
        .accessibilityHint("Opens the file preview")
        .task(id: PresentationActivityTaskID(
            source: identity,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) {
            guard presentationActivity.allowsPresentationPublication,
                  let identity,
                  thumbnailIdentity != identity || thumbnail == nil else { return }
            guard let loaded = try? await model.chatMedia.fileThumbnail(
                for: identity,
                name: name,
                mimeType: mimeType
            ), !Task.isCancelled, self.identity == identity else { return }
            thumbnail = loaded
            thumbnailIdentity = identity
        }
        .onChange(of: selectionIdentity) { _, _ in previewRequest = nil }
        .tronManagedSheet(
            item: $previewRequest,
            instance: partID,
            identity: { "chat.file-preview.\($0.id)" }
        ) { request in
            AttachmentFilePreviewSheet(
                name: name,
                mimeType: mimeType,
                source: request.identity.map {
                    .remote(identity: $0, leaseID: request.id)
                } ?? .unavailable
            )
        }
    }

    private var detail: String {
        let kind = mimeType.split(separator: "/").last.map(String.init)?.uppercased() ?? "FILE"
        guard let size else { return kind }
        return "\(kind) · \(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))"
    }
}
