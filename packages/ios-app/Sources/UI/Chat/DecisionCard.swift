import SwiftUI
import TronMobileCore

struct DecisionSwipe {
    let offset: Binding<CGFloat>
    let presented: () -> CGFloat
    let later: (() -> Void)?
    let release: (_ projected: CGFloat, _ velocity: CGFloat) -> Bool
}

final class DecisionPresentedOffset {
    var value: CGFloat = 0
}

struct DecisionStackOffset: ViewModifier, @MainActor Animatable {
    var x: CGFloat
    let presented: DecisionPresentedOffset?

    var animatableData: CGFloat {
        get { x }
        set { x = newValue }
    }

    func body(content: Content) -> some View {
        presented?.value = x
        return content.offset(x: x).rotationEffect(.degrees(Double(x) / 40))
    }
}

extension EnvironmentValues {
    @Entry var openDecisionReview: (@MainActor (DecisionReview) -> Void)?
    @Entry var decisionReview: DecisionReview?
}

struct DecisionReview: Identifiable, Hashable {
    let id = UUID()
    let profileID: String
    let connectionID: Int
    let tap: DecisionTap

    @MainActor func connected(to model: AppModel) -> Bool {
        model.connectionState == .connected && model.gatewayConnectionID == connectionID && model.selectedGatewayProfileID() == profileID
    }

    @MainActor func pending(in model: AppModel, now: Date = Date()) -> ExtensionInteraction? {
        guard connected(to: model),
              let presentation = model.authoritativeSnapshot(for: tap.sessionId)?.extensionPresentation,
              presentation.hostEpoch == tap.hostEpoch else { return nil }
        let matches = presentation.pendingInteractions.filter { $0.id == tap.interactionId }
        guard matches.count == 1, let interaction = matches.first, interaction.method == .change,
              interaction.hostEpoch == tap.hostEpoch, interaction.presentationRevision == tap.presentationRevision,
              interaction.review == tap.review, tap.review.requiresTap else { return nil }
        if let value = interaction.expiresAt {
            guard let deadline = GatewayTimestamp.parse(value), deadline > now else { return nil }
        }
        return interaction
    }
}

struct DecisionCard: View {
    static let threshold: CGFloat = 160
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openDecisionReview) private var openReview
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var surface
    @Environment(\.scenePhase) private var scenePhase
    let decision: Decision
    @Binding var note: String
    let swipe: DecisionSwipe?
    var stackHeight: CGFloat? = nil
    let onAnswered: () -> Void
    let onOpenSession: (String) -> Void
    @PresentationState private var selection: String?
    @State private var grab: CGFloat? // view-local: card offset when the finger came down
    @PresentationState private var submitting: Bool
    @PresentationState private var failure: String?
    @PresentationState private var details: Decision?
    @PresentationState private var request: DecisionReview?

    init(decision: Decision, note: Binding<String>, swipe: DecisionSwipe?, stackHeight: CGFloat? = nil,
         onAnswered: @escaping () -> Void, onOpenSession: @escaping (String) -> Void) {
        self.decision = decision
        _note = note
        self.swipe = swipe
        self.stackHeight = stackHeight
        self.onAnswered = onAnswered
        self.onOpenSession = onOpenSession
        _selection = PresentationState(wrappedValue: nil, key: decision.id)
        _submitting = PresentationState(wrappedValue: false, key: decision.id)
        _failure = PresentationState(wrappedValue: nil, key: decision.id)
        _details = PresentationState(wrappedValue: nil, key: decision.id)
    }

    private var progress: Double {
        guard let swipe, DecisionPresentation.swipeAnswers(decision), decision.state == .open else { return 0 }
        return Double(max(swipe.offset.wrappedValue, 0) / Self.threshold)
    }

    var body: some View {
        DecisionSurface(height: stackHeight) {
            VStack(alignment: .leading, spacing: 9) {
                DecisionCardFace(decision: decision, submitting: submitting, note: $note, selection: selection, swipe: progress,
                    onInfo: { details = decision },
                    onSelect: { option in
                        selection = selection == option.id ? nil : option.id
                        TronHaptics.shared.play(.selectionChanged)
                    },
                    onSubmit: { Task { await answer() } },
                    onOpenCard: reviewCard)
                if decision.state != .open, let text = decision.answer?.text {
                    Text("“\(text)”").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronPrimary)
                }
                if let failure { Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError) }
            }
        }
        .overlay {
            if DecisionPresentation.needsPick(decision), let swipe, swipe.offset.wrappedValue > 0 {
                Label("Pick an option", systemImage: "hand.point.up.left.fill")
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(TronPillShape().fill(Color.tronPurple))
                    .shadow(color: .black.opacity(0.18), radius: 10, y: 4)
                    .opacity(Double(min(swipe.offset.wrappedValue / 40, 1)))
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { details = decision }
        .gesture(DragGesture(minimumDistance: 18, coordinateSpace: .global)
            .onChanged { value in
                guard let swipe else { return }
                let base = grab ?? swipe.presented()
                grab = base
                let raw = base + value.translation.width
                let held = raw < 0 ? swipe.later == nil : DecisionPresentation.needsPick(decision)
                let tracked = held ? (raw < 0 ? -1 : 1) * Self.rubberBand(abs(raw)) : raw
                withAnimation(.interactiveSpring(response: 0.18, dampingFraction: 0.86)) { swipe.offset.wrappedValue = tracked }
            }
            .onEnded { value in
                grab = nil
                release(value)
            },
            isEnabled: swipe != nil && decision.state == .open && !reduceMotion && !submitting)
        .accessibilityActions {
            if let later = swipe?.later, decision.state == .open {
                Button("Later", action: later)
            }
        }
        .onDisappear { request = nil }
        .onChange(of: scenePhase) { if scenePhase != .active { request = nil } }
        .tronManagedSheet(item: $details, instance: decision.id, identity: { "decision.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onOpenSession: { details = nil; onOpenSession($0) })
        }
    }

    private func reviewCard() {
        guard request == nil, scenePhase == .active, decision.state == .open, let tap = decision.tap,
              let profileID = model.selectedGatewayProfileID(), let connectionID = model.gatewayConnectionID, let openReview else {
            failure = "Decision unavailable"
            return
        }
        let target = DecisionReview(profileID: profileID, connectionID: connectionID, tap: tap)
        request = target
        Task {
            let fresh = try? await model.decision(decision.id)
            guard request == target else { return }
            request = nil
            guard coordinator?.activity(for: surface).allowsPresentationPublication == true,
                  target.connected(to: model), fresh?.id == decision.id, fresh?.revision == decision.revision,
                  fresh?.state == .open, fresh?.tap == tap else {
                failure = "Decision unavailable"
                return
            }
            openReview(target)
        }
    }

    private static func rubberBand(_ distance: CGFloat) -> CGFloat {
        let dimension: CGFloat = 320, constant: CGFloat = 0.55
        return distance * dimension * constant / (dimension + constant * distance)
    }

    private func release(_ value: DragGesture.Value) {
        guard let swipe else { return }
        let projected = swipe.offset.wrappedValue + value.predictedEndTranslation.width - value.translation.width
        if swipe.release(projected, value.velocity.width) {
            if projected > 0 { selection = decision.recommended }
        } else if projected > Self.threshold && !DecisionPresentation.needsPick(decision) {
            details = decision
        }
    }

    private func answer() async {
        guard !submitting else { return }
        submitting = true
        defer { submitting = false }
        do {
            _ = try await model.answerDecision(decision, optionID: selection, text: note)
            TronHaptics.shared.play(.answerSubmitted)
            note = ""
            failure = nil
            onAnswered()
        } catch {
            TronHaptics.shared.play(.actionFailed)
            failure = error.localizedDescription
        }
    }
}

struct DecisionSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let decisionID: String
    @PresentationState private var decision: Decision?
    @PresentationState private var note = ""
    @PresentationState private var failure: String?

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if let decision {
                            DecisionCard(decision: decision, note: $note, swipe: nil, onAnswered: { dismiss() }, onOpenSession: open)
                        } else if let failure {
                            TronPlaceholderState(title: "Decision unavailable", detail: failure, icon: "exclamationmark.triangle", accent: .tronAccent)
                        } else {
                            TronSheetLoadingState(label: "Loading decision…")
                        }
                    }
                    .tronSheetContentInsets(top: 2)
                }
                .onChange(of: note) { proxy.scrollTo(DecisionPresentation.submitID(decisionID), anchor: .bottom) }
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Decision")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    TronSheetDoneButton { dismiss() }
                        .accessibilityIdentifier("decision-sheet-done")
                }
            }
        }
        .tronTopBlur(.sheet)
        .task(id: model.decisionRevision) {
            guard model.supportsDecisions else { return }
            do { decision = try await model.decision(decisionID); failure = nil } catch { failure = error.localizedDescription }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-sheet-\(decisionID)")
    }

    private func open(_ sessionID: String) {
        dismiss()
        model.requestPushNavigation(PushNotificationTap(sessionID: sessionID, machineID: model.gatewayInfo?.machineId))
    }
}
