import Foundation
import XCTest

@MainActor
final class RealGatewayHandoffUITests: XCTestCase {
    func testRealGatewayComputerHandoffRoundTrip() throws {
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let app = XCUIApplication()
        app.launchArguments = ["--tron-reset-ui-test-state", "-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        defer { app.terminate() }
        XCUIDevice.shared.system.open(URL(string: "tron://pair?host=127.0.0.1&port=\(fixture.port)&code=\(fixture.code)")!)

        let choose = app.buttons["Choose workspace"]
        XCTAssertTrue(choose.waitForExistence(timeout: 90), app.debugDescription)
        choose.tap()
        let folderName = fixture.workspace.split(separator: "/").last.map(String.init) ?? fixture.workspace
        let folder = app.buttons.matching(NSPredicate(format: "label == %@", folderName)).firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 60), app.debugDescription)
        folder.tap()
        let useFolder = app.buttons["Use current folder"]
        XCTAssertTrue(useFolder.waitForExistence(timeout: 30), app.debugDescription)
        useFolder.tap()
        if app.buttons["Open Without Resources"].waitForExistence(timeout: 10) { app.buttons["Open Without Resources"].tap() }
        for _ in 0..<4 {
            let next = app.buttons["Next"]
            XCTAssertTrue(next.waitForExistence(timeout: 60), app.debugDescription)
            XCTAssertTrue(next.isEnabled, app.debugDescription)
            next.tap()
        }
        let finish = app.buttons["Finish setup"]
        XCTAssertTrue(finish.waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertTrue(finish.isEnabled, app.debugDescription)
        finish.tap()

        let menu = app.buttons["dashboard.menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 90), app.debugDescription)
        menu.press(forDuration: 0.4)
        let newSession = app.buttons["New Session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 30), app.debugDescription)
        newSession.tap()
        let create = app.buttons["Create"]
        XCTAssertTrue(create.waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertTrue(create.isEnabled, app.debugDescription)
        create.tap()

        let composer = app.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 60), app.debugDescription)
        composer.tap()
        composer.typeText("COMPUTER-HANDOFF-E2E synthetic target only")
        let send = app.buttons["Send message"]
        XCTAssertTrue(send.waitForExistence(timeout: 30), app.debugDescription)
        send.tap()

        let open = app.buttons["computer-handoff.open"]
        XCTAssertTrue(open.waitForExistence(timeout: 90), "The scripted Gateway did not offer handoff: \(app.debugDescription)")
        open.tap()
        XCTAssertTrue(app.images["Mac window, view only"].waitForExistence(timeout: 30), "The viewer showed no read-only frame: \(app.debugDescription)")
        let takeOver = app.buttons["computer-handoff.take-over"]
        XCTAssertTrue(takeOver.waitForExistence(timeout: 10), app.debugDescription)
        let offeredAt = Date()
        takeOver.tap()
        let window = app.images["Mac window"]
        XCTAssertTrue(window.waitForExistence(timeout: 30), "The simulator did not receive a native handoff frame: \(app.debugDescription)")
        let firstFrameMs = Date().timeIntervalSince(offeredAt) * 1000
        var tapChanged: [Int] = []
        for _ in 0..<10 {
            let original = window.screenshot().pngRepresentation
            let tapAt = Date()
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            let changed = expectation(for: NSPredicate { _, _ in
                guard window.exists else { return false }
                return window.screenshot().pngRepresentation != original
            }, evaluatedWith: window)
            wait(for: [changed], timeout: 12)
            tapChanged.append(Int(Date().timeIntervalSince(tapAt) * 1000))
            XCTAssertNotEqual(window.screenshot().pngRepresentation, original, "The synthetic click must produce a changed frame")
        }
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "realgw-handoff-changed"
        attachment.lifetime = .keepAlways
        add(attachment)
        let handBackAt = Date()
        app.buttons["Hand Back"].tap()
        XCTAssertTrue(window.waitForNonExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Handed back to Tron."].waitForExistence(timeout: 15), app.debugDescription)
        app.buttons["computer-handoff.done"].tap()
        let continuation = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Synthetic handoff returned")).firstMatch
        XCTAssertTrue(continuation.waitForExistence(timeout: 45), "The agent did not continue after hand back: \(app.debugDescription)")
        let continuationMs = Date().timeIntervalSince(handBackAt) * 1000
        print("HANDOFF_E2E_MS first_frame=\(Int(firstFrameMs)) tap_changed_frame=\(tapChanged.map(String.init).joined(separator: ",")) hand_back_continuation=\(Int(continuationMs))")
    }
}
