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
            XCTAssertTrue(row.label.hasPrefix("3 decisions, Decisions, 2 workers waiting · oldest "), "The count reads as decisions and the waiting count follows the parked workers: \(row.label)")
            keep(app, "decision-dashboard-\(suffix)")
            row.tap()
            let front = app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001"]
            XCTAssertTrue(front.waitForExistence(timeout: 15), app.debugDescription)
            let recommended = app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000001-fill"]
            XCTAssertTrue(recommended.label.contains("recommended"))
            XCTAssertFalse(recommended.isSelected, "The recommendation is labelled, not pre-selected")
            let badge = app.staticTexts["decision-waiting-dc-aaaaaaaa-0000-0000-0000-000000000001"]
            XCTAssertTrue(badge.exists && badge.label.contains("Annotation highlight"), "A parked worker is named on the card: \(app.debugDescription)")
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
            let sheet = app.otherElements["decision-center"]
            let below = sheet.frame.maxY - second.frame.maxY
            XCTAssertLessThan(below, 60, "The Decisions sheet ends one inset below its front card, whatever the cards behind it: \(below) pt below")
            let failedBox = second.descendants(matching: .any).matching(NSPredicate(format: "label == 'Evidence image'")).firstMatch
            XCTAssertTrue(failedBox.waitForNonExistence(timeout: 10), "Evidence that cannot load leaves no empty box: \(app.debugDescription)")
            let wait = app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000002-wait"]
            let submit = app.buttons["decision-submit-dc-aaaaaaaa-0000-0000-0000-000000000002"]
            wait.tap()
            XCTAssertTrue(submit.waitForExistence(timeout: 5), "Selecting an option shows Submit: \(app.debugDescription)")
            XCTAssertTrue(wait.isSelected && second.exists, "A tap selects without sending")
            keep(app, "decision-selected-\(suffix)")
            wait.tap()
            XCTAssertTrue(submit.waitForNonExistence(timeout: 5), "A second tap clears the selection")
            let grip = second.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.12))
            grip.press(forDuration: 0.05, thenDragTo: grip.withOffset(CGVector(dx: 60, dy: 0)), withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertTrue(second.waitForExistence(timeout: 5), "A short right drag springs back without answering")
            second.swipeRight()
            XCTAssertTrue(second.waitForNonExistence(timeout: 10), "A full right swipe answers: \(app.debugDescription)")
            XCTAssertFalse(app.otherElements["decision-details"].exists, "A right swipe on a land card answers, it does not open details")
            app.buttons["decision-center-history"].tap()
            let answered = app.buttons["decision-history-dc-aaaaaaaa-0000-0000-0000-000000000002"]
            XCTAssertTrue(answered.waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertTrue(answered.label.contains("Land it") && answered.label.contains("Recommended"), "The swipe sent the recommended option: \(answered.label)")
            keep(app, "decision-history-\(suffix)")
        }
    }

    @MainActor
    func testTheRowAppearsOnAColdOpenWithoutVisitingHome() {
        let app = launch(["-dashboard-view-home", "-home-cold-open"], dark: false)
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts["Ordinary session"].waitForExistence(timeout: 20), "Cached sessions draw before the Gateway connects: \(app.debugDescription)")
        XCTAssertTrue(app.buttons["decision-dashboard-row"].waitForExistence(timeout: 20),
                      "The Decisions row loads once the Gateway connects, without opening Home: \(app.debugDescription)")
        keep(app, "decision-dashboard-cold-open")
    }

    @MainActor
    func testASingleCardHasNoLater() {
        continueAfterFailure = false
        let app = launch(["-dashboard-view-home", "-home-decisions-one"], dark: false)
        defer { app.terminate() }
        let row = app.buttons["decision-dashboard-row"]
        XCTAssertTrue(row.waitForExistence(timeout: 30), app.debugDescription)
        row.tap()
        let card = app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001"]
        XCTAssertTrue(card.waitForExistence(timeout: 15), app.debugDescription)
        let home = card.frame
        card.swipeLeft()
        for _ in 0..<8 {
            XCTAssertTrue(card.exists && card.frame.minX > home.minX - 150,
                          "A left swipe on a lone card does not throw it off the stack; it resists and stays in view: \(card.exists ? "\(card.frame)" : "gone")")
            usleep(50_000)
        }
        let settled = NSPredicate { _, _ in abs(card.frame.minX - home.minX) < 1 }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: settled, object: nil)], timeout: 5), .completed,
                       "A lone card springs back into place after a left swipe: \(card.frame) vs \(home)")
        XCTAssertTrue(app.buttons["decision-option-dc-aaaaaaaa-0000-0000-0000-000000000001-fill"].isHittable, "The lone card stays the front card")
        keep(app, "decision-single-card-after-swipe")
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
            XCTAssertFalse(app.staticTexts["decision-waiting-dc-11111111-2222-3333-4444-555555555555"].exists, "Nothing parked, no waiting badge")
            let loaded = app.descendants(matching: .any).matching(identifier: "decision-evidence-loaded")
            XCTAssertTrue(loaded.firstMatch.waitForExistence(timeout: 10), "The evidence images load: \(app.debugDescription)")
            XCTAssertEqual(loaded.count, 2, "Both evidence images load")
            let card = app.otherElements["decision-card-dc-11111111-2222-3333-4444-555555555555"]
            card.swipeLeft()
            card.swipeRight()
            XCTAssertTrue(option.waitForExistence(timeout: 5), "A card opened from chat ignores swipes; only Submit answers: \(app.debugDescription)")
            XCTAssertFalse(app.buttons["decision-submit-dc-11111111-2222-3333-4444-555555555555"].exists, "A swipe does not choose an option")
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
