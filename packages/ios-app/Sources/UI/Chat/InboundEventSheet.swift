import SwiftUI
import TronMobileCore

struct InboundEventSheet: View {
    let item: TranscriptItem
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @PresentationState private var showingTechnicalDetails = false
    @PresentationState private var decision: Decision?
    @PresentationState private var note = ""

    private var presentation: InboundEventPresentation { InboundEventPresentation(item: item) }
    private var accent: Color { presentation.tone.surfaceColor }
    private var messageBody: String { InboundEventPresentation.body(item.text) }

    private var detailView: ToolView? {
        var view = item.view
        if view?.summary == presentation.sheetTitle { view?.summary = nil }
        return view
    }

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
                    TronSheetDoneButton(accent: accent) { dismiss() }
                }
            }
        }
        .tronTopBlur(.toolDetail)
        .tronPresentation()
        .task {
            guard case let .decisionAnswered(decisionID, _, _, _, _, _, _)? = presentation.event, model.supportsDecisions else { return }
            decision = try? await model.decision(decisionID)
        }
        .tronManagedSheet(isPresented: $showingTechnicalDetails, identity: "chat.inbound-context.technical.\(item.id)") {
            ToolTechnicalDetails(metadataTitle: "Message", metadata: technicalMetadata, sections: [
                ToolTechnicalSection(title: "Raw text", text: item.text),
                ToolTechnicalSection(title: "Details JSON", text: item.details.map { JSONValue($0).prettyPrinted } ?? ""),
            ], accent: accent)
        }
    }

    @ViewBuilder private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            if let goal = InboundContextGoalPresentation.project(item.details.map(JSONValue.init)) {
                ToolViewBlockView(block: .keyValue(title: "Goal", rows: goal.metadata.map { ToolViewRow(label: $0.title, value: $0.value) }), accent: accent)
            }
            if let decision {
                DecisionCard(decision: decision, note: $note, swipe: nil, onAnswered: {}, onOpenSession: open)
            } else if let view = detailView {
                ToolViewBody(view: view, accent: accent)
            } else {
                TronMarkdownView(text: messageBody.isEmpty ? "No text content" : messageBody, streaming: false)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, TronListMetrics.horizontalPadding)
                    .tronSheetEndsWithText()
            }
        }
    }

    private func open(_ sessionID: String) {
        dismiss()
        model.requestPushNavigation(PushNotificationTap(sessionID: sessionID, machineID: model.gatewayInfo?.machineId))
    }

    private var technicalMetadata: [TronTechnicalMetadataItem] {
        let base = [("Entry", item.id, "number"), ("Type", item.customType, "tag"), ("Time", item.timestamp, "clock")].compactMap { title, value, icon in
            value.map { TronTechnicalMetadataItem(title: title, value: $0, icon: icon, isIdentifier: title == "Entry") }
        }
        return base + (presentation.envelope?.refs ?? []).map { TronTechnicalMetadataItem(title: $0.label, value: $0.value, icon: "number", isIdentifier: true) }
    }
}
