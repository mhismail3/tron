import Foundation
import TronMobileCore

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
              presentation.hostEpoch == tap.hostEpoch, presentation.revision >= tap.presentationRevision else { return nil }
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

extension AppModel {
    var supportsDecisions: Bool { gatewayInfo?.capabilities.contains("decisions.v1") == true }

    func refreshDecisions() {
        guard supportsDecisions, connectionState == .connected else { return }
        let generation = decisionQueue.begin()
        Task { @MainActor [weak self] in
            guard let self else { return }
            do { decisionQueue.install(try await openDecisions(), generation: generation) }
            catch { decisionQueue.fail(error.localizedDescription, generation: generation) }
        }
    }

    func focusDecision(_ id: String?) {
        if let id { decisionQueue.focus(id) }
        refreshDecisions()
    }

    func decisionList(_ state: String, cursor: String? = nil) async throws -> DecisionListPage {
        var params: [String: JSONValue] = ["state": .string(state), "limit": .number(50)]
        if let cursor { params["cursor"] = .string(cursor) }
        return try await decisionCall("decision.list", params, DecisionListPage.decode)
    }

    private func openDecisions() async throws -> DecisionListPage {
        var page = try await decisionList("open")
        while let cursor = page.nextCursor {
            let next = try await decisionList("open", cursor: cursor)
            page.items += next.items
            page.nextCursor = next.nextCursor
        }
        return page
    }

    func decision(_ id: String) async throws -> Decision {
        try await decisionCall("decision.get", ["id": .string(id)], Decision.decode)
    }

    func decisionContext(_ id: String) async throws -> DecisionContext {
        try await decisionCall("decision.context", ["id": .string(id)], DecisionContext.decode)
    }

    func decisionEvidence(_ id: String, name: String, offset: Int = 0) async throws -> DecisionEvidenceFile {
        var params: [String: JSONValue] = ["id": .string(id), "name": .string(name)]
        if offset > 0 { params["offset"] = .number(Double(offset)) }
        return try await decisionCall("decision.evidence", params, DecisionEvidenceFile.decode)
    }

    func decisionMetrics() async throws -> DecisionMetrics {
        try await decisionCall("decision.metrics", [:], DecisionMetrics.decode)
    }

    func answerDecision(_ decision: Decision, optionID: String?, text: String?) async throws -> DecisionAnswerReceipt {
        var params: [String: JSONValue] = ["commandId": .string(UUID().uuidString), "id": .string(decision.id),
                                           "revision": .number(Double(decision.revision))]
        if let optionID { params["optionId"] = .string(optionID) }
        if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { params["text"] = .string(text) }
        let receipt = try await decisionCall("decision.answer", params, DecisionAnswerReceipt.decode)
        decisionRevision &+= 1
        refreshDecisions()
        return receipt
    }

    private func decisionCall<T>(_ method: String, _ params: [String: JSONValue], _ decode: (WireJSON, String) throws -> T) async throws -> T {
        try await client.requestValue(method, JSONValue.object(params)).decodeWire(decode)
    }
}

extension Decision: Identifiable {}
