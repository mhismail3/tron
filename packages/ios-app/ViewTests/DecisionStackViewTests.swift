import UIKit
import XCTest
@testable import TronMobile

@MainActor
final class DecisionStackViewTests: ShuffledTestCase {
    private let front = "dc-aaaaaaaa-0000-0000-0000-000000000001"

    private final class Trace { var values: [CGFloat] = [] }

    func testALaterThrowTucksBehindTheStackFromTheSwipedSide() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-dashboard-view-home"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("the front card") { app.element("decision-card-\(front)") != nil }
            let trace = Trace()
            let card = front
            HostedPresentationProbe.decisionOffset = { id, x in if id == card { trace.values.append(x) } }
            defer { HostedPresentationProbe.decisionOffset = nil }
            let throwCard = try XCTUnwrap(HostedPresentationProbe.decisionThrow)
            UIView.setAnimationsEnabled(true)
            throwCard(-120, -900)
            for _ in 0..<150 { await MountedFixture.nextFrame() }
            let values = trace.values
            let deepest = try XCTUnwrap(values.min(), "the thrown card was drawn")
            XCTAssertFalse(values.contains { $0 > 0.5 }, "The card never crosses to the other side: \(values)")
            let after = values[values.firstIndex(of: deepest)!...]
            XCTAssertGreaterThan(after.filter { $0 < -1 && $0 > deepest + 1 }.count, 3,
                                 "The card returns from the swiped side behind the stack, frame by frame, not in one jump: \(values)")
            XCTAssertEqual(values.last ?? deepest, 0, accuracy: 0.5, "It comes to rest in its back slot: \(values)")
        }
    }

    func testALoneCardSpringsBackInsteadOfGoingLater() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-home-decisions-one", "-dashboard-view-home"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("the lone card") { app.element("decision-card-\(front)") != nil }
            let trace = Trace()
            let card = front
            HostedPresentationProbe.decisionOffset = { id, x in if id == card { trace.values.append(x) } }
            defer { HostedPresentationProbe.decisionOffset = nil }
            let release = try XCTUnwrap(HostedPresentationProbe.decisionThrow)
            UIView.setAnimationsEnabled(true)
            release(-120, -900)
            for _ in 0..<150 { await MountedFixture.nextFrame() }
            let values = trace.values
            XCTAssertGreaterThan(values.min() ?? 0, -DecisionCard.threshold, "A lone card is not thrown off the stack: \(values)")
            XCTAssertFalse(values.contains { $0 > 0.5 }, "It springs back without crossing to the other side: \(values)")
            XCTAssertEqual(values.last ?? -1, 0, accuracy: 0.5, "It comes to rest in place: \(values)")
            XCTAssertNotNil(app.element("decision-card-\(front)"), "The lone card stays the front card")
        }
    }

    func testBackCardsKeepRoundedCornersWhereTheStackClipsThem() {
        let clip = DecisionStackClip(bottom: 100).path(in: CGRect(x: 0, y: 0, width: 300, height: 400))
        XCTAssertTrue(clip.contains(CGPoint(x: 150, y: 99)), "The clipped card shows down to the front card's bottom")
        XCTAssertFalse(clip.contains(CGPoint(x: 150, y: 101)), "Nothing shows below the front card's bottom")
        XCTAssertFalse(clip.contains(CGPoint(x: 0.5, y: 99.5)), "The cut keeps the card's rounded bottom-left corner")
        XCTAssertFalse(clip.contains(CGPoint(x: 299.5, y: 99.5)), "The cut keeps the card's rounded bottom-right corner")
    }
}
