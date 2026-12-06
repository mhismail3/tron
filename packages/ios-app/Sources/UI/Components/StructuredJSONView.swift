import Foundation
import SwiftUI
import TronMobileCore

struct TronTechnicalJSONRow: View {
    let value: JSONValue
    var title = "Technical JSON"
    var subtitle = "View full protocol representation"
    var sheetTitle = "Technical JSON"
    var accent: Color = .tronSlate
    var onEdit: (() -> Void)?
    @State private var isPresented = false // view-local: a repeated row in many sheets; its raw JSON inspector is transient

    var body: some View {
        Button {
            isPresented = true
        } label: {
            TronSettingsRow(
                icon: "curlybraces",
                title: title,
                subtitle: subtitle,
                accent: accent
            )
        }
        .buttonStyle(.plain)
        .tronGlassSurface(accent: accent, tintOpacity: 0.08, interactive: true)
        .environment(\.tronSettingsVisualTheme, nil)
        .accessibilityIdentifier("technical-json-row")
        .accessibilityHint("Opens scrollable JSON details")
        .tronManagedSheet(
            isPresented: $isPresented,
            instance: "\(title)|\(sheetTitle)",
            identity: "structured-json.technical"
        ) {
            TechnicalJSONSheet(
                value: value,
                title: sheetTitle,
                accent: accent,
                onEdit: onEdit
            )
        }
    }
}

struct TechnicalJSONSheet: View {
    let value: JSONValue
    let title: String
    let accent: Color
    let onEdit: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @PresentationState private var document: (source: JSONValue, text: String)?
    @PresentationState private var documentHeight: CGFloat?
    private var currentDocument: String? { document?.source == value ? document?.text : nil }
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var activityCoordinator
    @Environment(\.tronPresentationSurfaceToken) private var surfaceToken
    private var canPublish: Bool {
        activity.allowsPresentationPublication
            && (activityCoordinator?.activity(for: surfaceToken).allowsPresentationPublication ?? true)
    }
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    private var resolvedAccent: Color { settingsTheme?.accent ?? accent }

    var body: some View {
        NavigationStack {
            Group {
                if currentDocument == nil {
                    TronSheetLoadingState(label: "Preparing JSON…", accent: resolvedAccent)
                } else {
                    TronReadOnlyTextView(text: currentDocument ?? "", style: .code) { documentHeight = $0 }
                }
            }
            .tronSheetFitHeight(currentDocument == nil ? nil : documentHeight)
            .tronDocumentTopBlurSurface()
            .ignoresSafeArea(.container, edges: .bottom)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: title, accent: resolvedAccent)
                }
                if let onEdit {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            dismiss()
                            onEdit()
                        } label: {
                            TronToolbarTextLabel("Edit", systemImage: "pencil")
                        }
                        .tronToolbarAction(accent: resolvedAccent)
                    }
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
        }
        .task(id: PresentationActivityTaskID(source: value, presentationActive: canPublish)) {
            guard canPublish, !Task.isCancelled else { return }
            guard document?.source != value else { return }
            let source = value
            let worker = Task.detached(priority: .userInitiated) { () -> String in
                guard !Task.isCancelled else { return "" }
                let rendered = source.prettyPrinted
                return Task.isCancelled ? "" : rendered
            }
            let rendered = await withTaskCancellationHandler {
                await worker.value
            } onCancel: {
                worker.cancel()
            }
            guard !Task.isCancelled, canPublish else { return }
            document = (source, rendered)
        }
        .accessibilityIdentifier("technical-json-sheet")
        .tronTopBlur(.sheet)
        .tint(resolvedAccent)
    }
}
