#if HOSTED_TEST
import Foundation
import TronMobileCore

enum HostedInboundEventFixture {
    static var enabled: Bool { HostedLaunch.arguments.contains("-home-inbound-events") }

    static let rows: [(id: String, customType: String, text: String, inbound: String?)] = [
        ("message", "tron.home-trigger.v1", "[from: worker; kind: message; authority: none]\nMessage faa3f3cc-1b2a-4c3d-9e8f-001122334455 from task tron-dist-links-2922-20261214-1: Two questions before I land the links page.\n\n1. Should the **Mac download** link point at the notarized DMG or the release page?\n2. Keep the TestFlight link hidden until external testing opens?\nAnswer with task steer when it needs one; settle objective questions yourself.",
         #"{"kind":"message","taskId":"tron-dist-links-2922-20261214-1","title":"Links worker","messageId":"faa3f3cc-1b2a-4c3d-9e8f-001122334455","text":"Two questions before I land the links page.\n\n1. Should the **Mac download** link point at the notarized DMG or the release page?\n2. Keep the TestFlight link hidden until external testing opens?"}"#),
        ("answered", "tron.home-trigger.v1", "[from: maintainer; kind: decision; authority: task]\nDecision dc-3a6c1627 answered by the maintainer (\"Typed event cards\"): Build, show simulator previews first — \"Light and dark, every kind.\". This answer covers this decision's scope only.",
         #"{"kind":"decision-answered","decisionId":"dc-3a6c1627","title":"Typed event cards","question":"Replace the generic event pills and raw sheets with typed ones?","by":"maintainer","choice":{"id":"build","label":"Build, show simulator previews first"},"recommended":true,"text":"Light and dark, every kind."}"#),
        ("expired", "tron.home-trigger.v1", "[from: gateway; kind: decision; authority: none]\nDecision dc-77 expired without an answer (\"Rename the Home tab\"). Decide again: act, post it anew or drop it.",
         #"{"kind":"decision-expired","decisionId":"dc-77","title":"Rename the Home tab","question":"Call the tab Home or Inbox?"}"#),
        ("ask", "tron.home-trigger.v1", "[from: worker; kind: decision; authority: none]\nDecision dc-88 asks Home (posted by task ios-annotate, revision 1): Which branch?",
         #"{"kind":"decision-ask","decisionId":"dc-88","title":"Which branch?","question":"Land on main or on the release branch?","postedBy":"ios-annotate","options":[{"id":"main","label":"Main"},{"id":"release","label":"Release"}],"recommended":"release"}"#),
        ("result", "tron.home-task-result.v1", "[from: worker; kind: task-result; authority: none]\nHome task: Fix chips | outcome: final | duration: 5412000ms\n\nThe chip labels now read from typed events.\n\nEvidence:\n- focused tests green",
         #"{"kind":"task-result","taskId":"ios-chip-labels","title":"Typed chip labels","outcome":"final","reported":true,"reason":"explicit-report","durationMs":5412000,"excerpt":"The chip labels now read from **typed events**. Decision sheets lead with the question and the chosen answer; worker sheets show the outcome, duration and this excerpt."}"#),
        ("noreport", "tron.home-task-result.v1", "[from: worker; kind: task-result; authority: none]\nHome task: Gateway sweep | outcome: unknown\n\nNo accepted report.",
         #"{"kind":"task-result","taskId":"gateway-sweep","title":"Gateway sweep","outcome":"unknown","reported":false,"reason":"provider-usage-limit","durationMs":95000}"#),
        ("silent", "tron.home-task-result.v1", "[from: worker; kind: checkin; authority: none]\nHome worker has written nothing since 2026-12-05T05:00:00.000Z (not a final report).",
         #"{"kind":"task-silent","taskId":"ios-build","title":"Signed iPhone build","idleSince":"2026-12-05T05:00:00.000Z","runningTool":"bash"}"#),
        ("pending", "tron.home-task-pending.v1", "[from: gateway; kind: pending; authority: none]\n3 more task results pending.", #"{"kind":"pending-results","count":3}"#),
        ("updated", "tron.home-trigger.v1", "[from: gateway; kind: trigger; authority: none]\ngateway.version-changed\n\nTron was updated.",
         #"{"kind":"tron-updated","from":"291b29d7c7aa11bb22cc33dd44ee55ff66aa77bb","to":"66317b02f4aa11bb22cc33dd44ee55ff66aa77bb","rolledBack":false,"migrations":["decisions-v2"],"released":["ios-annotate","gateway-sweep"]}"#),
        ("updated-live", "tron.home-trigger.v1", "[from: gateway; kind: trigger; authority: none]\ngateway.version-changed\n\nTron was updated from d5c01839796a to 5e29628713dc. Migrations: none. Released parked workers: none.",
         #"{"kind":"tron-updated","from":"d5c01839796a","to":"5e29628713dc","rolledBack":false,"migrations":[],"released":[]}"#),
        ("device", "tron.home-trigger.v1", "[from: gateway; kind: trigger; authority: none]\niPhone · Messages notification\n\nAli: dinner at 7?",
         #"{"kind":"device","event":"Messages notification","payload":"Ali: dinner at 7?"}"#),
        ("automation", "tron.home-trigger.v1", "[from: automation; kind: trigger; authority: task]\nAutomation · Morning review\n\nReview yesterday's open loops and draft today's plan.",
         #"{"kind":"automation","automationId":"auto-1","name":"Morning review"}"#),
        ("released", "tron.home-task-wait-release.v1", "[from: gateway; kind: steer; authority: none]\nThe wait is over: a heavy slot is free. Check in heavy start, then run your heavy work.",
         #"{"kind":"wait-released"}"#),
        ("models", "tron.model-queue", "All worker models are unavailable: openai/gpt-6-luna — usage-limit error; anthropic/claude-haiku-5-5 — not registered.",
         #"{"kind":"models-exhausted","role":"worker","models":[{"model":"openai/gpt-6-luna","reason":"usage-limit error: Monthly usage 100%"},{"model":"anthropic/claude-haiku-5-5","reason":"not registered"}]}"#),
        ("generic", "tron.settings-outcome.v1", "[from: gateway; kind: settings; authority: none]\n[Tron settings] Home changed this session's settings while you work.", nil),
    ]

    static let envelopes: [String: (sender: String, summary: String)] = [
        "message": (#"{"kind":"task","id":"tron-dist-links-2922-20261214-1","title":"Links worker"}"#, "Links worker: Two questions before I land the links page."),
        "answered": (#"{"kind":"maintainer"}"#, "You answered: Build, show simulator previews first"),
        "expired": (#"{"kind":"tron"}"#, "Decision expired: Rename the Home tab"),
        "ask": (#"{"kind":"task","id":"ios-annotate","title":"Annotate screenshots"}"#, "Annotate screenshots asks Home: Which branch?"),
        "result": (#"{"kind":"task","id":"ios-chip-labels","title":"Typed chip labels"}"#, "Task finished: Typed chip labels"),
        "noreport": (#"{"kind":"task","id":"gateway-sweep","title":"Gateway sweep"}"#, "Task ended without a report: Gateway sweep"),
        "silent": (#"{"kind":"task","id":"ios-build","title":"Signed iPhone build"}"#, "Task quiet for 10 minutes: Signed iPhone build"),
        "pending": (#"{"kind":"tron"}"#, "3 more task results waiting"),
        "updated": (#"{"kind":"tron"}"#, "Tron updated to 66317b0"),
        "updated-live": (#"{"kind":"tron"}"#, "Tron updated to 5e29628"),
        "device": (#"{"kind":"iphone"}"#, "iPhone: Messages notification"),
        "automation": (#"{"kind":"automation","id":"auto-1","title":"Morning review"}"#, "Automation: Morning review"),
        "released": (#"{"kind":"tron"}"#, "Wait over; task resumed"),
        "models": (#"{"kind":"tron"}"#, "No worker model is available"),
        "generic": (#"{"kind":"tron"}"#, "Home changed this session's settings while you work."),
        "decision-steer": (#"{"kind":"maintainer"}"#, "You answered: Approve"),
        "home-steer": (#"{"kind":"home"}"#, "Home steered this task"),
        "resume": (#"{"kind":"home"}"#, "Home resumed this task"),
    ]

    static let promptEvents: [String: String] = [
        "decision-steer": #"{"kind":"decision-answered","decisionId":"dc-77bc3750","title":"Branch cleanup","question":"Delete the merged branches?","by":"maintainer","choice":{"id":"approve","label":"Approve"},"recommended":true}"#,
        "home-steer": #"{"kind":"steer","by":"home"}"#,
        "resume": #"{"kind":"brief","by":"home","resumed":true}"#,
    ]

    static func envelope(_ id: String, event: String?, refs: [(String, String)] = []) -> JSONValue? {
        guard let entry = envelopes[id] else { return nil }
        var object: [String: JSONValue] = ["sender": try! JSONValue.wire(entry.sender), "summary": .string(entry.summary),
                                           "refs": .array(refs.map { .object(["label": .string($0.0), "value": .string($0.1)]) })]
        if let event { object["event"] = try! JSONValue.wire(event) }
        return .object(object)
    }

    static let views: [String: String] = [
        "message": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Links worker", "summary": "Message", "body": [{"kind": "markdown", "text": "Two questions before I land the links page.\n\n1. Should the **Mac download** link point at the notarized DMG or the release page?\n2. Keep the TestFlight link hidden until external testing opens?"}]}"###,
        "generic": ###"{"schema": "tron.toolview.v1", "source": "inferred", "body": [{"kind": "markdown", "text": "[Tron settings] Home changed this session's settings while you work."}]}"###,
        "decision-steer": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Turn on encrypted push for every paired device?", "summary": "Encrypted push: one key per paired iPhone and iPad · answered by Maintainer", "body": [{"kind": "markdown", "title": "Answer", "text": "**Approve**"}]}"###,
        "home-steer": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Steering", "summary": "From Home", "body": [{"kind": "markdown", "text": "Home: keep your diff away from the evidence image pager."}]}"###,
        "resume": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Task brief", "summary": "From Home", "body": [{"kind": "markdown", "text": "Continue Home task ios-chips in place. It stopped (progress: explicit-report); pick up exactly where it stopped."}]}"###,
        "answered": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Replace the generic event pills and raw sheets with typed ones?", "summary": "Typed event cards · answered by Maintainer", "body": [{"kind": "markdown", "title": "Answer", "text": "**Build, show simulator previews first**\n\nLight and dark, every kind."}]}"###,
        "expired": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Call the tab Home or Inbox?", "summary": "Rename the Home tab", "body": [{"kind": "markdown", "text": "Expired without an answer."}]}"###,
        "ask": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Land on main or on the release branch?", "summary": "Which branch? · from Annotate screenshots", "body": [{"kind": "list", "title": "Options", "items": [{"title": "Main"}, {"title": "Release"}]}, {"kind": "keyValue", "rows": [{"label": "Recommended", "value": "release"}]}]}"###,
        "result": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Typed chip labels", "summary": "Worker finished · 1h 30m", "body": [{"kind": "markdown", "title": "Report", "text": "The chip labels now read from **typed events**. Decision sheets lead with the question and the chosen answer; worker sheets show the outcome, duration and this excerpt."}, {"kind": "keyValue", "rows": [{"label": "Outcome", "value": "Final"}, {"label": "Settled because", "value": "Explicit report"}]}]}"###,
        "noreport": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Gateway sweep", "summary": "Worker finished · 1m 35s", "body": [{"kind": "keyValue", "rows": [{"label": "Outcome", "value": "Unknown"}, {"label": "Settled because", "value": "Provider usage limit"}]}]}"###,
        "silent": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Signed iPhone build", "summary": "No progress for 10 minutes", "body": [{"kind": "keyValue", "rows": [{"label": "Silent since", "value": "2026-12-05T05:00:00.000Z"}, {"label": "Running tool", "value": "bash"}]}]}"###,
        "pending": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "3 more task results waiting", "body": [{"kind": "markdown", "text": "They arrive with Home's next turn."}]}"###,
        "updated": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Tron updated", "summary": "291b29d → 66317b0", "body": [{"kind": "list", "title": "Migrations", "items": [{"title": "decisions-v2"}]}, {"kind": "list", "title": "Released workers", "items": [{"title": "ios-annotate"}, {"title": "gateway-sweep"}]}]}"###,
        "updated-live": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Tron updated", "summary": "d5c0183 → 5e29628", "body": [{"kind": "list", "title": "Migrations", "items": [{"title": "None"}]}, {"kind": "list", "title": "Released workers", "items": [{"title": "None"}]}]}"###,
        "device": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Messages notification", "summary": "iPhone", "body": [{"kind": "markdown", "title": "Payload", "text": "Ali: dinner at 7?"}]}"###,
        "automation": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Morning review", "summary": "Automation", "body": [{"kind": "markdown", "title": "Message", "text": "Automation · Morning review\n\nReview yesterday's open loops and draft today's plan."}]}"###,
        "released": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "Wait released", "body": [{"kind": "markdown", "text": "The wait is over: a heavy slot is free. Check in heavy start, then run your heavy work."}]}"###,
        "models": ###"{"schema": "tron.toolview.v1", "source": "template", "title": "No worker model is available", "body": [{"kind": "list", "title": "Models", "items": [{"title": "openai/gpt-6-luna", "detail": "usage-limit error: Monthly usage 100%"}, {"title": "anthropic/claude-haiku-5-5", "detail": "not registered"}]}]}"###,
    ]

    static let prompts: [(id: String, origin: String?, text: String)] = [
        ("decision-steer", "Decision", "[from: maintainer; kind: steer; authority: task]\nDecision dc-77bc3750 answered by the maintainer (\"Branch cleanup\"): Approve. This answer covers this decision's scope only."),
        ("home-steer", "Home steering", "[from: tron-home; kind: steer; authority: task]\nHome: keep your diff away from the evidence image pager."),
        ("resume", "Home task", "[from: tron-home; kind: brief; authority: task]\nContinue Home task ios-chips in place. It stopped (progress: explicit-report); pick up exactly where it stopped."),
        ("plain", nil, "Can you also check dark mode?"),
    ]

    static var transcript: [TranscriptItem] { events + prompts.enumerated().map { index, prompt in
        let origin: JSONValue = prompt.origin.map { .object(["kind": .string("gateway"), "confidence": .string("boundary"), "ownerId": .string("ios-chips"), "title": .string($0)]) }
            ?? .object(["kind": .string("user"), "confidence": .string("boundary")])
        return try! JSONValue.object([
            "kind": .string("message"), "role": .string("user"), "id": .string("inbound-\(prompt.id)"), "presentationId": .string("inbound-\(prompt.id)"), "parentId": .null,
            "timestamp": .string(String(format: "2026-12-05T06:%02d:00Z", index)),
            "content": .array([.object(["id": .string("inbound-\(prompt.id)-text"), "ordinal": .number(0), "type": .string("text"), "text": .string(prompt.text)])]
                + (prompt.id == "resume" ? [.object(["id": .string("inbound-resume-photo"), "ordinal": .number(1), "type": .string("image"), "mimeType": .string("image/png"), "blobId": .string("resume-photo")])] : [])),
            "semantic": .object(["version": .number(1), "direction": .string("inboundContext"), "contextEffect": .string("modelInput"), "delivery": .string("stored"),
                                 "visibility": .string("visible"), "kind": .string(prompt.origin == nil ? "prompt" : "resourcePrompt"), "sequence": .number(0), "origin": origin]
                                .merging(envelope(prompt.id, event: promptEvents[prompt.id]).map { ["inbound": $0] } ?? [:]) { $1 }),
        ].merging(views[prompt.id].map { ["view": try! JSONValue.wire($0)] } ?? [:]) { $1 }).decodeWire(TranscriptItem.decode)
    } }

    private static var events: [TranscriptItem] {
        rows.enumerated().map { index, row in
            var object: [String: JSONValue] = [
                "kind": .string("customMessage"), "id": .string("inbound-\(row.id)"), "parentId": .null,
                "timestamp": .string(String(format: "2026-12-05T05:%02d:00Z", index)), "customType": .string(row.customType),
                "content": .array([.object(["id": .string("inbound-\(row.id)-text"), "ordinal": .number(0), "type": .string("text"), "text": .string(row.text)])]),
                "semantic": .object(["version": .number(1), "direction": .string("inboundContext"), "contextEffect": .string("modelInput"), "delivery": .string("stored"),
                                     "visibility": .string("visible"), "kind": .string("message"), "sequence": .number(0),
                                     "origin": .object(["kind": .string("extension"), "confidence": .string("receipt"), "title": .string("Home task")])]
                                    .merging(envelope(row.id, event: row.inbound, refs: row.id == "message" ? [("Message", "faa3f3cc-1b2a-4c3d-9e8f-001122334455"), ("Task", "tron-dist-links-2922-20261214-1")] : []).map { ["inbound": $0] } ?? [:]) { $1 }),
            ]
            var details: [String: JSONValue] = ["eventId": .string("event-\(row.id)")]
            if let inbound = row.inbound { details["inbound"] = try! JSONValue.wire(inbound) }
            object["details"] = .object(details)
            if let view = views[row.id] { object["view"] = try! JSONValue.wire(view) }
            return try! JSONValue.object(object).decodeWire(TranscriptItem.decode)
        }
    }
}
#endif
