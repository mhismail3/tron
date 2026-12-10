import SwiftUI
import TronMobileCore

enum InboundProducerPresentationPolicy {
    static func title(for origin: ChatOrigin?) -> String {
        if let title = origin?.title, !title.isEmpty { return title }
        switch origin?.kind {
        case .user: return "User"
        case .subagent: return "Subagent"
        case .process: return "Process"
        case .extension: return "Extension"
        case .gateway: return "Tron"
        case .assistant: return "Assistant"
        case .unknown, nil: return "Unknown source"
        }
    }

    static func compactTitle(for origin: ChatOrigin?) -> String {
        guard let origin, origin.kind != .unknown else {
            return ChatSemanticPillRole.context.label
        }
        return "\(title(for: origin)) · \(ChatSemanticPillRole.context.label)"
    }

    static func tone(for origin: ChatOriginKind?) -> ChatNotificationTone {
        switch origin {
        case .subagent: return .subagent
        case .process: return .information
        case .user: return .accent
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
            HStack(spacing: 5) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: 12, weight: .bold))
                    .accessibilityHidden(true)
                Text(AutomationPromptPresentationPolicy.originTitle.uppercased())
                    .font(TronTypography.code(size: TronTypography.sizeCaption, weight: .bold))
            }
            .foregroundStyle(Color.tronPrimary)

            CanonicalResourceChips(owner: item.id, resources: (item.semantic?.resourceInvocations ?? []).map(ComposerResourceInvocation.init))
            if let promptText {
                PromptTextPreview(text: promptText, tone: .user)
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
    let event: InboundEvent?
    let title: String
    let detail: String?
    let icon: String
    let tone: ChatNotificationTone
    let sheetTitle: String
    let durationMilliseconds: Int?

    var capsTitle: Bool {
        switch event {
        case .taskResult?, .taskSilent?: true
        default: false
        }
    }

    static func event(_ item: TranscriptItem) -> InboundEvent? {
        guard let inbound = item.details.map(JSONValue.init)?.objectValue?["inbound"] else { return nil }
        return try? inbound.decodeWire(InboundEvent.decode)
    }

    static func isGatewayPrompt(_ item: TranscriptItem) -> Bool {
        item.kind == .message && item.role == .user && item.semantic?.origin.kind == .gateway && item.semantic?.origin.confidence == .boundary
    }

    static func body(_ text: String) -> String {
        guard text.hasPrefix("[from: "), let newline = text.firstIndex(of: "\n"),
              text[..<newline].hasSuffix("]") else { return text }
        return String(text[text.index(after: newline)...])
    }

    static func revision(_ sha: String) -> String { String(sha.prefix(10)) }

    static func outcome(_ outcome: HomeTaskOutcome, reported: Bool) -> String {
        guard reported else { return "No report" }
        return switch outcome {
        case .final: "Final report"
        case .needsInput: "Needs input"
        case .progress: "Progress"
        case .limited: "Limited"
        case .interrupted: "Interrupted"
        case .unknown: "Reported"
        }
    }

    static func notice(_ notice: InboundSubagentNotice) -> String {
        switch notice {
        case .result: "Result"
        case .waitFired: "Wait fired"
        case .childUpdate: "Child update"
        case .progress: "Progress"
        case .needsAttention: "Needs attention"
        case .stillWorking: "Still working"
        case .steering: "Steering"
        case .watchdog: "Watchdog"
        case .other: "Update"
        }
    }

    init(item: TranscriptItem) {
        let event = Self.event(item)
        self.event = event
        var duration: Int?
        switch event {
        case let .decisionAnswered(_, title, _, _, choice, _, _)?:
            (self.title, detail, icon, tone, sheetTitle) = ("Decision · \(title)", choice?.label ?? "Answered", "checkmark.seal.fill", .accent, "Decision answered")
        case let .decisionExpired(_, title, _)?:
            (self.title, detail, icon, tone, sheetTitle) = ("Decision · \(title)", "Expired", "clock.badge.xmark", .neutral, "Decision expired")
        case let .decisionAsk(_, title, _, _, _, _)?:
            (self.title, detail, icon, tone, sheetTitle) = ("Decision for Home · \(title)", "Asked", "questionmark.bubble.fill", .accent, "Decision for Home")
        case let .taskResult(_, title, outcome, reported, _, durationMs, _, _)?:
            duration = durationMs
            (self.title, detail, icon, tone, sheetTitle) = ("\(ChatSemanticPillRole.worker.label) · \(title)", Self.outcome(outcome, reported: reported),
                                                            "arrow.down.message.fill", .worker, "Worker result")
        case let .taskSilent(_, title, _, _)?:
            (self.title, detail, icon, tone, sheetTitle) = ("\(ChatSemanticPillRole.worker.label) · \(title)", "Silent", "hourglass", .warning, "Worker silent")
        case let .pendingResults(count)?:
            (self.title, detail, icon, tone, sheetTitle) = ("\(count) more task \(count == 1 ? "result" : "results") pending", nil, "tray.full", .neutral, "Pending results")
        case let .tronUpdated(from, to, rolledBack, _, _)?:
            (self.title, detail, icon, tone, sheetTitle) = (rolledBack ? "Tron update rolled back" : "Tron updated",
                                                            "\(Self.revision(from)) → \(Self.revision(to))", "arrow.triangle.2.circlepath",
                                                            rolledBack ? .error : .success, rolledBack ? "Update rolled back" : "Tron updated")
        case let .device(name, _)?:
            (self.title, detail, icon, tone, sheetTitle) = ("iPhone · \(name)", "Event", "iphone", .information, "iPhone event")
        case let .automation(_, name)?:
            (self.title, detail, icon, tone, sheetTitle) = ("\(ChatSemanticPillRole.automation.label) · \(name)", "Message", "clock.arrow.circlepath",
                                                            .automation, "Automation message")
        case let .subagent(notice, _, agent)?:
            (self.title, detail, icon, tone, sheetTitle) = (agent.map { "Subagent · \($0)" } ?? "Subagent", Self.notice(notice), "person.2.fill", .subagent, "Subagent update")
        case .waitReleased?:
            (self.title, detail, icon, tone, sheetTitle) = ("Wait released", "Resumed", "play.circle.fill", .worker, "Wait released")
        case let .modelsExhausted(role, _)?:
            (self.title, detail, icon, tone, sheetTitle) = ("Models unavailable", ComposerResourceNameFormatter.friendly(role), "exclamationmark.triangle.fill",
                                                            .error, "Models unavailable")
        case nil:
            (self.title, detail, icon, tone, sheetTitle) = (InboundProducerPresentationPolicy.compactTitle(for: item.semantic?.origin), nil,
                                                            "arrow.down.message.fill", InboundProducerPresentationPolicy.tone(for: item.semantic?.origin.kind),
                                                            "Context details")
        }
        durationMilliseconds = duration
    }
}

struct InboundProducerMessageView: View {
    let item: TranscriptItem
    @State private var showingDetails = false

    private var presentation: InboundEventPresentation { InboundEventPresentation(item: item) }

    var body: some View {
        Button { showingDetails = true } label: {
            if case .pendingResults? = presentation.event { footnote } else { pill }
        }
        .buttonStyle(.plain)
        .accessibilityLabel([presentation.title, presentation.detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Shows the event and its raw text")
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
        return ChatCompactPillSurface(tone: tone, material: .glass, interactive: true, cornerRadiusOverride: ChatToolChipShapePolicy.cornerRadius) {
            ChatCompactPillLabel(icon: presentation.icon, title: presentation.title, detail: presentation.detail, tone: tone,
                                 iconSize: ChatCompactPillLayoutPolicy.toolIconSize, titleWeight: .bold) {
                if let duration = presentation.durationMilliseconds {
                    Text(ToolTiming.format(milliseconds: duration))
                        .font(TronTypography.code(size: TronTypography.sizeCaption, weight: .semibold))
                        .foregroundStyle(tone.secondaryColor)
                }
            }
            .environment(\.tronTitleWidthCap, presentation.capsTitle ? .workerTaskTitle : nil)
        }
    }
}
