import Foundation
import XCTest

@MainActor
final class RealGatewayHandoffUITests: XCTestCase {
    func testRealGatewayComputerHandoffRoundTrip() throws {
        let app = try pairedApp()
        defer { app.terminate() }
        newChat(app)
        send(app, "COMPUTER-HANDOFF-E2E native synthetic target only")
        handOffAndReturn(app, name: "native", appSwitch: true)
        XCTAssertTrue(shows(app, "Synthetic handoff returned").waitForExistence(timeout: 45), "The agent did not continue after hand back: \(app.debugDescription)")
    }

    func testRealGatewayHomeHandoff() throws {
        let app = try pairedApp()
        defer { app.terminate() }
        openHome(app)
        send(app, "COMPUTER-HANDOFF-E2E home synthetic target only")
        closeApprovalsReview(app)
        handOffAndReturn(app, name: "home", appSwitch: false)
        XCTAssertTrue(shows(app, "Synthetic handoff returned").waitForExistence(timeout: 45), "Home did not continue after hand back: \(app.debugDescription)")
    }

    func testRealGatewayWorkerHandoff() throws {
        let app = try pairedApp()
        defer { app.terminate() }
        openHome(app)
        send(app, "COMPUTER-HANDOFF-E2E worker synthetic target only")
        closeApprovalsReview(app)
        XCTAssertTrue(shows(app, "Home delegated the hand-off worker").waitForExistence(timeout: 90), app.debugDescription)
        let manage = app.buttons["session-context-button"]
        XCTAssertTrue(manage.waitForExistence(timeout: 30), app.debugDescription)
        manage.tap()
        tapWhenReady(app.descendants(matching: .any)["home-manage-tasks"], app)
        tapWhenReady(app.descendants(matching: .any)["home-task-handoff-worker"], app)
        tapWhenReady(app.buttons["home-task-open-session"], app)
        handOffAndReturn(app, name: "worker", appSwitch: false)
        let back = app.buttons["chevron.left"]
        XCTAssertTrue(back.waitForExistence(timeout: 30), app.debugDescription)
        back.tap()
        for done in ["home-sheet-done-task", "home-sheet-done-tasks", "home-sheet-done-manage"] where app.buttons[done].waitForExistence(timeout: 5) {
            app.buttons[done].tap()
        }
        openHome(app)
        XCTAssertTrue(shows(app, "Task finished: Hand-off worker").waitForExistence(timeout: 90), "The worker did not report after hand back: \(app.debugDescription)")
        keep(app, "realgw-worker-finished")
    }

    func testRealGatewayChromeHandoff() throws {
        let app = try pairedApp()
        defer { app.terminate() }
        newChat(app)
        send(app, "COMPUTER-HANDOFF-E2E chrome synthetic tab only")
        dismissPreview(app)
        let claim = app.buttons["computer-handoff.claim"]
        XCTAssertTrue(claim.waitForExistence(timeout: 30), app.debugDescription)
        keep(app, "realgw-chrome-chat")
        tapWhenReady(claim, app)
        controlAndReturn(app, name: "chrome", appSwitch: false)
        XCTAssertTrue(shows(app, "Chrome hand-off returned").waitForExistence(timeout: 45), "The agent did not continue after hand back: \(app.debugDescription)")
    }

    func testRealGatewayDecisionHandoff() throws {
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let app = try pairedApp()
        defer { app.terminate() }
        newChat(app)
        send(app, "COMPUTER-HANDOFF-E2E decision Let me take over the synthetic window, then continue when I hand back.")
        dismissPreview(app)
        tapWhenReady(app.buttons["chevron.left"], app)
        tapWhenReady(app.buttons["decision-dashboard-row"], app)
        let claim = app.buttons["decision-take-over"]
        XCTAssertTrue(claim.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision-option-'")).firstMatch.exists)
        keep(app, "realgw-decision-request")
        tapWhenReady(claim, app)
        controlAndReturn(app, name: "decision", appSwitch: false)
        let sessions = URL(fileURLWithPath: try XCTUnwrap(fixture.agentDirectory)).appendingPathComponent("sessions")
        XCTAssertTrue(waitUntil(60) {
            let files = FileManager.default.enumerator(at: sessions, includingPropertiesForKeys: nil)?.allObjects as? [URL] ?? []
            return files.contains { $0.pathExtension == "jsonl" && ((try? String(contentsOf: $0, encoding: .utf8))?.contains("Decision hand-off returned") ?? false) }
        }, "The agent did not continue after hand back")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision-info-'")).firstMatch.waitForNonExistence(timeout: 60),
            "The invitation must retire without a second answer: \(app.debugDescription)")
        keep(app, "realgw-decision-returned")
    }

    func testRealGatewayApprovalWithoutHandoff() throws {
        let app = try pairedApp()
        defer { app.terminate() }
        newChat(app)
        send(app, "COMPUTER-HANDOFF-E2E approval Ask before access. No computer control.")
        XCTAssertTrue(shows(app, "Workspace decision ready.").waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertFalse(app.buttons["computer-handoff.claim"].exists)
        tapWhenReady(app.buttons["chevron.left"], app)
        tapWhenReady(app.buttons["decision-dashboard-row"], app)
        let option = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision-option-' AND identifier ENDSWITH '-decline'")).firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertFalse(app.buttons["decision-take-over"].exists)
        XCTAssertFalse(app.buttons["computer-handoff.take-over"].exists)
        keep(app, "realgw-approval-only")
        tapWhenReady(option, app)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision-submit-'")).firstMatch.waitForExistence(timeout: 10))
    }

    private func dismissPreview(_ app: XCUIApplication) {
        let take = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(take.waitForExistence(timeout: 120), app.debugDescription)
        XCTAssertTrue(app.images["Mac window, view only"].waitForExistence(timeout: 30), app.debugDescription)
        app.staticTexts["Computer"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        XCTAssertTrue(take.waitForNonExistence(timeout: 10), app.debugDescription)
    }

    private func waitUntil(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        return condition()
    }

    private func handOffAndReturn(_ app: XCUIApplication, name: String, appSwitch: Bool) {
        XCTAssertTrue(app.buttons["computer-handoff.take-over"].waitForExistence(timeout: 120), "No offer opened its sheet: \(app.debugDescription)")
        XCTAssertTrue(app.images["Mac window, view only"].waitForExistence(timeout: 30), "The viewer showed no read-only frame: \(app.debugDescription)")
        keep(app, "realgw-\(name)-viewing")
        takeOver(app)
        controlAndReturn(app, name: name, appSwitch: appSwitch)
    }

    private func controlAndReturn(_ app: XCUIApplication, name: String, appSwitch: Bool) {
        let open = app.buttons["computer-handoff.open"]
        let window = app.images["Mac window"]
        XCTAssertTrue(window.waitForExistence(timeout: 30), "No control frame: \(app.debugDescription)")
        XCTAssertFalse(app.buttons["computer-handoff.take-over"].exists)
        if name == "decision" {
            let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.002))
            top.press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.65)))
            XCTAssertTrue(window.waitForNonExistence(timeout: 5), "An inactive control must not show its frame")
            let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            system.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.998))
                .press(forDuration: 0.1, thenDragTo: system.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3)))
            XCTAssertTrue(window.waitForExistence(timeout: 10), "Transient inactivity lost the active control: \(app.debugDescription)")
            XCTAssertFalse(app.buttons["computer-handoff.take-over"].exists)
            keep(app, "realgw-decision-active-again")
        }
        for _ in 0..<10 {
            let original = window.screenshot().pngRepresentation
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            wait(for: [expectation(for: NSPredicate { _, _ in window.exists && window.screenshot().pngRepresentation != original }, evaluatedWith: window)], timeout: 12)
        }
        keep(app, "realgw-\(name)-changed")
        if appSwitch {
            XCUIDevice.shared.press(.home)
            XCTAssertTrue(app.wait(for: .runningBackgroundSuspended, timeout: 10) || app.wait(for: .runningBackground, timeout: 5))
            app.activate()
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
            XCTAssertFalse(window.exists, "leaving the app drops the frame")
            XCTAssertTrue(open.waitForExistence(timeout: 60), "The paused offer is no longer offered: \(app.debugDescription)")
            open.tap()
            takeOver(app)
            XCTAssertTrue(window.waitForExistence(timeout: 30), "Take Over did not resume the paused offer: \(app.debugDescription)")
            keep(app, "realgw-\(name)-resumed")
        }
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(app.staticTexts["Handed back to Tron."].waitForExistence(timeout: 15), app.debugDescription)
        keep(app, "realgw-\(name)-handed-back")
        if name != "decision" { app.buttons["computer-handoff.done"].tap() }
    }

    private func takeOver(_ app: XCUIApplication) {
        tapWhenReady(app.buttons["computer-handoff.take-over"], app)
    }

    private func pairedApp() throws -> XCUIApplication {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let app = XCUIApplication()
        app.launchArguments = ["--tron-reset-ui-test-state", "-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        XCUIDevice.shared.system.open(URL(string: "tron://pair?host=127.0.0.1&port=\(fixture.port)&code=\(fixture.code)")!)
        tapWhenReady(app.buttons["Choose workspace"], app, timeout: 90)
        let folderName = fixture.workspace.split(separator: "/").last.map(String.init) ?? fixture.workspace
        tapWhenReady(app.buttons.matching(NSPredicate(format: "label == %@", folderName)).firstMatch, app)
        tapWhenReady(app.buttons["Use current folder"], app)
        if app.buttons["Open Without Resources"].waitForExistence(timeout: 10) { app.buttons["Open Without Resources"].tap() }
        for _ in 0..<4 { tapWhenReady(app.buttons["Next"], app) }
        tapWhenReady(app.buttons["Finish setup"], app)
        XCTAssertTrue(app.buttons["dashboard.menu"].waitForExistence(timeout: 90), app.debugDescription)
        return app
    }

    private func newChat(_ app: XCUIApplication) {
        let menu = app.buttons["dashboard.menu"]
        waitForReady(menu, app)
        menu.press(forDuration: 1)
        tapWhenReady(app.buttons["New Session"], app)
        tapWhenReady(app.buttons["Create"], app)
        let session = app.buttons.matching(NSPredicate(format: "identifier == 'session-context-button' AND label == 'Manage Session'")).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 60), "Expected an ordinary chat, not Home: \(app.debugDescription)")
    }

    private func openHome(_ app: XCUIApplication) {
        if app.buttons["dashboard.menu"].waitForExistence(timeout: 10) { tapWhenReady(app.buttons["dashboard.menu"], app) }
        XCTAssertTrue(app.buttons["session-context-button"].waitForExistence(timeout: 60), app.debugDescription)
    }

    private func closeApprovalsReview(_ app: XCUIApplication) {
        let review = app.buttons["Close review without deciding"]
        if review.waitForExistence(timeout: 30) { review.tap() }
    }

    private func send(_ app: XCUIApplication, _ text: String) {
        let composer = app.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 60), app.debugDescription)
        composer.tap()
        composer.typeText(text)
        tapWhenReady(app.buttons["Send message"], app)
    }

    private func shows(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    private func tapWhenReady(_ element: XCUIElement, _ app: XCUIApplication, timeout: TimeInterval = 60) {
        waitForReady(element, app, timeout: timeout)
        element.tap()
    }

    private func waitForReady(_ element: XCUIElement, _ app: XCUIApplication, timeout: TimeInterval = 60) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), app.debugDescription)
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true AND isHittable == true"), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: timeout), .completed, app.debugDescription)
    }

    private func keep(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
