import SwiftUI
import TronMobileCore

struct DecisionCenterSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onOpenSession: (String) -> Void
    let onDone: () -> Void
    @PresentationState private var notes: [String: String] = [:]
    @PresentationState private var failure: String?
    @PresentationState private var showingHistory = false
    @PresentationState private var heights: [String: CGFloat] = [:]
    @State private var drag: CGFloat = 0 // view-local: front card offset while it is dragged
    @State private var presented = DecisionPresentedOffset() // view-local: front card offset as drawn, for a grab mid-settle

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let failure = failure ?? model.decisionQueue.failure {
                            Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError)
                        }
                        stack
                    }
                    .tronSheetContentInsets(top: 2)
                }
                .onChange(of: notes) {
                    if let front = model.decisionQueue.stacked.first { proxy.scrollTo(DecisionPresentation.submitID(front.id), anchor: .bottom) }
                }
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Decisions")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { showingHistory = true } label: { Image(systemName: "clock.arrow.circlepath").font(TronTypography.buttonSM).tronToolbarAction() }
                        .accessibilityLabel("History")
                        .accessibilityIdentifier("decision-center-history")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(action: onDone) { Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction() }
                        .accessibilityLabel("Done")
                        .accessibilityIdentifier("decision-center-done")
                }
            }
        }
        .tronTopBlur(.sheet)
        .onChange(of: model.decisionRevision) { failure = nil }
        .tronManagedSheet(isPresented: $showingHistory, identity: "decision.history") {
            DecisionHistorySheet(onOpenSession: { showingHistory = false; onDone(); onOpenSession($0) })
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-center")
    }

    @ViewBuilder private var stack: some View {
        let queue = model.decisionQueue
        let stacked = queue.stacked
        if let front = stacked.first {
            let visible = Array(stacked.prefix(3))
            let lift = min(abs(drag) / Self.liftDistance, 1)
            ZStack(alignment: .top) {
                ForEach(visible + queue.leaving) { card in
                    let index = visible.firstIndex { $0.id == card.id }
                    let place = DecisionStackGeometry.place(index: index, lift: lift)
                    DecisionCard(decision: card.decision,
                        note: Binding(get: { notes[card.id] ?? "" }, set: { notes[card.id] = $0.isEmpty ? nil : $0 }),
                        swipe: index == 0 ? DecisionSwipe(offset: $drag, presented: { presented.value },
                            later: stacked.count > 1 ? { tuck(card.id, velocity: 0) } : nil,
                            release: { release(card, projected: $0, velocity: $1) }) : nil,
                        stackHeight: index == 0 ? nil : heights[card.leavingEdge == nil ? front.id : card.id],
                        onAnswered: { leave(card, velocity: 0, answering: false) },
                        onOpenSession: { onDone(); onOpenSession($0) })
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[card.id] = $0 }
                        .frame(height: index == 0 ? nil : 0, alignment: .top)
                        .scaleEffect(place.scale, anchor: .top)
                        .offset(y: place.y)
                        .modifier(DecisionStackOffset(x: card.leavingEdge ?? (index == 0 ? drag : 0), presented: index == 0 ? presented : nil))
                        .shadow(color: .black.opacity(place.shadow), radius: 22, y: 12)
                        .zIndex(card.leavingEdge != nil ? 10 : -Double(index ?? 0))
                        .allowsHitTesting(index == 0)
                        .accessibilityHidden(index != 0)
                }
            }
            .padding(.top, 24)
        } else if queue.loaded {
            TronPlaceholderState(title: "Nothing to decide", detail: "Agents post here when something waits on you.", icon: "checkmark.seal", accent: .tronAccent)
        } else {
            TronSheetLoadingState(label: "Loading decisions…")
        }
    }

    private static let liftDistance: CGFloat = 220
    private static let exitDistance: CGFloat = 640

    private func release(_ card: DecisionStackCard, projected: CGFloat, velocity: CGFloat) -> Bool {
        let queue = model.decisionQueue
        if projected < -DecisionCard.threshold && queue.stacked.count > 1 {
            tuck(card.id, velocity: velocity)
            return true
        }
        if projected > DecisionCard.threshold && DecisionPresentation.swipeAnswers(card.decision) {
            leave(card, velocity: velocity, answering: true)
            return true
        }
        let lone = drag < 0 && queue.stacked.count <= 1
        withAnimation(lone ? .interpolatingSpring(duration: 0.55, bounce: 0)
                      : .interpolatingSpring(duration: 0.4, bounce: abs(velocity) > 600 ? 0.2 : 0, initialVelocity: Self.relative(velocity, toward: 0, from: drag))) {
            drag = 0
        }
        return false
    }

    private func tuck(_ id: String, velocity: CGFloat) {
        withAnimation(reduceMotion ? .easeInOut(duration: 0.2)
                      : .interpolatingSpring(duration: 0.5, bounce: 0, initialVelocity: Self.relative(velocity, toward: 0, from: drag))) {
            model.decisionQueue.sendToBack(id)
            drag = 0
        }
    }

    private func leave(_ card: DecisionStackCard, velocity: CGFloat, answering: Bool) {
        let queue = model.decisionQueue
        if reduceMotion {
            withAnimation(.easeInOut(duration: 0.2)) { queue.leave(card.id, edge: Self.exitDistance); queue.settle(card.id); drag = 0 }
        } else {
            withAnimation(.interpolatingSpring(duration: 0.45, bounce: 0, initialVelocity: Self.relative(velocity, toward: Self.exitDistance, from: drag))) {
                queue.leave(card.id, edge: Self.exitDistance)
                drag = 0
            } completion: { queue.settle(card.id) }
        }
        if answering { Task { await answer(card.decision) } }
    }

    private static func relative(_ velocity: CGFloat, toward target: CGFloat, from start: CGFloat) -> Double {
        abs(target - start) > 1 ? Double(velocity / (target - start)) : 0
    }

    private func answer(_ decision: Decision) async {
        do {
            _ = try await model.answerDecision(decision, optionID: decision.recommended, text: notes[decision.id])
            TronHaptics.shared.play(.answerSubmitted)
            notes[decision.id] = nil
            failure = nil
        } catch {
            TronHaptics.shared.play(.actionFailed)
            failure = error.localizedDescription
            model.refreshDecisions()
        }
    }
}

enum DecisionStackGeometry {
    static func place(index: Int?, lift: CGFloat) -> (scale: CGFloat, y: CGFloat, shadow: Double) {
        let depth = index.map { min(max(CGFloat($0) - ($0 == 0 ? 0 : lift), 0), 2) } ?? 0
        return (1 - 0.05 * depth, -12 * depth, 0.12 * Double(max(1 - depth, 0)))
    }
}

struct DecisionHistorySheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let onOpenSession: (String) -> Void
    @PresentationState private var history: [Decision] = []
    @PresentationState private var metrics: DecisionMetrics?
    @PresentationState private var loaded = false
    @PresentationState private var failure: String?
    @PresentationState private var details: Decision?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let failure {
                        Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError)
                    }
                    if let metrics { metricsRow(metrics) }
                    ForEach(history, id: \.id) { row($0) }
                    if !loaded {
                        TronSheetLoadingState(label: "Loading history…")
                    } else if history.isEmpty {
                        TronPlaceholderState(title: "No history yet", icon: "clock", accent: .tronAccent)
                    }
                }
                .tronSheetContentInsets(top: 2)
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("History")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction() }
                        .accessibilityLabel("Done")
                        .accessibilityIdentifier("decision-history-done")
                }
            }
        }
        .tronTopBlur(.sheet)
        .tronManagedSheet(item: $details, identity: { "decision.history.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onOpenSession: { details = nil; onOpenSession($0) })
        }
        .task(id: model.decisionRevision) {
            do {
                async let page = model.decisionList("history")
                metrics = try? await model.decisionMetrics()
                history = try await page.items
                failure = nil
            } catch { failure = error.localizedDescription }
            loaded = true
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-history")
    }

    private func row(_ decision: Decision) -> some View {
        TronFeedCard {
            Button { details = decision } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Circle().fill(DecisionPresentation.color(decision.category)).frame(width: 6, height: 6)
                        Text(DecisionPresentation.label(decision.category))
                            .foregroundStyle(DecisionPresentation.color(decision.category))
                        Text("· \(DecisionPresentation.state(decision))").foregroundStyle(Color.tronPrimary)
                        Spacer()
                        Text(TronListTime.short(iso: decision.closedAt ?? decision.createdAt) ?? "").foregroundStyle(Color.tronTextMuted)
                    }
                    .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                    Text(decision.title).font(TronTypography.headline).foregroundStyle(Color.tronPrimary)
                    if let answer = decision.answer {
                        if answer.optionId != nil {
                            HStack(spacing: 6) {
                                if let label = decision.options.first(where: { $0.id == answer.optionId })?.label {
                                    Text(label).foregroundStyle(Color.tronPrimary).lineLimit(1)
                                }
                                Text(answer.optionId == decision.recommended ? "Recommended" : "Override")
                                    .foregroundStyle(answer.optionId == decision.recommended ? Color.tronPrimary : Color.tronAmber)
                                    .fixedSize()
                            }
                            .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                        }
                        if let note = answer.text {
                            Text(note).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
                                .lineLimit(2).truncationMode(.tail)
                        }
                    } else if let reason = decision.reason {
                        Text(reason).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("decision-history-\(decision.id)")
        }
    }

    private func metricsRow(_ metrics: DecisionMetrics) -> some View {
        let answered = metrics.categories.reduce(0) { $0 + $1.answered }
        let took = metrics.categories.reduce(0) { $0 + $1.tookRecommended }
        let posted = metrics.categories.reduce(0) { $0 + $1.posted }
        let medians = metrics.categories.compactMap(\.medianAnswerMs.value).sorted()
        return HStack(alignment: .top, spacing: 8) {
            tile(String(format: "%.1f", Double(posted) / 30), "decisions a day")
            tile(answered == 0 ? "–" : "\(took * 100 / answered)%", "took the recommended option")
            tile(medians.isEmpty ? "–" : duration(medians[medians.count / 2]), "median answer")
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-metrics")
    }

    private func tile(_ value: String, _ label: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(value).font(TronTypography.sans(size: TronTypography.sizeXL, weight: .bold)).foregroundStyle(Color.tronPrimary)
            Text(label).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronPrimary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .tronScrollSurface(cornerRadius: 14)
        .accessibilityElement(children: .combine)
    }

    private func duration(_ ms: Int) -> String {
        ms < 3_600_000 ? "\(ms / 60_000) m" : String(format: "%.1f h", Double(ms) / 3_600_000)
    }
}

struct DecisionDashboardRow: View {
    let page: DecisionListPage?
    let open: () -> Void

    private var count: Int { page?.openCount ?? 0 }

    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Decisions").font(TronTypography.sans(size: HomeUsageCardLayout.nameSize, weight: .semibold)).foregroundStyle(Color.tronPrimary)
                    Text(subtitle).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronPrimary)
                }
                Spacer(minLength: 0)
                if count > 0 {
                    DecisionStackIcon(count: count)
                } else {
                    Image(systemName: "checkmark.seal")
                        .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .semibold))
                        .foregroundStyle(Color.tronAccent)
                        .frame(width: 34, height: 34)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
            .padding(.vertical, TronSpacing.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronGlassSurface(cornerRadius: SessionDashboardLayout.cardCornerRadius, interactive: true)
        }
        .buttonStyle(.plain)
        .padding(.top, TronSpacing.md)
        .accessibilityLabel([count > 0 ? DecisionStackIcon.label(count) : "", "Decisions", subtitle].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityIdentifier("decision-dashboard-row")
    }

    private var subtitle: String {
        guard let page else { return "" }
        guard page.openCount > 0 else { return "No decisions waiting" }
        let waiting = Set(page.items.compactMap(\.waitingTask?.taskId)).count
        let oldest = page.items.compactMap { GatewayTimestamp.parse($0.createdAt) }.min().flatMap { TronListTime.short($0) }
        return [waiting > 0 ? "\(waiting) worker\(waiting == 1 ? "" : "s") waiting" : nil, oldest.map { "oldest \($0)" }].compactMap { $0 }.joined(separator: " · ")
    }
}

struct DecisionStackIcon: View {
    static func label(_ count: Int) -> String { "\(count) decision\(count == 1 ? "" : "s")" }
    let count: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .headline) private var side: CGFloat = 34
    @State private var lifted = false

    var body: some View {
        ZStack {
            ForEach([2, 1], id: \.self) { depth in
                RoundedRectangle(cornerRadius: side * 0.22, style: .continuous)
                    .fill(Color.tronAccent.opacity(depth == 2 ? 0.28 : 0.5))
                    .frame(width: side * 0.78, height: side * 0.86)
                    .rotationEffect(.degrees(Double(depth) * (lifted ? 7 : 4) * (depth == 2 ? -1 : 1)))
                    .offset(y: -CGFloat(depth) * (lifted ? 2.5 : 1.5))
            }
            RoundedRectangle(cornerRadius: side * 0.22, style: .continuous)
                .fill(Color.tronAccent)
                .frame(width: side * 0.78, height: side * 0.86)
            Text("\(count)")
                .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .bold))
                .foregroundStyle(Color(uiColor: .systemBackground))
                .minimumScaleFactor(0.5)
                .lineLimit(1)
                .padding(.horizontal, 2)
                .frame(width: side * 0.78, height: side * 0.86)
        }
        .frame(width: side, height: side)
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 2.4).repeatForever(autoreverses: true)) { lifted = true }
        }
        .onChange(of: reduceMotion) { _, reduced in if reduced { lifted = false } }
        .accessibilityElement()
        .accessibilityLabel(Self.label(count))
    }
}
