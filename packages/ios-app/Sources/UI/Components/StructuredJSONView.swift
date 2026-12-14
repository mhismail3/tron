import Foundation
import SwiftUI
import TronMobileCore

struct TronTechnicalJSONRow: View {
    let value: JSONValue
    var title = "Technical JSON"
    var subtitle = "View full protocol representation"
    var sheetTitle = "Technical JSON"
    var accent: Color = .tronAccent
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
        .tronGlassSurface(interactive: true)
        .environment(\.tronSettingsVisualTheme, nil)
        .accessibilityIdentifier("technical-json-row")
        .accessibilityHint("Opens scrollable JSON details")
        .tronManagedSheet(
            isPresented: $isPresented,
            instance: "\(title)|\(sheetTitle)",
            identity: "structured-json.technical"
        ) {
            TechnicalJSONSheet(value: value, title: sheetTitle, accent: accent)
        }
    }
}

struct TechnicalJSONSheet: View {
    let value: JSONValue
    let title: String
    let accent: Color
    @PresentationState private var document: (source: JSONValue, text: String)?
    private var currentDocument: String? { document?.source == value ? document?.text : nil }
    @Environment(\.tronPresentationActivity) private var activity
    @Environment(\.tronPresentationActivityCoordinator) private var activityCoordinator
    @Environment(\.tronPresentationSurfaceToken) private var surfaceToken
    private var canPublish: Bool {
        activity.allowsPresentationPublication
            && (activityCoordinator?.activity(for: surfaceToken).allowsPresentationPublication ?? true)
    }

    var body: some View {
        TronDocumentSheet(title: title, accent: accent) {
            Group {
                if let currentDocument {
                    TronReadOnlyTextView(text: currentDocument, style: .code)
                } else {
                    TronSheetLoadingState(label: "Preparing JSON…", accent: accent)
                }
            }
            .tronDocumentTopBlurSurface()
            .accessibilityIdentifier("technical-json-sheet")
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
    }
}
