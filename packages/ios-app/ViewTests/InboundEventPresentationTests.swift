import XCTest
@testable import TronMobileCore
@testable import TronMobile

final class InboundEventPresentationTests: XCTestCase {
    private func row(_ customType: String, _ text: String, inbound: String?) throws -> TranscriptItem {
        var object: [String: JSONValue] = [
            "kind": .string("customMessage"), "id": .string("row"), "parentId": .null, "timestamp": .string("2026-12-05T00:00:00Z"),
            "customType": .string(customType),
            "content": .array([.object(["id": .string("part"), "ordinal": .number(0), "type": .string("text"), "text": .string(text)])]),
        ]
        if let inbound { object["details"] = .object(["eventId": .string("event"), "inbound": try JSONValue.wire(inbound)]) }
        return try JSONValue.object(object).decodeWire(TranscriptItem.decode)
    }

    func testEachInboundKindDrawsItsPillFromTheTypedEventAndAnUnknownKindIsGenericWithoutItsAttribution() throws {
        let sha = { (digit: Character) in String(repeating: digit, count: 40) }
        let cases: [(String, String, String?)] = [
            (#"{"kind":"decision-answered","decisionId":"dc-1","title":"Split the slice?","question":"Land S2 alone?","by":"maintainer","choice":{"id":"alone","label":"Land alone"},"recommended":true,"text":"Ship it."}"#,
             "Decision · Split the slice?", "Land alone"),
            (#"{"kind":"decision-expired","decisionId":"dc-2","title":"Rename the tab?","question":"Keep Home?"}"#, "Decision · Rename the tab?", "Expired"),
            (#"{"kind":"task-result","taskId":"t","title":"Fix chips","outcome":"unknown","reported":false,"reason":"no-report","durationMs":5000,"subagentsStarted":0}"#,
             "Worker · Fix chips", "No report"),
            (#"{"kind":"task-result","taskId":"t","title":"Fix chips","outcome":"final","reported":true,"durationMs":5000,"subagentsStarted":1,"excerpt":"Done."}"#,
             "Worker · Fix chips", "Final report"),
            (#"{"kind":"task-silent","taskId":"t","title":"Fix chips","idleSince":"2026-12-05T00:00:00Z"}"#, "Worker · Fix chips", "Silent"),
            (#"{"kind":"tron-updated","from":"\#(sha("1"))","to":"\#(sha("2"))","rolledBack":false,"migrations":[],"released":["t"]}"#,
             "Tron updated", "1111111111 → 2222222222"),
            (#"{"kind":"device","event":"Messages notification","payload":"Ali: dinner at 7?"}"#, "iPhone · Messages notification", "Event"),
            (#"{"kind":"automation","automationId":"a","name":"Morning review"}"#, "Automation · Morning review", "Message"),
            (#"{"kind":"subagent","notice":"needs-attention","agent":"scout"}"#, "Subagent · scout", "Needs attention"),
            (#"{"kind":"models-exhausted","role":"worker","models":[{"model":"p/m","reason":"not registered"}]}"#, "Models unavailable", "Worker"),
        ]
        for (inbound, title, detail) in cases {
            let presentation = InboundEventPresentation(item: try row("tron.home-trigger.v1", "[from: gateway; kind: trigger; authority: none]\nBody", inbound: inbound))
            XCTAssertNotNil(presentation.event, inbound)
            XCTAssertEqual(presentation.title, title, inbound)
            XCTAssertEqual(presentation.detail, detail, inbound)
        }

        let answered = InboundEventPresentation.event(try row("tron.home-trigger.v1", "x", inbound: cases[0].0))
        XCTAssertEqual(answered, .decisionAnswered(decisionId: "dc-1", title: "Split the slice?", question: "Land S2 alone?", by: .maintainer,
                                                   choice: InboundDecisionChoice(id: "alone", label: "Land alone"), recommended: true, text: "Ship it."))

        let pending = InboundEventPresentation(item: try row("tron.home-task-pending.v1", "x", inbound: #"{"kind":"pending-results","count":3}"#))
        XCTAssertEqual(pending.title, "3 more task results pending", "The pending count reads as a footnote")

        let unknown = try row("fixture.future", "[from: gateway; kind: settings; authority: none]\nSettings changed.", inbound: #"{"kind":"future-kind"}"#)
        let generic = InboundEventPresentation(item: unknown)
        XCTAssertNil(generic.event, "An unknown kind is not guessed from its text")
        XCTAssertEqual(generic.title, ChatSemanticPillRole.context.label)
        XCTAssertNil(generic.detail)
        XCTAssertEqual(InboundEventPresentation.body(unknown.text), "Settings changed.", "The attribution line is not shown")
        XCTAssertEqual(InboundEventPresentation.body("No attribution\nline"), "No attribution\nline")
    }
}
