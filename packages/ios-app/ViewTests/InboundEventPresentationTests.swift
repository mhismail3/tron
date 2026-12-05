import XCTest
@testable import TronMobileCore
@testable import TronMobile

final class InboundEventPresentationTests: XCTestCase {
    private func row(_ text: String, inbound: String?) throws -> TranscriptItem {
        var object: [String: JSONValue] = [
            "kind": .string("customMessage"), "id": .string("row"), "parentId": .null, "timestamp": .string("2026-12-05T00:00:00Z"),
            "customType": .string("tron.home-trigger.v1"),
            "content": .array([.object(["id": .string("part"), "ordinal": .number(0), "type": .string("text"), "text": .string(text)])]),
        ]
        if let inbound { object["details"] = .object(["eventId": .string("event"), "inbound": try JSONValue.wire(inbound)]) }
        return try JSONValue.object(object).decodeWire(TranscriptItem.decode)
    }

    func testTheAppReadsThePersistedTypedEventAndNeverItsText() throws {
        let answered = try row("[from: maintainer; kind: decision; authority: task]\nDecision dc-1 answered: Wait",
            inbound: #"{"kind":"decision-answered","decisionId":"dc-1","title":"Split the slice?","question":"Land S2 alone?","by":"maintainer","choice":{"id":"alone","label":"Land alone"},"recommended":true,"text":"Ship it."}"#)
        XCTAssertEqual(InboundEventPresentation.event(answered), .decisionAnswered(decisionId: "dc-1", title: "Split the slice?", question: "Land S2 alone?",
            by: .maintainer, choice: InboundDecisionChoice(id: "alone", label: "Land alone"), recommended: true, text: "Ship it."),
            "The chosen option comes from the typed event, not the text, which names another option")

        for unknown in [try row("[from: gateway; kind: settings; authority: none]\nSettings changed.", inbound: #"{"kind":"future-kind"}"#),
                        try row("[from: gateway; kind: settings; authority: none]\nSettings changed.", inbound: nil)] {
            XCTAssertNil(InboundEventPresentation(item: unknown).event, "An unknown or missing kind is not guessed from its text")
            XCTAssertEqual(InboundEventPresentation.body(unknown.text), "Settings changed.", "The attribution line is not shown")
        }
        XCTAssertEqual(InboundEventPresentation.body("[from: x] not a header\nbody"), "[from: x] not a header\nbody")
    }
}
