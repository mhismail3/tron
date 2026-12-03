import XCTest

final class ChatSelectionUITests: XCTestCase {
    @MainActor
    func testKeyboardUpLongPressMovesNothing() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-tool-transcript", "-selection-jump-probe",
                               "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        defer { app.terminate() }
        let home = app.buttons["home-pinned-row"]
        XCTAssertTrue(home.waitForExistence(timeout: 30), app.debugDescription)
        home.tap()
        let composer = app.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 30), app.debugDescription)
        composer.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 10), app.debugDescription)
        let window = app.windows.firstMatch.frame
        XCTAssertLessThan(keyboard.frame.minY, window.maxY - 100, "A software keyboard is on screen: \(keyboard.frame)")
        let text = assistantReply(app, containing: "Saving what you said")
        XCTAssertTrue(text.waitForExistence(timeout: 10), app.debugDescription)
        sleep(3)
        let probe = app.descendants(matching: .any)["selection-jump-probe"]
        let settled = entries(probe)
        attach(app, "before")
        text.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).press(forDuration: 1.2)
        attach(app, "after-press")
        sleep(3)
        let all = entries(probe)
        let moved = Array(all.dropFirst(settled.count))
        print("SELECTION_JUMP_TRACE settled:\n\(settled.suffix(4).joined(separator: "\n"))\nduring:\n\(moved.joined(separator: "\n"))")
        let baseline = settled.last.map { field("become", $0) + " " + field("note", $0) } ?? ""
        XCTAssertEqual(moved.map { field("become", $0) + " " + field("note", $0) }.filter { $0 != baseline }, [],
                       "A keyboard-up long-press asks nothing to take the keyboard, so the keyboard never hides and returns. Trace:\n\(moved.joined(separator: "\n"))")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Annotate'")).firstMatch.exists,
                      app.debugDescription)
    }

    @MainActor
    private func entries(_ probe: XCUIElement) -> [String] {
        let label = probe.label
        guard let bar = label.firstIndex(of: "|") else { return [] }
        return label[label.index(after: bar)...].split(separator: "\n").map(String.init)
    }

    private func field(_ name: String, _ entry: String) -> String {
        entry.split(separator: " ").first { $0.hasPrefix(name + "=") }.map(String.init) ?? "\(name)=?"
    }

    private func ys(_ entry: String) -> String {
        entry.range(of: "ys=").map { String(entry[$0.upperBound...]) } ?? entry
    }

    @MainActor
    private func attach(_ app: XCUIApplication, _ name: String) {
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = name
        capture.lifetime = .keepAlways
        add(capture)
    }
}
