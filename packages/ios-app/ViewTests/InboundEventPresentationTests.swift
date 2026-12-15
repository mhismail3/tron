import XCTest
@testable import TronMobileCore
@testable import TronMobile

final class InboundEventPresentationTests: XCTestCase {
    private func row(_ text: String, inbound: String?) throws -> TranscriptItem {
        var semantic: [String: JSONValue] = ["version": .number(1), "direction": .string("inboundContext"), "contextEffect": .string("modelInput"),
            "delivery": .string("stored"), "visibility": .string("visible"), "kind": .string("message"), "sequence": .number(0),
            "origin": .object(["kind": .string("unknown"), "confidence": .string("unknown")])]
        if let inbound { semantic["inbound"] = try JSONValue.wire(inbound) }
        return try JSONValue.object([
            "kind": .string("customMessage"), "id": .string("row"), "parentId": .null, "timestamp": .string("2026-12-05T00:00:00Z"),
            "customType": .string("tron.home-trigger.v1"), "semantic": .object(semantic),
            "content": .array([.object(["id": .string("part"), "ordinal": .number(0), "type": .string("text"), "text": .string(text)])]),
        ]).decodeWire(TranscriptItem.decode)
    }

    func testTheAppReadsTheGatewaysEnvelopeAndNeverItsText() throws {
        let answered = try row("[from: maintainer; kind: decision; authority: task]\nDecision dc-1 answered: Wait",
            inbound: #"{"sender":{"kind":"maintainer"},"summary":"You answered: Land alone","refs":[{"label":"Decision","value":"dc-1"}],"event":{"kind":"decision-answered","decisionId":"dc-1","title":"Split the slice?","question":"Land S2 alone?","by":"maintainer","choice":{"id":"alone","label":"Land alone"},"recommended":true,"text":"Ship it."}}"#)
        let presentation = InboundEventPresentation(item: answered)
        XCTAssertEqual(presentation.title, "You answered: Land alone", "The pill is the Gateway's summary, not the text, which names another option")
        XCTAssertEqual(presentation.event, .decisionAnswered(decisionId: "dc-1", title: "Split the slice?", question: "Land S2 alone?",
            by: .maintainer, choice: InboundDecisionChoice(id: "alone", label: "Land alone"), recommended: true, text: "Ship it."))
        XCTAssertFalse(presentation.title.contains("Context"))

        let untyped = try row("[from: gateway; kind: settings; authority: none]\nSettings changed.", inbound: nil)
        XCTAssertNil(InboundEventPresentation(item: untyped).event, "A row without an envelope is not guessed from its text")
        XCTAssertEqual(InboundEventPresentation.body(untyped.text), "Settings changed.", "The attribution line is not shown")
        XCTAssertEqual(InboundEventPresentation.body("[from: x] not a header\nbody"), "[from: x] not a header\nbody")
    }
}
