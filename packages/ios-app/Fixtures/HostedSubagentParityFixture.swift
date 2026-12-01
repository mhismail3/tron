#if HOSTED_TEST
import Foundation
import TronMobileCore

enum HostedSubagentParityFixture {
    static func historyProcesses(sequence: Int, stage: Int,
                                 outcome: SessionProcessState = .completed,
                                 resumed: Bool = true) -> [SessionProcessActivity] {
        let now = Date.now
        func row(_ id: String, _ title: String, _ state: SessionProcessState,
                 settled: Bool = false) -> SessionProcessActivity {
            let terminal = state.isTerminal || settled
            let age = id == "completed" ? 1 : (Int(id.replacingOccurrences(of: "earlier-", with: "")).map { $0 + 1 } ?? 0)
            let observedAt = now.addingTimeInterval(-Double(age))
            return SessionProcessActivity(
                version: .v1, processId: id, kind: .subagent, executionMode: .asynchronous, source: .delegatedAgent,
                lifecycle: .init(version: .v1, state: state, attention: .none, sequence: sequence,
                    observedAt: observedAt.ISO8601Format(), terminalAt: terminal ? observedAt.ISO8601Format() : nil,
                    recentUntil: terminal ? observedAt.addingTimeInterval(300).ISO8601Format() : nil),
                visibility: terminal ? .recent : .active,
                startedAt: now.addingTimeInterval(-282).ISO8601Format(), durationMs: 282_000, title: title,
                model: "openai/gpt-6.1-sol", thinking: "medium",
                outputTail: terminal ? "Focused checks completed." : "Inspecting the session lifecycle and section ownership.",
                outputTruncated: false, toolCount: 8, turnCount: 3, toolCallId: "launch-\(id)", runId: "run-\(id)"
            )
        }
        let states: [SessionProcessState] = [.queued, .running, .paused, .paused, .queued, .running, outcome]
        let isResumed = resumed && stage >= 4
        let current = row(isResumed ? "resumed" : "worker", "Asynchronous worker", states[stage], settled: stage == 3)
        return [current, row("completed", "Completed worker", .completed)]
            + (isResumed ? [row("worker", "Paused execution", .paused, settled: true)] : [])
            + (HostedLaunch.arguments.contains("-history-long")
                ? (1...30).map { row("earlier-\($0)", "Earlier worker \($0)", .completed) } : [])
    }
}
#endif
