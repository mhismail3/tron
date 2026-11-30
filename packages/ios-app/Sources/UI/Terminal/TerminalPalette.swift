import SwiftTerm
import UIKit

struct TerminalPalette: Equatable {
    struct RGB: Equatable {
        var red, green, blue: Double

        init(red: Double, green: Double, blue: Double) {
            self.red = red
            self.green = green
            self.blue = blue
        }

        init(hex: String) {
            var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
            UIColor(hex: hex).getRed(&red, green: &green, blue: &blue, alpha: &alpha)
            self.init(red: red, green: green, blue: blue)
        }

        var luminance: Double {
            func linear(_ channel: Double) -> Double {
                channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
        }

        func mixed(with other: RGB, _ amount: Double) -> RGB {
            RGB(red: red + (other.red - red) * amount,
                green: green + (other.green - green) * amount,
                blue: blue + (other.blue - blue) * amount)
        }

        func toned(_ target: Double) -> RGB {
            let darken = luminance > target
            let end = darken ? RGB(red: 0, green: 0, blue: 0) : RGB(red: 1, green: 1, blue: 1)
            var low = 0.0, high = 1.0
            for _ in 0 ..< 24 {
                let middle = (low + high) / 2
                if (mixed(with: end, middle).luminance > target) == darken { low = middle } else { high = middle }
            }
            return mixed(with: end, high)
        }

        var uiColor: UIColor { UIColor(red: red, green: green, blue: blue, alpha: 1) }
        var terminalColor: SwiftTerm.Color {
            func channel(_ value: Double) -> UInt16 { UInt16((min(max(value, 0), 1) * 65535).rounded()) }
            return SwiftTerm.Color(red: channel(red), green: channel(green), blue: channel(blue))
        }
    }

    let ansi: [RGB]
    let accent: RGB

    init(theme: ThemeColor, dark: Bool) {
        let accent = RGB(hex: dark ? theme.darkHex : theme.lightHex)
        let cyan = accent.mixed(with: RGB(hex: dark ? "#38BDF8" : "#0891B2"), 0.35)
        let gray = accent.mixed(with: RGB(hex: "#808080"), 0.6)
        self.accent = accent
        ansi = dark ? [
            accent.toned(0.006), RGB(hex: "#EF4444"), accent.toned(0.42), accent.toned(0.34),
            RGB(hex: "#3B82F6"), RGB(hex: "#A855F7"), cyan.toned(0.42), accent.toned(0.72),
            gray.toned(0.16), RGB(hex: "#F87171"), accent.toned(0.6), accent.toned(0.5),
            RGB(hex: "#60A5FA"), RGB(hex: "#C084FC"), cyan.toned(0.6), accent.toned(0.9),
        ] : [
            accent.toned(0.006), RGB(hex: "#DC2626"), accent.toned(0.22), accent.toned(0.26),
            RGB(hex: "#2563EB"), RGB(hex: "#9333EA"), cyan.toned(0.2), accent.toned(0.78),
            gray.toned(0.22), RGB(hex: "#EF4444"), accent.toned(0.3), accent.toned(0.36),
            RGB(hex: "#3B82F6"), RGB(hex: "#A855F7"), cyan.toned(0.3), accent.toned(0.92),
        ]
    }

    var caretText: RGB {
        let black = RGB(red: 0, green: 0, blue: 0), white = RGB(red: 1, green: 1, blue: 1)
        return Self.contrast(accent, black) >= Self.contrast(accent, white) ? black : white
    }

    static func contrast(_ first: RGB, _ second: RGB) -> Double {
        let lighter = max(first.luminance, second.luminance), darker = min(first.luminance, second.luminance)
        return (lighter + 0.05) / (darker + 0.05)
    }
}
