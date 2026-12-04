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
            let drag = try XCTUnwrap(HostedPresentationProbe.decisionDrag)
            let release = try XCTUnwrap(HostedPresentationProbe.decisionRelease)
            drag(-120)
            UIView.setAnimationsEnabled(true)
            release(-900)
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
            let drag = try XCTUnwrap(HostedPresentationProbe.decisionDrag)
            let release = try XCTUnwrap(HostedPresentationProbe.decisionRelease)
            drag(-120)
            UIView.setAnimationsEnabled(true)
            release(-900)
            for _ in 0..<150 { await MountedFixture.nextFrame() }
            let values = trace.values
            XCTAssertGreaterThan(values.min() ?? 0, -DecisionCard.threshold, "A lone card is not thrown off the stack: \(values)")
            XCTAssertFalse(values.contains { $0 > 0.5 }, "It springs back without crossing to the other side: \(values)")
            XCTAssertEqual(values.last ?? -1, 0, accuracy: 0.5, "It comes to rest in place: \(values)")
            XCTAssertNotNil(app.element("decision-card-\(front)"), "The lone card stays the front card")
        }
    }

    private final class Heights { var latest: [String: CGFloat] = [:] }

    func testBackCardsTakeTheFrontCardsShapeSoNoneShowsBelowIt() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-dashboard-view-home"]) { app in
            let heights = Heights()
            HostedPresentationProbe.decisionCardHeight = { id, height in heights.latest[id] = height }
            defer { HostedPresentationProbe.decisionCardHeight = nil }
            try await app.activate("decision-dashboard-row")
            try await app.until("the front card") { app.element("decision-card-\(front)") != nil }
            let drag = try XCTUnwrap(HostedPresentationProbe.decisionDrag)
            let release = try XCTUnwrap(HostedPresentationProbe.decisionRelease)
            drag(-200)
            release(-900)
            let next = "dc-aaaaaaaa-0000-0000-0000-000000000002"
            try await app.until("the next card is front") { app.element("decision-card-\(next)") != nil }
            for _ in 0..<120 { await MountedFixture.nextFrame() }
            let frontHeight = try XCTUnwrap(heights.latest[next], "the front card reports its height")
            for back in [front, "dc-11111111-2222-3333-4444-555555555555"] {
                let height = try XCTUnwrap(heights.latest[back], "\(back) reports its height")
                XCTAssertEqual(height, frontHeight, accuracy: 0.5,
                               "A back card is laid out in the front card's rounded shape, so all four corners stay rounded and nothing shows below the front: \(back) \(height) vs \(frontHeight)")
            }
        }
    }
}
