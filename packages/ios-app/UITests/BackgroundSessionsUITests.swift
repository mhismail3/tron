import XCTest

final class BackgroundSessionsUITests: XCTestCase {
    @MainActor
    func testBackgroundSourcesCaptures() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = XCUIApplication()
            app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-background", "-themeColor", "burgundy",
                                   "-AppleLanguages", "(en)", "-AppleLocale", "en_US"] + (dark ? ["-home-dark"] : [])
            app.launch()
            defer { app.terminate() }
            let suffix = dark ? "dark" : "light"
            let source = app.buttons["home-background-source-home-shell-fixture:8b7a6c5d-1e2f-4a3b-9c8d-7e6f5a4b3c2d"]
            XCTAssertTrue(source.waitForExistence(timeout: 30), app.debugDescription)
            app.swipeUp()
            keep(app, "dashboard-\(suffix)")
            source.tap()
            XCTAssertTrue(app.staticTexts["Recent Runs"].waitForExistence(timeout: 15), app.debugDescription)
            app.swipeUp()
            keep(app, "source-page-\(suffix)")
            app.buttons["Done"].firstMatch.tap()
            app.buttons["home-background-view-all"].tap()
            let tab = app.buttons["Background"].firstMatch
            XCTAssertTrue(tab.waitForExistence(timeout: 15), app.debugDescription)
            keep(app, "view-all-chats-\(suffix)")
            tab.tap()
            keep(app, "view-all-background-\(suffix)")
        }
    }

    @MainActor
    func testRunAndPromotedCaptures() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = XCUIApplication()
            app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-background", "-themeColor", "burgundy",
                                   "-AppleLanguages", "(en)", "-AppleLocale", "en_US"] + (dark ? ["-home-dark"] : [])
            app.launch()
            defer { app.terminate() }
            let suffix = dark ? "dark" : "light"
            let promoted = app.buttons["session-row-home-shell-fixture:bg-sweep-2"]
            XCTAssertTrue(promoted.waitForExistence(timeout: 30), app.debugDescription)
            keep(app, "promoted-\(suffix)")
            promoted.tap()
            XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Started by'")).firstMatch.waitForExistence(timeout: 20), app.debugDescription)
            keep(app, "run-\(suffix)")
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
