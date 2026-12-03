import XCTest

final class ChatSelectionUITests: XCTestCase {
    @MainActor
    func testKeyboardUpLongPressSelectsWithoutMovingTheChatAndAnnotates() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-tool-transcript",
                               "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        defer { app.terminate() }
        let home = app.buttons["home-pinned-row"]
        XCTAssertTrue(home.waitForExistence(timeout: 30), app.debugDescription)
        home.tap()
        let composer = app.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 30), app.debugDescription)
        composer.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 10), app.debugDescription)
        let text = assistantReply(app, containing: "Saving what you said")
        XCTAssertTrue(text.waitForExistence(timeout: 10), app.debugDescription)
        sleep(2)
        let before = text.frame
        let keyboardBefore = keyboard.frame
        attach(app, "before")
        text.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).press(forDuration: 1.2)
        attach(app, "after-press")
        let annotate = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Annotate'")).firstMatch
        XCTAssertTrue(annotate.waitForExistence(timeout: 5), "The press offers Annotate: \(app.debugDescription)")
        XCTAssertTrue(keyboard.exists, "The composer keeps the keyboard")
        XCTAssertEqual(keyboard.frame, keyboardBefore, "The keyboard does not move")
        XCTAssertEqual(text.frame.minY, before.minY, accuracy: 0.5, "The pressed text does not move")
        XCTAssertEqual(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Annotate'")).count, 1,
                       "One selection menu: \(app.debugDescription)")
        annotate.tap()
        XCTAssertTrue(app.otherElements["chat.annotation.bubble"].waitForExistence(timeout: 5), app.debugDescription)
        attach(app, "annotating")
    }

    @MainActor
    private func attach(_ app: XCUIApplication, _ name: String) {
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = name
        capture.lifetime = .keepAlways
        add(capture)
    }
}
