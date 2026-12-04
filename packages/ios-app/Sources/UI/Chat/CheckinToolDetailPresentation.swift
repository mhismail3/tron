import Foundation
import TronMobileCore

extension HomeToolDetailPresentation {
    static func checkin(_ call: Call) -> HomeToolDetailPresentation? {
        let receipt = call.details?["checkin"]?.objectValue
        guard receipt != nil || call.running || call.error else { return nil }
        let fields = receipt ?? call.arguments
        func text(_ key: String) -> String? {
            fields[key]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        }
        let summary = text("summary") ?? text("message") ?? text("step") ?? "Check-in"
        var sections: [Section] = []
        if let failure = call.failure { sections.append(failure) }
        var attentionRows: [Row] = []
        if let blocker = text("blocker") {
            attentionRows.append(Row(icon: "exclamationmark.circle", title: "Blocker", value: blocker))
        }
        if !attentionRows.isEmpty { sections.append(.rows(title: "Attention", detail: nil, rows: attentionRows)) }
        var progress: [Row] = []
        if let step = text("step"), step != summary {
            progress.append(Row(icon: "flag", title: "Step", value: step))
        }
        for (key, title, icon) in [("done", "Done", "checkmark.circle"), ("next", "Next", "arrow.right"),
                                   ("progress", "Progress", "chart.bar"), ("milestone", "Milestone", "flag")] {
            if let value = text(key) { progress.append(Row(icon: icon, title: title, value: value)) }
        }
        if !progress.isEmpty { sections.append(.rows(title: "Progress", detail: nil, rows: progress)) }
        var details: [Row] = []
        if let at = text("at") {
            let timestamp = GatewayTimestamp.parse(at)?.formatted(date: .abbreviated, time: .standard) ?? at
            details.append(Row(icon: "clock", title: "Timestamp", value: timestamp))
        }
        if let refs = fields["refs"]?.objectValue {
            for (key, title, icon) in [("branch", "Branch", "arrow.triangle.branch"), ("commit", "Commit", "point.topleft.down.to.point.bottomright.curvepath"), ("issue", "Issue", "number")] {
                if let value = refs[key]?.stringValue, !value.isEmpty {
                    details.append(Row(icon: icon, title: title, value: value))
                }
            }
        }
        if !details.isEmpty { sections.append(.rows(title: "Details", detail: nil, rows: details)) }
        let header: Header
        if call.running {
            header = runningHeader(icon: "text.bubble", title: summary, subtitle: nil)
        } else {
            header = Header(icon: "text.bubble", title: summary, subtitle: nil,
                            pill: call.error ? "Failed" : "Saved",
                            tone: call.error ? .failure : .neutral)
        }
        return Self(header: header, sections: sections)
    }
}
