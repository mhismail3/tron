import SwiftUI
import TronMobileCore

struct ToolViewBody: View {
    let view: ToolView
    let accent: Color
    var status: (text: String, icon: String, tint: Color)?

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            header
            ForEach(Array(view.body.enumerated()), id: \.offset) { _, block in
                ToolViewBlockView(block: block, accent: accent)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tool-view")
    }

    @ViewBuilder private var header: some View {
        if view.title != nil || view.summary != nil || status != nil {
            VStack(alignment: .leading, spacing: 6) {
                if let title = view.title {
                    Text(title)
                        .font(TronTypography.headline)
                        .foregroundStyle(Color.tronTextPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                if let summary = view.summary {
                    Text(summary)
                        .font(TronTypography.subheadline)
                        .foregroundStyle(Color.tronTextSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let status {
                    Label(status.text, systemImage: status.icon)
                        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                        .foregroundStyle(status.tint)
                        .monospacedDigit()
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
}

struct ToolViewBlockView: View {
    let block: ToolViewBlock
    let accent: Color

    var body: some View {
        switch block {
        case let .keyValue(title, rows):
            section(title) {
                VStack(spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                        if index > 0 { Divider().overlay(Color.tronTextMuted.opacity(0.25)) }
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(row.label).foregroundStyle(Color.tronTextSecondary)
                            Spacer(minLength: 12)
                            Text(row.value)
                                .foregroundStyle(Color.tronTextPrimary)
                                .multilineTextAlignment(.trailing)
                                .textSelection(.enabled)
                        }
                        .font(TronTypography.subheadline)
                        .padding(.vertical, 8)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        case let .markdown(title, text):
            section(title) {
                TronMarkdownView(text: text, streaming: false)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case let .code(title, text):
            section(title) { ToolViewFlatText(text: text, accent: accent) }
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
                            .foregroundStyle(Color.tronTextPrimary)
                    }
                    if !output.isEmpty {
                        Text(verbatim: ToolTextPreview.make(output).text)
                            .font(TronTypography.code(size: TronTypography.sizeBodySM))
                            .foregroundStyle(Color.tronTextSecondary)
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
                .tronScrollSurface(accent: accent, cornerRadius: 12, tintOpacity: 0.06)
            }
        case let .table(title, columns, cells):
            section(title) {
                ScrollView(.horizontal) {
                    Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                        GridRow {
                            ForEach(Array(columns.enumerated()), id: \.offset) { _, column in
                                Text(column).font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                                    .foregroundStyle(Color.tronTextSecondary)
                            }
                        }
                        ForEach(Array(cells.enumerated()), id: \.offset) { _, row in
                            GridRow {
                                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                    Text(cell).font(TronTypography.subheadline).foregroundStyle(Color.tronTextPrimary)
                                }
                            }
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            }
        case let .list(title, items):
            section(title) {
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.title)
                                .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                                .foregroundStyle(Color.tronTextPrimary)
                            if let detail = item.detail {
                                Text(detail)
                                    .font(TronTypography.subheadline)
                                    .foregroundStyle(Color.tronTextSecondary)
                            }
                            if let url = item.url, let destination = NativeExtensionText.safeURL(url) {
                                Link(destination: destination) {
                                    Text(destination.host() ?? url).lineLimit(1).truncationMode(.middle)
                                }
                                .font(TronTypography.bodySM)
                                .foregroundStyle(accent)
                            }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        case let .image(title, blobId, altText):
            section(title) {
                TranscriptImageChip(partID: blobId, blobID: blobId).accessibilityLabel(altText)
            }
        case let .link(title, url, detail):
            section(title) {
                VStack(alignment: .leading, spacing: 2) {
                    if let destination = NativeExtensionText.safeURL(url) {
                        Link(destination: destination) { Text(url).lineLimit(2).truncationMode(.middle) }
                            .foregroundStyle(accent)
                    } else {
                        Text(url).lineLimit(2).truncationMode(.middle).foregroundStyle(Color.tronTextPrimary).textSelection(.enabled)
                    }
                    if let detail { Text(detail).foregroundStyle(Color.tronTextSecondary) }
                }
                .font(TronTypography.subheadline)
            }
        case let .json(title, value):
            section(title) { ToolViewFlatText(text: JSONValue(value).prettyPrinted, accent: accent) }
        case let .display(display):
            ToolViewDisplayLink(display: display, accent: accent)
        }
    }

    private func section<Content: View>(_ title: String?, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                Text(title.uppercased()).tronSectionHeading().foregroundStyle(Color.tronTextMuted)
            }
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
            .font(TronTypography.subheadline)
            .frame(maxWidth: .infinity, alignment: .leading)
        if let sessionID, let activate {
            Button {
                let route = DisplayRoute(sessionID: sessionID, display: display)
                activate(DisplayPresentationPolicy.activationSurface(for: display) == .floating ? .showFloating(route) : .showSheet(route))
            } label: { label.foregroundStyle(accent) }
            .buttonStyle(.plain)
            .accessibilityIdentifier("tool-view-display-\(display.displayId)")
        } else {
            label.foregroundStyle(Color.tronTextSecondary)
        }
    }
}

struct ToolViewFlatText: View {
    let text: String
    let accent: Color

    var body: some View {
        Text(verbatim: ToolTextPreview.make(text).text)
            .font(TronTypography.code(size: TronTypography.sizeBodySM))
            .foregroundStyle(Color.tronTextSecondary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronScrollSurface(accent: accent, cornerRadius: 12, tintOpacity: 0.06)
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
            ForEach(sections.filter { !$0.text.isEmpty }) { section in
                let preview = ToolTextPreview.make(section.text)
                VStack(alignment: .leading, spacing: 8) {
                    TronTechnicalSectionLabel(section.title)
                    ToolViewFlatText(text: section.text, accent: .tronSlate)
                    if preview.isBounded {
                        Button("View all \(preview.totalLineCount) lines") { full = ToolFullText(title: section.title, text: section.text) }
                            .font(TronTypography.buttonSM)
                            .foregroundStyle(accent)
                    }
                }
                .containerValue(\.tronSettingsSection, false)
            }
        }
        .tronManagedSheet(item: $full, identity: { "tool.technical.full.\($0.id)" }) { item in
            ToolTextSheet(title: item.title, text: item.text, accent: accent)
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

    private static func metadata(_ tool: ChatToolPresentation) -> [TronTechnicalMetadataItem] {
        var items = [
            TronTechnicalMetadataItem(title: "Tool", value: tool.toolName ?? tool.title, icon: ToolDetailPresentation.icon(for: tool.toolName ?? tool.title)),
            TronTechnicalMetadataItem(title: "Status", value: tool.subtitle, icon: tool.error ? "exclamationmark.triangle.fill" : "waveform.path.ecg"),
            TronTechnicalMetadataItem(title: "Call ID", value: tool.id, icon: "number"),
        ]
        if let view = tool.view { items.append(.init(title: "Sheet", value: sourceLabel(view.source), icon: "rectangle.stack")) }
        if tool.outputTruncated { items.append(.init(title: "Output", value: "Bounded by Gateway", icon: "text.badge.minus")) }
        if let startedAt = tool.startedAt { items.append(.init(title: "Started", value: startedAt, icon: "play")) }
        if let completedAt = tool.completedAt { items.append(.init(title: "Completed", value: completedAt, icon: "checkmark")) }
        if let duration = tool.elapsedMilliseconds() { items.append(.init(title: "Duration", value: ToolTiming.format(milliseconds: duration), icon: "timer")) }
        return items
    }
}
