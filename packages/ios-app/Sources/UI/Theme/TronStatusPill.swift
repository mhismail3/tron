import SwiftUI

struct TronPillShape: InsettableShape {
    static let maximumCornerRadius: CGFloat = 18
    var inset: CGFloat = 0

    func path(in rect: CGRect) -> Path {
        let rect = rect.insetBy(dx: inset, dy: inset)
        return RoundedRectangle(cornerRadius: min(rect.height / 2, Self.maximumCornerRadius), style: .continuous).path(in: rect)
    }

    func inset(by amount: CGFloat) -> TronPillShape {
        TronPillShape(inset: inset + amount)
    }
}

struct TronStatusPill: View {
    let text: String
    let accent: Color

    var body: some View {
        Text(text)
            .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
            .foregroundStyle(accent)
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(TronPillShape().fill(accent.opacity(0.16)))
            .accessibilityLabel(text)
    }
}
