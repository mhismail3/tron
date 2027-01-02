import AVFoundation
import AVKit
import ImageIO
import SwiftUI
import TronMobileCore
import WebKit

struct DisplayRoute: Identifiable, Hashable, Sendable {
    let sessionID: String
    let display: DisplayProjection
    var technicalTool: ChatToolPresentation? = nil
    var gallery: [DisplayRoute] = []

    var id: String { "\(sessionID):\(display.presentationIdentity)" }
    var sheetPresentationID: String { "chat.display.\(id)" }
}

enum DisplayDestination: Identifiable {
    case artifact(DisplayRoute)
    case computer(ComputerRoute)

    var id: String {
        switch self {
        case .artifact(let route): route.sheetPresentationID
        case .computer(let route): "chat.computer.\(route.profileID.utf8.count):\(route.profileID):\(route.sessionID)"
        }
    }
}

@Observable
final class ComputerRoute: Identifiable {
    final class Window: Hashable {
        let index: Int
        let connectionID: Int
        let lease: GatewayClient.LiveLease

        init(index: Int, connectionID: Int, lease: GatewayClient.LiveLease) {
            self.index = index
            self.connectionID = connectionID
            self.lease = lease
        }

        static func == (lhs: Window, rhs: Window) -> Bool { lhs === rhs }
        func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }

        deinit { Task { [lease] in await lease.close() } }
    }

    enum Source: Hashable {
        case display(DisplayProjection)
        case decision(Window)
        case handoff(toolCallID: String, offer: HandoffOffer)

        var isBrowser: Bool {
            if case .display(let display) = self { return display.kind == .browserLive }
            return false
        }

        var altText: String {
            if case .display(let display) = self { return display.altText }
            return "Mac window"
        }

        func admits(_ current: Int?) -> Bool {
            if case .decision(let window) = self { return current == window.connectionID }
            return true
        }
    }

    let profileID: String
    let sessionID: String
    var source: Source

    struct Claim {
        let connectionID: Int
        let isChromeChat: Bool
    }

    @ObservationIgnored private var claim: Claim?

    init(profileID: String, sessionID: String, source: Source, claim: Claim? = nil) {
        self.claim = claim
        self.profileID = profileID
        self.sessionID = sessionID
        self.source = source
    }

    func consumeClaim() -> Claim? {
        defer { claim = nil }
        return claim
    }
}

enum ToolDisplayActivation {
    static func command(for tool: ChatToolPresentation, sessionID: String?) -> DisplayRoute? {
        guard var route = command(for: tool.descriptor, sessionID: sessionID) else { return nil }
        route.technicalTool = tool
        return route
    }

    static func command(for tool: ChatToolDescriptor, sessionID: String?) -> DisplayRoute? {
        guard let sessionID, let display = tool.display, !tool.isRunning,
              !tool.error || display.kind.isLive else { return nil }
        return DisplayRoute(sessionID: sessionID, display: display)
    }
}

typealias DisplayPresentationHandler = @MainActor @Sendable (DisplayRoute) -> Void
typealias ComputerHandoffPresentationHandler = @MainActor @Sendable (ComputerRoute) -> Void

private struct ComputerHandoffPresentationHandlerKey: EnvironmentKey {
    static let defaultValue: ComputerHandoffPresentationHandler? = nil
}

private struct DisplayPresentationHandlerKey: EnvironmentKey {
    static let defaultValue: DisplayPresentationHandler? = nil
}

private struct DisplayTranscriptReadyKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    var displayPresentationHandler: DisplayPresentationHandler? {
        get { self[DisplayPresentationHandlerKey.self] }
        set { self[DisplayPresentationHandlerKey.self] = newValue }
    }

    var displayTranscriptReady: Bool {
        get { self[DisplayTranscriptReadyKey.self] }
        set { self[DisplayTranscriptReadyKey.self] = newValue }
    }

    var computerHandoffPresentationHandler: ComputerHandoffPresentationHandler? {
        get { self[ComputerHandoffPresentationHandlerKey.self] }
        set { self[ComputerHandoffPresentationHandlerKey.self] = newValue }
    }
}

struct DisplayToolView: View {
    let tool: ChatToolDescriptor
    let onOpenTechnicalDetails: () -> Void

    @Environment(\.canonicalResourceSessionID) private var sessionID
    @Environment(\.displayPresentationHandler) private var present

    private var display: DisplayProjection? { tool.display }
    private var effectiveSurface: DisplaySurface { tool.requestedDisplaySurface ?? .sheet }

    @ViewBuilder
    var body: some View {
        if let display, completedInlineDisplay {
            Group {
                if display.kind == .image {
                    DisplayThumbnailButton(
                        sessionID: sessionID,
                        content: .image(display),
                        accessibilityLabel: DisplayThumbnailButton.imageLabel(display.title),
                        action: inlineSheetAction(for: display)
                    )
                } else {
                    DisplayInlineContainer(
                        sessionID: sessionID,
                        display: display,
                        onOpenSheet: inlineSheetAction(for: display)
                    )
                }
            }
            .contextMenu {
                Button("Tool Details", systemImage: "info.circle", action: onOpenTechnicalDetails)
            }
        } else {
            displayPill
        }
    }

    private func inlineSheetAction(for display: DisplayProjection) -> (() -> Void)? {
        guard display.kind == .image || display.presentation.inlineTapAction == .sheet else { return nil }
        return sheetAction(for: display)
    }

    private func sheetAction(for display: DisplayProjection) -> (() -> Void)? {
        guard let sessionID else { return nil }
        return { present?(DisplayRoute(sessionID: sessionID, display: display)) }
    }

    private var completedInlineDisplay: Bool {
        display != nil && !tool.error && !tool.isRunning && effectiveSurface == .inline
    }

    static func rendersFullWidth(_ tool: ChatToolDescriptor) -> Bool {
        guard let display = tool.display, !tool.error, !tool.isRunning else { return false }
        return DisplayPresentationPolicy.effectiveSurface(for: display) == .inline && display.kind != .image
    }

    private var displayPill: some View {
        ChatCompactPillSurface(
            tone: tone,
            material: .glass,
            interactive: true
        ) {
            ChatCompactPillLabel(
                icon: icon,
                title: display?.title ?? "Display",
                detail: detail,
                tone: tone,
                showsProgress: tool.isRunning,
                iconSize: ChatCompactPillLayoutPolicy.toolIconSize
            ) {
                if tool.isRunning {
                    DisplayToolElapsedText(tool: tool, color: tone.secondaryColor)
                }
            }
        }
        .contentShape(TronPillShape())
        .fixedSize(horizontal: false, vertical: true)
        .chatCompactPillInteraction(
            accessibilityLabel: accessibilityLabel,
            accessibilityValue: display?.title,
            action: activatePill
        )
        .contextMenu {
            Button("Tool Details", systemImage: "info.circle", action: onOpenTechnicalDetails)
        }
    }

    private func activatePill() {
        guard display != nil, !tool.error, !tool.isRunning, let sessionID else {
            onOpenTechnicalDetails()
            return
        }
        if let command = ToolDisplayActivation.command(for: tool, sessionID: sessionID) {
            present?(command)
        }
    }

    private var detail: String {
        if tool.error { return "Failed" }
        if tool.isRunning { return effectiveSurface == .inline ? "Preparing inline" : "Preparing" }
        return effectiveSurface == .inline ? "Inline" : "Open"
    }

    private var icon: String {
        if tool.error { return "exclamationmark.triangle.fill" }
        return DisplayKindSymbol.name(for: display?.kind)
    }

    private var tone: ChatNotificationTone {
        if tool.error { return .error }
        return tool.isRunning ? .warning : .tool
    }

    private var accessibilityLabel: String {
        let title = display?.title ?? "Display"
        guard let display, !tool.error, !tool.isRunning else { return "\(title), \(detail)" }
        return [title, detail, display.kind.isLive ? "Opens Computer" : "Opens sheet"].joined(separator: ", ")
    }

}

private struct DisplayToolElapsedText: View {
    let tool: ChatToolDescriptor
    let color: Color
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        if PresentationClockPolicy.runs(
            surfaceActive: activity.allowsContinuousAnimation,
            sceneActive: scenePhase == .active
        ) {
            TimelineView(timelineSchedule) { context in
                value(at: context.date)
            }
        } else {
            value(at: .now)
        }
    }

    private var timelineSchedule: ToolElapsedTimelineSchedule {
        let tool = tool
        return ToolElapsedTimelineSchedule(interval: 1) { date, uptime in
            tool.elapsedMilliseconds(at: date, uptime: uptime)
        }
    }

    private func value(at date: Date) -> some View {
        Text(tool.elapsedMilliseconds(at: date).map(ToolTiming.format(milliseconds:)) ?? "")
            .font(TronTypography.settingsRowSubtext)
            .foregroundStyle(color)
            .monospacedDigit()
    }
}

enum DisplayInlineLayoutPolicy {
    static let maximumViewportHeight: CGFloat = 320
    static let cornerRadius: CGFloat = 22
    static let controlDiameter: CGFloat = 34
    static let controlTouchTarget: CGFloat = 44
    static let contentTopPadding: CGFloat = 4
    static let imageChipScale: CGFloat = 1.45
    static var imageChipSide: CGFloat {
        PendingPhotoRemoveLayoutPolicy.previewSide * imageChipScale
    }

    static func reservedViewportHeight(for kind: DisplayKind) -> CGFloat {
        switch kind {
        case .image: imageChipSide
        case .pdf: maximumViewportHeight
        case .markdown, .text, .code, .html, .document, .webpage, .hls, .browserLive, .nativeLive: 180
        case .video, .audio: 220
        }
    }

}

struct DisplayStripThumbnail: View {
    let tool: ChatToolDescriptor
    let onOpenTechnicalDetails: () -> Void

    @Environment(\.canonicalResourceSessionID) private var sessionID
    @Environment(\.displayPresentationHandler) private var present

    var body: some View {
        DisplayThumbnailButton(
            sessionID: sessionID,
            content: content,
            accessibilityLabel: accessibilityLabel,
            action: activate
        )
        .contextMenu {
            Button("Tool Details", systemImage: "info.circle", action: onOpenTechnicalDetails)
        }
    }

    private var failed: Bool { tool.error && !(tool.display?.kind.isLive ?? false) }

    private var content: DisplayThumbnailContent {
        if failed { return .symbol("exclamationmark.triangle.fill", title: title) }
        guard let display = tool.display, !tool.isRunning else { return .preparing }
        if display.kind == .image { return .image(display) }
        return .symbol(DisplayKindSymbol.name(for: display.kind), title: display.title)
    }

    private var title: String { tool.display?.title ?? "Display" }

    private var accessibilityLabel: String {
        if failed { return "\(title), Failed" }
        if tool.isRunning { return "\(title), Preparing" }
        if tool.display?.kind == .image { return DisplayThumbnailButton.imageLabel(title) }
        return "Open \(title)"
    }

    private func activate() {
        if let present, let command = ToolDisplayActivation.command(for: tool, sessionID: sessionID) {
            present(command)
        } else {
            onOpenTechnicalDetails()
        }
    }
}

enum DisplayThumbnailContent: Equatable {
    case image(DisplayProjection)
    case symbol(String, title: String)
    case preparing
}

enum DisplayKindSymbol {
    static func name(for kind: DisplayKind?) -> String {
        switch kind {
        case .image: "photo"
        case .video: "play.rectangle.fill"
        case .audio: "waveform"
        case .pdf, .document: "doc.richtext"
        case .html, .webpage: "safari"
        case .hls: "dot.radiowaves.left.and.right"
        case .browserLive, .nativeLive: "rectangle.inset.filled.and.person.filled"
        case .markdown, .text, .code: "text.page"
        case nil: "rectangle.on.rectangle"
        }
    }
}

struct DisplayThumbnailButton: View {
    let sessionID: String?
    let content: DisplayThumbnailContent
    let accessibilityLabel: String
    let action: (() -> Void)?

    static func imageLabel(_ title: String) -> String { "Open \(title) photo preview" }

    var body: some View {
        Button(action: { action?() }) {
            DisplayThumbnailSurface(sessionID: sessionID, content: content)
        }
        .buttonStyle(.plain)
        .disabled(action == nil)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier("display-inline-thumbnail")
    }
}

private struct DisplayThumbnailSurface: View {
    let sessionID: String?
    let content: DisplayThumbnailContent

    @Environment(AppModel.self) private var model
    @Environment(\.displayTranscriptReady) private var transcriptReady
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @Environment(\.colorScheme) private var colorScheme
    @State private var image: UIImage?
    @State private var loadedIdentity: ChatMediaIdentity?
    @State private var failed = false
    @State private var loadGeneration = 0

    private var display: DisplayProjection? {
        if case .image(let display) = content { display } else { nil }
    }

    var body: some View {
        ZStack {
            transparencyBackdrop
            switch content {
            case .image:
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                } else if failed {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(TronTypography.sans(size: 28, weight: .semibold))
                        .foregroundStyle(Color.tronAccent)
                } else {
                    ProgressView()
                        .tint(.tronAccent)
                }
            case .symbol(let symbol, let title):
                VStack(spacing: 8) {
                    Image(systemName: symbol)
                        .font(TronTypography.sans(size: 28, weight: .semibold))
                        .foregroundStyle(Color.tronAccent)
                    Text(title)
                        .font(TronTypography.secondaryDescription)
                        .foregroundStyle(Color.tronPrimary)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                }
                .padding(10)
            case .preparing:
                ProgressView()
                    .tint(.tronAccent)
            }
        }
        .frame(
            width: DisplayInlineLayoutPolicy.imageChipSide,
            height: DisplayInlineLayoutPolicy.imageChipSide
        )
        .clipped()
        .glassEffect(
            .regular.interactive(),
            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
        )
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .task(id: PresentationActivityTaskID(
            source: transcriptReady ? mediaIdentity : nil,
            presentationActive: transcriptReady && presentationActivity.allowsPresentationPublication
        )) {
            loadGeneration &+= 1
            await loadThumbnail(generation: loadGeneration)
        }
    }

    private var transparencyBackdrop: Color {
        guard display != nil else { return .clear }
        return colorScheme == .dark
            ? Color(uiColor: .black)
            : Color(uiColor: .systemBackground)
    }

    private var mediaIdentity: ChatMediaIdentity? {
        guard let artifact = display?.artifact, let sessionID else { return nil }
        return model.chatMediaIdentity(blobID: artifact.id, sessionID: sessionID)
    }

    private func loadThumbnail(generation: Int) async {
        guard transcriptReady,
              presentationActivity.allowsPresentationPublication,
              !Task.isCancelled,
              let identity = mediaIdentity else { return }
        guard generation == loadGeneration, mediaIdentity == identity else { return }
        if loadedIdentity != identity {
            image = nil
            failed = false
        } else if image != nil {
            return
        }
        do {
            let loaded = try await model.chatMedia.thumbnail(for: identity)
            guard !Task.isCancelled,
                  generation == loadGeneration,
                  mediaIdentity == identity,
                  transcriptReady,
                  presentationActivity.allowsPresentationPublication else { return }
            image = loaded
            loadedIdentity = identity
        } catch {
            guard !Task.isCancelled,
                  generation == loadGeneration,
                  mediaIdentity == identity,
                  transcriptReady,
                  presentationActivity.allowsPresentationPublication else { return }
            failed = true
            loadedIdentity = identity
        }
    }
}

private struct DisplayInlineContainer: View {
    let sessionID: String?
    let display: DisplayProjection
    let onOpenSheet: (() -> Void)?
    @Environment(\.displayTranscriptReady) private var transcriptReady

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(display.title)
                        .font(TronTypography.buttonSM)
                        .foregroundStyle(Color.tronPrimary)
                        .lineLimit(1)
                    if let caption = display.caption {
                        Text(caption)
                            .font(TronTypography.secondaryDescription)
                            .foregroundStyle(Color.tronPrimary)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 8)
                GlassEffectContainer(spacing: 2) {
                    HStack(spacing: 2) {
                        if let onOpenSheet {
                            DisplayInlineHeaderButton(
                                systemImage: "arrow.up.left.and.arrow.down.right",
                                accessibilityLabel: "Open \(display.title) in sheet",
                                action: onOpenSheet
                            )
                        }
                    }
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, 8)
            .padding(.top, 8)
            .padding(.bottom, 2)

            Group {
                if transcriptReady {
                    inlineContent
                } else {
                    TronLoadingState(label: "Preparing display…", accent: .tronLavender)
                        .frame(height: DisplayInlineLayoutPolicy.reservedViewportHeight(for: display.kind))
                }
            }
            .frame(maxWidth: .infinity, alignment: .top)
            .frame(maxHeight: DisplayInlineLayoutPolicy.maximumViewportHeight, alignment: .top)
            .clipped()
        }
        .clipShape(RoundedRectangle(
            cornerRadius: DisplayInlineLayoutPolicy.cornerRadius,
            style: .continuous
        ))
        .tronGlassSurface(
            cornerRadius: DisplayInlineLayoutPolicy.cornerRadius,
            interactive: false
        )
        .tint(.tronLavender)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var inlineContent: some View {
        let content = DisplayArtifactContent(
            sessionID: sessionID,
            display: display,
            context: .inline
        )
        if let onOpenSheet,
           display.kind != .video, display.kind != .audio {
            content
                .contentShape(Rectangle())
                .onTapGesture(perform: onOpenSheet)
        } else {
            content
        }
    }
}

private struct DisplayInlineHeaderButton: View {
    let systemImage: String
    let accessibilityLabel: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            DisplayInlineControlFace(systemImage: systemImage)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
    }
}

struct DisplayInlineControlFace: View {
    let systemImage: String

    var body: some View {
        Image(systemName: systemImage)
            .font(TronTypography.buttonSM)
            .foregroundStyle(Color.tronLavender)
            .frame(
                width: DisplayInlineLayoutPolicy.controlDiameter,
                height: DisplayInlineLayoutPolicy.controlDiameter
            )
            .glassEffect(
                .regular.interactive(),
                in: .circle
            )
            .frame(
                width: DisplayInlineLayoutPolicy.controlTouchTarget,
                height: DisplayInlineLayoutPolicy.controlTouchTarget
            )
    }
}

enum DisplayRenderContext: Sendable {
    case inline
    case sheet
}

struct DisplayArtifactContent: View {
    let sessionID: String?
    let display: DisplayProjection
    let context: DisplayRenderContext

    var body: some View {
        Group {
            switch display.kind {
            case .image:
                DisplayImageArtifactView(sessionID: sessionID, display: display)
            case .markdown, .text, .code, .pdf:
                DisplayTextArtifactView(sessionID: sessionID, display: display, context: context)
            case .document:
                DisplayDocumentSummary(display: display)
            case .html:
                DisplayHTMLArtifactView(sessionID: sessionID, display: display, context: context)
            case .video, .audio:
                DisplayVideoArtifactView(sessionID: sessionID, display: display, context: context)
            case .browserLive, .nativeLive:
                DisplayUnavailableView(text: display.fallbackText)
            case .webpage, .hls:
                DisplayRemoteWebView(display: display)
            }
        }
        .environment(\.markdownImageContext, MarkdownImageContext(sessionID: sessionID, images: display.markdownImages ?? []))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(display.altText)
    }
}

private struct DisplayImageArtifactView: View {
    let sessionID: String?
    let display: DisplayProjection
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var image: UIImage?
    @State private var failed = false
    @State private var leaseID = UUID()
    @State private var loadGeneration = 0
    @State private var loadedIdentity: ChatMediaIdentity?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: 520)
                    .background(Color.black.opacity(0.88))
            } else if failed {
                DisplayUnavailableView(text: display.fallbackText)
            } else {
                TronLoadingState(label: "Loading image…", accent: .tronAccent)
                    .frame(height: 220)
            }
        }
        .accessibilityLabel(display.altText)
        .task(id: PresentationActivityTaskID(
            source: mediaIdentity,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) { await load() }
        .onDisappear {
            guard let identity = mediaIdentity else { return }
            model.chatMedia.cancelFullPreview(for: identity, leaseID: leaseID)
        }
    }

    private func load() async {
        guard presentationActivity.allowsPresentationPublication else { return }
        guard let identity = mediaIdentity else {
            loadGeneration &+= 1
            image = nil
            failed = true
            loadedIdentity = nil
            return
        }
        if loadedIdentity == identity, image != nil { return }
        loadGeneration &+= 1
        let generation = loadGeneration
        image = nil
        failed = false
        do {
            let value = try await model.chatMedia.fullPreview(for: identity, leaseID: leaseID)
            guard generation == loadGeneration,
                  !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication else { return }
            image = value
            loadedIdentity = identity
        } catch is CancellationError {
            return
        } catch {
            guard generation == loadGeneration,
                  !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication else { return }
            failed = true
            loadedIdentity = nil
        }
    }

    private var mediaIdentity: ChatMediaIdentity? {
        guard let artifact = display.artifact, let sessionID else { return nil }
        return model.chatMediaIdentity(blobID: artifact.id, sessionID: sessionID)
    }
}

private struct DisplayTextArtifactView: View {
    let sessionID: String?
    let display: DisplayProjection
    let context: DisplayRenderContext
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var loadedIdentity: ChatMediaIdentity?
    @State private var loadedDocument: PreparedAttachmentFilePreview?
    @State private var failed = false

    var body: some View {
        Group {
            if let prepared {
                rendered(prepared)
            } else if failed {
                DisplayUnavailableView(text: display.fallbackText)
            } else {
                TronLoadingState(label: "Preparing content…", accent: .tronAccent)
                    .frame(height: context == .inline
                        ? DisplayInlineLayoutPolicy.reservedViewportHeight(for: display.kind)
                        : DisplayInlineLayoutPolicy.maximumViewportHeight)
            }
        }
        .task(id: PresentationActivityTaskID(
            source: mediaIdentity,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) { await load() }
    }

    private var prepared: PreparedAttachmentFilePreview? {
        guard let identity = mediaIdentity else { return nil }
        if loadedIdentity == identity, let loadedDocument { return loadedDocument }
        return model.chatMedia.retainedInlineArtifact(
            for: identity,
            as: PreparedAttachmentFilePreview.self
        )
    }

    @ViewBuilder
    private func rendered(_ value: PreparedAttachmentFilePreview) -> some View {
        switch value.content {
        case .markdown(let document):
            if context == .inline {
                TronMarkdownView(document: document, streaming: false)
                    .padding(.horizontal, 16)
                    .padding(.top, DisplayInlineLayoutPolicy.contentTopPadding)
                    .padding(.bottom, 16)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
            } else {
                ScrollView {
                    TronMarkdownView(document: document, streaming: false)
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        case .plainText(let text):
            TronReadOnlyTextView(text: text)
                .frame(minHeight: context == .inline ? 180 : nil, maxHeight: context == .inline ? 520 : .infinity)
        case .code(let text):
            TronReadOnlyTextView(text: text, style: .code)
                .frame(minHeight: context == .inline ? 180 : nil, maxHeight: context == .inline ? 520 : .infinity)
        case .pdf(let preview):
            AttachmentPDFView(document: preview.document)
                .frame(minHeight: context == .inline ? 320 : 480)
        case .image:
            DisplayUnavailableView(text: display.fallbackText)
        }
    }

    private var mediaIdentity: ChatMediaIdentity? {
        guard let artifact = display.artifact, let sessionID else { return nil }
        return model.chatMediaIdentity(blobID: artifact.id, sessionID: sessionID)
    }

    private func load() async {
        guard presentationActivity.allowsPresentationPublication else { return }
        guard let artifact = display.artifact, let identity = mediaIdentity else {
            failed = true
            return
        }
        if prepared != nil { return }
        failed = false
        do {
            let document = try await model.chatMedia.inlineArtifact(for: identity) { payload in
                return try await AttachmentFilePreviewPolicy.prepare(
                    data: payload.data,
                    name: artifact.name,
                    mimeType: artifact.mimeType,
                    rendersMarkdownImages: true
                )
            }
            guard !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication,
                  mediaIdentity == identity else { return }
            loadedIdentity = identity
            loadedDocument = document
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication,
                  mediaIdentity == identity else { return }
            failed = true
        }
    }
}

private struct DisplayDocumentSummary: View {
    let display: DisplayProjection

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: display.kind == .pdf ? "doc.richtext.fill" : "doc.fill")
                .font(TronTypography.sans(size: 38, weight: .semibold))
                .foregroundStyle(Color.tronAccent)
            Text(display.artifact?.name ?? display.title)
                .font(TronTypography.buttonSM)
                .foregroundStyle(Color.tronPrimary)
            Text(display.fallbackText)
                .font(TronTypography.secondaryDescription)
                .foregroundStyle(Color.tronPrimary)
                .multilineTextAlignment(.center)
        }
        .padding(24)
        .frame(maxWidth: .infinity, minHeight: 180)
    }
}

struct PreparedDisplayHTML: Sendable, ChatInlineArtifact {
    let source: String

    var accountedBytes: Int { source.utf8.count }
}

private struct DisplayHTMLArtifactView: View {
    let sessionID: String?
    let display: DisplayProjection
    let context: DisplayRenderContext
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var loadedIdentity: ChatMediaIdentity?
    @State private var loadedHTML: String?
    @State private var networkBlock: WKContentRuleList?
    @State private var failed = false

    var body: some View {
        Group {
            if let html, let networkBlock = networkBlock ?? DisplayHTMLSandbox.compiledNetworkBlock {
                DisplayHTMLWebView(
                    html: html,
                    networkBlock: networkBlock,
                    allowsScripts: context == .sheet && DisplayHTMLSandbox.admitsScripts
                )
            } else if failed {
                DisplayUnavailableView(text: display.fallbackText)
            } else {
                TronLoadingState(label: "Preparing HTML…", accent: .tronAccent)
            }
        }
        .task(id: PresentationActivityTaskID(
            source: mediaIdentity,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) { await load() }
    }

    private var mediaIdentity: ChatMediaIdentity? {
        guard let artifact = display.artifact, let sessionID else { return nil }
        return model.chatMediaIdentity(blobID: artifact.id, sessionID: sessionID)
    }

    private var html: String? {
        guard let identity = mediaIdentity else { return nil }
        if loadedIdentity == identity, let loadedHTML { return loadedHTML }
        return model.chatMedia.retainedInlineArtifact(for: identity, as: PreparedDisplayHTML.self)?.source
    }

    private func load() async {
        guard presentationActivity.allowsPresentationPublication else { return }
        guard let artifact = display.artifact, artifact.size <= 5 * 1_024 * 1_024,
              let identity = mediaIdentity else {
            failed = true
            return
        }
        failed = false
        do {
            let rules = try await DisplayHTMLSandbox.networkBlock()
            guard !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication,
                  mediaIdentity == identity else { return }
            networkBlock = rules
            if html != nil { return }
            let source = try await model.chatMedia.inlineArtifact(for: identity) { payload in
                guard let source = String(data: payload.data, encoding: .utf8) else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                return PreparedDisplayHTML(source: source)
            }
            guard !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication,
                  mediaIdentity == identity else { return }
            loadedIdentity = identity
            loadedHTML = source.source
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled,
                  presentationActivity.allowsPresentationPublication,
                  mediaIdentity == identity else { return }
            failed = true
        }
    }
}

struct DisplayHTMLWebView: UIViewRepresentable {
    let html: String
    let networkBlock: WKContentRuleList
    let allowsScripts: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> TronTopBlurWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(networkBlock)
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        let peerConnectionsDisabled = DisplayHTMLSandbox.disablePeerConnections(configuration.preferences)
        context.coordinator.runsScripts = allowsScripts && peerConnectionsDisabled
        if allowsScripts, !peerConnectionsDisabled {
            Task {
                await AppLog.shared.recordCausal(
                    name: "display.html", outcome: "failure", details: "scripts=off peerConnectionsDisabled=false"
                )
            }
        }
        let view = TronTopBlurWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.allowsLinkPreview = false
        return view
    }

    func updateUIView(_ view: TronTopBlurWebView, context: Context) {
        view.reportTopBlur(to: context.environment.tronTopBlurFeed)
        guard context.coordinator.loadedHTML != html else { return }
        context.coordinator.loadedHTML = html
        context.coordinator.awaitsRequestedLoad = true
        let policy = DisplayHTMLSandbox.contentSecurityPolicy(runsScripts: context.coordinator.runsScripts)
        view.loadHTMLString("<meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\">" + html, baseURL: nil)
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var loadedHTML: String?
        var runsScripts = false
        var awaitsRequestedLoad = false

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            preferences: WKWebpagePreferences,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
        ) {
            preferences.allowsContentJavaScript = runsScripts
            decisionHandler(admits(navigationAction) ? .allow : .cancel, preferences)
        }

        private func admits(_ action: WKNavigationAction) -> Bool {
            guard let url = action.request.url, url.scheme?.lowercased() == "about" else { return false }
            if action.targetFrame?.isMainFrame == false { return true }
            if awaitsRequestedLoad {
                awaitsRequestedLoad = false
                return true
            }
            return url.absoluteString.hasPrefix("about:blank#")
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? { nil }

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
        ) { decisionHandler(.deny) }

        func webView(
            _ webView: WKWebView,
            requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
        ) { decisionHandler(.deny) }
    }
}

@MainActor
enum DisplayHTMLSandbox {
    private(set) static var compiledNetworkBlock: WKContentRuleList?

    static func contentSecurityPolicy(runsScripts: Bool) -> String {
        let inert = "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; frame-src 'none'; connect-src 'none'; base-uri 'none'"
        return runsScripts ? inert + "; script-src 'unsafe-inline' blob:; worker-src 'none'" : inert
    }

    static func networkBlock() async throws -> WKContentRuleList {
        if let compiledNetworkBlock { return compiledNetworkBlock }
        do {
            guard let rules = try await WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: "display-html-network-block",
                encodedContentRuleList: """
                [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
                 {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}},
                 {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}}]
                """
            ) else { throw CocoaError(.featureUnsupported) }
            compiledNetworkBlock = rules
            return rules
        } catch {
            await AppLog.shared.recordCausal(name: "display.html", outcome: "failure", details: "networkRules=false")
            throw error
        }
    }

    #if TRON_PRIVATE_VARIABLE_BLUR || (DEBUG && HOSTED_TEST)
    static let admitsScripts = true

    static func disablePeerConnections(_ preferences: WKPreferences) -> Bool {
        guard preferences.responds(to: NSSelectorFromString("_setPeerConnectionEnabled:")),
              preferences.responds(to: NSSelectorFromString("_peerConnectionEnabled")) else { return false }
        preferences.setValue(false, forKey: "peerConnectionEnabled")
        return preferences.value(forKey: "peerConnectionEnabled") as? Bool == false
    }
    #else
    static let admitsScripts = false

    static func disablePeerConnections(_ preferences: WKPreferences) -> Bool { false }
    #endif
}

private struct DisplayVideoArtifactView: View {
    let sessionID: String?
    let display: DisplayProjection
    let context: DisplayRenderContext
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var playback = DisplayVideoPlayback()

    var body: some View {
        Group {
            if let player = playback.player {
                VideoPlayer(player: player)
                    .accessibilityIdentifier(context == .sheet ? "display.video.sheet.player" : "display.video.player")
                    .frame(minHeight: 220)
            } else if playback.failed || mediaIdentity == nil {
                DisplayUnavailableView(text: display.fallbackText)
            } else {
                TronLoadingState(label: "Preparing media…", accent: .tronAccent)
                    .frame(minHeight: 220)
            }
        }
        .task(id: PresentationActivityTaskID(
            source: mediaIdentity,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) {
            guard presentationActivity.allowsPresentationPublication,
                  let artifact = display.artifact, let sessionID,
                  let identity = mediaIdentity else {
                playback.stop()
                return
            }
            await playback.prepare(mimeType: artifact.mimeType) {
                let url = try await model.displayArtifactFile(
                    id: artifact.id,
                    sessionID: sessionID,
                    profileID: identity.profileID,
                    maximumBytes: artifact.size,
                    expectedBytes: Int64(artifact.size)
                )
                guard presentationActivity.allowsPresentationPublication,
                      mediaIdentity == identity else {
                    BoundedHTTPFileStaging.shared.discard(url)
                    throw CancellationError()
                }
                return url
            }
        }
        .onChange(of: presentationActivity) { _, activity in
            if !activity.allowsPresentationPublication { playback.stop() }
        }
        .onDisappear { playback.stop() }
        #if HOSTED_TEST
        .overlay(alignment: .topLeading) {
            TimelineView(.periodic(from: .now, by: 0.1)) { _ in
                Text(String(format: "%.2f", playback.player?.currentTime().seconds ?? 0))
                    .font(.system(size: 1))
                    .accessibilityIdentifier(context == .sheet ? "display.video.sheet.playback-time" : "display.video.playback-time")
            }
            .frame(width: 1, height: 1)
            .opacity(0)
            .allowsHitTesting(false)
        }
        #endif
    }

    private var mediaIdentity: ChatMediaIdentity? {
        guard let artifact = display.artifact, let sessionID else { return nil }
        return model.chatMediaIdentity(blobID: artifact.id, sessionID: sessionID)
    }
}

private struct DisplayRemoteWebView: View {
    let display: DisplayProjection

    var body: some View {
        if let value = display.remoteURL, let url = URL(string: value) {
            TronSafariView(url: url)
        } else {
            DisplayUnavailableView(text: display.fallbackText)
        }
    }
}

private struct DisplayUnavailableView: View {
    let text: String

    var body: some View {
        TronInfoCard(icon: "rectangle.slash", text: text, accent: .tronAccent)
            .padding(20)
            .frame(maxWidth: .infinity, minHeight: 160)
    }
}

private struct LiveDisplayView: View {
    private struct Source: Hashable {
        let sessionID: String
        let profileID: String
        let display: ComputerRoute.Source
        let surface: PresentationSurfaceToken?
        let activityGeneration: UInt64
    }
    let route: ComputerRoute
    let onWindowFailure: ((GatewayClient.LiveError) -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @Environment(\.tronPresentationActivityCoordinator) private var activityCoordinator
    @Environment(\.tronPresentationSurfaceToken) private var surfaceToken
    @State private var image: UIImage?
    @State private var failure: GatewayClient.LiveError?
    @State private var renderedSource: Source?
    @State private var requestID = UUID()
    @State private var viewingActivity = LiveViewingActivity()

    var body: some View {
        let display = route.source
        let source = Source(sessionID: route.sessionID, profileID: route.profileID, display: display,
                            surface: surfaceToken, activityGeneration: viewingActivity.generation)
        let managedActivityAllowsPublication = surfaceToken.map {
            activityCoordinator?.activity(for: $0).allowsPresentationPublication == true
        } ?? false
        let active = scenePhase == .active && viewingActivity.allowsViewing && presentationActivity.allowsPresentationPublication
            && managedActivityAllowsPublication && model.selectedGatewayProfileID() == route.profileID && display.admits(model.gatewayConnectionID)
        let rendersCurrentResult = renderedSource == source && active
        ZStack {
            if rendersCurrentResult, let image {
                let browser = display.isBrowser
                let bottom = browser ? max(TronSheetStage.bottomSafeArea, TronSheetStage.isEnabled ? TronSheetStage.restingBottomRadius : 0) : 0
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.bottom, bottom)
                    .background {
                        if browser {
                            GeometryReader { proxy in
                                let height = proxy.size.width * image.size.height / image.size.width
                                Color.clear.tronSheetFitHeight(proxy.safeAreaInsets.top + height + bottom)
                            }
                        }
                    }
                    .accessibilityLabel(display.altText)
            } else if rendersCurrentResult, let failure {
                ScrollView {
                    TronInfoCard(icon: "rectangle.slash", text: failure.message, accent: .tronAccent)
                        .tronSheetContentInsets()
                }
                .tronScrollEdgeChrome()
            } else if active {
                TronSheetLoadingState(label: display.isBrowser ? "Connecting to browser…" : "Connecting to window…")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(LiveActivityHost(activity: viewingActivity).allowsHitTesting(false))
        .ignoresSafeArea(.container, edges: !display.isBrowser && rendersCurrentResult && image != nil ? .top : [])
        .task(id: PresentationActivityTaskID(source: source, presentationActive: active)) {
            guard !Task.isCancelled else { return }
            let request = UUID()
            requestID = request
            image = nil
            failure = nil
            renderedSource = nil
            guard active else { return }
            await receiveFrames(source: source, request: request)
        }
    }

    private func receiveFrames(source: Source, request: UUID) async {
        func current() -> Bool {
            guard let activityCoordinator, let surface = source.surface else { return false }
            let activity = activityCoordinator.activity(for: surface)
            return !Task.isCancelled && requestID == request && route.source == source.display
                && model.selectedGatewayProfileID() == source.profileID && source.display.admits(model.gatewayConnectionID)
                && viewingActivity.generation == source.activityGeneration && viewingActivity.allowsViewing
                && activity.allowsPresentationPublication
        }
        guard current() else { return }
        let lease: GatewayClient.LiveLease
        do {
            switch source.display {
            case .display(let display):
                guard let liveView = display.liveView else { throw GatewayClient.LiveError.ended }
                lease = try await model.openLiveView(kind: display.kind, viewId: liveView.viewId, generation: liveView.generation,
                                                     sessionID: source.sessionID, profileID: source.profileID)
            case .decision(let window):
                lease = window.lease
            case .handoff:
                preconditionFailure("Hand-off routes render HandoffControlView")
            }
        } catch {
            if current() {
                renderedSource = source
                failure = .classify(error)
            }
            return
        }
        await withTaskCancellationHandler {
            do {
                var lastSequence = 0
                while current() {
                    let update = try await lease.frame(after: lastSequence)
                    guard current() else { break }
                    switch update {
                    case .waiting: image = nil
                    case .unchanged: break
                    case let .frame(frame):
                        if frame.sequence > lastSequence {
                            let decoded = try await frame.decode()
                            guard current() else { break }
                            if let decoded {
                                lastSequence = frame.sequence
                                renderedSource = source
                                image = decoded
                            }
                        }
                    }
                    try await Task.sleep(for: .milliseconds(200))
                }
            } catch {
                if current() {
                    renderedSource = source
                    image = nil
                    if let onWindowFailure { onWindowFailure(.classify(error)) }
                    else { failure = .classify(error) }
                }
            }
            if requestID == request { image = nil }
            await lease.close()
        } onCancel: {
            Task { await lease.close() }
        }
    }
}

struct ComputerSheet: View {
    let route: ComputerRoute
    var onWindowFailure: ((GatewayClient.LiveError) -> Void)?

    var body: some View {
        if case .handoff(let toolCallID, let offer) = route.source {
            HandoffControlView(route: route, toolCallID: toolCallID, offer: offer)
                .id(offer.generation)
        } else {
            TronDocumentSheet(title: "Computer") {
                LiveDisplayView(route: route, onWindowFailure: onWindowFailure)
            }
        }
    }
}

struct DisplaySheet: View {
    let route: DisplayRoute
    @Environment(AppModel.self) private var model
    @PresentationState private var technicalTool: ChatToolPresentation?
    @PresentationState private var documentLeaseID = UUID()

    @ViewBuilder
    var body: some View {
        if (route.display.kind == .webpage || route.display.kind == .hls),
           let value = route.display.remoteURL,
           let url = URL(string: value) {
            TronSafariView(url: url)
                .ignoresSafeArea(.container, edges: .all)
                .accessibilityLabel(route.display.altText)
        } else if let page = imagePage(route) {
            AttachmentImagePreviewSheet(pages: route.gallery.isEmpty ? [page] : route.gallery.compactMap(imagePage), selection: page.id)
                .tronManagedSheet(item: $technicalTool, identity: { "\(route.sheetPresentationID).technical.\($0.id)" }) { tool in
                    ToolDetailSheet.technicalDetails(tool)
                }
        } else if let artifact = route.display.artifact,
                  [.markdown, .text, .code, .pdf, .document].contains(route.display.kind),
                  let identity = model.chatMediaDestinationIdentity(blobID: artifact.id, sessionID: route.sessionID) {
            AttachmentFilePreviewSheet(
                name: artifact.name,
                mimeType: artifact.mimeType,
                source: .remote(identity: identity, leaseID: documentLeaseID),
                title: route.display.title,
                fallbackText: route.display.fallbackText,
                markdownImages: route.display.markdownImages ?? [],
                markdownSessionID: route.sessionID,
                rendersMarkdownImages: true
            )
            .accessibilityLabel(route.display.altText)
        } else {
            let isVideo = route.display.kind == .video
            TronDocumentSheet(title: route.display.title) {
                let content = DisplayArtifactContent(sessionID: route.sessionID, display: route.display, context: .sheet)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                if isVideo {
                    content
                } else {
                    content.tronDocumentTopBlurSurface()
                }
            }
        }
    }

    private func imagePage(_ route: DisplayRoute) -> AttachmentImagePage? {
        guard let artifact = route.display.artifact, route.display.kind == .image,
              let identity = model.chatMediaDestinationIdentity(blobID: artifact.id, sessionID: route.sessionID) else { return nil }
        return AttachmentImagePage(id: route.id, source: .remote(identity, placeholder: model.chatMedia.cachedThumbnail(for: identity)), title: route.display.title,
                                   accessibilityLabel: route.display.altText,
                                   onTechnicalDetails: route.technicalTool.map { tool in { technicalTool = tool } })
    }
}
