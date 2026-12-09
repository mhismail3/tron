import UIKit
import UIKit.UIGestureRecognizerSubclass
import XCTest
@testable import TronMobile

@MainActor
final class TerminalSheetViewTests: ShuffledTestCase {
    func testDragsStartingOnTheTerminalNeverMoveTheSheet() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let sheet = sheetChain(app)[0]
            let begins = try XCTUnwrap(HostedPresentationProbe.sheetDragBegins)
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            let surface = terminal.convert(terminal.bounds, to: nil)
            let chrome = sheetFrame(app)
            XCTAssertTrue(begins(sheet, CGPoint(x: chrome.midX, y: chrome.minY + 6)), "The sheet still drags from its chrome above the terminal")
            for touchScrolling in [false, true] {
                terminal.allowMouseReporting = !touchScrolling
                XCTAssertFalse(begins(sheet, CGPoint(x: surface.midX, y: surface.midY)),
                               "A drag on the terminal goes to the terminal, not the sheet (touch scrolling \(touchScrolling))")
            }
        }
    }

    func testTwoFingerPansScrollTmuxWithWheelStepsWhileOneFingerStillDrags() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            var sent = ""
            HostedPresentationProbe.record = { kind, value in if kind == "terminal-send" { sent += value } }
            defer { HostedPresentationProbe.record = nil }
            terminal.feed(text: "\u{1b}[?1002h\u{1b}[?1006h")
            let line = terminal.bounds.height / CGFloat(terminal.getTerminal().rows)
            let center = CGPoint(x: terminal.bounds.midX, y: terminal.bounds.midY)

            let finger = ScriptedPan(host: terminal, touches: 1, at: center)
            XCTAssertTrue(terminal.gestureRecognizerShouldBegin(finger), "A one-finger pan still begins")
            for state in [UIGestureRecognizer.State.began, .changed] {
                finger.scriptedState = state
                finger.point.y += line * 2
                terminal.perform(NSSelectorFromString("panMouseHandler:"), with: finger)
            }
            XCTAssertTrue(sent.contains("\u{1b}[<0;") && sent.contains("\u{1b}[<32;"), "One finger sends a button-1 press and drag: \(sent.debugDescription)")
            XCTAssertFalse(sent.contains("\u{1b}[<64;") || sent.contains("\u{1b}[<65;"), "One finger sends no wheel steps: \(sent.debugDescription)")

            XCTAssertFalse(terminal.gestureRecognizerShouldBegin(ScriptedPan(host: terminal, touches: 2, at: center)),
                           "A two-finger pan never starts a mouse drag or selection")
            let wheel = try XCTUnwrap(terminal.gestureRecognizers?.first { ($0 as? UIPanGestureRecognizer)?.minimumNumberOfTouches == 2 },
                                      "The terminal has a two-finger pan")
            XCTAssertTrue(terminal.gestureRecognizerShouldBegin(wheel), "The two-finger pan begins while the app reports the mouse")
            let pan = ScriptedPan(host: terminal, touches: 2, at: center)
            pan.scriptedState = .changed
            for (travel, button, steps) in [(3.4, 64, 3), (-2.2, 65, 2)] {
                sent = ""
                pan.travel = CGPoint(x: 0, y: line * travel)
                terminal.perform(NSSelectorFromString("wheelPanned:"), with: pan)
                XCTAssertEqual(sent.components(separatedBy: "\u{1b}[<\(button);").count - 1, steps,
                               "Moving two fingers \(travel) lines sends \(steps) wheel \(button) steps: \(sent.debugDescription)")
                XCTAssertFalse(sent.contains("\u{1b}[<0;") || sent.contains("\u{1b}[<32;"), "Two fingers send no press or drag: \(sent.debugDescription)")
            }
            terminal.allowMouseReporting = false
            XCTAssertFalse(terminal.gestureRecognizerShouldBegin(wheel), "Touch scrolling keeps local scrolling instead of wheel steps")
        }
    }

    func testTerminalCopiesLandOnTheClipboardAsPlainText() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            let copied = "tmux copy — ünïcode ✓"
            UIPasteboard.general.items = []
            terminal.feed(text: "\u{1b}]52;c;\(Data(copied.utf8).base64EncodedString())\u{7}")
            XCTAssertEqual(UIPasteboard.general.string, copied, "An OSC 52 copy from tmux is plain text on the clipboard")
            XCTAssertEqual(UIPasteboard.general.types, ["public.utf8-plain-text"], "An OSC 52 copy is never raw data")
            UIPasteboard.general.items = []
            terminal.selectAll(nil)
            terminal.copy(nil)
            XCTAssertEqual(UIPasteboard.general.string?.contains("fixture$"), true, "A native selection copies as plain text")
            XCTAssertEqual(UIPasteboard.general.types, ["public.utf8-plain-text"], "A native selection copy is never raw data")
        }
    }

    private func sheetFrame(_ app: MountedFixture) -> CGRect { app.top.convert(app.top.bounds, to: nil) }

    private func sheetChain(_ app: MountedFixture) -> [UIViewController] {
        var chain: [UIViewController] = []
        var next = app.window.rootViewController?.presentedViewController
        while let controller = next, !controller.isBeingDismissed { chain.append(controller); next = controller.presentedViewController }
        return chain
    }
}

private final class ScriptedPan: UIPanGestureRecognizer {
    weak var host: UIView?
    let touches: Int
    var scriptedState = UIGestureRecognizer.State.possible
    var point: CGPoint
    var travel = CGPoint.zero

    init(host: UIView, touches: Int, at point: CGPoint) {
        self.host = host
        self.touches = touches
        self.point = point
        super.init(target: nil, action: nil)
    }

    override var view: UIView? { host }
    override var numberOfTouches: Int { touches }
    override var state: UIGestureRecognizer.State { get { scriptedState } set { scriptedState = newValue } }
    override func location(in view: UIView?) -> CGPoint { point }
    override func translation(in view: UIView?) -> CGPoint { travel }
    override func setTranslation(_ translation: CGPoint, in view: UIView?) { travel = translation }
}
