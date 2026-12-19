import SwiftUI
import TronMobileCore

struct ExtensionRetainedContent: Equatable {
    enum Style: Equatable {
        case text([String])
        case frame(ExtensionFrame)
        case status(String)
    }

    struct Entry: Equatable, Identifiable {
        let id: String
        let producer: String
        let style: Style
    }

    let entries: [Entry]

    var isEmpty: Bool { entries.isEmpty }

    var producers: [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        var unknownCount = 0
        for entry in entries {
            guard entry.producer != Self.unknownProducer else { continue }
            guard seen.insert(entry.producer).inserted else { continue }
            ordered.append(entry.producer)
        }
        unknownCount = entries.filter { $0.producer == Self.unknownProducer }.count
        return unknownCount > 0 ? ordered + [Self.unknownProducer] : ordered
    }

    func entries(forProducer producer: String) -> [Entry] {
        entries.filter { $0.producer == producer }
    }

    static let unknownProducer = "Unknown extension"
}

enum ExtensionRetainedContentPolicy {
    static func presentableWidgetLines(_ widget: ExtensionWidget) -> [String] {
        widget.lines
            .map(NativeExtensionText.clean)
            .filter { !$0.isEmpty }
    }

    static func presentableStatusText(_ raw: String) -> String {
        raw.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func presentableStatuses(
        _ statuses: WireMap<String>?
    ) -> [(key: String, text: String)] {
        (statuses?.entries ?? []).sorted { $0.0 < $1.0 }.compactMap { key, value in
            let text = presentableStatusText(value)
            return text.isEmpty ? nil : (key, text)
        }
    }

    static func presentableSurfaces(_ surfaces: [ExtensionSurface]) -> [ExtensionSurface] {
        surfaces
            .filter { $0.kind == .widget && $0.lifecycle != .blocking }
            .filter { !$0.frame.lines.isEmpty }
            .sorted { $0.id < $1.id }
    }

    static func content(
        widgets: [ExtensionWidget]?,
        surfaces: [ExtensionSurface]?,
        statuses: WireMap<String>? = nil,
        statusOwners: WireMap<ExtensionOwner>? = nil
    ) -> ExtensionRetainedContent {
        var entries: [ExtensionRetainedContent.Entry] = []
        for widget in widgets ?? [] {
            guard widget.owner?.kind != .subagent else { continue }
            let lines = presentableWidgetLines(widget)
            guard !lines.isEmpty else { continue }
            entries.append(.init(
                id: "widget:\(widget.key)",
                producer: widget.owner?.title ?? ExtensionRetainedContent.unknownProducer,
                style: .text(lines)
            ))
        }
        for surface in presentableSurfaces(surfaces ?? []) {
            guard surface.provenance?.kind != .subagent else { continue }
            entries.append(.init(
                id: "surface:\(surface.id)",
                producer: surfaceProvenanceTitle(surface.provenance?.source),
                style: .frame(surface.frame)
            ))
        }
        for status in presentableStatuses(statuses) {
            guard statusOwners?[status.key]?.kind != .subagent else { continue }
            entries.append(.init(
                id: "status:\(status.key)",
                producer: statusOwners?[status.key]?.title ?? ExtensionRetainedContent.unknownProducer,
                style: .status(status.text)
            ))
        }
        return ExtensionRetainedContent(entries: entries)
    }

    static func surfaceProvenanceTitle(_ source: String?) -> String {
        guard let source else { return ExtensionRetainedContent.unknownProducer }
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ExtensionRetainedContent.unknownProducer }
        return trimmed.count <= maximumProvenanceTitleLength
            ? trimmed
            : String(trimmed.prefix(maximumProvenanceTitleLength)) + "…"
    }

    static let maximumProvenanceTitleLength = 64
}

struct UnifiedActivityButton: View {
    let contentCount: Int
    let side: CGFloat
    let glassNamespace: Namespace.ID
    let onTap: () -> Void

    var body: some View {
        ComposerCircleButton(side: side, glassID: "chat-unified-activity", glassNamespace: glassNamespace, onTap: onTap) {
            Image(systemName: "square.on.square.dashed")
                .font(TronTypography.sans(
                    size: ComposerControlMetrics.symbolSize,
                    weight: .semibold
                ))
                .foregroundStyle(Color.tronAccent)
        }
        .accessibilityLabel("Extension content")
        .accessibilityValue("\(contentCount) available")
        .accessibilityHint("Shows activity details")
    }
}

struct RunningChildTasksButton: View {
    let count: Int
    let side: CGFloat
    let glassNamespace: Namespace.ID
    let onTap: () -> Void

    var body: some View {
        ComposerCircleButton(side: side, glassID: "chat-running-child-tasks", glassNamespace: glassNamespace, onTap: onTap) {
            ProcessActivityOrb()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .topTrailing) {
                    if count > 1 {
                        Text(count.formatted())
                            .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(Color(uiColor: .systemBackground))
                            .padding(.horizontal, 5)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(Capsule().fill(Color.tronAccent))
                            .accessibilityHidden(true)
                    }
                }
        }
        .accessibilityLabel("Child tasks")
        .accessibilityValue("\(count) running")
        .accessibilityHint("Opens this session's tasks")
    }
}

private struct ComposerCircleButton<Label: View>: View {
    let side: CGFloat
    let glassID: String
    let glassNamespace: Namespace.ID
    let onTap: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Button(action: onTap) {
            label
                .frame(width: side, height: side)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(
            .regular.interactive(),
            in: .circle
        )
        .glassEffectID(glassID, in: glassNamespace)
        .glassEffectTransition(.matchedGeometry)
        .transition(.opacity)
    }
}
