import SwiftUI
import TronMobileCore

struct DecisionCenterSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onOpenSession: (String) -> Void
    let onDone: () -> Void
    @PresentationState private var open: [Decision] = []
    @PresentationState private var loaded = false
    @PresentationState private var failure: String?
    @PresentationState private var notes: [String: String] = [:]
    @PresentationState private var showingHistory = false
    @State private var drag: CGFloat = 0 // view-local: front card offset while it is dragged
    @State private var leaving: [String: CGFloat] = [:] // view-local: exit offsets of cards thrown off the stack
    @State private var departed: [Decision] = [] // view-local: cards thrown off the stack until their fling ends
    @PresentationState private var heights: [String: CGFloat] = [:]
    @State private var presented = DecisionPresentedOffset() // view-local: front card offset as drawn, for a grab mid-settle

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let failure {
                        Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError)
                    }
                    stack
                }
                .tronSheetContentInsets(top: 2)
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
        #if HOSTED_TEST
        .onAppear {
            HostedPresentationProbe.decisionThrow = { offset, velocity in
                guard let front = open.first else { return }
                drag = offset
                throwOff(front, offset < 0 ? .later : .recommend, velocity: velocity, answering: offset > 0)
            }
        }
        #endif
        .tronManagedSheet(isPresented: $showingHistory, identity: "decision.history") {
            DecisionHistorySheet(onOpenSession: { showingHistory = false; onDone(); onOpenSession($0) })
        }
        .task(id: model.decisionRevision) { await reload() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-center")
    }

    @ViewBuilder private var stack: some View {
        if !open.isEmpty {
            let shown = Array(open.prefix(4))
            let flying = departed.filter { item in !shown.contains { $0.id == item.id } }
            let lift = min(abs(drag) / DecisionCenterSheet.liftDistance, 1)
            ZStack(alignment: .top) {
                ForEach(shown + flying, id: \.id) { decision in
                    let index = shown.firstIndex { $0.id == decision.id }
                    let exit = leaving[decision.id]
                    let x = exit ?? (index == 0 ? drag : 0)
                    let depth = exit != nil ? 0 : min(max(CGFloat(index ?? 0) - (index == 0 ? 0 : lift), 0), 2)
                    DecisionCard(decision: decision,
                        note: Binding(get: { notes[decision.id] ?? "" }, set: { notes[decision.id] = $0.isEmpty ? nil : $0 }),
                        swipe: index == 0 && exit == nil ? DecisionSwipe(offset: $drag, allowsLater: open.count > 1, presented: { presented.value },
                            commit: { throwOff(decision, $0, velocity: $1, answering: $0 == .recommend) }) : nil,
                        onAnswered: { throwOff(decision, .recommend, velocity: 0, answering: false) },
                        onOpenSession: { onDone(); onOpenSession($0) })
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
                            heights[decision.id] = $0
                            #if HOSTED_TEST
                            HostedPresentationProbe.decisionCardHeight?(decision.id, $0)
                            #endif
                        }
                        .clipShape(DecisionStackClip(bottom: index == 0 || exit != nil ? nil : shown.first.flatMap { heights[$0.id] }))
                        .frame(height: index == 0 ? nil : 0, alignment: .top)
                        .scaleEffect(1 - 0.05 * depth, anchor: .top)
                        .offset(y: -12 * depth)
                        .modifier(DecisionStackOffset(x: x, id: decision.id, presented: index == 0 && exit == nil ? presented : nil))
                        .shadow(color: .black.opacity(0.12 * Double(max(1 - depth, 0))), radius: 22, y: 12)
                        .zIndex(exit != nil ? 10 : -Double(index ?? 0))
                        .allowsHitTesting(index == 0 && exit == nil)
                        .accessibilityHidden(index != 0 || exit != nil)
                }
            }
            .padding(.top, 24)
        } else if loaded {
            TronPlaceholderState(title: "Nothing to decide", detail: "Agents post here when something waits on you.", icon: "checkmark.seal", accent: .tronPrimary)
        } else {
            TronSheetLoadingState(label: "Loading decisions…")
        }
    }

    private static let liftDistance: CGFloat = 220
    private static let exitDistance: CGFloat = 640

    private func throwOff(_ decision: Decision, _ direction: DecisionSwipeDirection, velocity: CGFloat, answering: Bool) {
        guard open.first?.id == decision.id else { withAnimation(.spring(response: 0.4, dampingFraction: 1)) { drag = 0 }; return }
        if reduceMotion {
            withAnimation(.easeInOut(duration: 0.2)) {
                if direction == .later { open.append(open.removeFirst()) } else { open.removeFirst() }
            }
        } else {
            let target = direction == .later ? -Self.exitDistance : Self.exitDistance
            let distance = target - drag
            let fling = Animation.interpolatingSpring(duration: 0.45, bounce: 0, initialVelocity: Double(velocity / distance))
            withAnimation(fling) {
                leaving[decision.id] = target
                drag = 0
                departed.append(decision)
                if direction == .later { open.append(open.removeFirst()) } else { open.removeFirst() }
            } completion: {
                departed.removeAll { $0.id == decision.id }
                if leaving[decision.id] == target { leaving[decision.id] = nil }
            }
        }
        if answering { Task { await answer(decision) } }
    }

    private func answer(_ decision: Decision) async {
        do {
            _ = try await model.answerDecision(decision, optionID: decision.recommended, text: notes[decision.id])
            TronHaptics.shared.play(.answerSubmitted)
            notes[decision.id] = nil
        } catch {
            TronHaptics.shared.play(.actionFailed)
            await reload()
            failure = error.localizedDescription
        }
    }

    private func reload() async {
        do {
            let page = try await model.decisionList("open")
            let order = open.map(\.id)
            open = page.items.sorted { (order.firstIndex(of: $0.id) ?? .max) < (order.firstIndex(of: $1.id) ?? .max) }
            failure = nil
        } catch { failure = error.localizedDescription }
        loaded = true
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
                        TronPlaceholderState(title: "No history yet", icon: "clock", accent: .tronPrimary)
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
                        Text("· \(DecisionPresentation.state(decision))").foregroundStyle(Color.tronTextMuted)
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
            Text(value).font(TronTypography.sans(size: TronTypography.sizeXL, weight: .bold)).foregroundStyle(Color.tronTextPrimary)
            Text(label).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .tronScrollSurface(accent: .tronPrimary, cornerRadius: 14, tintOpacity: 0.07)
        .accessibilityElement(children: .combine)
    }

    private func duration(_ ms: Int) -> String {
        ms < 3_600_000 ? "\(ms / 60_000) m" : String(format: "%.1f h", Double(ms) / 3_600_000)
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
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Decisions").font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary)
                            Text(subtitle(page)).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronTextSecondary)
                        }
                        Spacer(minLength: 0)
                        DecisionStackIcon(count: page.openCount)
                    }
                    .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
                    .padding(.vertical, TronSpacing.lg)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .tronGlassSurface(accent: .tronPrimary, cornerRadius: SessionDashboardLayout.cardCornerRadius, tintOpacity: 0.16, interactive: true)
                }
                .buttonStyle(.plain)
                .padding(.top, TronSpacing.md)
                .accessibilityLabel([DecisionStackIcon.label(page.openCount), "Decisions", subtitle(page)].filter { !$0.isEmpty }.joined(separator: ", "))
                .accessibilityIdentifier("decision-dashboard-row")
            }
        }
        .task(id: DecisionRowLoad(revision: model.decisionRevision, ready: model.supportsDecisions && model.connectionState == .connected)) {
            guard model.supportsDecisions, model.connectionState == .connected else { return }
            page = try? await model.decisionList("open")
        }
    }

    private func subtitle(_ page: DecisionListPage) -> String {
        let waiting = Set(page.items.compactMap(\.waitingTask?.taskId)).count
        let oldest = page.items.compactMap { GatewayTimestamp.parse($0.createdAt) }.min().flatMap { TronListTime.short($0) }
        return [waiting > 0 ? "\(waiting) worker\(waiting == 1 ? "" : "s") waiting" : nil, oldest.map { "oldest \($0)" }].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct DecisionRowLoad: Hashable {
    let revision: Int
    let ready: Bool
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
                    .fill(Color.tronPrimary.opacity(depth == 2 ? 0.28 : 0.5))
                    .frame(width: side * 0.78, height: side * 0.86)
                    .rotationEffect(.degrees(Double(depth) * (lifted ? 7 : 4) * (depth == 2 ? -1 : 1)))
                    .offset(y: -CGFloat(depth) * (lifted ? 2.5 : 1.5))
            }
            RoundedRectangle(cornerRadius: side * 0.22, style: .continuous)
                .fill(Color.tronPrimary)
                .frame(width: side * 0.78, height: side * 0.86)
            Text("\(count)")
                .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .bold))
                .foregroundStyle(.white)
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

struct DecisionStackClip: Shape {
    let bottom: CGFloat?

    func path(in rect: CGRect) -> Path {
        let reach: CGFloat = 4000
        return Path(CGRect(x: rect.minX - reach, y: rect.minY - reach, width: rect.width + 2 * reach,
                           height: reach + (bottom ?? reach)))
    }
}
