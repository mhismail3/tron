import SwiftUI
import TronMobileCore

extension HomeSheet {
    func markdownText(_ text: String) -> some View {
        TronMarkdownView(text: text, streaming: false)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
    }
}

enum HomeSheetTime {
    static func relative(_ timestamp: String?, now: Date = .now) -> String? {
        guard let timestamp, let date = GatewayTimestamp.parse(timestamp) else { return nil }
        return RelativeDateTimeFormatter().localizedString(for: date, relativeTo: now)
    }

    static func absolute(_ timestamp: String, now: Date = .now) -> String {
        guard let date = GatewayTimestamp.parse(timestamp) else { return timestamp }
        let when = date.formatted(date: .abbreviated, time: .shortened)
        return "\(when) · \(RelativeDateTimeFormatter().localizedString(for: date, relativeTo: now))"
    }

    static func range(_ first: String?, _ last: String?) -> String? {
        let dates = [first, last].compactMap { $0.flatMap(GatewayTimestamp.parse) }
        guard let start = dates.first else { return nil }
        let style = Date.FormatStyle().month(.abbreviated).day()
        let end = dates.last ?? start
        return Calendar.current.isDate(start, inSameDayAs: end)
            ? start.formatted(style) : "\(start.formatted(style)) – \(end.formatted(style))"
    }
}
