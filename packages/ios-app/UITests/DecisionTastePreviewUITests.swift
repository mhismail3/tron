import XCTest

final class DecisionTastePreviewUITests: XCTestCase {
    @MainActor
    func testRenderTasteAffordanceVariants() {
        for variant in ["none", "A", "B", "C"] {
            for dark in [false, true] {
                for raw in [0, 120] {
                    let app = XCUIApplication()
                    app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions", "-themeColor", "burgundy",
                                           "-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dashboard-view-home",
                                           "-tasteAffordance", variant, "-tasteDragRaw", "\(raw)"] + (dark ? ["-home-dark"] : [])
                    app.launch()
                    let row = app.buttons["decision-dashboard-row"]
                    XCTAssertTrue(row.waitForExistence(timeout: 30), app.debugDescription)
                    row.tap()
                    XCTAssertTrue(app.otherElements["decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001"].waitForExistence(timeout: 15))
                    sleep(2)
                    let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                    attachment.name = "\(variant)-\(dark ? "dark" : "light")-\(raw == 0 ? "rest" : "drag")"
                    attachment.lifetime = .keepAlways
                    add(attachment)
                    app.terminate()
                }
            }
        }
    }
}
