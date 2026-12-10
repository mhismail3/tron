#if HOSTED_TEST
import Foundation
import TronMobileCore

enum HostedBackgroundFixture {
    static var enabled: Bool { HostedLaunch.arguments.contains("-home-background") }
    static let sweepID = "8b7a6c5d-1e2f-4a3b-9c8d-7e6f5a4b3c2d"
    static let digestID = "1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b"

    private static func iso(_ secondsAgo: TimeInterval) -> String {
        ISO8601DateFormatter().string(from: Date().addingTimeInterval(-secondsAgo))
    }

    private static let runs: [(id: String, automation: String, ago: TimeInterval, background: Bool, phase: SessionPhase, reply: String)] = [
        ("bg-sweep-1", sweepID, 1_800, true, .idle, "No new warnings. Gateway logs clean; 2 flaky tests already filed (#2871, #2880)."),
        ("bg-sweep-2", sweepID, 88_000, false, .idle, "One warning: catalog shard 13 above 2 MiB. Filed #2889."),
        ("bg-sweep-3", sweepID, 174_000, true, .idle, "No new warnings."),
        ("bg-digest-1", digestID, 600, true, .running, ""),
        ("bg-digest-2", digestID, 87_000, true, .idle, "Five saved posts on agent design; summary in reports/2026-12-09_reading."),
    ]

    static var sessions: [SessionSummary] {
        guard enabled else { return [] }
        return runs.map { run in
            SessionSummary(id: run.id, cwd: "/work/tron", creationOrigin: SessionCreationOrigin(kind: .automation, automationId: run.automation),
                           background: run.background, lastReply: run.reply.isEmpty ? nil : run.reply,
                           createdAt: iso(run.ago), updatedAt: iso(run.ago - 120), messageCount: 2,
                           firstMessage: "[from: automation; kind: automation; authority: task]", phase: run.phase,
                           foregroundPhase: run.phase == .running ? .running : nil, summaryRevision: 1)
        }
    }

    private static func run(_ run: (id: String, automation: String, ago: TimeInterval, background: Bool, phase: SessionPhase, reply: String)) -> JSONValue {
        var value: [String: JSONValue] = ["runId": .string("run-\(run.id)"), "state": .string(run.phase == .running ? "running" : "succeeded"),
            "scheduledFor": .string(iso(run.ago)), "startedAt": .string(iso(run.ago)), "executionSessionId": .string(run.id),
            "preAdmissionAttemptCount": .number(0)]
        if run.phase != .running { value["terminalAt"] = .string(iso(run.ago - 120)) }
        return .object(value)
    }

    private static func definition(_ id: String) -> (name: String, text: String, time: String) {
        id == sweepID ? ("Daily warning sweep", "Sweep yesterday's Gateway warnings and file anything new.", "07:00")
            : ("Reading digest", "Summarize the posts I saved today.", "18:00")
    }

    private static func summary(_ id: String) -> [String: JSONValue] {
        let definition = definition(id)
        let own = runs.filter { $0.automation == id }
        var value: [String: JSONValue] = ["id": .string(id), "revision": .number(1), "stateRevision": .number(1), "name": .string(definition.name),
            "activation": .string("enabled"), "actionKind": .string("sessionPrompt"),
            "target": .object(["kind": .string("workspace"), "cwd": .string("/work/tron"), "sessionPolicy": .string("newPerRun")]),
            "trigger": .object(["kind": .string("calendar"), "timezone": .string("America/Los_Angeles"), "localTime": .string(definition.time),
                                "weekdays": .array((1...7).map { .number(Double($0)) })]),
            "consecutiveFailureCount": .number(0), "createdAt": .string(iso(900_000)), "updatedAt": .string(iso(900_000))]
        if let first = own.first {
            value[first.phase == .running ? "currentRun" : "lastRun"] = run(first)
        }
        return value
    }

    static func handle(_ method: String, _ params: [String: JSONValue]) -> JSONValue? {
        guard enabled else { return nil }
        let id = params["automationId"]?.stringValue ?? sweepID
        switch method {
        case "automation.status":
            return .object(["ready": .bool(true), "degraded": .bool(false), "automationCount": .number(2), "aggregateBytes": .number(2_048),
                            "malformedRecordCount": .number(0), "catalogRevision": .number(1)])
        case "automation.list":
            return .object(["catalogRevision": .number(1), "items": .array([.object(summary(sweepID)), .object(summary(digestID))])])
        case "automation.run.list":
            return .object(["runs": .array(runs.filter { $0.automation == id }.map(run))])
        case "automation.get":
            var record = summary(id)
            record["schemaVersion"] = .number(2)
            record["provenance"] = .object(["kind": .string("mobile")])
            record["misfirePolicy"] = .string("latest")
            record["overlapPolicy"] = .string("skip")
            record["executionDeadlineSeconds"] = .number(3_600)
            record["action"] = .object(["kind": .string("sessionPrompt"), "text": .string(definition(id).text)])
            record["history"] = .array([])
            record.removeValue(forKey: "actionKind")
            record.removeValue(forKey: "currentRun")
            record.removeValue(forKey: "lastRun")
            return .object(record)
        default:
            return nil
        }
    }

    static func transcript(_ sessionID: String) -> [TranscriptItem]? {
        guard enabled, let run = runs.first(where: { $0.id == sessionID }) else { return nil }
        let uuid = "3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99"
        let prompt: JSONValue = .object([
            "kind": .string("message"), "role": .string("user"), "id": .string("bg-prompt"), "presentationId": .string("bg-prompt"), "parentId": .null,
            "timestamp": .string(iso(run.ago)),
            "content": .array([.object(["id": .string("bg-prompt-text"), "ordinal": .number(0), "type": .string("text"),
                "text": .string("[from: automation; kind: automation; authority: task]\n\(definition(run.automation).text)")])]),
            "semantic": .object(["version": .number(1), "direction": .string("inboundContext"), "contextEffect": .string("modelInput"), "delivery": .string("stored"),
                "visibility": .string("visible"), "kind": .string("prompt"), "sequence": .number(0), "invocationId": .string(uuid),
                "operationId": .string("automation:\(uuid)"),
                "origin": .object(["kind": .string("gateway"), "confidence": .string("boundary"), "ownerId": .string(run.automation), "title": .string("Automation")])]),
        ])
        let reply: JSONValue = .object([
            "kind": .string("message"), "role": .string("assistant"), "id": .string("bg-reply"), "presentationId": .string("bg-reply"), "parentId": .string("bg-prompt"),
            "timestamp": .string(iso(run.ago - 120)),
            "content": .array([.object(["id": .string("bg-reply-text"), "ordinal": .number(0), "type": .string("text"), "text": .string(run.reply)])]),
        ])
        return (run.reply.isEmpty ? [prompt] : [prompt, reply]).map { try! $0.decodeWire(TranscriptItem.decode) }
    }
}
#endif
