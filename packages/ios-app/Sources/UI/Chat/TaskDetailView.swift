import SwiftUI
import TronMobileCore

struct TaskDetailView: View {
    let task: TaskStatusResult
    let status: TronListStatus
    let accent: Color
    let open: (HomeTextReading) -> Void
    var viewCheckins: (() -> Void)?

    var body: some View {
        let title = HomeTaskPresentation.title(title: task.title, briefText: task.intent.text, project: task.project)
        TronSettingsSections(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 9) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(title)
                        .font(SessionSummaryTypography.headline)
                        .foregroundStyle(Color.tronPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    TronStatusPill(text: status.text, accent: status.tone)
                }
                Text([task.project.isEmpty ? nil : task.project, dateLine(created: task.createdAt, updated: task.updatedAt)].compactMap { $0 }.joined(separator: " · "))
                    .font(SessionSummaryTypography.detail)
                    .foregroundStyle(Color.tronTextMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronGlassSurface()
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("home-task-header")
            briefCard(task.intent.text)
            if let terminal = task.terminalEvidence.value {
                TronSettingsGroup("Result") {
                    TronSettingsRow(icon: Self.taskIcon(task.lifecycle, outcome: terminal.outcome),
                                    title: terminal.outcome == .needsInput ? "Stopped" : terminal.outcome.rawValue.capitalized, subtitle: terminal.reason,
                                    subtitleLineLimit: nil, accent: accent)
                        .tronListMarkers("home-task-result")
                }
            }
            workerCard(task)
        }
    }

    private func briefCard(_ text: String) -> some View {
        let preview = ToolTextHeadPreview.make(text)
        return TronSettingsGroup("Brief") {
            VStack(alignment: .leading, spacing: 0) {
                TronMarkdownView(text: preview.isTruncated ? preview.text : text, streaming: false)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("home-task-brief")
                if preview.isTruncated {
                    TronSettingsDivider(accent: accent)
                    Button { open(HomeTextReading(id: "brief", title: "Brief", text: text)) } label: {
                        TronSettingsRow(icon: "text.alignleft", title: "View All", accent: accent)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("home-task-brief-view-all")
                }
            }
        }
    }

    @ViewBuilder private func workerCard(_ task: TaskStatusResult) -> some View {
        let runs = task.subagentRuns.total > 0 ? task.subagentRuns : nil
        TronSettingsGroup("Worker") {
                VStack(spacing: 0) {
                    let rows = workerRows(task)
                    if let checkin = task.checkins.last {
                        HomeTaskCheckinView(checkin: checkin, identifier: "home-task-checkin",
                            context: checkin.operationId == task.operationId.value
                                ? "Current operation · \(HomeTaskPresentation.stateLabel(lifecycle: task.lifecycle, outcome: task.terminalEvidence.value?.outcome))"
                                : "Earlier operation", heading: "Latest check-in")
                        if viewCheckins != nil || !rows.isEmpty { TronSettingsDivider(accent: accent) }
                    }
                    if let viewCheckins {
                        Button(action: viewCheckins) {
                            TronSettingsRow(icon: "clock.arrow.circlepath", title: "View all check-ins",
                                            subtitle: "Every operation and resume", accent: accent)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("home-task-view-checkins")
                        .tronListMarkers("home-task-view-checkins")
                        if !rows.isEmpty { TronSettingsDivider(accent: accent) }
                    }
                    ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                        if index > 0 { TronSettingsDivider(accent: accent) }
                        TronSettingsRow(icon: row.icon, title: row.title, subtitle: row.value,
                                        subtitleLineLimit: nil, accent: accent)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier(row.id)
                            .tronListMarkers(row.id)
                    }
                    if let runs {
                        TronSettingsDivider(accent: accent)
                        ForEach(Array(runs.runs.enumerated()), id: \.element.id) { index, run in
                            if index > 0 { TronSettingsDivider(accent: accent) }
                            TronSettingsRow(icon: "person.crop.circle.badge.clock", title: run.agent,
                                            subtitle: HomeSheetTime.relative(run.lastActivityAt.value ?? run.startedAt),
                                            subtitleLineLimit: nil, accent: accent) {
                                TronStatusPill(text: run.state.rawValue.capitalized, accent: accent)
                            }
                            .tronListMarkers("home-task-run-\(run.id)")
                        }
                        if runs.total > runs.runs.count {
                            TronSettingsDivider(accent: accent)
                            TronSettingsRow(icon: "ellipsis", title: "\(runs.total - runs.runs.count) more live runs", accent: accent)
                        }
                    }
                }
            }
    }

    private func workerRows(_ task: TaskStatusResult) -> [(icon: String, title: String, value: String, id: String)] {
        var rows: [(icon: String, title: String, value: String, id: String)] = []
        if let model = task.workerModel.value { rows.append(("cpu", "Model", model.displayName, "home-task-model")) }
        rows.append(("person.2", "Subagents", Self.subagentLine(task.subagents), "home-task-subagents"))
        if let spend = task.spend.value {
            rows.append(("gauge.with.dots.needle.33percent", "Tokens",
                         HomeTaskPresentation.spendText(spend),
                         "home-task-spend"))
        }
        return rows
    }

    static func subagentLine(_ subagents: HomeTaskSubagents) -> String {
        let started = "\(subagents.started.formatted()) started"
        guard let stopped = subagents.stoppedAtEnd.value else { return started }
        return "\(started) · \(stopped.formatted()) stopped at end"
    }

    static func taskIcon(_ lifecycle: HomeTaskLifecycle, outcome: HomeTaskOutcome?) -> String {
        switch lifecycle {
        case .pending: "clock"
        case .active: "bolt.fill"
        case .terminal: outcome == .final ? "checkmark.circle" : outcome == .interrupted || outcome == .needsInput ? "stop.circle" : "exclamationmark.circle"
        }
    }

    static func taskAccent(_ lifecycle: HomeTaskLifecycle, outcome: HomeTaskOutcome?) -> Color {
        switch lifecycle {
        case .pending: .tronSlate
        case .active: .tronEmerald
        case .terminal: outcome == .final ? .tronSuccess : outcome == .interrupted || outcome == .needsInput ? .tronSlate : .tronAmber
        }
    }

    private func dateLine(created: Int, updated: Int) -> String {
        "Created \(HomeSheetTime.relative(milliseconds: created)) · updated \(HomeSheetTime.relative(milliseconds: updated))"
    }
}

extension HomeSheetTime {
    static func relative(milliseconds: Int, now: Date = .now) -> String {
        RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: Double(milliseconds) / 1000), relativeTo: now)
    }
}
