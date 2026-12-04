import SwiftUI
import TronMobileCore

struct DecisionCard: View {
    static let threshold: CGFloat = 160
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let decision: Decision
    @Binding var note: String
    let onLater: () -> Void
    let onAnswered: () -> Void
    let onOpenSession: (String) -> Void
    let onDrag: (CGFloat) -> Void
    @PresentationState private var selection: String?
    @State private var drag: CGFloat = 0 // view-local: gesture translation while the finger is down
    @PresentationState private var submitting: Bool
    @PresentationState private var failure: String?
    @PresentationState private var details: Decision?

    init(decision: Decision, note: Binding<String>, onLater: @escaping () -> Void, onAnswered: @escaping () -> Void = {},
         onOpenSession: @escaping (String) -> Void, onDrag: @escaping (CGFloat) -> Void = { _ in }) {
        self.decision = decision
        self.onDrag = onDrag
        _note = note
        self.onLater = onLater
        self.onAnswered = onAnswered
        self.onOpenSession = onOpenSession
        _selection = PresentationState(wrappedValue: nil, key: decision.id)
        _submitting = PresentationState(wrappedValue: false, key: decision.id)
        _failure = PresentationState(wrappedValue: nil, key: decision.id)
        _details = PresentationState(wrappedValue: nil, key: decision.id)
    }

    private var swipe: Double {
        DecisionPresentation.swipeAnswers(decision) && decision.state == .open ? Double(max(drag, 0) / Self.threshold) : 0
    }

    var body: some View {
        DecisionSurface {
            VStack(alignment: .leading, spacing: 9) {
                DecisionCardFace(decision: decision, submitting: submitting, note: $note, selection: selection, swipe: swipe,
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
        .contentShape(Rectangle())
        .onTapGesture { details = decision }
        .offset(x: drag)
        .rotationEffect(.degrees(Double(drag) / 40))
        .gesture(DragGesture(minimumDistance: 18)
            .onChanged { drag = $0.translation.width; onDrag(drag) }
            .onEnded { release($0.predictedEndTranslation.width) },
            isEnabled: decision.state == .open && !reduceMotion && !submitting)
        .tronManagedSheet(item: $details, identity: { "decision.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onOpenSession: { details = nil; onOpenSession($0) })
        }
    }

    private func release(_ projected: CGFloat) {
        withAnimation(.spring(response: 0.35, dampingFraction: abs(projected) > 600 ? 0.8 : 1)) { drag = 0; onDrag(0) }
        if projected > Self.threshold {
            if DecisionPresentation.swipeAnswers(decision) {
                selection = decision.recommended
                Task { await answer(decision.recommended) }
            } else {
                details = decision
            }
        } else if projected < -Self.threshold {
            onLater()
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
                        DecisionCard(decision: decision, note: $note, onLater: { dismiss() }, onAnswered: { dismiss() }, onOpenSession: open)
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
