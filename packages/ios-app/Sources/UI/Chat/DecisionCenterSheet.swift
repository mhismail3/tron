import SwiftUI
import TronMobileCore

struct DecisionCenterSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onOpenSession: (String) -> Void
    let onDone: () -> Void
    @State private var tab = "open"
    @State private var open: [Decision] = []
    @State private var history: [Decision] = []
    @State private var metrics: DecisionMetrics?
    @State private var loaded = false
    @State private var failure: String?
    @State private var details: Decision?
    @State private var notes: [String: String] = [:]
    @State private var submitting = false
    @State private var drag: CGFloat = 0

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Picker("View", selection: $tab) {
                        Text("Open \(open.count)").tag("open")
                        Text("History").tag("history")
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("decision-center-tabs")
                    if let failure {
                        Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError)
                    }
                    if tab == "open" { stack } else { historyList }
                }
                .padding(18)
            }
            .tronNavigationTitle("Decisions")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(action: onDone) { Image(systemName: "xmark").tronToolbarAction() }
                        .accessibilityLabel("Close")
                        .accessibilityIdentifier("decision-center-close")
                }
            }
        }
        .tronManagedSheet(item: $details, identity: { "decision.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onOpenSession: { details = nil; onDone(); onOpenSession($0) }, onDone: { details = nil })
        }
        .task(id: model.decisionRevision) { await reload() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-center")
    }

    @ViewBuilder private var stack: some View {
        if let front = open.first {
            ZStack(alignment: .top) {
                ForEach(Array(open.prefix(3).enumerated().reversed()), id: \.element.id) { index, decision in
                    if index == 0 {
                        card(decision)
                            .offset(x: drag)
                            .rotationEffect(.degrees(Double(drag) / 40))
                            .gesture(swipe(decision))
                    } else {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(Color.tronSurface.opacity(index == 1 ? 0.75 : 0.5))
                            .frame(height: 40)
                            .padding(.horizontal, CGFloat(index) * 10)
                            .offset(y: CGFloat(-index) * 9)
                            .accessibilityHidden(true)
                    }
                }
            }
            .padding(.top, 18)
            .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.35, dampingFraction: 1), value: open.map(\.id))
            Text(DecisionPresentation.swipeAnswers(front) && !reduceMotion ? "Swipe right: Recommended · left: Later" : "Swipe left: Later")
                .font(TronTypography.sans(size: TronTypography.sizeBodySM))
                .foregroundStyle(Color.tronTextMuted)
                .frame(maxWidth: .infinity)
        } else if loaded {
            TronPlaceholderState(title: "Nothing to decide", detail: "Agents post here when something waits on you.", icon: "checkmark.seal", accent: .tronPrimary)
        }
    }

    private func card(_ decision: Decision) -> some View {
        DecisionSurface {
            DecisionCardFace(decision: decision, submitting: submitting,
                note: Binding(get: { notes[decision.id] ?? "" }, set: { notes[decision.id] = $0 }),
                onInfo: { details = decision },
                onChoose: { option in Task { await answer(decision, option.id) } },
                onOpenCard: { if let session = decision.tap?.sessionId { onDone(); onOpenSession(session) } })
        }
        .contentShape(Rectangle())
        .onTapGesture { details = decision }
    }

    private func swipe(_ decision: Decision) -> some Gesture {
        DragGesture(minimumDistance: 18)
            .onChanged { value in if !reduceMotion { drag = value.translation.width } }
            .onEnded { value in
                let projected = value.predictedEndTranslation.width
                withAnimation(.spring(response: 0.35, dampingFraction: abs(projected) > 600 ? 0.8 : 1)) { drag = 0 }
                guard !reduceMotion else { return }
                if projected > 160 {
                    if DecisionPresentation.swipeAnswers(decision) { Task { await answer(decision, decision.recommended) } }
                    else { details = decision }
                } else if projected < -160 {
                    open.append(open.removeFirst())
                }
            }
    }

    private var historyList: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let metrics { metricsRow(metrics) }
            ForEach(history, id: \.id) { decision in
                TronFeedCard {
                    Button { details = decision } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Circle().fill(DecisionPresentation.color(decision.category)).frame(width: 6, height: 6)
                                Text(DecisionPresentation.label(decision.category))
                                    .foregroundStyle(DecisionPresentation.color(decision.category))
                                Text("· \(historyState(decision))").foregroundStyle(Color.tronTextMuted)
                                Spacer()
                                Text(TronListTime.short(iso: decision.closedAt ?? decision.createdAt) ?? "").foregroundStyle(Color.tronTextMuted)
                            }
                            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                            Text(decision.title).font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary)
                            if let line = DecisionPresentation.answerLine(decision) {
                                HStack(spacing: 6) {
                                    Text(line).foregroundStyle(Color.tronTextPrimary)
                                    if decision.answer?.optionId != nil {
                                        Text(decision.answer?.optionId == decision.recommended ? "Recommended" : "Override")
                                            .foregroundStyle(decision.answer?.optionId == decision.recommended ? Color.tronPrimary : Color.tronAmber)
                                    }
                                }
                                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                            } else if let reason = decision.reason {
                                Text(reason).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextSecondary)
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("decision-history-\(decision.id)")
                }
            }
            if history.isEmpty && loaded {
                TronPlaceholderState(title: "No history yet", icon: "clock", accent: .tronPrimary)
            }
        }
    }

    private func historyState(_ decision: Decision) -> String {
        switch decision.state {
        case .answered: decision.delivery?.state == .pending ? "Waiting to deliver" : "Delivered"
        case .expired: "Expired"
        case .withdrawn: "Withdrawn"
        case .superseded: "Superseded"
        case .open: "Open"
        }
    }

    private func metricsRow(_ metrics: DecisionMetrics) -> some View {
        let answered = metrics.categories.reduce(0) { $0 + $1.answered }
        let took = metrics.categories.reduce(0) { $0 + $1.tookRecommended }
        let posted = metrics.categories.reduce(0) { $0 + $1.posted }
        let medians = metrics.categories.compactMap(\.medianAnswerMs.value).sorted()
        return HStack(spacing: 8) {
            tile(String(format: "%.1f", Double(posted) / 30), "decisions a day")
            tile(answered == 0 ? "–" : "\(took * 100 / answered)%", "took the recommended option")
            tile(medians.isEmpty ? "–" : duration(medians[medians.count / 2]), "median answer")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-metrics")
    }

    private func tile(_ value: String, _ label: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(value).font(TronTypography.sans(size: TronTypography.sizeXL, weight: .bold)).foregroundStyle(Color.tronTextPrimary)
            Text(label).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronTextSecondary)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronScrollSurface(accent: .tronPrimary, cornerRadius: 14, tintOpacity: 0.07)
    }

    private func duration(_ ms: Int) -> String {
        ms < 3_600_000 ? "\(ms / 60_000) m" : String(format: "%.1f h", Double(ms) / 3_600_000)
    }

    private func reload() async {
        do {
            async let openPage = model.decisionList("open")
            async let historyPage = model.decisionList("history")
            open = try await openPage.items
            history = try await historyPage.items
            metrics = try? await model.decisionMetrics()
            failure = nil
        } catch { failure = error.localizedDescription }
        loaded = true
    }

    private func answer(_ decision: Decision, _ optionID: String) async {
        guard !submitting else { return }
        submitting = true
        defer { submitting = false }
        do {
            _ = try await model.answerDecision(decision, optionID: optionID, text: notes[decision.id])
            TronHaptics.shared.play(.answerSubmitted)
            notes[decision.id] = nil
        } catch {
            TronHaptics.shared.play(.actionFailed)
            failure = error.localizedDescription
        }
    }
}

struct DecisionDashboardRow: View {
    @Environment(AppModel.self) private var model
    let open: () -> Void
    @State private var page: DecisionListPage?

    var body: some View {
        VStack(spacing: 0) {
            if let page, page.openCount > 0 {
                Button(action: open) {
                    HStack(spacing: 12) {
                        Text("\(page.openCount)")
                            .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 34, height: 34)
                            .background(Circle().fill(Color.tronPrimary))
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Decisions").font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary)
                            Text(subtitle(page)).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronTextSecondary)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").foregroundStyle(Color.tronTextMuted)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .tronGlassSurface(accent: .tronPrimary, cornerRadius: 18, tintOpacity: 0.16, interactive: true)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("decision-dashboard-row")
            }
        }
        .task(id: model.decisionRevision) {
            guard model.supportsDecisions else { return }
            page = try? await model.decisionList("open")
        }
    }

    private func subtitle(_ page: DecisionListPage) -> String {
        let parked = Set(page.items.compactMap(\.blocks.taskId)).count
        let oldest = page.items.compactMap { GatewayTimestamp.parse($0.createdAt) }.min().flatMap { TronListTime.short($0) }
        return [parked > 0 ? "\(parked) worker\(parked == 1 ? "" : "s") waiting" : nil, oldest.map { "oldest \($0)" }].compactMap { $0 }.joined(separator: " · ")
    }
}
