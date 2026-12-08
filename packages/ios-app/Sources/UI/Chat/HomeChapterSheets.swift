import SwiftUI
import TronMobileCore

extension HomeChapterPresentation {
    static func accent(_ state: HomeChapterSummaryState) -> Color {
        switch state {
        case .active: .tronEmerald
        case .sealed: .tronSlate
        case .reserved, .materializing: .tronAmber
        }
    }

    static func rowContent(_ chapter: HomeChapterSummary, accent: Color) -> TronListRowContent {
        let contents = chapter.contents
        let tags = [contents.map { "\($0.userMessages.formatted()) \($0.userMessages == 1 ? "message" : "messages")" },
                    contents.map { "\($0.tasksDelegated.formatted()) \($0.tasksDelegated == 1 ? "task" : "tasks")" }]
            .compactMap { $0 }.map { TronListTag(text: $0) }
        return TronListRowContent(
            title: "Chapter \(chapter.ordinal)",
            status: TronListStatus(text: stateLabel(chapter.state), tone: accent, live: chapter.state == .active),
            tags: tags, timestamp: shortRange(chapter))
    }

    static func shortRange(_ chapter: HomeChapterSummary) -> String? {
        guard let start = GatewayTimestamp.parse(chapter.createdAt) else { return nil }
        let style = Date.FormatStyle().month(.abbreviated).day()
        guard let sealed = chapter.sealedAt.flatMap(GatewayTimestamp.parse) else { return "\(start.formatted(style)) – now" }
        return HomeSheetTime.range(chapter.createdAt, chapter.sealedAt) ?? sealed.formatted(style)
    }
}
