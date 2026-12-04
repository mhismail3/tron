import XCTest

final class DecisionCenterUITests: XCTestCase {
    @MainActor
    private func launch(_ extra: [String], dark: Bool) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-themeColor", "burgundy",
                               "-AppleLanguages", "(en)", "-AppleLocale", "en_US"] + extra + (dark ? ["-home-dark"] : [])
        app.launch()
        return app
    }

    @MainActor
    func testDecisionCenterStackDetailsAndHistory() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = launch(["-dashboard-view-home"], dark: dark)
            defer { app.terminate() }
            let suffix = dark ? "dark" : "light"
            let row = app.buttons["decision-dashboard-row"]
            XCTAssertTrue(row.waitForExistence(timeout: 30), app.debugDescription)
            XCTAssertTrue(row.label.hasPrefix("3, Decisions, 1 worker waiting · oldest "), row.label)
            keep(app, "decision-dashboard-\(suffix)")
            row.tap()
            let front = app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001"]
            XCTAssertTrue(front.waitForExistence(timeout: 15), app.debugDescription)
            XCTAssertTrue(app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000001-fill"].label.contains("recommended"))
            keep(app, "decision-stack-\(suffix)")
            app.buttons["decision-info-dc-aaaaaaaa-0000-0000-0000-000000000001"].tap()
            XCTAssertTrue(app.staticTexts["Worker check-in · 3 h ago"].waitForExistence(timeout: 15), app.debugDescription)
            XCTAssertTrue(app.staticTexts["Unavailable: the log was cleaned up"].exists)
            keep(app, "decision-details-\(suffix)")
            app.buttons["decision-details-close"].tap()
            front.swipeLeft()
            let second = app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000002"]
            XCTAssertTrue(second.waitForExistence(timeout: 10), "a left swipe sends the card to the back: \(app.debugDescription)")
            app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000002-land"].tap()
            XCTAssertTrue(app.segmentedControls.buttons["Open 2"].waitForExistence(timeout: 10), "the answer leaves two open: \(app.debugDescription)")
            app.segmentedControls.buttons["History"].tap()
            XCTAssertTrue(app.buttons["decision-history-dc-aaaaaaaa-0000-0000-0000-000000000002"].waitForExistence(timeout: 10), app.debugDescription)
            keep(app, "decision-history-\(suffix)")
        }
    }

    @MainActor
    func testInlineDecisionCardAnswersInChat() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = launch([], dark: dark)
            defer { app.terminate() }
            let home = app.buttons["home-pinned-row"]
            XCTAssertTrue(home.waitForExistence(timeout: 30), app.debugDescription)
            home.tap()
            let option = app.buttons["decision-option-dc-11111111-2222-3333-4444-555555555555-split"]
            XCTAssertTrue(option.waitForExistence(timeout: 20), app.debugDescription)
            keep(app, "decision-inline-\(dark ? "dark" : "light")")
            option.tap()
            XCTAssertTrue(app.staticTexts["Answered: Split"].waitForExistence(timeout: 10), app.debugDescription)
            keep(app, "decision-inline-answered-\(dark ? "dark" : "light")")
        }
    }

    @MainActor
    private func keep(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
