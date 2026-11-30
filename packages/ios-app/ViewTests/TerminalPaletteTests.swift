import XCTest
@testable import TronMobile

@MainActor
final class TerminalPaletteTests: ShuffledTestCase {
    func testTmuxModeAndStatusPairsMeetAAForEveryThemeAndScheme() {
        for theme in ThemeColor.allCases {
            for dark in [false, true] {
                let palette = TerminalPalette(theme: theme, dark: dark)
                XCTAssertEqual(palette.ansi.count, 16)
                XCTAssertGreaterThanOrEqual(TerminalPalette.contrast(palette.ansi[3], palette.ansi[0]), 4.5, "\(theme) dark=\(dark) mode-style")
                XCTAssertGreaterThanOrEqual(TerminalPalette.contrast(palette.ansi[2], palette.ansi[0]), 4.5, "\(theme) dark=\(dark) status")
                XCTAssertGreaterThanOrEqual(TerminalPalette.contrast(palette.caretText, palette.accent), 4.5, "\(theme) dark=\(dark) caret and selection")
            }
        }
    }

    func testPaletteFollowsThemeAndScheme() {
        let palettes = ThemeColor.allCases.flatMap { theme in
            [false, true].map { TerminalPalette(theme: theme, dark: $0).ansi[3] }
        }
        XCTAssertEqual(palettes.count, 6)
        for (index, color) in palettes.enumerated() {
            XCTAssertFalse(palettes[(index + 1)...].contains(color), "palette \(index) repeats")
        }
    }
}
