import SwiftUI

struct TronPillShape: Shape {
    static let maximumCornerRadius: CGFloat = 18

    func path(in rect: CGRect) -> Path {
        RoundedRectangle(cornerRadius: min(rect.height / 2, Self.maximumCornerRadius), style: .continuous).path(in: rect)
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
