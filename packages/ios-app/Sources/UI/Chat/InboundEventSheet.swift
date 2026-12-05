import SwiftUI
import TronMobileCore

struct InboundEventSheet: View {
    let item: TranscriptItem
    @Environment(\.dismiss) private var dismiss
    @State private var showsRaw = false // view-local: the Raw row's disclosure is transient

    private var presentation: InboundEventPresentation { InboundEventPresentation(item: item) }
    private var accent: Color { presentation.tone.surfaceColor }
    private var messageBody: String { InboundEventPresentation.body(item.text) }

    var body: some View {
        NavigationStack {
            ScrollView {
                TronSettingsSections(alignment: .leading, spacing: TronSpacing.section, lazy: true) {
                    content
                    raw
                }
                .tronSheetContentInsets()
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .defaultScrollAnchor(.top, for: .initialOffset)
            .tronScrollEdgeChrome()
            .tronToolDetailNavigationChrome()
            .toolbar {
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
    }

    @ViewBuilder private var content: some View {
        switch presentation.event {
        case let .decisionAnswered(decisionId, title, question, by, choice, recommended, text)?:
            lead(title, question)
            section("Answer") {
                VStack(alignment: .leading, spacing: TronSpacing.md) {
                    HStack(spacing: TronSpacing.sm) {
                        ToolStaticChip(icon: "checkmark.circle.fill", text: choice?.label ?? "No option chosen", accent: .tronSuccess)
                            .accessibilityIdentifier("inbound-decision-choice")
                        if recommended { tag("Recommended") }
                    }
                    if let text { quote(text) }
                }
            }
            rows([("Answered by", by == .home ? "Home" : "You", "person.crop.circle"), ("Decision", decisionId, "number")])
        case let .decisionExpired(decisionId, title, question)?:
            lead(title, question)
            ToolStaticChip(icon: "clock.badge.xmark", text: "Expired without an answer", accent: .tronTextMuted)
            rows([("Decision", decisionId, "number")])
        case let .decisionAsk(decisionId, title, question, postedBy, options, recommended)?:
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
            rows([("Posted by", postedBy, "person.2"), ("Decision", decisionId, "number")])
        case let .taskResult(taskId, title, outcome, reported, reason, durationMs, subagentsStarted, excerpt)?:
            headline(title)
            ToolStaticChip(icon: reported ? "doc.text.fill" : "exclamationmark.circle", text: InboundEventPresentation.outcome(outcome, reported: reported),
                           accent: reported && outcome == .final ? .tronSuccess : reported ? accent : .tronAmber)
                .accessibilityIdentifier("inbound-task-outcome")
            if let excerpt { message("Report", excerpt) }
            rows([("Duration", ToolTiming.format(milliseconds: durationMs), "clock"), ("Subagents started", String(subagentsStarted), "person.2"),
                  ("Settled because", reason.map(ComposerResourceNameFormatter.friendly), "flag"), ("Task", taskId, "number")])
        case let .taskSilent(taskId, title, idleSince, runningTool)?:
            headline(title)
            ToolStaticChip(icon: "hourglass", text: "No progress for 10 minutes", accent: .tronAmber)
            rows([("Silent since", GatewayTimestamp.relativeDescription(idleSince, relativeTo: Date()), "clock"),
                  ("Running tool", runningTool ?? "None", "wrench.and.screwdriver"), ("Task", taskId, "number")])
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
        case let .automation(automationId, name)?:
            headline(name)
            message("Message", messageBody)
            rows([("Automation", automationId, "number")])
        case let .subagent(notice, runId, agent)?:
            message(InboundEventPresentation.notice(notice), messageBody)
            rows([("Agent", agent, "person.2"), ("Run", runId, "number")])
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

    private var raw: some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            Button { withAnimation(TronDisclosureLayout.expansionAnimation) { showsRaw.toggle() } } label: {
                HStack {
                    TronTechnicalSectionLabel("Raw")
                    Spacer()
                    TronDisclosureChevron(isExpanded: showsRaw)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("inbound-raw")
            .accessibilityLabel(showsRaw ? "Hide raw text" : "Show raw text")
            if showsRaw {
                TronSettingsCodeRow(text: item.text).tronGlassSurface(accent: .tronSlate, tintOpacity: 0.06)
                if let details = item.details {
                    TronTechnicalJSONRow(value: JSONValue(details), title: "Inspect details", subtitle: ToolTechnicalPayloadSummary.summary(for: JSONValue(details)),
                                         sheetTitle: "Details", accent: .tronSlate)
                }
            }
        }
        .containerValue(\.tronSettingsSection, false)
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
