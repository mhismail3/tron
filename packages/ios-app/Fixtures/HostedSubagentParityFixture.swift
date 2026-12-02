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

enum HostedSubagentTranscript {
    static var enabled: Bool { HostedLaunch.arguments.contains("-subagent-transcript") }
    static let count = 24

    static func activity(finished: Bool) -> SessionProcessActivity {
        HostedSubagentParityFixture.historyProcesses(sequence: finished ? 2 : 1, stage: finished ? 6 : 1, resumed: false)[0]
    }

    static func lease(viewer: String) -> JSONValue {
        let items: [JSONValue] = (0..<count).map { index in
            let id = "subagent-\(index)"
            return .object([
                "id": .string(id), "presentationId": .string(id),
                "parentId": index == 0 ? .null : .string("subagent-\(index - 1)"),
                "timestamp": .string(String(format: "2026-12-01T10:%02d:00Z", index)),
                "kind": .string("message"), "role": .string("assistant"),
                "content": .array([.object(["id": .string("\(id)-text"), "ordinal": .number(0), "type": .string("text"),
                    "text": .string("Finding \(index + 1): the reviewer read the change, traced its owner and checked each caller before moving on to the next file.")])]),
            ])
        }
        return .object([
            "leaseId": .string(viewer), "processId": .string("worker"), "childSessionRef": .string("fixture-child"),
            "canAbort": .bool(false), "revision": .string("fixture-revision"),
            "page": .object(["items": .array(items), "start": .number(0), "end": .number(Double(count)),
                             "total": .number(Double(count)), "leafEntryId": .string("subagent-\(count - 1)")]),
        ])
    }
}
#endif
