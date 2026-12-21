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
    func testTakeOverAppearsOnlyOnceTheOfferIsReady() {
        let app = launch(extra: ["-computer-handoff-not-ready"])
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts["Computer hand-off fixture"].waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertFalse(app.buttons["computer-handoff.take-over"].waitForExistence(timeout: 3), app.debugDescription)
        keep(app, "computer-handoff-not-ready")
    }

    @MainActor
    func testHandBackWhileStartingEndsOnceAsHandBack() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-slow-start"])
        defer { app.terminate() }
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), app.debugDescription)
        takeOver.tap()
        let handBack = app.buttons["Hand Back"]
        XCTAssertTrue(handBack.waitForExistence(timeout: 5), app.debugDescription)
        handBack.tap()
        keep(app, "computer-handoff-handing-back")
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.end", timeout: 15), app.debugDescription)
        XCTAssertTrue(handBack.waitForNonExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(log.label, "computer.handoff.start,computer.handoff.end(reason=handBack)")
    }

    @MainActor
    func testRemoteCancelMasksTheFrameAtTheFirstFailedRefresh() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-revoked"])
        defer { app.terminate() }
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), app.debugDescription)
        takeOver.tap()
        let frame = app.images["Mac window"]
        XCTAssertTrue(frame.waitForExistence(timeout: 15), app.debugDescription)
        frame.tap()
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.input", timeout: 10), app.debugDescription)
        XCTAssertTrue(frame.waitForNonExistence(timeout: 3), app.debugDescription)
        XCTAssertFalse(log.label.contains("computer.handoff.end"), log.label)
        XCTAssertTrue(app.buttons["Stop"].isEnabled, app.debugDescription)
        keep(app, "computer-handoff-masked")
    }

    @MainActor
    func testViewOnlyFrameRefusesTapsButKeepsStop() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-view-only"])
        defer { app.terminate() }
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), app.debugDescription)
        takeOver.tap()
        let frame = app.images["Mac window"]
        XCTAssertTrue(frame.waitForExistence(timeout: 15), app.debugDescription)
        frame.tap()
        XCTAssertTrue(app.staticTexts["View only: Tron can't find the page area here."].waitForExistence(timeout: 5), app.debugDescription)
        keep(app, "computer-handoff-view-only")
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertFalse(log.label.contains("computer.handoff.input"), log.label)
        app.buttons["Stop"].tap()
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.end(reason=stop)", timeout: 10), app.debugDescription)
    }

    @MainActor
    func testLeavingTheAppForASecondFactorSendsNoStopAndTakeOverResumesExplicitly() {
        continueAfterFailure = false
        let app = launch()
        defer { app.terminate() }
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), app.debugDescription)
        takeOver.tap()
        XCTAssertTrue(app.images["Mac window"].waitForExistence(timeout: 15), app.debugDescription)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackgroundSuspended, timeout: 10) || app.wait(for: .runningBackground, timeout: 5))
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(log.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(log.label.contains("computer.handoff.end"), log.label)
        keep(app, "computer-handoff-after-app-switch")
        XCTAssertFalse(app.images["Mac window"].exists, "leaving the app drops the frame")
        XCTAssertTrue(takeOver.waitForExistence(timeout: 10), app.debugDescription)
        takeOver.tap()
        XCTAssertTrue(app.images["Mac window"].waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(log.label.components(separatedBy: "computer.handoff.start").count - 1, 2, log.label)
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.end(reason=handBack)", timeout: 10), app.debugDescription)
    }

    @MainActor
    private func launch(unknown: Bool = false, extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-tron-computer-handoff-fixture"] + (unknown ? ["-computer-handoff-unknown"] : []) + extra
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
