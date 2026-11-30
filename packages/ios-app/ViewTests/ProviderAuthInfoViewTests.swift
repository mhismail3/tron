import XCTest
@testable import TronMobile

@MainActor
final class ProviderAuthInfoViewTests: ShuffledTestCase {
    func testConfiguredProviderOpensDetailsOnlyFromItsRoundInfoButton() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-ui-providers"]) { app in
            try await app.until("the configured providers") { app.button("Details for OpenAI Codex") != nil }
            let info = try XCTUnwrap(app.button("Details for OpenAI Codex")).accessibilityFrame
            let name = try XCTUnwrap(app.staticText("OpenAI Codex"), "The provider's name is its own text, not part of a row button").accessibilityFrame
            let shot = XCTAttachment(image: app.render())
            shot.name = "providers-info-button"; shot.lifetime = .keepAlways; add(shot)
            XCTAssertLessThanOrEqual(info.width, 48, "Details is a round button, not the whole row: \(info)")
            XCTAssertEqual(info.width, info.height, accuracy: 1, "Details is a round button: \(info)")
            XCTAssertFalse(MountedFixture.elements(in: app.top).contains {
                $0.accessibilityTraits.contains(.button) && $0.accessibilityFrame.contains(CGPoint(x: name.midX, y: name.midY))
            }, "Tapping the row's name opens nothing")
            try await app.activate("Details for OpenAI Codex")
            try await app.until("the provider's details") { app.window.rootViewController?.presentedViewController != nil }
        }
    }

    func testInfoLinksStayBesideAPendingManualCodePrompt() async throws {
        try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "provider-info-code"]) { app in
            try await app.activate("Sign in to Fixture OAuth")
            try await app.until("the manual code prompt is shown") { app.element("Fixture code") != nil }
            XCTAssertNotNil(app.staticText("Open the authorization page, approve access, then paste the code shown."), app.tree())
            XCTAssertNotNil(app.button("Fixture authorization"), app.tree())
        }
    }
}
