import XCTest

final class TronIntegrationSheetsUITests: XCTestCase {
    @MainActor
    private func launch(scenario: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-tron-integrations-fixture", "-integrations-scenario", scenario,
                               "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        return app
    }

    @MainActor
    func testRetryConnectionRecoversUnreachableDetails() {
        continueAfterFailure = false
        let app = launch(scenario: "connection-unreachable")
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Mac unreachable")).firstMatch.waitForExistence(timeout: 30), app.debugDescription)
        let retry = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Retry Connection")).firstMatch
        XCTAssertTrue(retry.exists, app.debugDescription)
        keepScreenshot(app, name: "connection-unreachable-retry-available")
        retry.tap()
        XCTAssertTrue(app.otherElements["Connection status: Connected"].waitForExistence(timeout: 30)
            || app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Connection status: Connected")).firstMatch.exists,
            "Retry must interrupt the parked delay and admit a replacement socket: \(app.debugDescription)")
        XCTAssertFalse(retry.exists)
        keepScreenshot(app, name: "connection-unreachable-recovered")
    }

    @MainActor
    func testEstablishedSocketLossThenOpenTimeoutsBecomeUnreachable() {
        continueAfterFailure = false
        let app = launch(scenario: "connection-loss-unreachable")
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Connected")).firstMatch.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Mac unreachable")).firstMatch.waitForExistence(timeout: 30), app.debugDescription)
        keepScreenshot(app, name: "established-loss-unreachable-simulator")
    }

    @MainActor
    func testSecondaryRecoverySurvivesBackgroundAndResetsOnlyOnRetryOrSuccess() {
        continueAfterFailure = false
        let app = launch(scenario: "connection-secondary")
        defer { app.terminate() }
        let state = app.staticTexts["secondary-state"]
        func waitLabel(_ element: XCUIElement, _ value: String, timeout: TimeInterval = 10) {
            let predicate = NSPredicate(format: "label == %@", value)
            XCTAssertTrue(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: element)], timeout: timeout) == .completed, app.debugDescription)
        }
        waitLabel(state, "connected")
        let primary = app.staticTexts["primary-state"].label
        let lastConnected = app.staticTexts["secondary-last-connected"].label
        XCTAssertTrue(lastConnected.hasPrefix("last connected "))
        app.buttons["Lose secondary"].tap()
        waitLabel(state, "offline")
        waitLabel(app.staticTexts["secondary-delay"], "wait 300.0")
        XCTAssertEqual(app.staticTexts["secondary-last-connected"].label, lastConnected)
        XCUIDevice.shared.press(.home)
        app.activate()
        waitLabel(state, "offline")
        let waits = app.staticTexts["secondary-waits"]
        func waitFirstDelay(_ value: String) {
            let predicate = NSPredicate(format: "label BEGINSWITH %@", value)
            XCTAssertTrue(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: waits)], timeout: 30) == .completed, app.debugDescription)
        }
        waitFirstDelay("300.0,")
        XCTAssertEqual(app.staticTexts["secondary-last-connected"].label, lastConnected)
        XCTAssertEqual(app.staticTexts["primary-state"].label, primary)
        app.buttons["Retry secondary"].tap()
        waitFirstDelay("2.0,")
        app.buttons["Restore secondary"].tap()
        waitLabel(state, "connected")
        XCTAssertEqual(app.staticTexts["primary-state"].label, primary)
        XCTAssertNotEqual(app.staticTexts["secondary-last-connected"].label, lastConnected)
        app.buttons["Lose secondary"].tap()
        waitFirstDelay("2.0,")
        keepScreenshot(app, name: "secondary-recovery-reset-simulator")
    }

    @MainActor
    func testArtifactViewerSharesThePageOrSaysWhyNot() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-base-url", "https://127.0.0.1:9",
                               "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        defer { app.terminate() }
        let failed = NSPredicate(format: "label BEGINSWITH %@", "The page could not")
        app.buttons["Artifacts"].tap()
        let row = app.buttons["artifact-row-usage-dashboard"]
        XCTAssertTrue(row.waitForExistence(timeout: 30), app.debugDescription)
        row.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "The page could not be opened")).firstMatch.waitForExistence(timeout: 30)
            || app.otherElements.containing(failed).firstMatch.exists, app.debugDescription)
        app.buttons["More"].tap()
        XCTAssertTrue(app.buttons["Open in Safari"].waitForExistence(timeout: 10), app.debugDescription)
        app.buttons["Share"].tap()
        let shared = NSPredicate(format: "label BEGINSWITH %@", "The page could not be shared")
        XCTAssertTrue(app.staticTexts.containing(shared).firstMatch.waitForExistence(timeout: 30)
            || app.otherElements.containing(shared).firstMatch.exists, "The share failure is shown, never silent: \(app.debugDescription)")
    }

    @MainActor
    private func keepScreenshot(_ app: XCUIApplication, name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
