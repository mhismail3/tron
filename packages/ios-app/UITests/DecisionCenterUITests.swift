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
            let app = launch([], dark: dark)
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
            XCTAssertTrue(app.buttons["decision-step-copy-0"].exists && app.buttons["decision-step-copy-1"].exists && app.buttons["decision-steps-copy-all"].exists,
                          "Each step command has its own Copy, and Copy all: \(app.debugDescription)")
            XCTAssertFalse(app.buttons["decision-step-copy-2"].exists, "A step without a command has no Copy")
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
    func testATasteCardSaysItNeedsAPickAndARightSwipeNeitherAnswersNorOpensDetails() {
        let app = launch([], dark: false)
        defer { app.terminate() }
        let row = app.buttons["decision-dashboard-row"]
        XCTAssertTrue(row.waitForExistence(timeout: 30), app.debugDescription)
        row.tap()
        let taste = app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001"]
        XCTAssertTrue(taste.waitForExistence(timeout: 15), app.debugDescription)
        taste.swipeRight()
        XCTAssertFalse(app.otherElements["decision-details"].waitForExistence(timeout: 3), "A right swipe on a taste card does not open details")
        XCTAssertTrue(taste.exists && taste.isHittable, "A right swipe on a taste card does not answer it: \(app.debugDescription)")
        XCTAssertFalse(app.buttons["decision-submit-dc-aaaaaaaa-0000-0000-0000-000000000001"].exists, "A right swipe on a taste card does not choose an option")
        let chip = taste.descendants(matching: .any)["decision-taste-dc-aaaaaaaa-0000-0000-0000-000000000001"]
        XCTAssertTrue(chip.exists && chip.label == "Your call", "A taste card says it is your call: \(app.debugDescription)")
    }

    @MainActor
    func testTheRowAppearsWhenTheDashboardMountsBeforeTheGatewayConnects() {
        let app = launch(["-home-mount-before-connect"], dark: false)
        defer { app.terminate() }
        XCTAssertTrue(app.buttons["decision-dashboard-row"].waitForExistence(timeout: 20),
                      "The Decisions row loads once the Gateway connects, without opening Home: \(app.debugDescription)")
        keep(app, "decision-dashboard-cold-open")
    }

    @MainActor
    func testDecisionChipOpensItsCardInASheet() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = launch([], dark: dark)
            defer { app.terminate() }
            let home = app.buttons["dashboard.menu"]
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
            XCTAssertFalse(loaded.firstMatch.waitForExistence(timeout: 3), "The card face shows no evidence; it lives in details: \(app.debugDescription)")
            keep(app, "decision-face-\(dark ? "dark" : "light")")
            app.buttons["decision-info-dc-11111111-2222-3333-4444-555555555555"].tap()
            XCTAssertTrue(loaded.firstMatch.waitForExistence(timeout: 10), "The details sheet loads the evidence images: \(app.debugDescription)")
            XCTAssertEqual(loaded.count, 2, "Both evidence images load in details")
            keep(app, "decision-face-details-\(dark ? "dark" : "light")")
            loaded.element(boundBy: 0).tap()
            let close = app.buttons["Close"]
            XCTAssertTrue(close.waitForExistence(timeout: 10), "Tapping evidence opens it full size: \(app.debugDescription)")
            XCTAssertTrue(app.staticTexts["Evidence 1 of 2"].exists, "The viewer pages through the card's images: \(app.debugDescription)")
            keep(app, "decision-evidence-viewer-\(dark ? "dark" : "light")")
            close.tap()
            XCTAssertTrue(close.waitForNonExistence(timeout: 10), "Close returns to the details: \(app.debugDescription)")
            let video = app.buttons["decision-evidence-video"].firstMatch
            XCTAssertTrue(video.waitForExistence(timeout: 10), "The video evidence loads its first frame: \(app.debugDescription)")
            for _ in 0..<4 where !video.isHittable { app.swipeUp() }
            keep(app, "decision-video-tile-\(dark ? "dark" : "light")")
            video.tap()
            let player = app.buttons.matching(NSPredicate(format: "label IN {'Close', 'Done', 'Dismiss'}")).firstMatch
            XCTAssertTrue(player.waitForExistence(timeout: 10), "Tapping the video opens the system player: \(app.debugDescription)")
            keep(app, "decision-video-player-\(dark ? "dark" : "light")")
            player.tap()
            XCTAssertTrue(video.waitForExistence(timeout: 10), "Dismissing the player returns to the details: \(app.debugDescription)")
            app.buttons["decision-details-done"].tap()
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
