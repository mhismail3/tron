import SwiftUI

struct TronDocumentSheet<Content: View>: View {
    let title: String
    let menuActions: [TronDocumentSheetAction]
    let hostsNavigation: Bool
    @ViewBuilder let content: () -> Content
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    private var resolvedAccent: Color { TronSheetTint.resolve(nil, theme: settingsTheme) }

    init(
        title: String,
        menuActions: [TronDocumentSheetAction] = [],
        hostsNavigation: Bool = true,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.menuActions = menuActions
        self.hostsNavigation = hostsNavigation
        self.content = content
    }

    var body: some View {
        Group {
            if hostsNavigation {
                NavigationStack {
                    content()
                        .tronDocumentSheetChrome(title: title, menuActions: menuActions)
                }
            } else {
                content()
            }
        }
        .tint(resolvedAccent)
        .tronTopBlur(.sheet)
        .tronPresentation()
    }
}

private struct TronDocumentSheetChrome: ViewModifier {
    let title: String
    let menuActions: [TronDocumentSheetAction]
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    private var resolvedAccent: Color { TronSheetTint.resolve(nil, theme: settingsTheme) }

    func body(content: Content) -> some View {
        content
            .ignoresSafeArea(.container, edges: .bottom)
            .navigationTitle("")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar, .bottomBar)
            .toolbar(.hidden, for: .bottomBar)
            .toolbar {
                if !menuActions.isEmpty {
                    ToolbarItem(placement: .topBarLeading) {
                        Menu {
                            ForEach(menuActions, id: \.title) { Button($0.title, systemImage: $0.systemImage, action: $0.action) }
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(TronTypography.buttonSM)
                                .tronToolbarAction(accent: resolvedAccent)
                        }
                        .menuOrder(.fixed)
                        .accessibilityLabel("More")
                    }
                }
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: title, accent: resolvedAccent)
                        #if HOSTED_TEST
                        .onAppear { HostedPresentationProbe.record?("document-appear", title) }
                        #endif
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: resolvedAccent)
                    }
                    .accessibilityLabel("Done")
                }
            }
            .tint(resolvedAccent)
    }
}

extension View {
    func tronDocumentSheetChrome(title: String, menuActions: [TronDocumentSheetAction] = []) -> some View {
        modifier(TronDocumentSheetChrome(title: title, menuActions: menuActions))
    }
}

struct TronDocumentSheetAction {
    let title: String
    let systemImage: String
    let action: () -> Void
}
