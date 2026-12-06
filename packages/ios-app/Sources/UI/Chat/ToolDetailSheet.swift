import SwiftUI
import TronMobileCore

struct ToolDetailCodeBlock: View {
    let text: String
    let accent: Color

    var body: some View {
        Text(verbatim: text)
            .font(TronTypography.code(size: TronTypography.sizeBodySM))
            .foregroundStyle(Color.tronTextSecondary)
            .textSelection(.enabled)
            .padding(12)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(accent.opacity(0.04), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

struct ChatDetailSheet<Content: View>: View {
    let title: String
    var icon: String?
    let accent: Color
    @ViewBuilder let content: Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) { content }
                    .tronSheetContentInsets(top: 2)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .defaultScrollAnchor(.top, for: .initialOffset)
            .tronScrollEdgeChrome()
            .tronToolDetailNavigationChrome()
            .toolbar {
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: title, accent: accent, icon: icon)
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

struct ToolFullText: Identifiable, Hashable {
    let title: String
    let text: String
    var id: String { title }
}

struct ToolTextSheet: View {
    let title: String
    let text: String
    let accent: Color
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TronReadOnlyTextView(text: text, style: .code)
                .tronDocumentTopBlurSurface()
                .ignoresSafeArea(.container, edges: .bottom)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        TronSheetTitle(title: title, accent: accent)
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
        .tronTopBlur(.sheet)
        .tint(accent)
    }
}

enum ToolChipFlowLayoutPolicy {
    static func frames(
        for sizes: [CGSize],
        availableWidth: CGFloat,
        spacing: CGFloat
    ) -> [CGRect] {
        let width = availableWidth.isFinite ? max(1, availableWidth) : 1
        let gap = spacing.isFinite ? max(0, spacing) : 0
        var frames: [CGRect] = []
        frames.reserveCapacity(sizes.count)
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for measured in sizes {
            let size = CGSize(
                width: measured.width.isFinite ? min(width, max(1, measured.width)) : width,
                height: measured.height.isFinite ? max(1, measured.height) : 1
            )
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + gap
                rowHeight = 0
            }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            x += size.width + gap
            rowHeight = max(rowHeight, size.height)
        }
        return frames
    }
}

struct ToolChipFlowLayout: Layout {
    struct Cache {
        var availableWidth: CGFloat = 0
        var sizes: [CGSize] = []
    }

    let spacing: CGFloat

    func makeCache(subviews: Subviews) -> Cache { Cache() }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache = Cache()
    }

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout Cache
    ) -> CGSize {
        let availableWidth = max(1, proposal.width ?? 320)
        measure(subviews, availableWidth: availableWidth, cache: &cache)
        let frames = ToolChipFlowLayoutPolicy.frames(
            for: cache.sizes,
            availableWidth: availableWidth,
            spacing: spacing
        )
        return CGSize(
            width: min(availableWidth, frames.map(\.maxX).max() ?? 0),
            height: frames.map(\.maxY).max() ?? 0
        )
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout Cache
    ) {
        let availableWidth = max(1, bounds.width)
        if abs(cache.availableWidth - availableWidth) > 0.5
            || cache.sizes.count != subviews.count {
            measure(subviews, availableWidth: availableWidth, cache: &cache)
        }
        let frames = ToolChipFlowLayoutPolicy.frames(
            for: cache.sizes,
            availableWidth: availableWidth,
            spacing: spacing
        )
        for (subview, frame) in zip(subviews, frames) {
            subview.place(
                at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: frame.width, height: frame.height)
            )
        }
    }

    private func measure(
        _ subviews: Subviews,
        availableWidth: CGFloat,
        cache: inout Cache
    ) {
        cache.availableWidth = availableWidth
        cache.sizes = subviews.map { constrainedSize(of: $0, availableWidth: availableWidth) }
    }

    private func constrainedSize(of subview: LayoutSubview, availableWidth: CGFloat) -> CGSize {
        let ideal = subview.sizeThatFits(.unspecified)
        if ideal.width.isFinite, ideal.height.isFinite,
           ideal.width > 0, ideal.height > 0,
           ideal.width <= availableWidth {
            return ideal
        }
        let constrained = subview.sizeThatFits(ProposedViewSize(width: availableWidth, height: nil))
        return CGSize(
            width: constrained.width.isFinite ? min(availableWidth, max(1, constrained.width)) : availableWidth,
            height: constrained.height.isFinite ? max(1, constrained.height) : 1
        )
    }
}

struct ToolStaticChip: View {
    let icon: String?
    let text: String
    let accent: Color

    var body: some View {
        HStack(spacing: ChatCompactPillLayoutPolicy.itemSpacing) {
            if let icon {
                ChatCompactPillLeadingIcon(
                    icon: icon,
                    accent: accent,
                    iconSize: ChatCompactPillLayoutPolicy.standardIconSize
                )
            }
            Text(text)
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .lineLimit(2)
                .multilineTextAlignment(.leading)
        }
        .foregroundStyle(accent)
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .glassEffect(.regular.tint(accent.opacity(0.10)), in: Capsule())
    }
}
