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
}
