import SwiftUI
import TronMobileCore

struct DecisionReviewSheet: View {
    @Environment(AppModel.self) private var model
    let review: DecisionReview
    @PresentationState private var now = Date()
    @PresentationState private var ended = false

    var body: some View {
        let interaction = review.pending(in: model, now: now)
        Group {
            if !ended, let interaction {
                ExtensionInteractionSheet(sessionID: review.tap.sessionId, interaction: interaction,
                    onResolved: {}, onLocallyClosed: {}, reviewTarget: review)
                    .modifier(ExtensionInteractionExpiryClock(interaction: interaction, now: $now))
            } else {
                TronDocumentSheet(title: "Decision") {
                    ScrollView {
                        TronPlaceholderState(title: "Decision unavailable", icon: "exclamationmark.triangle", accent: .tronAccent)
                            .tronSheetContentInsets()
                    }
                    .tronScrollEdgeChrome()
                }
            }
        }
        .onChange(of: interaction == nil, initial: true) { if interaction == nil { ended = true } }
    }
}

struct ExtensionInteractionSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @Environment(\.tronPresentationActivityCoordinator) private var presentationActivityCoordinator
    @Environment(\.tronPresentationSurfaceToken) private var presentationSurfaceToken
    let sessionID: String
    let interaction: ExtensionInteraction
    let onResolved: () -> Void
    let onLocallyClosed: () -> Void
    var reviewTarget: DecisionReview?
    @Environment(\.pushRegistrationRetryApproval) private var pushRetryApproval
    @PresentationState private var text = ""
    @PresentationState private var selectedOption: String?
    @PresentationState private var confirmValue: Bool?
    @PresentationState private var submitting = false
    @PresentationState private var submissionError: String?
    @PresentationState private var currentDate = Date()
    @PresentationState private var secretKey = ""
    @FocusState private var textFocused: Bool

    private var isExpired: Bool {
        guard let expiresAt = interaction.expiresAt,
              let expiration = GatewayTimestamp.parse(expiresAt) else { return false }
        return currentDate >= expiration
    }

    private var canSubmit: Bool {
        guard !isExpired, responseValidationMessage == nil else { return false }
        return switch interaction.method {
        case .select: selectedOption != nil
        case .confirm: confirmValue != nil
        case .input, .editor: true
        case .form, .change: false
        }
    }

    var body: some View {
        Group {
            if interaction.method == .change, let review = interaction.review {
                ChangeReviewSheet(
                    review: review,
                    submitting: submitting,
                    secret: review.intent == .providerApiKey ? $secretKey : nil,
                    failure: submissionError,
                    close: close,
                    approve: { respond(value: .object(["digest": .string(review.digest), "approved": .bool(true)]
                        .merging(review.intent == .providerApiKey ? ["secret": .string(secretKey)] : [:]) { $1 }), approval: pushRetryGate(for: review)) },
                    cancel: { respond(value: .object(["digest": .string(review.digest), "approved": .bool(false)])) }
                )
            } else {
                question
            }
        }
        .onAppear { resetState() }
        .onChange(of: ExtensionInteractionScope(interaction)) { _, _ in resetState() }
        .onChange(of: text) { _, _ in persistDraft() }
        .onChange(of: isExpired) { _, expired in
            if expired { textFocused = false }
        }
        .onChange(of: selectedOption) { _, _ in persistDraft() }
        .onChange(of: confirmValue) { _, _ in persistDraft() }
        .modifier(ExtensionInteractionExpiryClock(interaction: interaction, now: $currentDate))
    }

    private var question: some View {
        NavigationStack {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 16) {
                    promptCard
                    expirationView
                    control
                    if let submissionError {
                        Label(submissionError, systemImage: "exclamationmark.triangle.fill")
                            .font(TronTypography.bodySM)
                            .foregroundStyle(Color.tronError)
                            .accessibilityLabel("Could not submit: \(submissionError)")
                    }
                    if let responseValidationMessage {
                        Label(responseValidationMessage, systemImage: "exclamationmark.triangle.fill")
                            .font(TronTypography.bodySM)
                            .foregroundStyle(Color.tronError)
                            .accessibilityLabel(responseValidationMessage)
                    }
                }
                .tronSheetContentInsets()
            }
            .tronScrollEdgeChrome()
            .navigationTitle("")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(action: close) {
                        Image(systemName: "xmark")
                            .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                            .tronToolbarAction(role: .neutral)
                    }
                    .accessibilityLabel("Close question and keep answer")
                    .disabled(submitting)
                }
                ToolbarItem(placement: .principal) {
                    Text("Question")
                        .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .semibold))
                        .foregroundStyle(Color.tronAmber)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: submit) {
                        TronToolbarTextLabel(
                            "Submit",
                            systemImage: "paperplane.fill",
                            isWorking: submitting
                        )
                        .tronToolbarAction(accent: .tronAmber)
                    }
                    .accessibilityLabel("Submit answer")
                    .disabled(!canSubmit || submitting || isExpired)
                }
            }
        }
        .tronTopBlur(.sheet)
        .interactiveDismissDisabled()
    }

    private var promptCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(interaction.title)
                .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .semibold))
                .foregroundStyle(Color.tronPrimary)
                .fixedSize(horizontal: false, vertical: true)
            if let message = interaction.message, !message.isEmpty {
                Text(message)
                    .font(TronTypography.body)
                    .foregroundStyle(Color.tronPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface()
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var expirationView: some View {
        if let expiresAt = interaction.expiresAt, let expiration = GatewayTimestamp.parse(expiresAt) {
            let remaining = Int(expiration.timeIntervalSince(currentDate))
            TronValueRow(
                icon: "timer",
                title: remaining > 0 ? "Expires in \(remaining)s" : "Expired",
                accent: remaining > 0 ? .tronAmber : .tronError
            )
            .tronGlassSurface()
            .accessibilityLabel("Question expiration")
            .accessibilityValue(isExpired ? "Expired; waiting for the Gateway" : "Question is still available")
        }
    }

    @ViewBuilder
    private var control: some View {
        switch interaction.method {
        case .select:
            VStack(alignment: .leading, spacing: 8) {
                Text("Select one")
                    .tronSectionHeading()
                    .foregroundStyle(Color.tronPrimary)
                ForEach(Array((interaction.options ?? []).enumerated()), id: \.offset) { _, option in
                    semanticOptionRow(option, selected: selectedOption == option) {
                        selectedOption = option
                    }
                }
            }
        case .confirm:
            VStack(alignment: .leading, spacing: 8) {
                Text("Choose an answer")
                    .tronSectionHeading()
                    .foregroundStyle(Color.tronPrimary)
                semanticOptionRow("Confirm", selected: confirmValue == true) { confirmValue = true }
                semanticOptionRow("Decline", selected: confirmValue == false, destructive: true) { confirmValue = false }
            }
        case .input, .editor:
            VStack(alignment: .leading, spacing: 8) {
                Text(interaction.method == .editor ? "Response" : "Answer")
                    .tronSectionHeading()
                    .foregroundStyle(Color.tronPrimary)
                TextField(interaction.placeholder ?? "Response", text: Binding(
                    get: { text },
                    set: { value in
                        guard !submitting, !isExpired else { return }
                        text = value
                    }
                ), axis: interaction.method == .editor ? .vertical : .horizontal)
                    .lineLimit(interaction.method == .editor ? 5...16 : 1...1)
                    .tronField()
                    .focused($textFocused)
                    .accessibilityLabel(interaction.placeholder ?? "Response")
            }
        case .form, .change:
            EmptyView()
        }
    }

    private func semanticOptionRow(_ label: String, selected: Bool, destructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selected ? (destructive ? Color.tronError : Color.tronAmber) : Color.tronTextMuted)
                Text(label)
                    .font(TronTypography.body)
                    .foregroundStyle(Color.tronPrimary)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, TronListMetrics.horizontalPadding)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(submitting)
        .background {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(.clear)
                .glassEffect(.regular.interactive(), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityLabel(label)
    }

    private func resetState() {
        if let stored = model.extensionInteractionDrafts.primitiveDraft(
            sessionID: sessionID,
            interaction: interaction
        ) {
            text = stored.text
            selectedOption = stored.selectedOption
            confirmValue = stored.confirmValue
        } else {
            text = interaction.prefill ?? ""
            selectedOption = nil
            confirmValue = nil
        }
        submissionError = nil
        submitting = false
        currentDate = Date()
    }

    private func submit() {
        guard !submitting, canSubmit, !isExpired else { return }
        let value: JSONValue?
        switch interaction.method {
        case .select: value = selectedOption.map(JSONValue.string)
        case .confirm: value = confirmValue.map(JSONValue.bool)
        case .input, .editor: value = .string(text)
        case .form, .change: return
        }
        respond(value: value)
    }

    private var responseValidationMessage: String? {
        guard interaction.method == .input || interaction.method == .editor else { return nil }
        return ExtensionInteractionResponsePolicy.primitiveTextError(text)
    }

    private func close() {
        guard !submitting else { return }
        persistDraft()
        onLocallyClosed()
        dismiss()
    }

    private func persistDraft() {
        model.extensionInteractionDrafts.savePrimitive(
            StoredPrimitiveInteractionDraft(
                text: text,
                selectedOption: selectedOption,
                confirmValue: confirmValue
            ),
            sessionID: sessionID,
            interaction: interaction
        )
    }

    private func pushRetryGate(for review: ChangeReview) -> PushRetryGate? {
        guard review.intent == .pushRegistrationRetry else { return nil }
        guard let pushRetryApproval else { return { _ in throw PushRetryRefusal.notThisConnection } }
        return { answer in try await pushRetryApproval.approve(review, answer: answer) }
    }

    private func respond(value: JSONValue?, approval: PushRetryGate? = nil) {
        textFocused = false
        submitting = true
        submissionError = nil
        let expectedToken = presentationSurfaceToken
        Task { @MainActor in
            do {
                let answer: PushRetryAnswer = {
                    if let reviewTarget {
                        try await model.answerDecisionReview(reviewTarget, value: value) {
                            UIApplication.shared.applicationState == .active && expectedToken != nil
                                && presentationActivityCoordinator?.activity(for: expectedToken).allowsPresentationPublication == true
                        }
                    } else {
                        try await model.answerInteraction(interaction, sessionID: sessionID, value: value, cancelled: false)
                    }
                }
                if let approval { try await approval(answer) } else { try await answer() }
                model.extensionInteractionDrafts.clear(sessionID: sessionID, interaction: interaction)
                guard PresentationPublicationPolicy.allows(ambient: presentationActivity, coordinator: presentationActivityCoordinator, token: expectedToken) else { return }
                onResolved()
                dismiss()
            } catch is CancellationError {
                guard PresentationPublicationPolicy.allows(ambient: presentationActivity, coordinator: presentationActivityCoordinator, token: expectedToken) else { return }
                submitting = false
            } catch let failure as GatewayFailure where interaction.method != .change && (failure.code == "not_found" || failure.code == "conflict") {
                model.extensionInteractionDrafts.clear(sessionID: sessionID, interaction: interaction)
                guard PresentationPublicationPolicy.allows(ambient: presentationActivity, coordinator: presentationActivityCoordinator, token: expectedToken) else { return }
                onLocallyClosed()
                dismiss()
            } catch {
                guard PresentationPublicationPolicy.allows(ambient: presentationActivity, coordinator: presentationActivityCoordinator, token: expectedToken) else { return }
                submitting = false
                submissionError = error.localizedDescription
                model.presentError(error)
            }
        }
    }
}
