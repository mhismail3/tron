import SwiftUI
import UIKit

extension ThemeColor {
    var ink: Color { Color(lightHex: lightHex, darkHex: darkHex) }
}

extension Color {
    static let tronPrimary = Color(uiColor: .label)
    @MainActor static var tronAccent: Color { AppearanceSettings.shared.themeColor.ink }
    @MainActor static var tronContainerFill: Color { tronSurfaceElevated.opacity(AppearanceSettings.shared.containerOpacity) }
    @MainActor static var tronInnerFill: Color { tronSurfaceElevated.opacity(AppearanceSettings.shared.containerOpacity * 0.32 / 0.45) }
}

struct TronAccentIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        Label { configuration.title } icon: { configuration.icon.foregroundStyle(Color.tronAccent) }
    }
}

extension LabelStyle where Self == TronAccentIconLabelStyle {
    static var tronAccentIcon: TronAccentIconLabelStyle { TronAccentIconLabelStyle() }
}

extension Color {
    init(lightHex: String, darkHex: String) {
        let light = UIColor(hex: lightHex)
        let dark = UIColor(hex: darkHex)
        self.init(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark ? dark : light
        })
    }

    static let tronEmerald = Color(lightHex: "#059669", darkHex: "#10B981")
    @MainActor static var tronAccentText: Color { .tronAccent }
    static let tronSuccess = Color(lightHex: "#15803D", darkHex: "#22C55E")
    static let tronError = Color(lightHex: "#DC2626", darkHex: "#EF4444")
    static let tronInfo = Color(lightHex: "#0EA5E9", darkHex: "#38BDF8")
    static let tronAmber = Color(lightHex: "#D97706", darkHex: "#F59E0B")
    static let tronPurple = Color(lightHex: "#7C3AED", darkHex: "#8B5CF6")
    static let tronLavender = Color(lightHex: "#8B5CF6", darkHex: "#C4B5FD")
    static let tronBlue = Color(lightHex: "#2563EB", darkHex: "#3B82F6")
    static let tronCyan = Color(lightHex: "#0891B2", darkHex: "#06B6D4")
    static let tronIndigo = Color(lightHex: "#6366F1", darkHex: "#818CF8")
    static let tronTeal = Color(lightHex: "#0D9488", darkHex: "#2DD4BF")
    static let tronSubagent = Color(lightHex: "#007D6C", darkHex: "#03C3A8")
    static let tronAutomation = Color(lightHex: "#31889A", darkHex: "#74CBDC")
    static let tronAutomationText = Color(lightHex: "#1F6675", darkHex: "#8BD8E4")
    static let tronSlate = Color(lightHex: "#64748B", darkHex: "#94A3B8")
    static let tronSteel = Color(lightHex: "#36566F", darkHex: "#9BBAD0")

    static let tronBackground = Color(lightHex: "#F7F8FA", darkHex: "#0D0E0F")
    static let tronPhthaloGreen = Color(lightHex: "#FFFFFF", darkHex: "#111827")
    static let tronSurface = Color(lightHex: "#FFFFFF", darkHex: "#16181D")
    static let tronSurfaceElevated = Color(lightHex: "#EEF2F6", darkHex: "#252A32")
    static let tronBorder = Color(lightHex: "#D8DEE6", darkHex: "#3B424D")
    static let tronTextMuted = Color(lightHex: "#6B7280", darkHex: "#8B949E")
    private static let promptTexts = Dictionary(uniqueKeysWithValues: ThemeColor.allCases.map { theme in
        let dark = UIColor(hex: theme.darkHex)
        return (theme, Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : .label }))
    })
    @MainActor static var promptText: Color { promptTexts[AppearanceSettings.shared.themeColor]! }
    @MainActor static var inputPlaceholder: Color { Color.tronAccent.opacity(0.6) }

    init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var value: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&value)
        let red = Double((value >> 16) & 0xff) / 255
        let green = Double((value >> 8) & 0xff) / 255
        let blue = Double(value & 0xff) / 255
        self.init(.sRGB, red: red, green: green, blue: blue, opacity: 1)
    }
}

extension UIColor {
    convenience init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var value: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&value)
        self.init(
            red: CGFloat((value >> 16) & 0xff) / 255,
            green: CGFloat((value >> 8) & 0xff) / 255,
            blue: CGFloat(value & 0xff) / 255,
            alpha: 1
        )
    }
}

@MainActor
enum TronFont {
    static func body(_ size: CGFloat = 14, weight: Font.Weight = .regular) -> Font {
        TronFontLoader.createFont(size: size, weight: TronFontLoader.weight(weight))
    }
    static func title(_ size: CGFloat = 24) -> Font { body(size, weight: .semibold) }
    static func mono(_ size: CGFloat = 13, weight: Font.Weight = .regular) -> Font {
        TronFontLoader.createFont(size: size, weight: TronFontLoader.weight(weight), mono: true)
    }
}

enum TronSpacing {
    static let xxs: CGFloat = 2
    static let xs: CGFloat = 4
    static let sm: CGFloat = 6
    static let md: CGFloat = 8
    static let lg: CGFloat = 10
    static let xl: CGFloat = 12
    static let xxl: CGFloat = 14
    static let section: CGFloat = 16
    static let large: CGFloat = 20
    static let xlarge: CGFloat = 24
    static let inputHorizontal: CGFloat = 14
    static let cornerMD: CGFloat = 10
}

struct TronBackdrop: View {
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Color.tronBackground
            .overlay {
                Image(uiImage: TronGrain.tile)
                    .renderingMode(.template)
                    .resizable(resizingMode: .tile)
                    .foregroundStyle(colorScheme == .dark ? Color.white : Color.black)
                    .opacity(colorScheme == .dark ? 0.07 : 0.06)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private enum TronGrain {
    static let tile: UIImage = {
        let side = 384
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        var generator = DecorativeRandom()
        for pixel in stride(from: 0, to: pixels.count, by: 4) {
            let alpha = UInt8.random(in: 0...255, using: &generator)
            pixels.replaceSubrange(pixel..<pixel + 4, with: [alpha, alpha, alpha, alpha])
        }
        let provider = CGDataProvider(data: Data(pixels) as CFData)!
        let image = CGImage(
            width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
        return UIImage(cgImage: image, scale: 3, orientation: .up)
    }()
}

struct DecorativeRandom: RandomNumberGenerator {
    static func element<T>(of items: [T]) -> T? {
        var random = DecorativeRandom()
        return items.randomElement(using: &random)
    }

    #if HOSTED_TEST
    private var state: UInt64 = 0x5452_4F4E_4752_4149
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
    #else
    private var system = SystemRandomNumberGenerator()
    mutating func next() -> UInt64 { system.next() }
    #endif
}

extension View {
    func tronScreenBackground() -> some View { background { TronBackdrop().ignoresSafeArea() } }
}
