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
            let recommended = app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000001-fill"]
            XCTAssertTrue(recommended.label.contains("recommended"))
            XCTAssertFalse(recommended.isSelected, "The recommendation is labelled, not pre-selected")
            keep(app, "decision-stack-\(suffix)")
            app.buttons["decision-info-dc-aaaaaaaa-0000-0000-0000-000000000001"].tap()
            let source = app.buttons["decision-source-0"]
            XCTAssertTrue(source.waitForExistence(timeout: 15), app.debugDescription)
            XCTAssertTrue(source.label.hasPrefix("Worker check-in · 3 h ago"), source.label)
            XCTAssertTrue(app.buttons["decision-source-2"].label.contains("Unavailable: the log was cleaned up"), app.debugDescription)
            keep(app, "decision-details-\(suffix)")
            app.buttons["decision-details-done"].tap()
            front.swipeLeft()
            let second = app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000002"]
            XCTAssertTrue(second.waitForExistence(timeout: 10), "a left swipe sends the card to the back: \(app.debugDescription)")
            app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000002-land"].tap()
            keep(app, "decision-selected-\(suffix)")
            app.buttons["decision-submit-dc-aaaaaaaa-0000-0000-0000-000000000002"].tap()
            XCTAssertTrue(second.waitForNonExistence(timeout: 10), "Submit answers the card: \(app.debugDescription)")
            app.buttons["decision-center-history"].tap()
            XCTAssertTrue(app.buttons["decision-history-dc-aaaaaaaa-0000-0000-0000-000000000002"].waitForExistence(timeout: 10), app.debugDescription)
            keep(app, "decision-history-\(suffix)")
        }
    }

    @MainActor
    func testDecisionChipOpensItsCardInASheet() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = launch([], dark: dark)
            defer { app.terminate() }
            let home = app.buttons["home-pinned-row"]
            XCTAssertTrue(home.waitForExistence(timeout: 30), app.debugDescription)
            home.tap()
            let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Decision'")).firstMatch
            XCTAssertTrue(chip.waitForExistence(timeout: 20), app.debugDescription)
            XCTAssertFalse(app.otherElements["decision-card-dc-11111111-2222-3333-4444-555555555555"].exists, "Chat shows a chip, not the card")
            keep(app, "decision-chip-\(dark ? "dark" : "light")")
            chip.tap()
            let option = app.buttons["decision-option-dc-11111111-2222-3333-4444-555555555555-keep"]
            XCTAssertTrue(option.waitForExistence(timeout: 20), app.debugDescription)
            option.tap()
            keep(app, "decision-chip-sheet-\(dark ? "dark" : "light")")
            app.buttons["decision-submit-dc-11111111-2222-3333-4444-555555555555"].tap()
            XCTAssertTrue(option.waitForNonExistence(timeout: 10), "Submit answers and closes the sheet: \(app.debugDescription)")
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
