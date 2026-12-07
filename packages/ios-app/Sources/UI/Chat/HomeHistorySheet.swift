import SwiftUI
import TronMobileCore

extension HomeSheet {
    func historySheet(_ history: HomeHistory, chapters list: HomeChapterList) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            TronSegmentedControl(options: HomeHistoryTab.allCases.map { ($0.rawValue, $0) }, selection: $historyTab, minimumHeight: 40)
                .containerValue(\.tronSettingsSection, false)
            switch historyTab {
            case .context: historyContext(history.window)
            case .chapters: chapters(list)
            case .search: historySearch(history.search)
            }
        }
    }

    private func historyContext(_ window: HomeHistoryWindow) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 8) {
                Text(HomeHistoryPresentation.tokens(window))
                    .font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary)
                if let budget = window.budget {
                    ProgressView(value: Double(min(window.tokens, budget)), total: Double(budget)).tint(accent)
                }
                Text(window.turns == 1 ? "1 turn, read word for word on every request" : "\(window.turns.formatted()) turns, read word for word on every request")
                    .font(TronTypography.settingsRowSubtext).foregroundStyle(Color.tronTextSecondary)
                if let oldest = window.items.first {
                    let speaker = HomeHistoryPresentation.speaker(oldest.speaker)
                    Text(["Oldest included turn", speaker, HomeSheetTime.absolute(oldest.at ?? "")].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(TronTypography.settingsRowSubtext).foregroundStyle(Color.tronTextSecondary)
                        .accessibilityLabel("Oldest included turn: \(speaker)")
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronGlassSurface(accent: accent, tintOpacity: 0.14)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("home-history-window")
            TronSettingsCaption("Oldest first. Earlier turns and tool output stay searchable; Home reads them back with history.")
                .containerValue(\.tronSettingsSection, false)
            if window.items.isEmpty {
                TronPlaceholderState(title: "Nothing in context yet", detail: "Turns appear after Home's first conversation.", icon: "text.bubble")
            } else {
                TronListGroup(window.items.enumerated().map { HomeHistoryTurnRow(index: $0, turn: $1) }, identifier: "home-history-turns") { row in
                    let speaker = HomeHistoryPresentation.speaker(row.turn.speaker)
                    TronListButton(TronListRowContent(title: speaker, subtext: HomeChapterPresentation.topicPreview(row.turn.text),
                                                      timestamp: HomeSheetTime.relative(row.turn.at)),
                                   identifier: "home-history-turn-\(row.index)") {
                        reading = HomeTextReading(id: row.turn.id, title: speaker, text: row.turn.text)
                    }
                }
            }
        }
    }

    private func historySearch(_ search: HomeHistorySearch) -> some View {
        let total = search.sources.reduce(0) { $0 + $1.messages }
        let sessions = search.sources.reduce(0) { $0 + $1.sessions }
        return VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 8) {
                Text("\(total.formatted()) searchable messages").font(TronTypography.headline).foregroundStyle(Color.tronTextPrimary)
                Text(["\(sessions.formatted()) sessions", HomeSheetTime.range(search.sources.compactMap(\.firstAt).min(), search.sources.compactMap(\.lastAt).max())]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(TronTypography.settingsRowSubtext).foregroundStyle(Color.tronTextSecondary)
                TronStatusPill(text: HomeHistoryPresentation.status(search.status), accent: search.status == .ready ? .tronEmerald : .tronAmber)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronGlassSurface(accent: accent, tintOpacity: 0.14)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("home-history-search")
            TronSettingsCaption("Home searches all of this with its history tool.").containerValue(\.tronSettingsSection, false)
            TronListGroup(search.sources, identifier: "home-history-sources") { source in
                let kind = HomeHistoryPresentation.kind(source.kind)
                TronListRow(TronListRowContent(leading: .icon(kind.icon, accent), title: kind.title,
                                               subtext: "\(source.messages.formatted()) messages · \(source.sessions.formatted()) sessions",
                                               timestamp: HomeSheetTime.range(source.firstAt, source.lastAt)))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("home-history-source-\(source.id)")
            }
        }
    }
}

struct HomeHistoryTurnRow: Identifiable {
    let index: Int
    let turn: HomeHistoryTurn
    var id: Int { index }
}
