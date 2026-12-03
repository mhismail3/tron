import UIKit
import UIKit.UIGestureRecognizerSubclass
import XCTest
@testable import TronMobile

@MainActor
final class ChatSelectionViewTests: ShuffledTestCase {
    func testKeyboardUpPressRunsOnlyTheChatSelectionAndMovesNothing() async throws {
        try await homeChatWithComposerFocused { app, composer, texts in
            let text = texts[0]
            let native = (text.gestureRecognizers ?? []).filter { recognizer in
                recognizer.isEnabled && !(recognizer is UITapGestureRecognizer) && !ownedBySelection(recognizer)
                    && text.gestureRecognizerShouldBegin(recognizer)
                    && (recognizer.delegate?.gestureRecognizerShouldBegin?(recognizer) ?? true)
            }.map { "\(type(of: $0)) \($0.name ?? "")" }
            XCTAssertEqual(native, [], "With the composer focused, no UIKit press, loupe, drag or menu gesture runs beside the chat selection")
            let before = text.convert(text.bounds, to: nil)
            var drift: [String] = []
            let press = ScriptedPress(host: text, at: point(text, offset: 1))
            for state in [UIGestureRecognizer.State.began, .changed, .ended] {
                if state == .changed { press.point = point(text, offset: text.attributedText.length - 2) }
                press.scriptedState = state
                text.perform(NSSelectorFromString("selectWithPress:"), with: press)
                for frame in 0..<30 {
                    await MountedFixture.nextFrame()
                    let now = text.convert(text.bounds, to: nil)
                    if abs(now.minY - before.minY) > 0.5 { drift.append("\(state.rawValue)/\(frame): \(before.minY) -> \(now.minY)") }
                    if !composer.isFirstResponder { drift.append("\(state.rawValue)/\(frame): the composer lost the keyboard") }
                }
            }
            XCTAssertGreaterThan(text.selectedRange.length, 1, "The press selected text")
            XCTAssertEqual(drift, [], "Selecting with the keyboard up moves nothing")
        }
    }

    func testKeyboardUpSelectionOutlivesItsEditMenu() async throws {
        try await homeChatWithComposerFocused { app, composer, texts in
            let text = texts[0]
            await customSelect(text)
            let selected = text.selectedRange
            XCTAssertGreaterThan(selected.length, 0)
            for case let menu as UIEditMenuInteraction in text.interactions { menu.dismissMenu() }
            for _ in 0..<60 { await MountedFixture.nextFrame() }
            XCTAssertEqual(text.selectedRange, selected, "The selection stays after its menu fades, so Annotate stays reachable")
            XCTAssertTrue(customDisplayActive(text), "The selection is still drawn after its menu fades")
            XCTAssertTrue(composer.isFirstResponder)
        }
    }

    func testStartingASelectionClearsEveryOtherSelection() async throws {
        try await homeChatWithComposerFocused { app, composer, texts in
            let first = texts[0], second = texts[1], third = texts[2]
            await customSelect(first)
            XCTAssertGreaterThan(first.selectedRange.length, 0)
            XCTAssertTrue(composer.resignFirstResponder())
            try await app.until("the keyboard is down") { !composer.isFirstResponder }
            for text in [second, third] {
                XCTAssertTrue(text.becomeFirstResponder(), "With the keyboard down the chat text selects natively")
                text.selectedRange = NSRange(location: 0, length: 3)
                for _ in 0..<10 { await MountedFixture.nextFrame() }
                XCTAssertEqual(selections(in: app), ["\(text.attributedText.string.prefix(24)) \(text.selectedRange)"],
                               "Only the newest selection remains in the transcript")
            }
        }
    }

    private func homeChatWithComposerFocused(
        _ body: @MainActor (MountedFixture, UITextView, [ChatSelectableTextView]) async throws -> Void
    ) async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-tool-transcript"]) { app in
            try await app.activate("home-pinned-row")
            var composer: UITextView?
            try await app.until("the composer exists") {
                composer = MountedFixture.views(UITextView.self, in: app.window).first { $0.accessibilityLabel == "Message input" }
                return composer != nil
            }
            XCTAssertTrue(composer!.becomeFirstResponder())
            try await app.until("the composer holds the keyboard") { composer!.isFirstResponder }
            var texts: [ChatSelectableTextView] = []
            try await app.until("three assistant texts are on screen") {
                texts = MountedFixture.views(ChatSelectableTextView.self, in: app.window).filter {
                    $0.window != nil && $0.attributedText.length > 8
                        && app.window.bounds.insetBy(dx: 0, dy: 80).contains($0.convert($0.bounds, to: nil))
                }
                return texts.count >= 3
            }
            _ = try await app.still("the transcript") { texts.map { Double($0.convert($0.bounds, to: nil).minY) } }
            for _ in 0..<120 { await MountedFixture.nextFrame() }
            try await body(app, composer!, texts)
        }
    }

    private func selections(in app: MountedFixture) -> [String] {
        MountedFixture.views(ChatSelectableTextView.self, in: app.window)
            .filter { $0.selectedRange.length > 0 || customDisplayActive($0) }
            .map { "\($0.attributedText.string.prefix(24)) \($0.selectedRange)" }
    }

    private func customSelect(_ text: ChatSelectableTextView) async {
        let press = ScriptedPress(host: text, at: point(text, offset: 1))
        for state in [UIGestureRecognizer.State.began, .ended] {
            press.scriptedState = state
            text.perform(NSSelectorFromString("selectWithPress:"), with: press)
            await MountedFixture.nextFrame()
        }
        for _ in 0..<10 { await MountedFixture.nextFrame() }
    }

    private func ownedBySelection(_ object: AnyObject?) -> Bool {
        let delegate = (object as? UIGestureRecognizer)?.delegate ?? (object as? UITextSelectionDisplayInteraction)?.delegate
        return delegate.map { String(describing: type(of: $0)) } == "KeyboardSelectionDelegate"
    }

    private func customDisplayActive(_ text: UITextView) -> Bool {
        text.interactions.contains { ($0 as? UITextSelectionDisplayInteraction)?.isActivated == true && ownedBySelection($0) }
    }

    private func point(_ text: UITextView, offset: Int) -> CGPoint {
        guard let start = text.position(from: text.beginningOfDocument, offset: offset),
              let end = text.position(from: start, offset: 1),
              let range = text.textRange(from: start, to: end) else { return .zero }
        let rect = text.firstRect(for: range)
        return CGPoint(x: rect.midX, y: rect.midY)
    }
}

private final class ScriptedPress: UILongPressGestureRecognizer {
    weak var host: UIView?
    var scriptedState = UIGestureRecognizer.State.possible
    var point: CGPoint

    init(host: UIView, at point: CGPoint) {
        self.host = host
        self.point = point
        super.init(target: nil, action: nil)
    }

    override var view: UIView? { host }
    override var state: UIGestureRecognizer.State { get { scriptedState } set { scriptedState = newValue } }
    override func location(in view: UIView?) -> CGPoint { host?.convert(point, to: view) ?? point }
}
