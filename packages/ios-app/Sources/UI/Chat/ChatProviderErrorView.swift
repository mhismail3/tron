import SwiftUI
import TronMobileCore

extension ChatProviderErrorRun {
    func view(providers: [String: ProviderSummary]) -> ToolView {
        var body: [ToolViewBlock] = []
        if occurrences.count > 1 {
            body.append(.list(title: "Breakdown", items: breakdown.map {
                ToolViewListItem(title: $0.first.title, detail: ["×\($0.count)", $0.first.modelLabel(providers: providers)].compactMap { $0 }.joined(separator: " · "))
            }))
        }
        for (index, occurrence) in occurrences.reversed().enumerated() {
            let heading = occurrences.count == 1 ? "Details" : "Occurrence \(occurrences.count - index) · \(occurrence.timeLabel)"
            var rows = [ToolViewRow(label: "Model", value: occurrence.modelLabel(providers: providers) ?? "Unknown")]
            if let type = occurrence.info?.type { rows.append(ToolViewRow(label: "Type", value: type)) }
            rows.append(ToolViewRow(label: "Time", value: occurrence.timeLabel))
            if let status = occurrence.info?.httpStatus { rows.append(ToolViewRow(label: "HTTP status", value: "\(status)")) }
            body.append(.keyValue(title: heading, rows: rows))
            body.append(.code(title: "Message", text: occurrence.formatted))
        }
        let summary = occurrences.count == 1 ? occurrences[0].timeLabel
            : "\(occurrences.count) errors · \(breakdown.count) distinct · first \(occurrences[0].timeLabel) · last \(occurrences[occurrences.count - 1].timeLabel)"
        return ToolView(schema: .tronToolviewV1, source: .inferred, title: occurrences.count == 1 ? occurrences[0].title : nil, summary: summary, body: body)
    }

    @MainActor var technicalDetails: ToolTechnicalDetails {
        let metadata = occurrences.flatMap { occurrence in
            [TronTechnicalMetadataItem(title: "Entry", value: occurrence.semanticID, icon: "number", isIdentifier: true)]
                + (occurrence.info?.requestId.map { [TronTechnicalMetadataItem(title: "Request ID", value: $0, icon: "number", isIdentifier: true)] } ?? [])
        }
        return ToolTechnicalDetails(metadataTitle: "Errors", metadata: metadata,
                                    sections: occurrences.map { ToolTechnicalSection(title: "Raw · \($0.timeLabel)", text: $0.raw) },
                                    accent: ChatNotificationTone.error.surfaceColor)
    }
}
