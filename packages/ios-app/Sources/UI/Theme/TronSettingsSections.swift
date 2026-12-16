import SwiftUI

extension ContainerValues {
    @Entry var tronSettingsSection = true
}

private struct TronSettingsSectionCountKey: EnvironmentKey {
    static let defaultValue: Int? = nil
}

extension View {
    func tronSectionHeading(inset: CGFloat = TronListMetrics.horizontalPadding) -> some View {
        modifier(TronSectionHeadingModifier(inset: inset))
            .containerValue(\.tronSettingsSection, false)
    }
}

struct TronSectionHeaderAction {
    let title: String
    let accessibilityLabel: String
    let hint: String
    let identifier: String
    let action: () -> Void
}

struct TronSectionHeader<Title: View>: View {
    var inset: CGFloat = TronListMetrics.horizontalPadding
    let action: TronSectionHeaderAction?
    @ViewBuilder let title: Title
    @Environment(\.tronSettingsVisualTheme) private var theme

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: TronSpacing.md) {
            title
                .frame(maxWidth: .infinity, alignment: .leading)
            if let action {
                Button(action: action.action) {
                    Text(action.title)
                        .foregroundStyle(TronSheetTint.resolve(nil, theme: theme))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(action.accessibilityLabel)
                .accessibilityHint(action.hint)
                .accessibilityIdentifier(action.identifier)
            }
        }
        .tronSectionHeading(inset: inset)
    }
}

private struct TronSectionHeadingModifier: ViewModifier {
    let inset: CGFloat
    @Environment(\.tronSettingsSectionCount) private var count
    func body(content: Content) -> some View {
        if count != 1 {
            content.font(TronTypography.sheetSectionHeader)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, inset)
        }
    }
}

extension EnvironmentValues {
    var tronSettingsSectionCount: Int? {
        get { self[TronSettingsSectionCountKey.self] }
        set { self[TronSettingsSectionCountKey.self] = newValue }
    }
}

struct TronSettingsSections<Content: View>: View {
    var alignment: HorizontalAlignment = .leading
    var spacing: CGFloat? = nil
    var lazy = false
    var hidesLoneHeading = false
    @ViewBuilder let content: () -> Content

    var body: some View {
        Group(subviews: content()) { subviews in
            let count: Int? = hidesLoneHeading
                ? subviews.filter { $0.containerValues.tronSettingsSection }.count : nil
            if lazy {
                LazyVStack(alignment: alignment, spacing: spacing) { content() }
                    .environment(\.tronSettingsSectionCount, count)
            } else {
                VStack(alignment: alignment, spacing: spacing) { content() }
                    .environment(\.tronSettingsSectionCount, count)
            }
        }
    }
}
