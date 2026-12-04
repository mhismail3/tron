import SwiftUI
import TronMobileCore

struct DecisionInlineCard: View {
    @Environment(AppModel.self) private var model
    let decisionID: String
    @State private var decision: Decision?
    @State private var note = ""
    @State private var submitting = false
    @State private var failure: String?
    @State private var details: Decision?

    var body: some View {
        VStack(spacing: 0) {
            if let decision {
                DecisionSurface {
                    VStack(alignment: .leading, spacing: 9) {
                        DecisionCardFace(decision: decision, submitting: submitting, note: $note,
                            onInfo: { details = decision },
                            onChoose: { option in Task { await answer(decision, option.id) } },
                            onOpenCard: {})
                        if let line = DecisionPresentation.answerLine(decision), decision.state != .open {
                            Text("Answered: \(line)").font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold)).foregroundStyle(Color.tronPrimary)
                        }
                        if let failure { Text(failure).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronError) }
                    }
                }
            }
        }
        .task(id: "\(decisionID)/\(model.decisionRevision)") {
            guard model.supportsDecisions else { return }
            decision = try? await model.decision(decisionID)
        }
        .tronManagedSheet(item: $details, identity: { "decision.inline.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onDone: { details = nil })
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-inline-\(decisionID)")
    }

    private func answer(_ decision: Decision, _ optionID: String) async {
        guard !submitting else { return }
        submitting = true
        defer { submitting = false }
        do {
            _ = try await model.answerDecision(decision, optionID: optionID, text: note)
            TronHaptics.shared.play(.answerSubmitted)
            note = ""
            failure = nil
        } catch {
            TronHaptics.shared.play(.actionFailed)
            failure = error.localizedDescription
        }
    }
}
