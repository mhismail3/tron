import XCTest

final class ComputerHandoffUITests: XCTestCase {
    @MainActor
    func testTakeOverTapAndHandBackUseDisplayedCapture() {
        continueAfterFailure = false
        let app = launch()
        defer { app.terminate() }
        openComputer(app).tap()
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
        XCTAssertTrue(app.staticTexts["Handed back to Tron."].waitForExistence(timeout: 5), app.debugDescription)
        keep(app, "computer-handoff-handed-back")
        app.buttons["computer-handoff.done"].tap()
        XCTAssertTrue(app.buttons["computer-handoff.open"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(log.label.hasSuffix("computer.handoff.end(reason=handBack)"), log.label)
    }

    @MainActor
    func testUnknownInputIsNotRetried() {
        continueAfterFailure = false
        let app = launch(unknown: true)
        defer { app.terminate() }
        openComputer(app).tap()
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
        XCTAssertFalse(app.buttons["computer-handoff.open"].waitForExistence(timeout: 3), app.debugDescription)
        keep(app, "computer-handoff-not-ready")
    }

    @MainActor
    func testHandBackWhileStartingEndsOnceAsHandBack() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-slow-start"])
        defer { app.terminate() }
        openComputer(app).tap()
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
        openComputer(app).tap()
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
        openComputer(app).tap()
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
        openComputer(app).tap()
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
        reopenComputer(app).tap()
        XCTAssertTrue(app.images["Mac window"].waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(log.label.components(separatedBy: "computer.handoff.start").count - 1, 2, log.label)
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.end(reason=handBack)", timeout: 10), app.debugDescription)
    }

    @MainActor
    func testTheComputerViewerShowsTheOfferReadOnlyUntilTakeOver() {
        continueAfterFailure = false
        let app = launch()
        defer { app.terminate() }
        let takeOver = openComputer(app)
        let viewing = app.images["Mac window, view only"]
        XCTAssertTrue(viewing.waitForExistence(timeout: 15), app.debugDescription)
        keep(app, "computer-handoff-viewing")
        viewing.tap()
        XCTAssertTrue(app.staticTexts["Take Over to control the Mac."].waitForExistence(timeout: 5), app.debugDescription)
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertFalse(log.label.contains("computer.handoff.input"), log.label)
        XCTAssertFalse(app.buttons["Hand Back"].exists)
        takeOver.tap()
        XCTAssertTrue(app.images["Mac window"].waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(app.buttons["Hand Back"].exists)
        XCTAssertFalse(app.buttons["computer-handoff.take-over"].exists)
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(app.staticTexts["Handed back to Tron."].waitForExistence(timeout: 10), app.debugDescription)
    }

    @MainActor
    func testHandBackAfterControlAlreadyEndedSaysSoInsteadOfClaimingSuccess() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-end-lost"])
        defer { app.terminate() }
        openComputer(app).tap()
        XCTAssertTrue(app.images["Mac window"].waitForExistence(timeout: 15), app.debugDescription)
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(app.staticTexts["Control had already ended. Check the chat."].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(app.staticTexts["Handed back to Tron."].exists)
        keep(app, "computer-handoff-end-lost")
    }

    @MainActor
    func testHandBackDuringATapWaitsForItsResultThenHandsBackOnce() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-slow-input"])
        defer { app.terminate() }
        openComputer(app).tap()
        let frame = app.images["Mac window"]
        XCTAssertTrue(frame.waitForExistence(timeout: 15), app.debugDescription)
        frame.tap()
        XCTAssertTrue(app.staticTexts["Sending…"].waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Hand Back"].tap()
        frame.tap()
        XCTAssertTrue(app.staticTexts["Handed back to Tron."].waitForExistence(timeout: 15), app.debugDescription)
        let rpcLog = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(waitFor(rpcLog, containing: "computer.handoff.end(reason=handBack)", timeout: 5), rpcLog.label)
        let log = rpcLog.label
        XCTAssertEqual(log.components(separatedBy: "computer.handoff.input(").count - 1, 1, log)
        XCTAssertEqual(log.components(separatedBy: "computer.handoff.end(").count - 1, 1, log)
        XCTAssertLessThan(log.range(of: "computer.handoff.input(")!.lowerBound, log.range(of: "computer.handoff.end(reason=handBack)")!.lowerBound, log)
    }

    @MainActor
    func testStopSupersedesAHandBackWaitingOnATap() {
        continueAfterFailure = false
        let app = launch(extra: ["-computer-handoff-slow-input"])
        defer { app.terminate() }
        openComputer(app).tap()
        let frame = app.images["Mac window"]
        XCTAssertTrue(frame.waitForExistence(timeout: 15), app.debugDescription)
        frame.tap()
        XCTAssertTrue(app.staticTexts["Sending…"].waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(app.staticTexts["Handing back after the last tap…"].waitForExistence(timeout: 4), app.debugDescription)
        app.buttons["Stop"].tap()
        XCTAssertTrue(app.staticTexts["Stopped. The last tap may have been sent."].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.staticTexts["Sent. Updating the screen…"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Stopped. The last tap may have been sent."].exists, app.debugDescription)
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"].label
        XCTAssertTrue(log.contains("computer.handoff.end(reason=stop)"), log)
        XCTAssertFalse(log.contains("reason=handBack"), log)
    }

    @MainActor
    func testAWaitingOfferOpensItsSheetOnceWithoutTakingOver() {
        continueAfterFailure = false
        let app = launch()
        defer { app.terminate() }
        let takeOver = openComputer(app)
        XCTAssertTrue(app.images["Mac window, view only"].waitForExistence(timeout: 15), app.debugDescription)
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertFalse(log.label.contains("computer.handoff.start"), log.label)
        keep(app, "computer-handoff-auto-presented")
        app.staticTexts["Computer"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        XCTAssertTrue(takeOver.waitForNonExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(takeOver.waitForExistence(timeout: 4), "a dismissed offer is not presented again")
        let open = app.buttons["computer-handoff.open"]
        XCTAssertTrue(open.waitForExistence(timeout: 10), app.debugDescription)
        keep(app, "computer-handoff-dismissed")
        _ = reopenComputer(app)
        XCTAssertFalse(log.label.contains("computer.handoff.start"), log.label)
    }

    @MainActor
    func testHandBackKeepsTheLastViewReadOnlyUntilTheAppLeaves() {
        continueAfterFailure = false
        let app = launch()
        defer { app.terminate() }
        openComputer(app).tap()
        let window = app.images["Mac window"]
        XCTAssertTrue(window.waitForExistence(timeout: 15), app.debugDescription)
        window.tap()
        let log = app.staticTexts["fixture.computer-handoff.rpc-log"]
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.input", timeout: 10), app.debugDescription)
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(app.staticTexts["Handed back to Tron."].waitForExistence(timeout: 10), app.debugDescription)
        let last = app.images["Mac window, last view"]
        XCTAssertTrue(last.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Last view · not live"].exists, app.debugDescription)
        keep(app, "computer-handoff-last-view")
        last.tap()
        XCTAssertTrue(waitFor(log, containing: "computer.handoff.end(reason=handBack)", timeout: 5), log.label)
        XCTAssertEqual(log.label.components(separatedBy: "computer.handoff.input(").count - 1, 1, log.label)
        XCTAssertTrue(log.label.hasSuffix("computer.handoff.end(reason=handBack)"), log.label)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackgroundSuspended, timeout: 10) || app.wait(for: .runningBackground, timeout: 5))
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
        XCTAssertTrue(log.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(last.exists, "leaving the app drops the last view")
        XCTAssertFalse(app.images["Mac window"].exists, "leaving the app drops the last view")
        XCTAssertEqual(log.label.components(separatedBy: "computer.handoff.input(").count - 1, 1, "tapping the last view sent nothing: \(log.label)")
    }

    @MainActor
    private func openComputer(_ app: XCUIApplication) -> XCUIElement {
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 30), "a waiting offer opens its sheet by itself: \(app.debugDescription)")
        return takeOver
    }

    @MainActor
    private func reopenComputer(_ app: XCUIApplication) -> XCUIElement {
        let open = app.buttons["computer-handoff.open"]
        XCTAssertTrue(open.waitForExistence(timeout: 30), app.debugDescription)
        open.tap()
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 10), app.debugDescription)
        return takeOver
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
