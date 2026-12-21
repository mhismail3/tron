import SwiftUI
import TronMobileCore

struct DecisionDetailsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var surface
    @Environment(\.tronPresentationActivity) private var activity
    let decision: Decision
    let onOpenSession: (String) -> Void
    @PresentationState private var context: DecisionContext?
    @PresentationState private var failure: String?
    @PresentationState private var window: ComputerRoute?
    @PresentationState private var opening: UUID?
    @PresentationState private var position = ScrollPosition(idType: Int.self)
    @PresentationState private var connectionID: Int?
    @PresentationState private var profileID: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header.padding(.horizontal, TronListMetrics.horizontalPadding)
                    if let note = decision.answer?.text {
                        TronSettingsGroup("Answer note") { paragraph(note).padding(14) }
                    }
                    if let reversal = decision.reversed {
                        TronSettingsGroup("Reversed") {
                            VStack(alignment: .leading, spacing: 0) {
                                VStack(alignment: .leading, spacing: 4) {
                                    paragraph(reversal.reason)
                                    fact("Reversed", GatewayTimestamp.parse(reversal.at).map { $0.formatted(date: .abbreviated, time: .shortened) } ?? reversal.at)
                                }
                                .padding(14)
                                ForEach(Array((context?.reversalSources ?? []).enumerated()), id: \.offset) { index, item in
                                    Divider().overlay(Color.tronAccent.opacity(0.18))
                                    source(item, "reversal-\(index)")
                                }
                            }
                        }
                        .accessibilityIdentifier("decision-details-reversed")
                    }
                    TronSettingsGroup("Recommended because") { paragraph(decision.why).padding(14) }
                    if let summary = context?.summary ?? decision.summary {
                        TronSettingsGroup("Why this is asked") { paragraph(summary).padding(14) }
                    }
                    if let steps = decision.steps, !steps.isEmpty {
                        TronSettingsGroup("Steps") {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                                    if index > 0 { Divider().overlay(Color.tronAccent.opacity(0.18)) }
                                    stepRow(step, index)
                                }
                                let commands = steps.compactMap(\.command)
                                if commands.count > 1 {
                                    Divider().overlay(Color.tronAccent.opacity(0.18))
                                    DecisionCopyButton(title: "Copy all", text: commands.joined(separator: "\n"))
                                        .padding(14)
                                        .accessibilityIdentifier("decision-steps-copy-all")
                                }
                            }
                        }
                    }
                    TronSettingsGroup("Options") {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array((context?.options ?? decision.options).enumerated()), id: \.element.id) { index, option in
                                if index > 0 { Divider().overlay(Color.tronAccent.opacity(0.18)) }
                                optionRow(option)
                            }
                        }
                    }
                    if !decision.evidence.isEmpty {
                        TronSettingsGroup("Evidence") {
                            VStack(alignment: .leading, spacing: 10) {
                                ForEach(decision.evidence.indices, id: \.self) { index in
                                    if case .text(let text) = decision.evidence[index] {
                                        Text(text).font(TronFont.mono(13)).lineSpacing(3).foregroundStyle(Color.tronPrimary)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                }
                                if !DecisionPresentation.images(decision).isEmpty { DecisionEvidenceImages(decision: decision) }
                                ForEach(DecisionPresentation.videos(decision), id: \.name) { video in
                                    DecisionEvidenceVideo(decisionID: decision.id, video: video)
                                }
                            }
                            .padding(14)
                        }
                    }
                    if let sources = context?.sources, !sources.isEmpty {
                        TronSettingsGroup("Sources") {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(sources.indices, id: \.self) { index in
                                    if index > 0 { Divider().overlay(Color.tronAccent.opacity(0.18)) }
                                    source(sources[index], "\(index)").id(index)
                                }
                            }
                        }
                    }
                    if let history = context?.history, !history.isEmpty {
                        TronSettingsGroup("Earlier answers") {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(history.enumerated()), id: \.element.id) { index, answer in
                                    if index > 0 { Divider().overlay(Color.tronAccent.opacity(0.18)) }
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(answer.title).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                                        Text([answer.optionLabel ?? "No option", DecisionPresentation.answerTag(reversed: answer.reversed, recommended: answer.tookRecommended), answer.text.map { "“\($0)”" }]
                                            .compactMap { $0 }.joined(separator: " · "))
                                            .font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
                                    }
                                    .padding(14)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }
                    TronMetadataTable(title: "Posted", accent: .tronAccent, rows: posted)
                    if let failure { Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError) }
                }
                .tronSheetContentInsets(top: 2)
            }
            .scrollPosition($position)
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Details")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    TronSheetDoneButton { dismiss() }
                        .accessibilityIdentifier("decision-details-done")
                }
            }
        }
        .tronTopBlur(.sheet)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-details")
        .task(id: decision.id) {
            let connection = model.gatewayConnectionID
            let profile = model.selectedGatewayProfileID()
            do {
                let loaded = try await model.decisionContext(decision.id)
                guard !Task.isCancelled, loaded.id == decision.id else { return }
                connectionID = connection
                profileID = profile
                context = loaded
            } catch { failure = error.localizedDescription }
        }
        .tronManagedSheet(item: $window, identity: { _ in "decision.window.\(decision.id)" }) { route in
            ComputerSheet(route: route) { error in
                guard window === route, case .decision(let admission) = route.source else { return }
                window = nil
                unavailable(admission.index, error)
            }
        }
        .onChange(of: model.gatewayConnectionID) { retireWindow() }
        .onChange(of: model.selectedGatewayProfileID()) { retireWindow() }
        .onChange(of: scenePhase) { if scenePhase != .active { retireWindow() } }
        .onChange(of: activity.allowsPresentationPublication) { if !activity.allowsPresentationPublication { opening = nil } }
        .onDisappear { opening = nil }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle().fill(DecisionPresentation.color(decision.category)).frame(width: 6, height: 6)
                Text(DecisionPresentation.label(decision.category)).foregroundStyle(DecisionPresentation.color(decision.category))
                Text("· \(DecisionPresentation.state(decision))").foregroundStyle(Color.tronPrimary)
            }
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
            DecisionWaitingBadge(decision: decision)
            Text(decision.title).font(TronTypography.largeTitle).foregroundStyle(Color.tronPrimary).accessibilityAddTraits(.isHeader)
            paragraph(decision.question)
            if !decision.context.isEmpty {
                Text(decision.context).font(TronTypography.sans(size: TronTypography.sizeBody)).foregroundStyle(Color.tronPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            DecisionBlocksLine(decision: decision)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func paragraph(_ text: String) -> some View {
        Text(text).font(TronTypography.sans(size: TronTypography.sizeBody)).foregroundStyle(Color.tronPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func optionRow(_ option: DecisionOption) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(option.label).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold)).foregroundStyle(Color.tronPrimary)
                if option.id == decision.recommended {
                    Text("Recommended")
                        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                        .foregroundStyle(Color.tronPrimary)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(TronPillShape().fill(Color.tronAccent.opacity(0.12)))
                }
                if decision.answer?.optionId == option.id {
                    Text("Chosen").font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold)).foregroundStyle(Color.tronPrimary)
                }
            }
            Text(option.consequence).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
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

    private func stepRow(_ step: DecisionStep, _ index: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(index + 1).").font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold)).foregroundStyle(Color.tronPrimary)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    paragraph(step.text)
                    if let command = step.command {
                        DecisionCopyButton(title: "Copy", text: command).accessibilityIdentifier("decision-step-copy-\(index)")
                    }
                }
                if let command = step.command {
                    Text(command).font(TronTypography.code(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(Color.tronSurfaceElevated, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Color.tronBorder, lineWidth: 0.5))
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-step-\(index)")
    }

    private func fact(_ title: String, _ value: String) -> some View {
        (Text("\(title): ").font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold)).foregroundColor(.tronPrimary)
            + Text(value).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundColor(.tronPrimary))
            .fixedSize(horizontal: false, vertical: true)
    }

    private func source(_ source: DecisionResolvedSource, _ index: String) -> some View {
        let action = open(source, index: index)
        return Button { action?() } label: {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: icon(source.kind)).font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                    .foregroundStyle(Color.tronAccent).frame(width: 18)
                VStack(alignment: .leading, spacing: 3) {
                    Text(source.label).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold)).foregroundStyle(Color.tronPrimary)
                        .lineLimit(2)
                    if let excerpt = source.excerpt {
                        Text(excerpt).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary).lineLimit(3)
                    }
                    if let unavailable = source.unavailable {
                        Text("Unavailable: \(unavailable)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
                    }
                }
                Spacer(minLength: 0)
                if action != nil { Image(systemName: "arrow.up.right").font(TronTypography.buttonSM).foregroundStyle(Color.tronAccent) }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .allowsHitTesting(action != nil)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision-source-\(index)")
    }

    private func open(_ source: DecisionResolvedSource, index: String) -> (() -> Void)? {
        if source.kind == "native_live" {
            guard source.unavailable == nil, decision.state == .open, decision.audience == .maintainer,
                  let index = Int(index), decision.sources.indices.contains(index),
                  case let .entry(sessionID, entryID, _) = decision.sources[index], sessionID == decision.poster.sessionId,
                  let connectionID, let profileID, model.gatewayConnectionID == connectionID, model.selectedGatewayProfileID() == profileID,
                  model.gatewayInfo?.capabilities.contains("decision.window.v1") == true,
                  model.gatewayInfo?.capabilities.contains("native-live-view.v1") == true else { return nil }
            return {
                guard opening == nil, window == nil, scenePhase == .active else { return }
                let request = UUID()
                opening = request
                let current: GatewaySendCheck = {
                    opening == request && model.gatewayConnectionID == connectionID && model.selectedGatewayProfileID() == profileID
                        && surface != nil && coordinator?.activity(for: surface).allowsPresentationPublication == true
                }
                Task {
                    defer { if opening == request { opening = nil } }
                    do {
                        let lease = try await model.client.openDecisionWindow(id: decision.id, revision: decision.revision,
                            index: index, entryID: entryID, sessionID: sessionID, profileID: profileID, connectionID: connectionID, check: current)
                        guard current() else { await lease.close(); return }
                        window = ComputerRoute(profileID: profileID, sessionID: sessionID,
                            source: .decision(.init(index: index, connectionID: connectionID, lease: lease)))
                    } catch {
                        if current() { unavailable(index, .classify(error)) }
                    }
                }
            }
        }
        guard let target = source.openTarget, let url = URL(string: target) else { return nil }
        if source.kind == "handoff" {
            let parts = url.pathComponents.dropFirst()
            guard url.scheme == "tron", url.host == "handoff", parts.count == 2, let sessionID = parts.first, let toolCallID = parts.last,
                  sessionID == decision.poster.sessionId, decision.state == .open, decision.audience == .maintainer,
                  let offer = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "offer" })?.value,
                  let connectionID, let profileID, model.gatewayConnectionID == connectionID, model.selectedGatewayProfileID() == profileID,
                  model.gatewayInfo?.capabilities.contains("computer-handoff.v1") == true else { return nil }
            return {
                guard window == nil, scenePhase == .active else { return }
                window = ComputerRoute(profileID: profileID, sessionID: sessionID, source: .handoff(toolCallID: toolCallID, offer: offer))
            }
        }
        if url.scheme == "https" { return { openURL(url) } }
        if url.scheme == "tron", url.host == "session", let sessionID = url.pathComponents.dropFirst().first { return { onOpenSession(sessionID) } }
        return nil
    }

    private func unavailable(_ index: Int, _ error: GatewayClient.LiveError) {
        guard context?.sources.indices.contains(index) == true else { return }
        context?.sources[index].unavailable = error.message
        position.scrollTo(id: index, anchor: .center)
    }

    private func retireWindow() {
        opening = nil
        window = nil
    }

    private var posted: [TronMetadataTableRow] {
        [TronMetadataTableRow(id: "by", title: "Posted by", value: DecisionPresentation.poster(decision)),
         TronMetadataTableRow(id: "at", title: "Posted", value: GatewayTimestamp.parse(decision.createdAt).map { $0.formatted(date: .abbreviated, time: .shortened) } ?? decision.createdAt),
         TronMetadataTableRow(id: "id", title: "Decision", value: decision.id, isIdentifier: true)]
    }

    private func icon(_ kind: String) -> String {
        switch kind {
        case "native_live": "macwindow"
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

private struct DecisionCopyButton: View {
    let title: String
    let text: String
    @State private var feedback = CodeCopyFeedbackLifecycle()

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            TronHaptics.shared.play(.copied)
            feedback.markCopied()
        } label: {
            Label(feedback.copied ? "Copied" : title, systemImage: feedback.copied ? "checkmark" : "doc.on.doc")
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .foregroundStyle(Color.tronPrimary).labelStyle(.tronAccentIcon)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .task(id: feedback.generation) {
            let generation = feedback.generation
            guard generation != 0 else { return }
            _ = await feedback.resetIfCurrent(generation)
        }
        .onAppear { feedback.appear() }
        .onDisappear { feedback.disappear() }
    }
}
