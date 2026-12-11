import SwiftUI

struct TronTechnicalMetadataItem: Identifiable, Equatable {
    let title: String
    let value: String
    let icon: String

    var id: String { title }
}

struct TronMetadataTableRow: Identifiable {
    let id: String
    let title: String
    let value: String
    var icon: String?
}

struct TronMetadataValue {
    let full: String
    let display: String
    let isCode: Bool

    var copies: Bool { isCode && (display != full || full.count >= 16) }

    init(_ full: String) {
        self.full = full
        isCode = !full.isEmpty && !full.contains(where: \.isWhitespace)
            && full.contains { $0.isNumber || "/_.:-@#".contains($0) }
        display = isCode ? Self.short(full) : full
    }

    private static func short(_ token: String) -> String {
        if token.count > 24, token.hasPrefix("/") || token.hasPrefix("~/"), let last = token.split(separator: "/").last {
            return "…/" + short(String(last))
        }
        if UUID(uuidString: token) != nil { return String(token.prefix(8)) }
        guard token.count >= 12, token.allSatisfy(\.isHexDigit),
              token.contains(where: \.isNumber), token.contains(where: \.isLetter) else { return token }
        return String(token.prefix(9))
    }
}

struct TronMetadataTable: View {
    var title: String?
    let accent: Color
    let rows: [TronMetadataTableRow]

    var body: some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            if let title { TronTechnicalSectionLabel(title).containerValue(\.tronSettingsSection, false) }
            VStack(spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    if index > 0 { Divider().overlay(accent.opacity(0.18)) }
                    TronMetadataRow(row: row, accent: accent)
                }
            }
            .modifier(TronSheetLastSurfaceClearance(radius: 12))
            .tronGlassSurface()
        }
    }
}

private struct TronMetadataRow: View {
    private static let iconWidth: CGFloat = 16
    let row: TronMetadataTableRow
    let accent: Color
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var feedback = CodeCopyFeedbackLifecycle()

    var body: some View {
        let value = TronMetadataValue(row.value)
        if value.copies {
            Button {
                UIPasteboard.general.string = value.full
                TronHaptics.shared.play(.copied)
                feedback.markCopied()
            } label: { layout(value) }
            .buttonStyle(.plain)
            .accessibilityLabel(row.title)
            .accessibilityValue(feedback.copied ? "Copied" : value.display)
            .accessibilityHint("Copies the full value")
            .task(id: feedback.generation) {
                let generation = feedback.generation
                guard generation != 0 else { return }
                _ = await feedback.resetIfCurrent(generation)
            }
            .onAppear { feedback.appear() }
            .onDisappear { feedback.disappear() }
        } else {
            layout(value)
                .textSelection(.enabled)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(row.title), \(row.value)")
        }
    }

    private func layout(_ value: TronMetadataValue) -> some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize || value.full.isEmpty {
                stacked(value)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: TronSpacing.sm) {
                        label.lineLimit(1)
                        Spacer(minLength: TronSpacing.md)
                        text(value).lineLimit(1)
                        glyph(value)
                    }
                    stacked(value)
                }
            }
        }
        .padding(.horizontal, TronSpacing.lg)
        .padding(.vertical, TronSpacing.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func stacked(_ value: TronMetadataValue) -> some View {
        VStack(alignment: .leading, spacing: TronSpacing.xs) {
            HStack(alignment: .firstTextBaseline, spacing: TronSpacing.sm) {
                label
                Spacer(minLength: 0)
                glyph(value)
            }
            if !value.full.isEmpty {
                text(value)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, row.icon == nil ? 0 : Self.iconWidth + TronSpacing.sm)
            }
        }
    }

    private var label: some View {
        HStack(alignment: .firstTextBaseline, spacing: TronSpacing.sm) {
            if let icon = row.icon {
                Image(systemName: icon)
                    .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                    .foregroundStyle(accent)
                    .frame(width: Self.iconWidth)
            }
            Text(row.title)
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .foregroundStyle(Color.tronPrimary)
        }
    }

    @ViewBuilder
    private func text(_ value: TronMetadataValue) -> some View {
        if value.isCode {
            Text(verbatim: value.display)
                .font(TronTypography.code(size: TronTypography.sizeBody3))
                .foregroundStyle(Color.tronPrimary)
        } else {
            Text(verbatim: value.display)
                .font(TronTypography.sans(size: TronTypography.sizeBody3))
                .foregroundStyle(Color.tronPrimary)
        }
    }

    @ViewBuilder
    private func glyph(_ value: TronMetadataValue) -> some View {
        if value.copies {
            Image(systemName: feedback.copied ? "checkmark" : "doc.on.doc")
                .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
                .foregroundStyle(accent)
                .accessibilityHidden(true)
        }
    }
}

struct TronTechnicalMetadataSection: View {
    let title: String
    let items: [TronTechnicalMetadataItem]
    let accent: Color

    var body: some View {
        TronMetadataTable(
            title: title,
            accent: accent,
            rows: items.map {
                TronMetadataTableRow(id: $0.id, title: $0.title, value: $0.value, icon: $0.icon)
            }
        )
    }
}

struct TronTechnicalSectionLabel: View {
    let title: String

    init(_ title: String) {
        self.title = title
    }

    var body: some View {
        Text(title.uppercased())
            .tronSectionHeading()
            .foregroundStyle(Color.tronPrimary)
            .accessibilityAddTraits(.isHeader)
    }
}

struct TronSheetInfoButton: View {
    let accessibilityLabel: String
    var accent: Color?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "info.circle").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
        }
        .accessibilityLabel(accessibilityLabel)
    }
}

struct TronTechnicalDetailsSheet<Content: View>: View {
    let accent: Color
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                TronSettingsSections(alignment: .leading, spacing: TronSpacing.section, lazy: true) {
                    content()
                }
                .tronSettingsVisualTheme(accent: accent)
                .tronSheetContentInsets()
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .defaultScrollAnchor(.top, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(.top, for: .sizeChanges)
            .tronScrollEdgeChrome()
            .tronToolDetailNavigationChrome()
            .toolbar {
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: "Technical details", accent: accent)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: accent)
                    }
                    .accessibilityLabel("Done")
                }
            }
        }
        .tronTopBlur(.toolDetail)
        .tronPresentation()
    }
}
