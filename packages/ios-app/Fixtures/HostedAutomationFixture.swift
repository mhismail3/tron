#if HOSTED_TEST
import Foundation
import SwiftUI
import TronMobileCore

enum AutomationPresentationFixture {
    static let updatedAt = "2026-09-20T10:30:00Z"
    static let startedAt = "2026-09-19T09:00:04Z"
    static let terminalAt = "2026-09-19T09:02:00Z"

    static func record(
        activation: String = "draft", current: Bool = false, last: Bool = true,
        workspace: Bool = false, notification: Bool = false
    ) throws -> GatewayAutomationRecord {
        let trigger: JSONValue = .object([
            "kind": .string("interval"), "everySeconds": .number(86_400),
            "anchorAt": .string("2026-09-01T09:00:00Z"),
        ])
        let action: JSONValue = notification
            ? .object(["kind": .string("notification"), "message": .string("Review the weekly report.")])
            : .object(["kind": .string("sessionPrompt"), "text": .string("Review the workspace and summarize changes since the previous run. Do not modify files.")])
        let target: JSONValue = workspace
            ? .object(["kind": .string("workspace"), "cwd": .string("/workspace/project"), "sessionPolicy": .string("newPerRun")])
            : .object(["kind": .string("existingSession"), "sessionId": .string("session-review")])
        func run(_ state: String, start: String) -> JSONValue {
            .object([
                "runId": .string("run-\(state)"), "occurrenceId": .string("occurrence-\(state)"),
                "automationRevision": .number(2), "scheduledFor": .string("2026-09-19T09:00:00Z"),
                "triggerSnapshot": trigger, "actionSnapshot": action, "state": .string(state),
                "createdAt": .string("2026-09-19T09:00:00Z"), "startedAt": .string(start),
                "terminalAt": state == "succeeded" ? .string(terminalAt) : .null,
                "preAdmissionAttemptCount": .number(0), "targetSnapshot": target,
                "executionSessionId": .string("session-review"),
            ])
        }
        return try JSONValue.object([
            "schemaVersion": .number(2), "id": .string("automation-review"),
            "revision": .number(2), "stateRevision": .number(3),
            "name": .string("Daily workspace review"), "activation": .string(activation),
            "createdAt": .string("2026-09-01T08:00:00Z"), "updatedAt": .string(updatedAt),
            "provenance": .object(["kind": .string("local")]),
            "target": target, "trigger": trigger, "action": action,
            "misfirePolicy": .string("latest"), "overlapPolicy": .string("skip"),
            "executionDeadlineSeconds": .number(3_600),
            "nextOccurrenceAt": .string("2026-09-21T09:00:00Z"),
            "currentRun": current ? run("running", start: "2026-09-20T09:00:02Z") : .null,
            "lastRun": last ? run("succeeded", start: startedAt) : .null,
            "consecutiveFailureCount": .number(activation == "blocked" ? 2 : 0),
            "blockedReason": activation == "blocked" ? .string("outcome-unknown") : .null,
            "history": .array([]),
        ]).decode(GatewayAutomationRecord.self)
    }

    static func summary(_ record: GatewayAutomationRecord) throws -> GatewayAutomationSummary {
        var fields = try JSONValue.encode(record).objectValue!
        fields["actionKind"] = .string(record.action.kind)
        return try JSONValue.object(fields).decode(GatewayAutomationSummary.self)
    }
}

final class AutomationFixtureProfileStore: GatewayProfileMetadataStoring, GatewayTokenStoring {
    private var document: GatewayProfileDocument?
    private var tokens: [String: String] = [:]
    func load() throws -> GatewayProfileDocument? { document }
    func save(_ document: GatewayProfileDocument) throws { self.document = document }
    func save(_ token: String, profileID: String) throws { tokens[profileID] = token }
    func read(profileID: String) throws -> String? { tokens[profileID] }
    func delete(profileID: String) throws { tokens.removeValue(forKey: profileID) }
}
#endif
