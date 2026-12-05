import XCTest

final class InboundEventCardsUITests: XCTestCase {
    private let kinds = ["models", "released", "subagent", "automation", "device", "updated", "pending", "silent", "noreport", "result",
                         "ask", "expired", "answered", "generic"]

    @MainActor
    func testEveryInboundKindOpensItsTypedSheet() {
        continueAfterFailure = false
        for dark in [false, true] {
            let app = XCUIApplication()
            app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-inbound-events", "-themeColor", "burgundy",
                                   "-AppleLanguages", "(en)", "-AppleLocale", "en_US"] + (dark ? ["-home-dark"] : [])
            app.launch()
            defer { app.terminate() }
            let suffix = dark ? "dark" : "light"
            let home = app.buttons["home-pinned-row"]
            XCTAssertTrue(home.waitForExistence(timeout: 30), app.debugDescription)
            home.tap()
            XCTAssertTrue(app.buttons["inbound-event-inbound-models"].waitForExistence(timeout: 20), app.debugDescription)
            for kind in kinds {
                let pill = app.buttons["inbound-event-inbound-\(kind)"]
                var swipes = 0
                while !(pill.exists && pill.isHittable) && swipes < 12 {
                    app.swipeDown(velocity: .slow)
                    swipes += 1
                }
                XCTAssertTrue(pill.isHittable, "\(kind) pill reachable: \(app.debugDescription)")
                keep(app, "pill-\(kind)-\(suffix)")
                pill.tap()
                let raw = app.buttons["inbound-raw"]
                XCTAssertTrue(raw.waitForExistence(timeout: 10), "\(kind) sheet opens: \(app.debugDescription)")
                XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '[from: '")).firstMatch.exists,
                               "\(kind): the attribution line stays in Raw")
                if kind == "answered" {
                    XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "inbound-decision-choice").firstMatch.label.contains("Build, show simulator previews first"))
                }
                keep(app, "sheet-\(kind)-\(suffix)")
                if kind == "answered" || kind == "generic" {
                    raw.tap()
                    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '[from: '")).firstMatch.waitForExistence(timeout: 5),
                                  "Raw shows the exact text")
                    keep(app, "sheet-\(kind)-raw-\(suffix)")
                }
                app.buttons["Done"].firstMatch.tap()
                XCTAssertTrue(raw.waitForNonExistence(timeout: 10), app.debugDescription)
            }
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
