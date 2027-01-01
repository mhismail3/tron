import SwiftUI
import TronMobileCore

enum InboundProducerPresentationPolicy {
    static func title(for origin: ChatOrigin?) -> String {
        if let title = origin?.title, !title.isEmpty { return title }
        switch origin?.kind {
        case .user: return "User"
        case .process: return "Process"
        case .extension: return "Extension"
        case .gateway: return "Tron"
        case .assistant: return "Assistant"
        case .subagent: return "Subagent"
        case .unknown, nil: return "Unknown source"
        }
    }

    static func tone(for origin: ChatOriginKind?) -> ChatNotificationTone {
        switch origin {
        case .process: return .information
        case .user: return .accent
        case .subagent: return .subagent
        case .extension, .gateway, .assistant, .unknown, nil: return ChatSemanticPillRole.context.tone
        }
    }
}

struct AutomationPromptMessageView: View {
    let item: TranscriptItem

    private var promptText: String? {
        AutomationPromptPresentationPolicy.visibleText(item)
    }

    private var accessibilitySummary: String {
        promptText.map { "Automation prompt: \($0)" } ?? "Automation prompt"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let automationID = item.semantic?.origin.ownerId {
                AutomationStartedByChip(automationID: automationID)
            }

            CanonicalResourceChips(owner: item.id, resources: (item.semantic?.resourceInvocations ?? []).map(ComposerResourceInvocation.init))
            if let promptText {
                PromptTextPreview(text: promptText)
            }
        }
        .padding(.horizontal, ChatPromptContainerStyle.horizontalPadding)
        .padding(.top, ChatPromptContainerStyle.topPadding)
        .padding(.bottom, ChatPromptContainerStyle.userPromptBottomPadding)
        .modifier(UserPromptGlassModifier())
        .modifier(ChatMessageCopyMenu(text: promptText ?? ""))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilitySummary)
    }
}

struct InboundContextGoalPresentation: Equatable {
    let objective: String
    let status: String
    let tokensUsed: Int?
    let tokenBudget: Int?
    let timeUsedSeconds: Int?

    static func project(_ details: JSONValue?) -> Self? {
        guard let goal = details?.objectValue?["goal"]?.objectValue,
              let objective = goal["objective"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !objective.isEmpty else { return nil }
        return Self(
            objective: objective,
            status: ComposerResourceNameFormatter.friendly(goal["status"]?.stringValue ?? "unknown"),
            tokensUsed: goal["tokensUsed"]?.intValue,
            tokenBudget: goal["tokenBudget"]?.intValue,
            timeUsedSeconds: goal["timeUsedSeconds"]?.intValue
        )
    }

    var metadata: [TronTechnicalMetadataItem] {
        var values = [
            TronTechnicalMetadataItem(title: "Objective", value: objective, icon: "scope"),
            TronTechnicalMetadataItem(title: "Status", value: status, icon: "checkmark.circle"),
        ]
        if let tokensUsed {
            values.append(.init(title: "Tokens used", value: tokensUsed.formatted(), icon: "number"))
        }
        if let tokenBudget {
            values.append(.init(title: "Token budget", value: tokenBudget.formatted(), icon: "gauge.with.dots.needle.33percent"))
        }
        if let timeUsedSeconds {
            let boundedSeconds = max(0, min(timeUsedSeconds, Int.max / 1_000))
            values.append(.init(
                title: "Time used",
                value: ToolTiming.format(milliseconds: boundedSeconds * 1_000),
                icon: "clock"
            ))
        }
        return values
    }
}

struct InboundEventPresentation: Equatable {
    let envelope: InboundEnvelope?
    let title: String
    let icon: String
    let tone: ChatNotificationTone
    let sheetTitle: String
    let durationMilliseconds: Int?

    var event: InboundEvent? { envelope?.event }

    var capsTitle: Bool {
        switch event {
        case .taskResult?, .taskSilent?, .childResult?: true
        default: false
        }
    }

    static func event(_ item: TranscriptItem) -> InboundEvent? { item.semantic?.inbound?.event }

    static func isGatewayPrompt(_ item: TranscriptItem) -> Bool {
        item.kind == .message && item.role == .user && item.semantic?.inbound != nil
    }

    static func body(_ text: String) -> String {
        guard text.hasPrefix("[from: "), let newline = text.firstIndex(of: "\n"),
              text[..<newline].hasSuffix("]") else { return text }
        return String(text[text.index(after: newline)...])
    }

    init(item: TranscriptItem) {
        let envelope = item.semantic?.inbound
        self.envelope = envelope
        title = envelope?.summary ?? InboundProducerPresentationPolicy.title(for: item.semantic?.origin)
        var duration: Int?
        switch envelope?.event {
        case .decisionAnswered?: (icon, tone, sheetTitle) = ("checkmark.seal.fill", .accent, "Decision answered")
        case .decisionExpired?: (icon, tone, sheetTitle) = ("clock.badge.xmark", .neutral, "Decision expired")
        case .decisionAsk?: (icon, tone, sheetTitle) = ("questionmark.bubble.fill", .accent, "Decision for Home")
        case let .taskResult(_, _, _, _, _, durationMs, _)?:
            duration = durationMs
            (icon, tone, sheetTitle) = ("arrow.down.message.fill", .worker, "Task result")
        case .taskSilent?: (icon, tone, sheetTitle) = ("hourglass", .warning, "Task quiet")
        case .childResult?: (icon, tone, sheetTitle) = ("arrow.down.message.fill", .subagent, "Child task result")
        case .message?: (icon, tone, sheetTitle) = ("bubble.left.and.text.bubble.right.fill", .worker, "Message")
        case .steer?: (icon, tone, sheetTitle) = ("arrow.triangle.turn.up.right.circle.fill", .accent, "Steering")
        case .brief?: (icon, tone, sheetTitle) = ("doc.text.fill", .accent, "Task brief")
        case .settings?: (icon, tone, sheetTitle) = ("slider.horizontal.3", .information, "Settings changed")
        case .pendingResults?: (icon, tone, sheetTitle) = ("tray.full", .neutral, "Pending results")
        case let .tronUpdated(_, _, rolledBack, _, _)?:
            (icon, tone, sheetTitle) = ("arrow.triangle.2.circlepath", rolledBack ? .error : .success, rolledBack ? "Update rolled back" : "Tron updated")
        case .device?: (icon, tone, sheetTitle) = ("iphone", .information, "iPhone event")
        case .automation?: (icon, tone, sheetTitle) = ("clock.arrow.circlepath", .automation, "Automation")
        case .waitReleased?: (icon, tone, sheetTitle) = ("play.circle.fill", .worker, "Wait released")
        case .modelsExhausted?: (icon, tone, sheetTitle) = ("exclamationmark.triangle.fill", .error, "Models unavailable")
        case nil: (icon, tone, sheetTitle) = ("arrow.down.message.fill", InboundProducerPresentationPolicy.tone(for: item.semantic?.origin.kind), "Message")
        }
        durationMilliseconds = duration
    }
}

struct InboundProducerMessageView: View {
    let item: TranscriptItem
    @State private var showingDetails = false

    private var homeWake: (symbol: String, meaning: String)? {
        guard item.kind == .customMessage, let semantic = item.semantic,
              semantic.invocationId != nil, semantic.operationId != nil,
              let lifecycle = semantic.lifecycle else { return nil }
        switch lifecycle {
        case .completed: return ("checkmark.circle.fill", "Home finished processing")
        case .interrupted: return ("stop.circle.fill", "Home was interrupted")
        case .failed: return ("exclamationmark.triangle.fill", "Home processing failed")
        case .outcomeUnknown: return ("questionmark.circle", "Home outcome unknown")
        default: return ("hourglass", "Home background activity")
        }
    }

    private var presentation: InboundEventPresentation { InboundEventPresentation(item: item) }

    var body: some View {
        Button { showingDetails = true } label: {
            if case .pendingResults? = presentation.event { footnote } else { pill }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(presentation.title)
        .accessibilityValue(homeWake?.meaning ?? "")
        .accessibilityHint("Shows the message")
        .accessibilityIdentifier("inbound-event-\(item.id)")
        .tronManagedSheet(isPresented: $showingDetails, identity: "chat.inbound-context.\(item.id)") {
            InboundEventSheet(item: item)
        }
    }

    private var footnote: some View {
        Label(presentation.title, systemImage: presentation.icon)
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .medium))
            .foregroundStyle(Color.tronPrimary).labelStyle(.tronAccentIcon)
            .padding(.horizontal, TronSpacing.sm)
    }

    private var pill: some View {
        let tone = presentation.tone
        let duration = presentation.durationMilliseconds.map {
            Text(ToolTiming.format(milliseconds: $0)).foregroundStyle(tone.secondaryColor)
        }
        return ChatCompactPillSurface(tone: tone, material: .glass, interactive: true) {
            if let wake = homeWake {
                HStack(spacing: TronSpacing.sm) {
                    Image(systemName: wake.symbol)
                        .foregroundStyle(Color.tronAccentText)
                        .accessibilityHidden(true)
                    let status = Text(wake.meaning).bold().foregroundStyle(Color.tronAccentText)
                    let separator = Text(" · ").foregroundStyle(Color.tronTextMuted)
                    let summary = Text(presentation.title).foregroundStyle(tone.primaryColor)
                    Text("\(status)\(separator)\(summary)")
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .medium))
            } else {
                ChatCompactPillLabel(icon: presentation.icon, title: presentation.title, tone: tone,
                                     iconSize: ChatCompactPillLayoutPolicy.toolIconSize) {
                    duration?.font(TronTypography.code(size: TronTypography.sizeCaption, weight: .semibold))
                }
                .environment(\.tronTitleWidthCap, presentation.capsTitle ? .workerTaskTitle : nil)
            }
        }
    }
}
