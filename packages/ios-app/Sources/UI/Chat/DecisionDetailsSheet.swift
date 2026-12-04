import SwiftUI
import TronMobileCore

struct DecisionDetailsSheet: View {
    @Environment(AppModel.self) private var model
    let decision: Decision
    let onOpenSession: (String) -> Void
    let onDone: () -> Void
    @State private var context: DecisionContext?
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let summary = context?.summary ?? decision.summary { section("Summary") { Text(summary).font(TronTypography.sans(size: TronTypography.sizeBody)) } }
                    if !(context?.sources ?? []).isEmpty || !images.isEmpty {
                        section("Evidence") {
                            VStack(alignment: .leading, spacing: 12) {
                                ForEach(images, id: \.self) { DecisionEvidenceImage(decisionID: decision.id, name: $0) }
                                let sources = context?.sources ?? []
                                ForEach(sources.indices, id: \.self) { index in source(sources[index]) }
                            }
                        }
                    }
                    section("Options in detail") {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(decision.options, id: \.id) { option in
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        if option.id == decision.recommended { Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.tronPrimary) }
                                        Text(option.label).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                                    }
                                    Text(option.detail?.effect ?? option.consequence).font(TronTypography.sans(size: TronTypography.sizeBody3))
                                    if let detail = option.detail {
                                        Text("Reversible: \(detail.reversible)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary)
                                        if let cost = detail.cost { Text("Cost: \(cost)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary) }
                                    }
                                }
                            }
                        }
                    }
                    if let history = context?.history, !history.isEmpty {
                        section("History") {
                            VStack(alignment: .leading, spacing: 8) {
                                ForEach(history, id: \.id) { answer in
                                    Text("\(answer.title): \(answer.optionLabel ?? "–")\(answer.tookRecommended ? " · Recommended" : "")")
                                        .font(TronTypography.sans(size: TronTypography.sizeBody3))
                                }
                            }
                        }
                    }
                    section("Source") {
                        Text([decision.poster.taskId.map { "Task \($0)" }, "Session \(decision.poster.sessionId)", "Decision \(decision.id)"].compactMap { $0 }.joined(separator: "\n"))
                            .font(TronFont.mono(12)).foregroundStyle(Color.tronTextSecondary)
                    }
                    if let failure { Text(failure).foregroundStyle(Color.tronError) }
                }
                .padding(18)
            }
            .tronNavigationTitle("Decision details")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(action: onDone) { Image(systemName: "xmark").tronToolbarAction() }.accessibilityLabel("Close").accessibilityIdentifier("decision-details-close")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-details")
        .task(id: decision.id) {
            do { context = try await model.decisionContext(decision.id) } catch { failure = error.localizedDescription }
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(TronTypography.sheetSectionHeader).foregroundStyle(Color.tronTextPrimary).accessibilityAddTraits(.isHeader)
            content()
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .tronScrollSurface(accent: .tronPrimary, cornerRadius: 18, tintOpacity: 0.06)
        }
    }

    private func source(_ source: DecisionResolvedSource) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon(source.kind)).foregroundStyle(Color.tronPrimary).frame(width: 24)
            VStack(alignment: .leading, spacing: 3) {
                Text(source.label).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                if let excerpt = source.excerpt { Text(excerpt).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary) }
                if let unavailable = source.unavailable { Text("Unavailable: \(unavailable)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextMuted) }
            }
            Spacer(minLength: 0)
            if let target = source.openTarget, let url = URL(string: target) {
                if url.scheme == "https" {
                    Link(destination: url) { Image(systemName: "arrow.up.right") }.accessibilityLabel("Open \(source.label)")
                } else if url.scheme == "tron", url.host == "session", let sessionID = url.pathComponents.dropFirst().first {
                    Button { onOpenSession(sessionID) } label: { Image(systemName: "arrow.up.right") }
                        .foregroundStyle(Color.tronPrimary)
                        .accessibilityLabel("Open \(source.label)")
                }
            }
        }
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
