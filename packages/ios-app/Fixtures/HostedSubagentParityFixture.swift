#if HOSTED_TEST
import SwiftUI
import TronMobileCore

enum HostedSubagentParityFixture {
    static func historyProcesses(sequence: Int, stage: Int,
                                 outcome: SessionProcessLifecycleState = .completed,
                                 resumed: Bool = true) -> [PresentedProcessActivity] {
        let now = Date.now
        func row(_ id: String, _ title: String, _ state: SessionProcessLifecycleState,
                 settled: Bool = false) -> PresentedProcessActivity {
            let terminal = state.isTerminal || settled
            let age = id == "completed" ? 1 : (Int(id.replacingOccurrences(of: "earlier-", with: "")).map { $0 + 1 } ?? 0)
            let observedAt = now.addingTimeInterval(-Double(age))
            return PresentedProcessActivity(
                processId: id, kind: .subagent, executionMode: .asynchronous, source: .delegatedAgent,
                lifecycle: .init(state: state, sequence: sequence,
                    observedAt: observedAt.ISO8601Format(), terminalAt: terminal ? observedAt.ISO8601Format() : nil,
                    recentUntil: terminal ? observedAt.addingTimeInterval(300).ISO8601Format() : nil),
                visibility: terminal ? .recent : .active,
                startedAt: now.addingTimeInterval(-282).ISO8601Format(), title: title,
                model: "openai/gpt-6.1-sol", thinking: "medium",
                outputTail: terminal ? "Focused checks completed." : "Inspecting the session lifecycle and section ownership.",
                durationMs: 282_000, toolCount: 8, turnCount: 3, toolCallId: "launch-\(id)", runId: "run-\(id)"
            )
        }
        let states: [SessionProcessLifecycleState] = [.queued, .running, .paused, .paused, .queued, .running, outcome]
        let isResumed = resumed && stage >= 4
        let current = row(isResumed ? "resumed" : "worker", "Asynchronous worker", states[stage], settled: stage == 3)
        return [current, row("completed", "Completed worker", .completed)]
            + (isResumed ? [row("worker", "Paused execution", .paused, settled: true)] : [])
            + (HostedLaunch.arguments.contains("-history-long")
                ? (1...30).map { row("earlier-\($0)", "Earlier worker \($0)", .completed) } : [])
    }
}
#endif
