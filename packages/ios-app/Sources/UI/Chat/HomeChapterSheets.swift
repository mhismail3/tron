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

    static func shortRange(_ chapter: HomeChapterSummary) -> String? {
        guard let start = GatewayTimestamp.parse(chapter.createdAt) else { return nil }
        let style = Date.FormatStyle().month(.abbreviated).day()
        guard let sealed = chapter.sealedAt.flatMap(GatewayTimestamp.parse) else { return "\(start.formatted(style)) – now" }
        return HomeSheetTime.range(chapter.createdAt, chapter.sealedAt) ?? sealed.formatted(style)
    }

    static func rowContent(_ chapter: HomeChapterSummary, opening: String?) -> TronListRowContent {
        TronListRowContent(title: "Chapter \(chapter.ordinal)",
                           status: TronListStatus(text: stateLabel(chapter.state), tone: accent(chapter.state)),
                           subtext: opening,
                           tags: chapter.contents.map { [
                               TronListTag(text: "\($0.userMessages.formatted()) \($0.userMessages == 1 ? "message" : "messages")"),
                               TronListTag(text: "\($0.tasksDelegated.formatted()) \($0.tasksDelegated == 1 ? "task" : "tasks")"),
                           ] } ?? [],
                           timestamp: shortRange(chapter))
    }
}
