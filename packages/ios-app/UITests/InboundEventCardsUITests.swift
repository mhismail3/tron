import XCTest

final class InboundEventCardsUITests: XCTestCase {
    private let kinds = ["resume", "home-steer", "decision-steer", "models", "released", "automation", "device", "updated-live", "updated", "pending", "silent", "noreport", "result",
                         "ask", "expired", "answered", "message", "generic"]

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
            let home = app.buttons["dashboard.menu"]
            XCTAssertTrue(home.waitForExistence(timeout: 30), app.debugDescription)
            home.tap()
            XCTAssertTrue(app.staticTexts["Can you also check dark mode?"].waitForExistence(timeout: 20), app.debugDescription)
            keep(app, "prompts-\(suffix)")
            XCTAssertFalse(app.buttons["inbound-event-inbound-plain"].exists, "A typed prompt stays a bubble")
            XCTAssertTrue(app.descendants(matching: .any)["Prompt attachments"].firstMatch.exists, "A chip keeps its prompt's attachments: \(app.debugDescription)")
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
                let info = app.buttons["Technical details"]
                XCTAssertTrue(info.waitForExistence(timeout: 10), "\(kind) sheet opens: \(app.debugDescription)")
                XCTAssertFalse(app.staticTexts["RAW"].exists, "\(kind): no Raw disclosure on the event sheet")
                XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '[from: '")).firstMatch.exists,
                               "\(kind): the attribution line stays in Technical details")
                if kind == "answered" {
                    XCTAssertTrue(app.otherElements["decision-card-dc-3a6c1627"].waitForExistence(timeout: 10), "The answered decision shows its card: \(app.debugDescription)")
                    XCTAssertTrue(app.descendants(matching: .any)["decision-option-dc-3a6c1627-build"].isSelected, "The chosen option is marked")
                    XCTAssertFalse(app.buttons["decision-submit-dc-3a6c1627"].exists, "An answered card has no submit")
                    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Build, show simulator previews first'")).firstMatch.exists,
                                  "The answer comes from the typed event: \(app.debugDescription)")
                }
                keep(app, "sheet-\(kind)-\(suffix)")
                XCTAssertFalse(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Answer with task steer'")).firstMatch.exists,
                               "\(kind): model instructions stay in Technical details")
                if kind == "answered" || kind == "message" || kind == "generic" {
                    info.tap()
                    XCTAssertTrue(app.staticTexts["Technical details"].waitForExistence(timeout: 5), app.debugDescription)
                    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '[from: '")).firstMatch.waitForExistence(timeout: 5),
                                  "Technical details shows the exact text")
                    keep(app, "sheet-\(kind)-technical-\(suffix)")
                    app.buttons["Done"].firstMatch.tap()
                    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '[from: '")).firstMatch.waitForNonExistence(timeout: 10),
                                  app.debugDescription)
                }
                app.buttons["Done"].firstMatch.tap()
                XCTAssertTrue(info.waitForNonExistence(timeout: 10), app.debugDescription)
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
