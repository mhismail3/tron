import SwiftUI

struct TronDocumentSheet<Content: View>: View {
    let title: String
    var accent: Color?
    var menuActions: [TronDocumentSheetAction] = []
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    private var resolvedAccent: Color { TronSheetTint.resolve(accent, theme: settingsTheme) }

    var body: some View {
        NavigationStack {
            content()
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
                        TronSheetDoneButton(accent: resolvedAccent) { dismiss() }
                    }
                }
        }
        .tint(resolvedAccent)
        .tronTopBlur(.sheet)
        .tronPresentation()
    }
}

struct TronDocumentSheetAction {
    let title: String
    let systemImage: String
    let action: () -> Void
}
