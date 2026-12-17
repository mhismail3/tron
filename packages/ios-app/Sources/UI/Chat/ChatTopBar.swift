import SwiftUI

enum ChatChromeMetrics {
    static let inset: CGFloat = 16
    static let control: CGFloat = 44
    static let ring: CGFloat = 18
}

struct ChatTopBar<Title: View>: View {
    let onBack: () -> Void
    let context: SessionContextProgressPresentation
    let opensManageHome: Bool
    let onContext: () -> Void
    @ViewBuilder let title: Title
    @State private var windowControls: CGFloat = 0

    var body: some View {
        HStack(spacing: 8) {
            control("chevron.left", label: "Back", action: onBack)
            title
                .frame(maxWidth: .infinity)
            SessionContextProgressButton(presentation: context, opensManageHome: opensManageHome, onTap: onContext)
        }
        .padding(.leading, ChatChromeMetrics.inset + windowControls)
        .padding(.trailing, ChatChromeMetrics.inset)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.containerCornerInsets.topLeading.width } action: { windowControls = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.top-bar")
    }

    private func control(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(TronTypography.buttonSM)
                .imageScale(.large)
                .dynamicTypeSize(.large ... .xxLarge)
                .tronToolbarAction(accent: .tronAccent)
                .frame(width: ChatChromeMetrics.control, height: ChatChromeMetrics.control)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityLabel(label)
    }
}
