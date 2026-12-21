import XCTest

final class ComputerHandoffUITests: XCTestCase {
    @MainActor
    func testTakeOverTapAndHandBackUseDisplayedCapture() {
        continueAfterFailure = false
        let app = launch()
        defer { app.terminate() }
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), app.debugDescription)
        takeOver.tap()
        let frame = app.images["Mac window"]
        XCTAssertTrue(frame.waitForExistence(timeout: 15), app.debugDescription)
        keep(app, "computer-handoff-frame")
        frame.tap()
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.input", timeout: 10), app.debugDescription)
        let capturedLog = log.label
        XCTAssertTrue(capturedLog.contains("computer.handoff.start"), capturedLog)
        XCTAssertTrue(capturedLog.contains("computer.handoff.frame"), capturedLog)
        let inputCapture = capturedLog.components(separatedBy: "computer.handoff.input(kind=tap,capture=")
            .dropFirst().first.map { String($0.prefix(while: { $0 != ")" })) } ?? ""
        XCTAssertFalse(inputCapture.isEmpty, capturedLog)
        XCTAssertTrue(capturedLog.contains("computer.handoff.frame(capture=\(inputCapture))"), capturedLog)
        keep(app, "computer-handoff-after-tap")
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(app.buttons["Hand Back"].waitForNonExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.end", timeout: 10), app.debugDescription)
        XCTAssertTrue(takeOver.isHittable, app.debugDescription)
        XCTAssertTrue(log.label.hasSuffix("computer.handoff.end(reason=handBack)"), log.label)
    }

    @MainActor
    func testUnknownInputIsNotRetried() {
        continueAfterFailure = false
        let app = launch(unknown: true)
        defer { app.terminate() }
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), app.debugDescription)
        takeOver.tap()
        let frame = app.images["Mac window"]
        XCTAssertTrue(frame.waitForExistence(timeout: 15), app.debugDescription)
        keep(app, "computer-handoff-unknown-frame")
        frame.tap()
        let message = app.staticTexts["May have been sent. Check the screen; do not resend."]
        XCTAssertTrue(message.waitForExistence(timeout: 10), app.debugDescription)
        keep(app, "computer-handoff-unknown-message")
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.input", timeout: 10), app.debugDescription)
        let inputCount = log.label.components(separatedBy: "computer.handoff.input(").count - 1
        XCTAssertEqual(inputCount, 1, log.label)
        XCTAssertFalse(message.label.isEmpty)
    }

    @MainActor
    private func launch(unknown: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-tron-computer-handoff-fixture"] + (unknown ? ["-computer-handoff-unknown"] : [])
            + ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        return app
    }

    @MainActor
    private func waitFor(_ element: XCUIElement, containing value: String, timeout: TimeInterval) -> Bool {
        let predicate = NSPredicate(format: "label CONTAINS %@", value)
        return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: element)], timeout: timeout) == .completed
    }

    @MainActor
    private func keep(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
