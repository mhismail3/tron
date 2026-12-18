import UIKit
import XCTest
@testable import TronMobile

@MainActor
final class TerminalSheetViewTests: ShuffledTestCase {
    func testTerminalCopiesLandOnTheClipboardAsPlainText() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { app.sheets.count == 1 }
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
}
