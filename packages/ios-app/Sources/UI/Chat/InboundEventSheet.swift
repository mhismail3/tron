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
                Group {
                    if let view = adoptedView {
                        ToolViewBody(view: view, accent: accent)
                    } else {
                        TronSettingsSections(alignment: .leading, spacing: TronSpacing.section, lazy: true) {
                            content
                        }
                    }
                }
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
            if adoptedView != nil {
                ToolTechnicalDetails(metadataTitle: "Event", metadata: technicalMetadata, sections: [
                    ToolTechnicalSection(title: "Raw text", text: item.text),
                    ToolTechnicalSection(title: "Details JSON", text: item.details.map { JSONValue($0).prettyPrinted } ?? ""),
                ], accent: accent)
            } else {
                TronTechnicalDetailsSheet(accent: accent) {
                    TronTechnicalMetadataSection(title: "Event", items: technicalMetadata, accent: accent)
                    section("Raw text") { TronSettingsCodeRow(text: item.text).tronGlassSurface(accent: .tronSlate, tintOpacity: 0.06) }
                    if let details = item.details.map(JSONValue.init) {
                        section("Details JSON") {
                            TronTechnicalJSONRow(value: details, title: "Inspect Details JSON", subtitle: ToolTechnicalPayloadSummary.summary(for: details),
                                                 sheetTitle: "Details JSON", accent: accent)
                        }
                    }
                }
            }
        }
    }

    private var adoptedView: ToolView? {
        switch presentation.event {
        case .decisionAnswered?, .taskResult?: item.view
        default: nil
        }
    }

    private var technicalMetadata: [TronTechnicalMetadataItem] {
        let ids: [(String, String?)] = switch presentation.event {
        case let .decisionAnswered(decisionId, _, _, _, _, _, _)?, let .decisionExpired(decisionId, _, _)?, let .decisionAsk(decisionId, _, _, _, _, _)?:
            [("Decision", decisionId)]
        case let .taskResult(taskId, _, _, _, _, _, _, _)?, let .taskSilent(taskId, _, _, _)?: [("Task", taskId)]
        case let .automation(automationId, _)?: [("Automation", automationId)]
        case let .subagent(_, runId, _)?: [("Run", runId)]
        default: []
        }
        return [("Entry", item.id, "number"), ("Type", item.customType, "tag"), ("Time", item.timestamp, "clock")].compactMap { title, value, icon in
            value.map { TronTechnicalMetadataItem(title: title, value: $0, icon: icon) }
        } + ids.compactMap { title, value in value.map { TronTechnicalMetadataItem(title: title, value: $0, icon: "number") } }
    }

    @ViewBuilder private var content: some View {
        switch presentation.event {
        case let .decisionAnswered(_, title, question, by, choice, recommended, text)?:
            lead(title, question)
            section(by == .home ? "Home's answer" : "Your answer") {
                VStack(alignment: .leading, spacing: TronSpacing.md) {
                    HStack(spacing: TronSpacing.sm) {
                        ToolStaticChip(icon: "checkmark.circle.fill", text: choice?.label ?? "No option chosen", accent: .tronSuccess)
                            .accessibilityIdentifier("inbound-decision-choice")
                        if recommended { tag("Recommended") }
                    }
                    if let text { quote(text) }
                }
            }
        case let .decisionExpired(_, title, question)?:
            lead(title, question)
            ToolStaticChip(icon: "clock.badge.xmark", text: "Expired without an answer", accent: .tronTextMuted)
        case let .decisionAsk(_, title, question, postedBy, options, recommended)?:
            lead(title, question)
            section("Options") {
                VStack(alignment: .leading, spacing: TronSpacing.sm) {
                    ForEach(options, id: \.id) { option in
                        HStack(spacing: TronSpacing.sm) {
                            ToolStaticChip(icon: option.id == recommended ? "star.fill" : "circle", text: option.label, accent: accent)
                            if option.id == recommended { tag("Recommended") }
                        }
                    }
                }
            }
            rows([("Posted by", postedBy, "person.2")])
        case let .taskResult(_, title, outcome, reported, reason, durationMs, subagentsStarted, excerpt)?:
            headline(title)
            ToolStaticChip(icon: reported ? "doc.text.fill" : "exclamationmark.circle", text: InboundEventPresentation.outcome(outcome, reported: reported),
                           accent: reported && outcome == .final ? .tronSuccess : reported ? accent : .tronAmber)
                .accessibilityIdentifier("inbound-task-outcome")
            if let excerpt { message("Report", excerpt) }
            rows([("Duration", ToolTiming.format(milliseconds: durationMs), "clock"), ("Subagents started", String(subagentsStarted), "person.2"),
                  ("Settled because", reason.map(ComposerResourceNameFormatter.friendly), "flag")])
        case let .taskSilent(_, title, idleSince, runningTool)?:
            headline(title)
            ToolStaticChip(icon: "hourglass", text: "No progress for 10 minutes", accent: .tronAmber)
            rows([("Silent since", GatewayTimestamp.relativeDescription(idleSince, relativeTo: Date()), "clock"),
                  ("Running tool", runningTool ?? "None", "wrench.and.screwdriver")])
        case let .pendingResults(count)?:
            headline("\(count) more task \(count == 1 ? "result is" : "results are") waiting")
            Text("They arrive with Home's next turn.").font(TronTypography.bodySM).foregroundStyle(Color.tronTextSecondary)
        case let .tronUpdated(from, to, rolledBack, migrations, released)?:
            HStack(spacing: TronSpacing.sm) {
                ToolStaticChip(icon: "number", text: InboundEventPresentation.revision(from), accent: .tronTextMuted)
                Image(systemName: "arrow.right").foregroundStyle(Color.tronTextMuted).accessibilityLabel("to")
                ToolStaticChip(icon: "number", text: InboundEventPresentation.revision(to), accent: accent)
            }
            .accessibilityIdentifier("inbound-update-revisions")
            if rolledBack {
                Text("The update failed and Tron was rolled back. Parked workers stay parked.").font(TronTypography.bodySM).foregroundStyle(Color.tronTextSecondary)
            }
            list("Migrations", migrations, empty: "None", icon: "externaldrive.badge.checkmark")
            list("Released workers", released, empty: "None", icon: "play.circle")
        case let .device(event, payload)?:
            headline(event)
            if let payload { message("Payload", payload) }
        case let .automation(_, name)?:
            headline(name)
            message("Message", messageBody)
        case let .subagent(notice, _, agent)?:
            message(InboundEventPresentation.notice(notice), messageBody)
            rows([("Agent", agent, "person.2")])
        case .waitReleased?:
            message("Message", messageBody)
        case let .modelsExhausted(role, models)?:
            headline("No \(role) model is available")
            TronMetadataTable(title: "Models", accent: accent, rows: models.map {
                TronMetadataTableRow(id: $0.model, title: $0.model, value: $0.reason ?? "Unavailable", icon: "cpu")
            })
        case nil:
            if let goal = InboundContextGoalPresentation.project(item.details.map(JSONValue.init)) {
                TronTechnicalMetadataSection(title: "Goal", items: goal.metadata, accent: accent)
            }
            message("Message", messageBody.isEmpty ? "No text content" : messageBody)
        }
    }

    private func lead(_ title: String, _ question: String) -> some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            Text(title).font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold)).foregroundStyle(Color.tronTextMuted)
            Text(question).font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func headline(_ text: String) -> some View {
        Text(text).font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary).fixedSize(horizontal: false, vertical: true)
    }

    private func tag(_ text: String) -> some View {
        Text(text).font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .bold)).foregroundStyle(Color.tronTextMuted)
    }

    private func quote(_ text: String) -> some View {
        Text("“\(text)”").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextPrimary)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            TronTechnicalSectionLabel(title)
            content()
        }
        .containerValue(\.tronSettingsSection, false)
    }

    private func message(_ title: String, _ text: String) -> some View {
        section(title) {
            TronMarkdownView(text: text, streaming: false)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(TronSpacing.lg)
                .modifier(ContextMessageSurface(accent: accent, isLong: text.count > TronLongContentPolicy.flatSurfaceCharacterThreshold))
        }
    }

    private func rows(_ values: [(String, String?, String)]) -> some View {
        TronMetadataTable(accent: accent, rows: values.compactMap { title, value, icon in
            value.map { TronMetadataTableRow(id: title, title: title, value: $0, icon: icon) }
        })
    }

    private func list(_ title: String, _ values: [String], empty: String, icon: String) -> some View {
        TronMetadataTable(title: title, accent: accent, rows: values.isEmpty
            ? [TronMetadataTableRow(id: "\(title)-none", title: empty, value: "", icon: icon)]
            : values.enumerated().map { TronMetadataTableRow(id: "\(title)-\($0.offset)", title: $0.element, value: "", icon: icon) })
    }
}
