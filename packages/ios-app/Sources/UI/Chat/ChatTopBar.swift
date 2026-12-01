import SwiftUI

struct ChatTopBar<Title: View>: View {
    let onBack: () -> Void
    let onSettings: () -> Void
    @ViewBuilder let title: Title
    @State private var windowControls: CGFloat = 0

    static var inset: CGFloat { 16 }
    static var control: CGFloat { 44 }

    var body: some View {
        HStack(spacing: 8) {
            control("chevron.left", weight: .semibold, label: "Back", action: onBack)
                #if HOSTED_TEST
                .background { ChatHostedStableRowProbe(id: "chat.back") }
                #endif
            title
                .frame(maxWidth: .infinity)
            control("gearshape", weight: .medium, label: "Settings", action: onSettings)
        }
        .padding(.leading, Self.inset + windowControls)
        .padding(.trailing, Self.inset)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.containerCornerInsets.topLeading.width } action: { windowControls = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.top-bar")
    }

    private func control(_ symbol: String, weight: Font.Weight, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(TronTypography.sans(size: TronTypography.sizeTitle, weight: weight))
                .foregroundStyle(Color.tronPrimary)
                .frame(width: Self.control, height: Self.control)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityLabel(label)
    }
}
