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

struct DecisionCard: View {
    static let threshold: CGFloat = 160
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let decision: Decision
    @Binding var note: String
    let swipe: DecisionSwipe?
    var stackHeight: CGFloat? = nil
    var front = true
    let onAnswered: () -> Void
    let onOpenSession: (String) -> Void
    @PresentationState private var selection: String?
    @State private var grab: CGFloat? // view-local: card offset when the finger came down
    @PresentationState private var submitting: Bool
    @PresentationState private var failure: String?
    @PresentationState private var details: Decision?

    init(decision: Decision, note: Binding<String>, swipe: DecisionSwipe?, stackHeight: CGFloat? = nil, front: Bool = true,
         onAnswered: @escaping () -> Void, onOpenSession: @escaping (String) -> Void) {
        self.front = front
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
        DecisionSurface(height: stackHeight, front: front) {
            VStack(alignment: .leading, spacing: 9) {
                DecisionCardFace(decision: decision, submitting: submitting, note: $note, selection: selection, swipe: progress,
                    onInfo: { details = decision },
                    onSelect: { option in
                        selection = selection == option.id ? nil : option.id
                        TronHaptics.shared.play(.selectionChanged)
                    },
                    onSubmit: { if let selection { Task { await answer(selection) } } },
                    onOpenCard: { if let session = decision.tap?.sessionId { onOpenSession(session) } })
                if let line = DecisionPresentation.answerLine(decision), decision.state != .open {
                    Text("Answered: \(line)").font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold)).foregroundStyle(Color.tronPrimary)
                }
                if let failure { Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError) }
            }
        }
        .overlay {
            if DecisionPresentation.holdsRightSwipe(decision), let swipe, swipe.offset.wrappedValue > 0 {
                Label("Pick an option", systemImage: "hand.point.up.left.fill")
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(Capsule().fill(Color.tronPurple))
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
                withAnimation(.interactiveSpring(response: 0.18, dampingFraction: 0.86)) {
                    swipe.offset.wrappedValue = Self.tracked(raw, decision: decision, lone: swipe.later == nil)
                }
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
        .tronManagedSheet(item: $details, instance: decision.id, identity: { "decision.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onOpenSession: { details = nil; onOpenSession($0) })
        }
    }

    static func tracked(_ raw: CGFloat, decision: Decision, lone: Bool) -> CGFloat {
        if raw < 0 && lone { return -rubberBand(-raw) }
        if raw > 0 && DecisionPresentation.holdsRightSwipe(decision) { return rubberBand(raw) }
        return raw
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
        } else if projected > Self.threshold && !DecisionPresentation.holdsRightSwipe(decision) {
            details = decision
        }
    }

    private func answer(_ optionID: String) async {
        guard !submitting else { return }
        submitting = true
        defer { submitting = false }
        do {
            _ = try await model.answerDecision(decision, optionID: optionID, text: note)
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
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let decision {
                        DecisionCard(decision: decision, note: $note, swipe: nil, onAnswered: { dismiss() }, onOpenSession: open)
                    } else if let failure {
                        TronPlaceholderState(title: "Decision unavailable", detail: failure, icon: "exclamationmark.triangle", accent: .tronPrimary)
                    } else {
                        TronSheetLoadingState(label: "Loading decision…")
                    }
                }
                .tronSheetContentInsets(top: 2)
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Decision")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction() }
                        .accessibilityLabel("Done")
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
