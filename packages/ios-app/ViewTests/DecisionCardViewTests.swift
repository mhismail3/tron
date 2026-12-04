import XCTest
@testable import TronMobileCore
@testable import TronMobile

@MainActor
final class DecisionCardViewTests: ShuffledTestCase {
    private let front = "dc-aaaaaaaa-0000-0000-0000-000000000001"

    private func decision(state: DecisionState = .open, answer: String? = nil) -> Decision {
        Decision(id: "dc-x", revision: 1, key: "k", kind: .choice, audience: .maintainer, category: .scope, pattern: "p", title: "T", question: "Q",
                 context: "", evidence: [], options: [DecisionOption(id: "a", label: "A", consequence: "a"), DecisionOption(id: "b", label: "B", consequence: "b")],
                 recommended: "a", why: "w", blocks: DecisionBlocks(text: "x"), sources: [],
                 poster: DecisionPoster(sessionId: "s", toolCallId: "c"), state: state, createdAt: "2026-12-03T21:00:00Z",
                 answer: answer.map { DecisionAnswer(optionId: $0, by: .maintainer, at: "2026-12-03T21:01:00Z", commandId: "x") })
    }

    func testNoOptionIsChosenUntilHeSelectsOrSwipes() {
        let open = decision()
        let emphasis = { (option: String, selection: String?, swipe: Double) in
            DecisionPresentation.emphasis(option, in: open, selection: selection, swipe: swipe)
        }
        XCTAssertEqual(emphasis("a", nil, 0), 0, "The recommended option is not pre-selected")
        XCTAssertEqual(emphasis("b", nil, 0), 0)
        XCTAssertEqual(emphasis("a", nil, 0.4), 0.4, accuracy: 0.001, "A right drag fades the recommendation in with its distance")
        XCTAssertEqual(emphasis("b", nil, 0.4), 0, "A right drag never highlights another option")
        XCTAssertEqual(emphasis("b", "b", 0), 1, "A tapped option is selected")
        XCTAssertEqual(emphasis("a", "b", 0), 0, "Selecting another option leaves the recommendation unselected")
        let answered = decision(state: .answered, answer: "b")
        XCTAssertEqual(DecisionPresentation.emphasis("b", in: answered, selection: nil, swipe: 0), 1, "An answered card shows the chosen option")
        XCTAssertEqual(DecisionPresentation.emphasis("a", in: answered, selection: nil, swipe: 0), 0)
    }

    func testTappingAnOptionOnlySelectsItUntilSubmit() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-dashboard-view-home"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("the front card") { app.element("decision-card-\(front)") != nil }
            let other = "decision-option-\(front)-underline", recommended = "decision-option-\(front)-fill"
            XCTAssertFalse(selected(app, recommended), "Nothing is selected when the card opens")
            try await app.activate(other)
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            XCTAssertNotNil(app.element("decision-card-\(front)"), "A tap does not send the answer\n\(app.tree())")
            XCTAssertTrue(selected(app, other), "A tap selects the option")
            XCTAssertFalse(selected(app, recommended))
            try await app.activate(other)
            try await app.until("a second tap deselects") { !selected(app, other) && app.element("decision-submit-\(front)") == nil }
            try await app.activate(other)
            try await app.activate("decision-submit-\(front)")
            try await app.until("Submit sends the selected option") { app.element("decision-card-\(front)") == nil }
        }
    }

    func testARightSwipeFadesTheRecommendationInAndSubmitsItPastTheThreshold() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-dashboard-view-home"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("the front card") { app.element("decision-card-\(front)") != nil }
            let swipe = try XCTUnwrap(HostedPresentationProbe.decisionSwipe)
            swipe(DecisionCard.threshold / 2, false)
            for _ in 0..<10 { await MountedFixture.nextFrame() }
            attach(app, "decision-mid-swipe")
            XCTAssertFalse(selected(app, "decision-option-\(front)-fill"), "Half a swipe is not a choice")
            swipe(DecisionCard.threshold / 2, true)
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            XCTAssertNotNil(app.element("decision-card-\(front)"), "Releasing short springs back without answering")
            swipe(DecisionCard.threshold * 1.5, true)
            try await app.until("a full swipe answers the recommendation") { app.element("decision-card-\(front)") == nil }
        }
    }

    private func attach(_ app: MountedFixture, _ name: String) {
        let shot = XCTAttachment(image: app.render())
        shot.name = name; shot.lifetime = .keepAlways; add(shot)
    }

    private func selected(_ app: MountedFixture, _ id: String) -> Bool {
        app.element(id)?.accessibilityTraits.contains(.selected) == true
    }
}
