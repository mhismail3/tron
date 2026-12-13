import SwiftUI
import TronMobileCore

struct InboundEventSheet: View {
    let item: TranscriptItem
    @Environment(\.dismiss) private var dismiss
    @PresentationState private var showingTechnicalDetails = false

    private var presentation: InboundEventPresentation { InboundEventPresentation(item: item) }
    private var accent: Color { presentation.tone.surfaceColor }
    private var messageBody: String { InboundEventPresentation.body(item.text) }

    var body: some View {
        NavigationStack {
            ScrollView {
                content
                    .tronSheetContentInsets()
                    .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .defaultScrollAnchor(.top, for: .initialOffset)
            .tronScrollEdgeChrome()
            .tronToolDetailNavigationChrome()
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    TronSheetInfoButton(accessibilityLabel: "Technical details", accent: accent) { showingTechnicalDetails = true }
                }
                ToolbarItem(placement: .principal) { TronSheetTitle(title: presentation.sheetTitle, accent: accent) }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: accent)
                    }
                    .accessibilityLabel("Done")
                }
            }
        }
        .tronTopBlur(.toolDetail)
        .tronPresentation()
        .tronManagedSheet(isPresented: $showingTechnicalDetails, identity: "chat.inbound-context.technical.\(item.id)") {
            ToolTechnicalDetails(metadataTitle: "Event", metadata: technicalMetadata, sections: [
                ToolTechnicalSection(title: "Raw text", text: item.text),
                ToolTechnicalSection(title: "Details JSON", text: item.details.map { JSONValue($0).prettyPrinted } ?? ""),
            ], accent: accent)
        }
    }

    @ViewBuilder private var content: some View {
        if let view = item.view {
            ToolViewBody(view: view, accent: accent)
        } else {
            VStack(alignment: .leading, spacing: 18) {
                if let goal = InboundContextGoalPresentation.project(item.details.map(JSONValue.init)) {
                    ToolViewBlockView(block: .keyValue(title: "Goal", rows: goal.metadata.map { ToolViewRow(label: $0.title, value: $0.value) }), accent: accent)
                }
                TronMarkdownView(text: messageBody.isEmpty ? "No text content" : messageBody, streaming: false)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var technicalMetadata: [TronTechnicalMetadataItem] {
        let ids: [(String, String?)] = switch presentation.event {
        case let .decisionAnswered(decisionId, _, _, _, _, _, _)?, let .decisionExpired(decisionId, _, _)?, let .decisionAsk(decisionId, _, _, _, _, _)?:
            [("Decision", decisionId)]
        case let .taskResult(taskId, _, _, _, _, _, _)?, let .taskSilent(taskId, _, _, _)?: [("Task", taskId)]
        case let .automation(automationId, _)?: [("Automation", automationId)]
        default: []
        }
        return [("Entry", item.id, "number"), ("Type", item.customType, "tag"), ("Time", item.timestamp, "clock")].compactMap { title, value, icon in
            value.map { TronTechnicalMetadataItem(title: title, value: $0, icon: icon) }
        } + ids.compactMap { title, value in value.map { TronTechnicalMetadataItem(title: title, value: $0, icon: "number") } }
    }
}
