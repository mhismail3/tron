import SwiftUI
import TronMobileCore

struct DecisionDetailsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let decision: Decision
    let onOpenSession: (String) -> Void
    @State private var context: DecisionContext?
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    if let summary = context?.summary ?? decision.summary {
                        TronSettingsGroup("Why this is asked") { paragraph(summary).padding(14) }
                    }
                    TronSettingsGroup("Options") {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array((context?.options ?? decision.options).enumerated()), id: \.element.id) { index, option in
                                if index > 0 { Divider().overlay(Color.tronPrimary.opacity(0.18)) }
                                optionRow(option)
                            }
                        }
                    }
                    if !images.isEmpty {
                        TronSettingsGroup("Evidence") {
                            VStack(spacing: 8) { ForEach(images, id: \.self) { DecisionEvidenceImage(decisionID: decision.id, name: $0) } }.padding(14)
                        }
                    }
                    if let sources = context?.sources, !sources.isEmpty {
                        TronSettingsGroup("Sources") {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(sources.indices, id: \.self) { index in
                                    if index > 0 { Divider().overlay(Color.tronPrimary.opacity(0.18)) }
                                    source(sources[index], index)
                                }
                            }
                        }
                    }
                    if let history = context?.history, !history.isEmpty {
                        TronSettingsGroup("Earlier answers") {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(history.enumerated()), id: \.element.id) { index, answer in
                                    if index > 0 { Divider().overlay(Color.tronPrimary.opacity(0.18)) }
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(answer.title).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                                        Text([answer.optionLabel ?? "No option", answer.tookRecommended ? "Recommended" : "Override", answer.text.map { "“\($0)”" }]
                                            .compactMap { $0 }.joined(separator: " · "))
                                            .font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary)
                                    }
                                    .padding(14)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }
                    TronMetadataTable(title: "Posted", accent: .tronPrimary, rows: posted)
                    if let failure { Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError) }
                }
                .tronSheetContentInsets(top: 2)
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Details")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction() }
                        .accessibilityLabel("Done")
                        .accessibilityIdentifier("decision-details-done")
                }
            }
        }
        .tronTopBlur(.sheet)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-details")
        .task(id: decision.id) {
            do { context = try await model.decisionContext(decision.id) } catch { failure = error.localizedDescription }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle().fill(DecisionPresentation.color(decision.category)).frame(width: 6, height: 6)
                Text(DecisionPresentation.label(decision.category)).foregroundStyle(DecisionPresentation.color(decision.category))
                Text("· \(DecisionPresentation.state(decision))").foregroundStyle(Color.tronTextMuted)
            }
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
            Text(decision.title).font(TronTypography.largeTitle).foregroundStyle(Color.tronTextPrimary).accessibilityAddTraits(.isHeader)
            paragraph(decision.question)
            if !decision.context.isEmpty {
                Text(decision.context).font(TronTypography.sans(size: TronTypography.sizeBody)).foregroundStyle(Color.tronTextSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Label(decision.blocks.text, systemImage: "pause.circle")
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAmber)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func paragraph(_ text: String) -> some View {
        Text(text).font(TronTypography.sans(size: TronTypography.sizeBody)).foregroundStyle(Color.tronTextPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func optionRow(_ option: DecisionOption) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(option.label).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold)).foregroundStyle(Color.tronTextPrimary)
                if option.id == decision.recommended {
                    Text("Recommended")
                        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                        .foregroundStyle(Color.tronPrimary)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Capsule().fill(Color.tronPrimary.opacity(0.12)))
                }
                if decision.answer?.optionId == option.id {
                    Text("Chosen").font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold)).foregroundStyle(Color.tronTextSecondary)
                }
            }
            Text(option.consequence).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = option.detail {
                fact("Effect", detail.effect)
                fact("Reversible", detail.reversible)
                if let cost = detail.cost { fact("Cost", cost) }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision-details-option-\(option.id)")
    }

    private func fact(_ title: String, _ value: String) -> some View {
        (Text("\(title): ").font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold)).foregroundColor(.tronTextPrimary)
            + Text(value).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundColor(.tronTextSecondary))
            .fixedSize(horizontal: false, vertical: true)
    }

    private func source(_ source: DecisionResolvedSource, _ index: Int) -> some View {
        let action = open(source)
        return Button { action?() } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: icon(source.kind)).font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                    .foregroundStyle(Color.tronPrimary).frame(width: 18)
                VStack(alignment: .leading, spacing: 3) {
                    Text(source.label).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold)).foregroundStyle(Color.tronTextPrimary)
                        .lineLimit(2).truncationMode(.middle)
                    if let excerpt = source.excerpt {
                        Text(excerpt).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary).lineLimit(3)
                    }
                    if let unavailable = source.unavailable {
                        Text("Unavailable: \(unavailable)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextMuted)
                    }
                }
                Spacer(minLength: 0)
                if action != nil { Image(systemName: "arrow.up.right").font(TronTypography.buttonSM).foregroundStyle(Color.tronPrimary) }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(action == nil)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision-source-\(index)")
    }

    private func open(_ source: DecisionResolvedSource) -> (() -> Void)? {
        guard let target = source.openTarget, let url = URL(string: target) else { return nil }
        if url.scheme == "https" { return { openURL(url) } }
        if url.scheme == "tron", url.host == "session", let sessionID = url.pathComponents.dropFirst().first { return { onOpenSession(sessionID) } }
        return nil
    }

    private var posted: [TronMetadataTableRow] {
        [TronMetadataTableRow(id: "by", title: "Posted by", value: DecisionPresentation.poster(decision)),
         TronMetadataTableRow(id: "at", title: "Posted", value: GatewayTimestamp.parse(decision.createdAt).map { $0.formatted(date: .abbreviated, time: .shortened) } ?? decision.createdAt),
         TronMetadataTableRow(id: "session", title: "Session", value: decision.poster.sessionId),
         TronMetadataTableRow(id: "id", title: "Decision", value: decision.id)]
    }

    private var images: [String] {
        decision.evidence.compactMap { item -> String? in if case .image(let name, _, _) = item { return name }; return nil }
    }

    private func icon(_ kind: String) -> String {
        switch kind {
        case "entry": "text.bubble"
        case "checkin": "checkmark.square"
        case "report": "doc.text"
        case "commit": "point.topleft.down.to.point.bottomright.curvepath"
        case "issue": "number"
        case "log": "text.alignleft"
        default: "checkmark.seal"
        }
    }
}
