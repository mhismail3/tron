import SwiftUI
import TronMobileCore

struct AutomationSummaryPresentation {
    let name: String
    let actionKind: AutomationActionKind?
    let activation: AutomationActivation
    let currentState: AutomationRunState?
    let cadence: String
    let lastRunAt: String?
    let updatedAt: String
    let server: String
    let failureCount: Int
    let blockedReason: String?

    var needsAttention: Bool {
        activation == .blocked || currentState == .outcomeUnknown || failureCount > 0
    }

    var status: String {
        if activation == .blocked { return activation.label }
        if let currentState, currentState == .outcomeUnknown || currentState.isInFlight { return currentState.label }
        return activation.label
    }

    @MainActor var statusColor: Color {
        needsAttention ? .tronError : AutomationStatusPresentation.color(activation, run: currentState)
    }

    var accessibilityLabel: String {
        let state = currentState.map { "\(activation.label) · \($0.label)" } ?? activation.label
        var text = "\(name), \(actionKind?.label ?? "Action"), \(state), \(cadence), Server, \(server), Last run, \(lastRunAt.map { AutomationDateFormatting.date($0) } ?? "No runs yet"), Updated, \(AutomationDateFormatting.date(updatedAt))"
        if failureCount > 0 { text += ", \(failureCount) consecutive failures" }
        if let blockedReason { text += ", \(blockedReason)" }
        return text
    }

    @MainActor func listContent(now: Date) -> TronListRowContent {
        TronListRowContent(
            title: name,
            status: TronListStatus(text: status, tone: statusColor, live: currentState?.isInFlight == true),
            subtext: cadence,
            tags: [TronListTag(text: server)],
            timestamp: TronListTime.short(iso: lastRunAt, now: now) ?? "No runs yet"
        )
    }
}

extension AutomationSummaryPresentation {
    init(summary: GatewayAutomationSummary, server: String) {
        self.init(
            name: summary.name, actionKind: summary.typedActionKind,
            activation: summary.activation, currentState: summary.currentRun?.state,
            cadence: summary.trigger.summary,
            lastRunAt: summary.currentRun?.startedAt ?? summary.lastRun?.startedAt
                ?? summary.lastRun?.terminalAt ?? summary.lastRun?.scheduledFor,
            updatedAt: summary.updatedAt, server: server,
            failureCount: summary.consecutiveFailureCount, blockedReason: summary.blockedReason
        )
    }

    init(record: GatewayAutomationRecord, server: String) {
        self.init(
            name: record.name, actionKind: record.action.typedKind,
            activation: record.activation, currentState: record.currentRun?.state,
            cadence: record.trigger.summary,
            lastRunAt: record.currentRun?.startedAt ?? record.lastRun?.startedAt
                ?? record.lastRun?.terminalAt ?? record.lastRun?.scheduledFor,
            updatedAt: record.updatedAt, server: server,
            failureCount: record.consecutiveFailureCount, blockedReason: record.blockedReason
        )
    }
}

extension AutomationRunState {
    var isInFlight: Bool { [.queued, .waiting, .admitting, .running, .cancelling].contains(self) }
}

struct AutomationInventoryRow: Identifiable, Equatable {
    let selection: AutomationSummarySelection
    let content: TronListRowContent
    let accessibilityLabel: String
    var id: String { selection.id }
}

enum AutomationInventory {
    static func lifecycleRank(_ activation: AutomationActivation) -> Int {
        switch activation {
        case .enabled, .blocked: 0
        case .paused: 1
        case .draft: 2
        case .completed, .expired: 3
        }
    }

    static func precedes(_ left: GatewayAutomationSummary, _ right: GatewayAutomationSummary) -> Bool {
        func key(_ summary: GatewayAutomationSummary) -> (Int, Int, Int, String, String, String) {
            (lifecycleRank(summary.activation), summary.isAttentionRequired ? 0 : 1,
             summary.currentRun?.state == .running ? 0 : 1, summary.nextOccurrenceAt ?? "9999",
             summary.name, summary.id)
        }
        return key(left) < key(right)
    }

    @MainActor static func rows(
        buckets: [AutomationProfileCatalog],
        eligibleProfileIDs: Set<String>,
        profileID: String?,
        filter: AutomationInventoryFilter,
        action: AutomationActionKind?,
        now: Date = .now
    ) -> [AutomationInventoryRow] {
        buckets.filter { eligibleProfileIDs.contains($0.id) && (profileID == nil || profileID == $0.id) }
            .flatMap { bucket in
                bucket.summaries
                    .filter { filter.matches($0) && (action == nil || $0.typedActionKind == action) }
                    .map { (bucket.profile, $0) }
            }
            .sorted { precedes($0.1, $1.1) }
            .map { profile, summary in
                let presentation = AutomationSummaryPresentation(summary: summary, server: profile.label)
                return AutomationInventoryRow(
                    selection: AutomationSummarySelection(profileID: profile.id, summary: summary),
                    content: presentation.listContent(now: now),
                    accessibilityLabel: presentation.accessibilityLabel
                )
            }
    }
}

struct AutomationHeaderCard: View {
    let title: String
    let status: String
    let statusColor: Color
    let detail: String?
    var note: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(title)
                    .font(SessionSummaryTypography.headline)
                    .foregroundStyle(Color.tronPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                TronStatusPill(text: status, accent: statusColor)
            }
            if let detail {
                Text(detail)
                    .font(SessionSummaryTypography.detail)
                    .foregroundStyle(Color.tronPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let note {
                Text(note)
                    .font(SessionSummaryTypography.detail)
                    .foregroundStyle(Color.tronError)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface()
        .accessibilityElement(children: .contain)
    }
}

struct AutomationFact: Identifiable {
    let title: String
    let value: String
    var isIdentifier = false
    var isBlock = false
    var id: String { title }
}

struct AutomationFactSection: Identifiable {
    let title: String
    let facts: [AutomationFact]
    var id: String { title }
}

struct AutomationFactsGroup<Footer: View>: View {
    let section: AutomationFactSection
    @ViewBuilder var footer: () -> Footer

    init(_ section: AutomationFactSection, @ViewBuilder footer: @escaping () -> Footer) {
        self.section = section
        self.footer = footer
    }

    var body: some View {
        TronSettingsGroup(section.title) {
            VStack(spacing: 0) {
                ForEach(Array(section.facts.enumerated()), id: \.element.id) { index, fact in
                    if index > 0 { TronSettingsDivider(leadingPadding: TronListMetrics.horizontalPadding) }
                    if fact.isBlock { block(fact) } else { row(fact) }
                }
                footer()
            }
        }
    }

    private func block(_ fact: AutomationFact) -> some View {
        Text(fact.value)
            .font(TronTypography.body)
            .foregroundStyle(Color.tronPrimary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, TronListMetrics.horizontalPadding)
            .padding(.vertical, TronSpacing.xl)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityLabel("\(fact.title), \(fact.value)")
    }

    private func row(_ fact: AutomationFact) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: TronSpacing.md) {
            Text(fact.title)
                .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .medium))
                .foregroundStyle(Color.tronPrimary)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: TronSpacing.md)
            Text(fact.value)
                .font(fact.isIdentifier ? TronTypography.secondaryCodeDescription : TronTypography.settingsRowSubtext)
                .foregroundStyle(Color.tronPrimary)
                .lineLimit(1)
                .tronIdentifierTruncation(fact.isIdentifier)
                .textSelection(.enabled)
        }
        .padding(.horizontal, TronListMetrics.horizontalPadding)
        .padding(.vertical, TronSpacing.xl)
        .frame(maxWidth: .infinity, minHeight: TronSettingsLayoutPolicy.rowMinimumHeight, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

extension AutomationFactsGroup where Footer == EmptyView {
    init(_ section: AutomationFactSection) { self.init(section) { EmptyView() } }
}

struct AutomationActionRow: View {
    let icon: String
    let title: String
    var subtitle: String?
    var destructive = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            TronSettingsRow(icon: icon, title: title, subtitle: subtitle,
                            accent: destructive ? .tronError : .tronAccent,
                            titleColor: destructive ? .tronError : .tronPrimary,
                            subtitleColor: destructive ? .tronError : .tronPrimary)
                .tronSettingsVisualTheme(accent: destructive ? .tronError : .tronAccent)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }
}

extension AutomationFactSection {
    static func detail(record: GatewayAutomationRecord, server: String, targetLabel: String) -> [Self] {
        var schedule = [AutomationFact(title: "Repeats", value: record.trigger.summary)]
        if let next = record.nextOccurrenceAt {
            schedule.append(AutomationFact(title: "Next run", value: AutomationDateFormatting.date(next)))
        }
        if let run = record.currentRun {
            schedule.append(AutomationFact(title: "Current run", value: AutomationDateFormatting.date(run.scheduledFor)))
        }
        let lastRun = record.currentRun?.startedAt ?? record.lastRun?.startedAt ?? record.lastRun?.terminalAt ?? record.lastRun?.scheduledFor
        schedule.append(AutomationFact(title: "Last run", value: lastRun.map { AutomationDateFormatting.date($0) } ?? "No runs yet"))
        schedule.append(AutomationFact(title: "Timezone", value: record.trigger.timezone ?? TimeZone.current.identifier))
        if let expiresAt = record.provenance.expiresAt {
            schedule.append(AutomationFact(title: "Expires", value: AutomationDateFormatting.date(expiresAt)))
        }

        let kind = record.action.typedKind ?? .sessionPrompt
        let content = kind == .notification ? "Message" : "Prompt"
        var action = [AutomationFact(title: content, value: record.action.content.isEmpty ? "No action content returned." : record.action.content,
                                     isBlock: true)]
        if let invocation = record.action.resourceInvocation {
            action.append(AutomationFact(title: invocation.source == .prompt ? "Prompt template" : invocation.source.rawValue.capitalized,
                                         value: invocation.name))
        }

        let delivery = [
            AutomationFact(title: "Destination", value: targetLabel),
            AutomationFact(title: "Gateway", value: server),
            AutomationFact(title: "After downtime",
                           value: record.misfirePolicy == "latest" ? "Run latest missed occurrence" : "Skip missed occurrences"),
            AutomationFact(title: "While running",
                           value: record.overlapPolicy == "queueLatest" ? "Queue latest occurrence" : "Skip overlapping occurrences"),
            AutomationFact(title: "Deadline", value: "\(record.executionDeadlineSeconds / 60) minutes"),
        ]
        return [Self(title: content, facts: action), Self(title: "Schedule", facts: schedule), Self(title: "Delivery", facts: delivery)]
    }

    static func technical(record: GatewayAutomationRecord) -> [TronTechnicalMetadataItem] {
        let creator = switch record.provenance.kind {
        case "mobile": "iPhone"
        case "local": "Mac"
        case "assistant": "Tron assistant"
        case "home": "Tron Home"
        default: record.provenance.kind
        }
        var items = [
            TronTechnicalMetadataItem(title: "Automation ID", value: record.id, icon: "number", isIdentifier: true),
            TronTechnicalMetadataItem(title: "Revision", value: "\(record.revision)", icon: "number"),
            TronTechnicalMetadataItem(title: "Created", value: AutomationDateFormatting.date(record.createdAt), icon: "calendar"),
            TronTechnicalMetadataItem(title: "Updated", value: AutomationDateFormatting.date(record.updatedAt), icon: "pencil"),
            TronTechnicalMetadataItem(title: "Created by", value: creator, icon: "person"),
        ]
        switch record.target {
        case let .workspace(cwd, _): items.append(TronTechnicalMetadataItem(title: "Workspace", value: cwd, icon: "folder"))
        case let .existingSession(sessionID): items.append(TronTechnicalMetadataItem(title: "Session ID", value: sessionID, icon: "bubble.left.and.bubble.right", isIdentifier: true))
        case .home: break
        }
        return items
    }
}
