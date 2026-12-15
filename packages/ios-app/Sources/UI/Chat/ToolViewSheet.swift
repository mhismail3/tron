import SwiftUI
import TronMobileCore

struct ToolViewBody: View {
    let view: ToolView
    let accent: Color
    var status: (text: String, icon: String, tint: Color)?

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            header
            ForEach(Array(view.body.enumerated()), id: \.offset) { index, block in
                ToolViewBlockView(block: block, accent: accent)
                    .tronSheetLastSurfaceHoldsText(index == view.body.count - 1 && block.isSelectableText)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tool-view")
    }

    @ViewBuilder private var header: some View {
        if view.title != nil || view.summary != nil || status != nil {
            VStack(alignment: .leading, spacing: 10) {
                if let title = view.title {
                    Text(title)
                        .font(TronTypography.headline)
                        .foregroundStyle(Color.tronPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                if view.summary != nil || status != nil {
                    ToolChipFlowLayout(spacing: TronSpacing.sm) {
                        if let summary = view.summary { TronTagPill(text: summary, accent: accent) }
                        if let status { TronTagPill(icon: status.icon, text: status.text, accent: status.tint).monospacedDigit() }
                    }
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
}

extension ToolViewBlock {
    var isSelectableText: Bool {
        switch self {
        case .markdown, .code, .diff, .terminal, .json: true
        case .keyValue, .table, .list, .image, .link, .display, .messages: false
        }
    }
}

struct ToolViewBlockView: View {
    let block: ToolViewBlock
    let accent: Color

    var body: some View {
        switch block {
        case let .keyValue(title, rows):
            TronMetadataTable(title: title, accent: accent, rows: rows.enumerated().map { index, row in
                TronMetadataTableRow(id: "\(index)", title: row.label, value: row.value)
            })
        case let .markdown(title, text):
            card(title) {
                TronMarkdownView(text: text, streaming: false)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .modifier(TronSheetLastSurfaceClearance())
            }
        case let .code(title, text):
            section(title) { ToolViewFlatText(text: text) }
        case let .diff(title, patch):
            section(title) {
                if let lines = ToolDiffPresentation.make(unifiedPatch: patch)?.lines {
                    ToolDiffView(lines: lines, surfaceStyle: .scrollOptimized)
                }
            }
        case let .terminal(title, command, output, exitCode):
            section(title) {
                VStack(alignment: .leading, spacing: 10) {
                    if let command {
                        Text(verbatim: "$ \(command)")
                            .font(TronTypography.code(size: TronTypography.sizeBodySM, weight: .semibold))
                            .foregroundStyle(Color.tronPrimary)
                    }
                    if !output.isEmpty {
                        Text(verbatim: ToolTextPreview.make(output).text)
                            .font(TronTypography.code(size: TronTypography.sizeBodySM))
                            .foregroundStyle(Color.tronPrimary)
                    }
                    if let exitCode, exitCode != 0 {
                        Text("Exit code \(exitCode)")
                            .font(TronTypography.code(size: TronTypography.sizeBodySM, weight: .semibold))
                            .foregroundStyle(Color.tronError)
                    }
                }
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .modifier(TronSheetLastSurfaceClearance(radius: 12))
                .tronScrollSurface(cornerRadius: 12)
            }
        case let .table(title, columns, cells):
            card(title) {
                ScrollView(.horizontal) {
                    Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                        GridRow {
                            ForEach(Array(columns.enumerated()), id: \.offset) { _, column in
                                Text(column).font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                                    .foregroundStyle(Color.tronPrimary)
                            }
                        }
                        ForEach(Array(cells.enumerated()), id: \.offset) { _, row in
                            GridRow {
                                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                    Text(cell).font(TronTypography.body).foregroundStyle(Color.tronPrimary)
                                }
                            }
                        }
                    }
                    .padding(14)
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .modifier(TronSheetLastSurfaceClearance(radius: 12))
            }
        case let .list(title, items):
            card(title) {
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    if index > 0 { Divider().overlay(accent.opacity(0.18)) }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.title)
                            .font(TronTypography.sans(size: TronTypography.sizeBody, weight: item.detail == nil ? .regular : .semibold))
                            .foregroundStyle(Color.tronPrimary)
                        if let detail = item.detail {
                            Text(detail)
                                .font(TronTypography.body)
                                .foregroundStyle(Color.tronPrimary)
                        }
                        if let url = item.url, let sessionID = ToolViewSessionLink.sessionID(url) {
                            ToolViewSessionLink(sessionID: sessionID, label: "Open transcript", accent: accent)
                        } else if let url = item.url, let destination = NativeExtensionText.safeURL(url) {
                            Link(destination: destination) {
                                Text(destination.host() ?? url).lineLimit(1).truncationMode(.middle)
                            }
                            .font(TronTypography.bodySM)
                            .foregroundStyle(accent)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
            }
        case let .image(title, blobId, altText):
            section(title) {
                TranscriptImageChip(partID: blobId, blobID: blobId).accessibilityLabel(altText)
            }
        case let .link(title, url, detail):
            card(title) {
                let session = ToolViewSessionLink.sessionID(url)
                VStack(alignment: .leading, spacing: 2) {
                    if let sessionID = session {
                        ToolViewSessionLink(sessionID: sessionID, label: detail ?? "Open session", accent: accent)
                    } else if let destination = NativeExtensionText.safeURL(url) {
                        Link(destination: destination) { Text(url).lineLimit(2).truncationMode(.middle) }
                            .foregroundStyle(accent)
                    } else {
                        Text(url).lineLimit(2).truncationMode(.middle).foregroundStyle(Color.tronPrimary).textSelection(.enabled)
                    }
                    if let detail, session == nil { Text(detail).foregroundStyle(Color.tronPrimary) }
                }
                .font(TronTypography.body)
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        case let .json(title, value):
            section(title) { ToolViewFlatText(text: JSONValue(value).prettyPrinted) }
        case let .display(display):
            ToolViewDisplayLink(display: display, accent: accent)
        case let .messages(title, highlight, empty, note, items):
            section(title) { ToolViewMessages(items: items, highlight: highlight, empty: empty, note: note, accent: accent) }
        }
    }

    private func card<Content: View>(_ title: String?, @ViewBuilder content: () -> Content) -> some View {
        section(title) {
            VStack(alignment: .leading, spacing: 0) { content() }
                .frame(maxWidth: .infinity, alignment: .leading)
                .tronGlassSurface()
        }
    }

    private func section<Content: View>(_ title: String?, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            if let title { TronTechnicalSectionLabel(title) }
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension EnvironmentValues {
    @Entry var toolDisplayHandoff: ((String, DisplayPresentationCommand) -> Void)?
    @Entry var toolDisplayActivation: ((DisplayPresentationCommand) -> Void)?
}

struct ToolViewDisplayLink: View {
    let display: DisplayProjection
    let accent: Color
    @Environment(\.canonicalResourceSessionID) private var sessionID
    @Environment(\.toolDisplayActivation) private var activate

    var body: some View {
        let label = Label(display.title, systemImage: display.liveView == nil ? "rectangle.on.rectangle" : "safari")
            .font(TronTypography.body)
            .frame(maxWidth: .infinity, alignment: .leading)
        if let sessionID, let activate {
            Button {
                let route = DisplayRoute(sessionID: sessionID, display: display)
                activate(DisplayPresentationPolicy.activationSurface(for: display) == .floating ? .showFloating(route) : .showSheet(route))
            } label: { label.foregroundStyle(accent) }
            .buttonStyle(.plain)
            .accessibilityIdentifier("tool-view-display-\(display.displayId)")
        } else {
            label.foregroundStyle(Color.tronPrimary)
        }
    }
}

struct ToolViewSessionLink: View {
    let sessionID: String
    let label: String
    let accent: Color
    @Environment(AppModel.self) private var model: AppModel?
    @Environment(\.dismiss) private var dismiss

    static func sessionID(_ raw: String) -> String? {
        guard let url = URL(string: raw), url.scheme == "tron", url.host == "session",
              let id = url.pathComponents.dropFirst().first, !id.isEmpty else { return nil }
        return id
    }

    var body: some View {
        Button {
            guard let model else { return }
            dismiss()
            model.requestPushNavigation(PushNotificationTap(sessionID: sessionID, machineID: model.gatewayInfo?.machineId))
        } label: {
            Label(label, systemImage: "bubble.left.and.text.bubble.right").font(TronTypography.bodySM).foregroundStyle(accent)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("tool-view-session-\(sessionID)")
    }
}

struct ToolViewMessages: View {
    let items: [ToolViewMessage]
    let highlight: String?
    let empty: String?
    let note: String?
    let accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            if items.isEmpty, let empty {
                TronPlaceholderState(title: empty, icon: "text.magnifyingglass", accent: .tronAccent)
                    .frame(maxWidth: .infinity)
            }
            ForEach(items, id: \.id) { item in
                ToolViewMessageRow(item: item, highlight: highlight, accent: accent, dimmed: items.contains { $0.focus == true } && item.focus != true)
            }
            if let note { TronSettingsCaption(note) }
        }
    }
}

struct ToolViewMessageRow: View {
    let item: ToolViewMessage
    let highlight: String?
    let accent: Color
    let dimmed: Bool
    @Environment(\.tronSheetFitsContent) private var fits

    private var date: Date? { item.at.flatMap(GatewayTimestamp.parse) }
    private var role: (text: String, tone: Color) {
        if let tool = item.tool { return (tool, .tronAccent) }
        return (HomeHistoryPresentation.actor(item.actor), HomeHistoryRows.tone(item.actor))
    }
    private var tag: String? {
        item.tool == nil ? HomeHistoryPresentation.kind(item.kind, actor: item.actor) : HomeHistoryPresentation.actor(item.actor)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                TronListStatusPill(status: TronListStatus(text: role.text, tone: role.tone))
                if let tag { TronListTagPill(tag: TronListTag(text: tag)) }
                Spacer(minLength: 8)
                if let date {
                    Text(TronListTime.short(date))
                        .font(TronTypography.bodySM)
                        .foregroundStyle(Color.tronTextMuted)
                        .monospacedDigit()
                        .lineLimit(1)
                }
            }
            Text(excerpt)
                .font(TronTypography.body)
                .foregroundStyle(Color.tronPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                Text(verbatim: "#\(item.id)").font(TronTypography.code(size: TronTypography.sizeSecondary))
                if let date { Text(date.formatted(date: .abbreviated, time: .shortened)).foregroundStyle(Color.tronTextMuted) }
                Spacer(minLength: 8)
                if let omitted = item.omitted, omitted > 0 { Text("+\(omitted.formatted()) characters") }
            }
            .font(TronTypography.caption)
            .foregroundStyle(Color.tronPrimary)
            .lineLimit(1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface()
        .overlay {
            if item.focus == true {
                TronSurfaceShape.resolve(cornerRadius: 12, inFittedSheet: fits).stroke(accent.opacity(0.5), lineWidth: 1)
            }
        }
        .opacity(dimmed ? 0.78 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(item.focus == true ? .isSelected : [])
        .accessibilityIdentifier("tool-view-message-\(item.id)")
    }

    private var excerpt: AttributedString {
        var text = AttributedString(item.text)
        guard let highlight = highlight?.trimmingCharacters(in: .whitespacesAndNewlines), !highlight.isEmpty else { return text }
        var cursor = text.startIndex
        while cursor < text.endIndex, let found = text[cursor...].range(of: highlight, options: [.caseInsensitive, .diacriticInsensitive]) {
            text[found].backgroundColor = accent.opacity(0.22)
            text[found].font = TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold)
            cursor = found.upperBound
        }
        return text
    }

    private var accessibilityText: String {
        var parts = [role.text]
        if let tag { parts.append(tag) }
        if let date { parts.append(date.formatted(date: .abbreviated, time: .shortened)) }
        if item.focus == true { parts.append("Requested message") }
        parts.append(item.text)
        if let omitted = item.omitted, omitted > 0 { parts.append("\(omitted) more characters") }
        parts.append("Message \(item.id)")
        return parts.joined(separator: ", ")
    }
}

struct ToolViewFlatText: View {
    let text: String

    var body: some View {
        Text(verbatim: ToolTextPreview.make(text).text)
            .font(TronTypography.code(size: TronTypography.sizeBodySM))
            .foregroundStyle(Color.tronPrimary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(TronSheetLastSurfaceClearance(radius: 12))
            .tronScrollSurface(cornerRadius: 12)
    }
}

struct ToolTechnicalSection: Identifiable, Hashable {
    let title: String
    let text: String
    var id: String { title }
}

struct ToolTechnicalDetails: View {
    var metadataTitle = "Execution"
    let metadata: [TronTechnicalMetadataItem]
    let sections: [ToolTechnicalSection]
    let accent: Color
    @PresentationState private var full: ToolFullText?

    var body: some View {
        TronTechnicalDetailsSheet(accent: accent) {
            TronTechnicalMetadataSection(title: metadataTitle, items: metadata, accent: accent)
            let shown = sections.filter { !$0.text.isEmpty }
            ForEach(shown) { section in
                let preview = ToolTextPreview.make(section.text)
                VStack(alignment: .leading, spacing: 8) {
                    TronSectionHeader(action: preview.isBounded ? TronSectionHeaderAction(
                        title: "View all \(preview.totalLineCount) lines",
                        accessibilityLabel: "View all \(preview.totalLineCount) lines of \(section.title)",
                        hint: "Shows the full text",
                        identifier: "technical-view-all-\(section.title)",
                        action: { full = ToolFullText(title: section.title, text: section.text) }
                    ) : nil) { TronTechnicalSectionLabel(section.title) }
                    ToolViewFlatText(text: section.text)
                }
                .tronSheetLastSurfaceHoldsText(section.id == shown.last?.id)
                .containerValue(\.tronSettingsSection, false)
            }
        }
        .tronManagedSheet(item: $full, identity: { "tool.technical.full.\($0.id)" }) { item in
            TronDocumentSheet(title: item.title, accent: accent) {
                TronReadOnlyTextView(text: item.text, style: .code).tronDocumentTopBlurSurface()
            }
        }
    }
}

struct ToolDetailSheet: View {
    let tool: ChatToolPresentation
    @PresentationState private var showingTechnicalDetails = false
    @Environment(\.toolDisplayHandoff) private var handoff

    private var accent: Color { ToolDetailNavigationTitle.accent(for: tool) }
    private var view: ToolView { tool.view ?? Self.pendingView(tool) }

    static func pendingView(_ tool: ChatToolPresentation) -> ToolView {
        var body: [ToolViewBlock] = []
        if let request = tool.request, request != .null, request != .object([:]) {
            body.append(.code(title: "Input", text: request.prettyPrinted))
        }
        if !tool.content.isEmpty {
            body.append(.code(title: tool.isRunning ? "Live output" : "Result", text: tool.content))
        }
        return ToolView(schema: .tronToolviewV1, source: .inferred, body: body)
    }

    var body: some View {
        let status = ToolStatusChipPresentation.make(tool: tool)
        ScrollView {
            ToolViewBody(view: view, accent: accent, status: (status.text, status.icon, tool.error ? .tronError : accent))
                .environment(\.toolDisplayActivation, handoff.map { handoff in { [id = tool.id] command in handoff(id, command) } })
                .tronSheetContentInsets(top: 2)
        }
        .defaultScrollAnchor(.top, for: .initialOffset)
        .tronScrollEdgeChrome()
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                TronSheetInfoButton(accessibilityLabel: "Technical details", accent: accent) { showingTechnicalDetails = true }
            }
        }
        .tronManagedSheet(isPresented: $showingTechnicalDetails, identity: "chat.tool.technical.\(tool.id)") {
            Self.technicalDetails(tool)
        }
    }

    static func technicalDetails(_ tool: ChatToolPresentation) -> ToolTechnicalDetails {
        ToolTechnicalDetails(metadata: metadata(tool), sections: [
            ToolTechnicalSection(title: "Input", text: tool.request?.prettyPrinted ?? ""),
            ToolTechnicalSection(title: "Output", text: tool.content),
            ToolTechnicalSection(title: "Details JSON", text: tool.details?.prettyPrinted ?? ""),
        ], accent: ToolDetailNavigationTitle.accent(for: tool))
    }

    private static func sourceLabel(_ source: ToolViewSource) -> String {
        switch source {
        case .template: "Template"
        case .overrideFile: "Override file"
        case .mcp: "MCP result"
        case .inferred: "Inferred"
        }
    }

    private static func time(_ stamp: String) -> String {
        GatewayTimestamp.parse(stamp).map { $0.formatted(date: .abbreviated, time: .standard) } ?? stamp
    }

    private static func metadata(_ tool: ChatToolPresentation) -> [TronTechnicalMetadataItem] {
        var items = [
            TronTechnicalMetadataItem(title: "Tool", value: tool.toolName ?? tool.title, icon: ToolDetailPresentation.icon(for: tool.toolName ?? tool.title)),
            TronTechnicalMetadataItem(title: "Status", value: tool.subtitle, icon: tool.error ? "exclamationmark.triangle.fill" : "waveform.path.ecg"),
            TronTechnicalMetadataItem(title: "Call ID", value: tool.id, icon: "number"),
        ]
        if let view = tool.view { items.append(.init(title: "Sheet", value: sourceLabel(view.source), icon: "rectangle.stack")) }
        if tool.outputTruncated { items.append(.init(title: "Output", value: "Bounded by Gateway", icon: "text.badge.minus")) }
        if let startedAt = tool.startedAt { items.append(.init(title: "Started", value: time(startedAt), icon: "play")) }
        if let completedAt = tool.completedAt { items.append(.init(title: "Completed", value: time(completedAt), icon: "checkmark")) }
        if let duration = tool.elapsedMilliseconds() { items.append(.init(title: "Duration", value: ToolTiming.format(milliseconds: duration), icon: "timer")) }
        return items
    }
}
