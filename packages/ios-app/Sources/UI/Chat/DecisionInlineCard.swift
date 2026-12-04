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
                            onOpenCard: { if let session = decision.tap?.sessionId { open(session) } })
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
            if let loaded = try? await model.decision(decisionID) { decision = loaded }
        }
        .tronManagedSheet(item: $details, identity: { "decision.inline.details.\($0.id)" }) { decision in
            DecisionDetailsSheet(decision: decision, onOpenSession: { details = nil; open($0) }, onDone: { details = nil })
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-inline-\(decisionID)")
    }

    private func open(_ sessionID: String) {
        model.requestPushNavigation(PushNotificationTap(sessionID: sessionID, machineID: model.gatewayInfo?.machineId))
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
