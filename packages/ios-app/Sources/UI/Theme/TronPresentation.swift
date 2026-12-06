import SwiftUI
import UIKit

@MainActor
enum TronTypography {
    static let sizeXS: CGFloat = 8
    static let sizeSM: CGFloat = 9
    static let sizeCaption: CGFloat = 10
    static let sizeBody2: CGFloat = 11
    static let sizeSecondary: CGFloat = 11.5
    static let sizeBodySM: CGFloat = 12
    static let sizeBody3: CGFloat = 13
    static let sizeBody: CGFloat = 14
    static let sizeBodyLG: CGFloat = 15
    static let sizeTitle: CGFloat = 16
    static let sizeLargeTitle: CGFloat = 18
    static let sizeXL: CGFloat = 20
    static let sizeHero: CGFloat = 24
    static let sizeDisplay: CGFloat = 32

    static func sans(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        TronFont.body(size, weight: weight)
    }

    static func code(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        TronFont.mono(size, weight: weight)
    }

    static var display: Font { sans(size: sizeDisplay, weight: .semibold) }
    static var largeTitle: Font { sans(size: sizeLargeTitle, weight: .bold) }
    static var headline: Font { sans(size: sizeTitle, weight: .semibold) }
    static var summaryHeadline: Font { sans(size: sizeXL, weight: .bold) }
    static var subheadline: Font { sans(size: sizeBody) }
    static var body: Font { sans(size: sizeBody) }
    static var bodySM: Font { sans(size: sizeBodySM) }
    static var secondaryDescription: Font { sans(size: sizeSecondary) }
    static func settingsSubtext(adjustment: CGFloat) -> Font { sans(size: sizeSecondary + adjustment) }
    static var settingsRowSubtext: Font { settingsSubtext(adjustment: TronSettingsLayoutPolicy.metadataSizeAdjustment) }
    static var secondaryCodeDescription: Font { code(size: sizeSecondary) }
    static var sheetSectionHeader: Font { sans(size: sizeBodySM, weight: .semibold) }
    static var caption: Font { sans(size: sizeCaption) }
    static var caption2: Font { sans(size: sizeSM) }
    static var input: Font { sans(size: sizeBodyLG) }
    static var button: Font { sans(size: sizeTitle, weight: .semibold) }
    static var buttonSM: Font { sans(size: sizeBody, weight: .semibold) }
    static var codeBlock: Font { code(size: sizeBodyLG) }
    static var codeContent: Font { code(size: sizeBody2) }
    static var numericValue: Font { code(size: sizeBody3) }
    static var codeJSON: Font { code(size: sizeBody3) }
}

enum TronLongContentPolicy {
    static let flatSurfaceCharacterThreshold = 8_000
    static let promptVisibleLines = 20
}

struct TronSettingsVisualTheme {
    let accent: Color
    let informationalAccent: Color
    let surfaceAccent: Color

    init(accent: Color, surfaceAccent: Color? = nil) {
        self.accent = accent
        self.surfaceAccent = surfaceAccent ?? accent
        informationalAccent = accent.mix(with: .tronSlate, by: 0.58)
    }
}

private struct TronSettingsSecondaryTextSizeAdjustmentKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

enum TronSettingsLayoutPolicy {
    static let metadataSizeAdjustment: CGFloat = 0.5
    static let iconSize: CGFloat = 22
    static let rowMinimumHeight: CGFloat = 48
    static let rowHorizontalPadding: CGFloat = 14
    static let dividerLeadingPadding: CGFloat = 52
    static let compactPillHeight: CGFloat = 28
    static let compactPillTargetHeight: CGFloat = 44
}

private struct TronSettingsVisualThemeKey: EnvironmentKey {
    static let defaultValue: TronSettingsVisualTheme? = nil
}

extension EnvironmentValues {
    var tronSettingsSecondaryTextSizeAdjustment: CGFloat {
        get { self[TronSettingsSecondaryTextSizeAdjustmentKey.self] }
        set { self[TronSettingsSecondaryTextSizeAdjustmentKey.self] = newValue }
    }

    var tronSettingsVisualTheme: TronSettingsVisualTheme? {
        get { self[TronSettingsVisualThemeKey.self] }
        set { self[TronSettingsVisualThemeKey.self] = newValue }
    }
}

private struct TronSettingsVisualThemeModifier: ViewModifier {
    let accent: Color
    let surfaceAccent: Color?

    func body(content: Content) -> some View {
        content
            .environment(\.tronSettingsVisualTheme, TronSettingsVisualTheme(accent: accent, surfaceAccent: surfaceAccent))
            .tint(accent)
    }
}

private struct TronInheritedSettingsVisualThemeModifier: ViewModifier {
    let fallback: Color
    @Environment(\.tronSettingsVisualTheme) private var inherited

    func body(content: Content) -> some View {
        content
            .environment(\.tronSettingsVisualTheme, inherited ?? TronSettingsVisualTheme(accent: fallback))
            .tint(inherited?.accent ?? fallback)
    }
}

private struct TronSettingsLayoutModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .environment(\.tronSettingsSecondaryTextSizeAdjustment, TronSettingsLayoutPolicy.metadataSizeAdjustment)
            .controlSize(.small)
            .font(TronTypography.body)
    }
}

private struct TronSettingsAccentModifier: ViewModifier {
    let fallback: Color
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    func body(content: Content) -> some View {
        content.foregroundStyle(settingsTheme?.accent ?? fallback)
    }
}

private struct TronPresentationModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .font(TronTypography.body)
            .foregroundStyle(Color.tronTextPrimary)
            .tint(Color.tronPrimary)
    }
}

private struct TronScrollEdgeChromeModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollEdgeEffectStyle(.soft, for: .all)
            .modifier(TronSheetFitScrollModifier())
            .modifier(TronSheetContentRevealModifier())
            .tronTopBlurSurface()
    }
}

private struct TronSheetContentRevealModifier: ViewModifier {
    @Environment(\.tronSheetContentLoading) private var loading
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(loading ? 0 : 1)
            .offset(y: loading && !reduceMotion ? 8 : 0)
            .accessibilityHidden(loading)
            .allowsHitTesting(!loading)
            .animation(loading ? nil : ChatMotion.transcriptViewReveal(reduceMotion: reduceMotion), value: loading)
    }
}

private struct TronSheetContentLoadingKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var tronSheetContentLoading: Bool {
        get { self[TronSheetContentLoadingKey.self] }
        set { self[TronSheetContentLoadingKey.self] = newValue }
    }
}

private struct TronCollectionSurfaceModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .tronPresentation()
            .scrollContentBackground(.hidden)
            .background { TronBackdrop().ignoresSafeArea() }
    }
}

private struct TronGlassSurfaceModifier: ViewModifier {
    let accent: Color
    let cornerRadius: CGFloat
    let tintOpacity: Double
    let interactive: Bool
    let respectsSettingsTheme: Bool
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronSheetFitsContent) private var fits

    func body(content: Content) -> some View {
        let shape = TronSurfaceShape.resolve(cornerRadius: cornerRadius, inFittedSheet: fits)
        let resolvedAccent = respectsSettingsTheme ? settingsTheme?.surfaceAccent ?? accent : accent
        content
            .modifier(TronSheetLastSurfaceClearance(radius: cornerRadius))
            #if HOSTED_TEST
            .background { Color.clear.accessibilityElement().accessibilityIdentifier(fits ? "tron-sheet-surface.concentric" : "tron-sheet-surface") }
            #endif
            .contentShape(shape)
            .glassEffect(
                .regular.tint(resolvedAccent.opacity(tintOpacity)).interactive(interactive),
                in: shape
            )
    }
}

private struct TronScrollSurfaceModifier: ViewModifier {
    let accent: Color
    let cornerRadius: CGFloat
    let tintOpacity: Double
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronSheetFitsContent) private var fits

    func body(content: Content) -> some View {
        let shape = TronSurfaceShape.resolve(cornerRadius: cornerRadius, inFittedSheet: fits)
        let resolvedAccent = settingsTheme?.surfaceAccent ?? accent
        content
            .modifier(TronSheetLastSurfaceClearance(radius: cornerRadius))
            #if HOSTED_TEST
            .background { Color.clear.accessibilityElement().accessibilityIdentifier(fits ? "tron-sheet-surface.concentric" : "tron-sheet-surface") }
            #endif
            .contentShape(shape)
            .background {
                shape
                    .fill(Color.tronSurfaceElevated.opacity(0.78))
                    .overlay { shape.fill(resolvedAccent.opacity(tintOpacity)) }
            }
            .overlay {
                shape.stroke(resolvedAccent.opacity(0.22), lineWidth: 0.5)
            }
    }
}

extension View {
    func tronPresentation() -> some View {
        modifier(TronPresentationModifier())
    }

    func tronSettingsLayout() -> some View {
        modifier(TronSettingsLayoutModifier())
    }

    func tronSettingsVisualTheme(accent: Color, surfaceAccent: Color? = nil) -> some View {
        modifier(TronSettingsVisualThemeModifier(accent: accent, surfaceAccent: surfaceAccent))
    }

    func tronSettingsVisualTheme(inheriting fallback: Color) -> some View {
        modifier(TronInheritedSettingsVisualThemeModifier(fallback: fallback))
    }

    func tronSettingsAccent(_ fallback: Color = .tronPrimary) -> some View {
        modifier(TronSettingsAccentModifier(fallback: fallback))
    }

    func tronSettingsButtonForeground(_ accent: Color) -> some View {
        modifier(TronSettingsButtonForegroundModifier(accent: accent))
    }

    func tronScrollEdgeChrome() -> some View {
        modifier(TronScrollEdgeChromeModifier())
    }

    func tronCollectionSurface() -> some View {
        modifier(TronCollectionSurfaceModifier())
    }

    func tronGlassSurface(
        accent: Color = .tronPrimary,
        cornerRadius: CGFloat = 12,
        tintOpacity: Double = 0.14,
        interactive: Bool = false,
        respectsSettingsTheme: Bool = true
    ) -> some View {
        modifier(TronGlassSurfaceModifier(
            accent: accent,
            cornerRadius: cornerRadius,
            tintOpacity: tintOpacity,
            interactive: interactive,
            respectsSettingsTheme: respectsSettingsTheme
        ))
    }

    func tronScrollSurface(
        accent: Color = .tronPrimary,
        cornerRadius: CGFloat = 12,
        tintOpacity: Double = 0.10
    ) -> some View {
        modifier(TronScrollSurfaceModifier(
            accent: accent,
            cornerRadius: cornerRadius,
            tintOpacity: tintOpacity
        ))
    }

    func tronToolbarAction(accent: Color? = nil, role: TronToolbarActionRole = .standard) -> some View {
        modifier(TronToolbarActionAccent(accent: accent, role: role))
    }

    func tronNavigationTitle(_ title: String, accent: Color = .tronPrimary) -> some View {
        navigationTitle("")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: title, accent: accent)
                }
            }
    }
}

enum TronSettingsButtonContrastPolicy {
    static func usesWhiteForeground(in colorScheme: ColorScheme) -> Bool {
        colorScheme == .dark
    }
}

private struct TronSettingsButtonForegroundModifier: ViewModifier {
    let accent: Color
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content.foregroundStyle(
            isEnabled
                ? TronSettingsButtonContrastPolicy.usesWhiteForeground(in: colorScheme) ? .white : accent
                : Color.tronTextMuted
        )
    }
}

struct TronActionButtonStyle: ButtonStyle {
    enum Role { case standard, primary, destructive }

    let role: Role
    let expands: Bool
    let explicitAccent: Color?
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    init(
        role: Role = .standard,
        expands: Bool = true,
        accent: Color? = nil
    ) {
        self.role = role
        self.expands = expands
        explicitAccent = accent
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(TronTypography.buttonSM)
            .foregroundStyle(foreground)
            .frame(maxWidth: expands ? .infinity : nil, minHeight: 44)
            .padding(.horizontal, TronSpacing.xl)
            .contentShape(RoundedRectangle(cornerRadius: TronSpacing.cornerMD, style: .continuous))
            .glassEffect(
                .regular.tint(accent.opacity(tintOpacity)).interactive(),
                in: RoundedRectangle(cornerRadius: TronSpacing.cornerMD, style: .continuous)
            )
            .opacity(isEnabled ? 1 : 0.48)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.snappy(duration: 0.18), value: configuration.isPressed)
    }

    private var accent: Color {
        if let explicitAccent { return explicitAccent }
        return switch role {
        case .standard, .primary: settingsTheme?.accent ?? Color.tronPrimary
        case .destructive: Color.tronError
        }
    }

    private var foreground: Color {
        guard isEnabled else { return .tronTextMuted }
        return TronSettingsButtonContrastPolicy.usesWhiteForeground(in: colorScheme)
            ? .white
            : accent
    }

    private var tintOpacity: Double {
        switch role {
        case .standard: 0.16
        case .primary: 0.25
        case .destructive: 0.14
        }
    }
}

struct TronIconButtonStyle: ButtonStyle {
    let accent: Color
    let size: CGFloat
    @Environment(\.isEnabled) private var isEnabled

    init(accent: Color = .tronPrimary, size: CGFloat = 44) {
        self.accent = accent
        self.size = max(44, size)
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(TronTypography.sans(size: TronTypography.sizeXL, weight: .semibold))
            .foregroundStyle(isEnabled ? accent : .tronTextMuted)
            .frame(width: size, height: size)
            .contentShape(Circle())
            .glassEffect(.regular.tint(accent.opacity(isEnabled ? 0.22 : 0.08)).interactive(), in: .circle)
            .opacity(isEnabled ? 1 : 0.48)
            .scaleEffect(configuration.isPressed ? 0.94 : 1)
            .animation(.snappy(duration: 0.18), value: configuration.isPressed)
    }
}

struct TronPrimaryActionButton: View {
    let title: String
    let systemImage: String
    var isBusy = false
    var isEnabled = true
    var role: TronActionButtonStyle.Role = .primary
    let action: () -> Void
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        Button(action: action) {
            HStack(spacing: TronSpacing.md) {
                if isBusy {
                    TronPulseLoadingIndicator(accent: accent, size: 18)
                } else {
                    Image(systemName: systemImage).accessibilityHidden(true)
                }
                Text(title)
            }
        }
        .buttonStyle(TronActionButtonStyle(role: role))
        .disabled(!isEnabled || isBusy)
        .accessibilityLabel(title)
    }

    private var accent: Color {
        role == .destructive ? .tronError : settingsTheme?.accent ?? .tronPrimary
    }
}

private struct TronFieldSurfaceModifier: ViewModifier {
    let monospaced: Bool
    let compact: Bool
    let dense: Bool
    let surfaceTint: Color
    let border: Color
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronSheetFitsContent) private var fits

    func body(content: Content) -> some View {
        let shape = TronSurfaceShape.resolve(cornerRadius: TronSpacing.cornerMD, inFittedSheet: fits)
        content
            .textFieldStyle(.plain)
            .font(monospaced ? TronTypography.code(size: TronTypography.sizeBody) : TronTypography.input)
            .foregroundStyle(Color.tronTextPrimary)
            .tint(settingsTheme?.accent ?? .tronPrimary)
            .padding(.horizontal, compact ? TronSpacing.md : TronSpacing.section)
            .padding(.vertical, dense ? TronSpacing.xs : compact ? TronSpacing.sm : TronSpacing.md)
            .frame(minHeight: dense ? 48 : 52)
            .glassEffect(.regular.tint(surfaceTint), in: shape)
            .overlay { shape.stroke(border, lineWidth: 0.5) }
    }
}

private struct TronInlineFieldModifier: ViewModifier {
    let composer: Bool
    let monospaced: Bool
    let numeric: Bool
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.controlSize) private var controlSize
    @Environment(\.tronSettingsSecondaryTextSizeAdjustment) private var secondaryTextSizeAdjustment

    private var font: Font {
        if composer { return TronTypography.input }
        if controlSize == .small { return TronTypography.code(size: TronTypography.sizeSecondary + secondaryTextSizeAdjustment) }
        return numeric ? TronTypography.numericValue : monospaced ? TronTypography.codeContent : TronTypography.bodySM
    }

    func body(content: Content) -> some View {
        let accent = settingsTheme?.accent ?? .tronPrimary
        content
            .textFieldStyle(.plain)
            .font(font)
            .foregroundStyle(composer ? accent : Color.tronTextPrimary)
            .tint(accent)
    }
}
private struct TronTextEditorSurfaceModifier: ViewModifier {
    let monospaced: Bool
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronSheetFitsContent) private var fits

    func body(content: Content) -> some View {
        let shape = TronSurfaceShape.resolve(cornerRadius: TronSpacing.cornerMD, inFittedSheet: fits)
        content
            .font(monospaced ? TronTypography.codeBlock : TronTypography.body)
            .foregroundStyle(Color.tronTextPrimary)
            .tint(settingsTheme?.accent ?? .tronPrimary)
            .scrollContentBackground(.hidden)
            .padding(TronSpacing.md)
            .modifier(TronSheetLastSurfaceClearance(radius: TronSpacing.cornerMD))
            #if HOSTED_TEST
            .background { Color.clear.accessibilityElement().accessibilityIdentifier(fits ? "tron-sheet-surface.concentric" : "tron-sheet-surface") }
            #endif
            .background(Color.tronSurfaceElevated.opacity(0.55), in: shape)
            .overlay { shape.stroke(Color.tronBorder.opacity(0.55), lineWidth: 0.5) }
    }
}

extension View {
    func tronField(
        monospaced: Bool = false,
        compact: Bool = false,
        dense: Bool = false,
        surfaceTint: Color = Color.tronSurfaceElevated.opacity(0.34),
        border: Color = Color.tronBorder.opacity(0.55)
    ) -> some View {
        modifier(TronFieldSurfaceModifier(
            monospaced: monospaced,
            compact: compact,
            dense: dense,
            surfaceTint: surfaceTint,
            border: border
        ))
    }

    func tronInlineField(composer: Bool = false, monospaced: Bool = false, numeric: Bool = false) -> some View {
        modifier(TronInlineFieldModifier(composer: composer, monospaced: monospaced, numeric: numeric))
    }

    func tronTextEditor(monospaced: Bool = false) -> some View {
        modifier(TronTextEditorSurfaceModifier(monospaced: monospaced))
    }

    func tronTextEntryDone(
        lines: Binding<String>? = nil,
        focus: FocusState<Bool>.Binding? = nil,
        onDone: @escaping () -> Void = {}
    ) -> some View {
        modifier(TronTextEntryDoneModifier(lines: lines, external: focus, onDone: onDone))
    }
}

enum TronTextEntry {
    static func isTypedReturn(from old: String, to new: String) -> Bool {
        guard new.count == old.count + 1 else { return false }
        let old = Array(old), new = Array(new)
        let index = zip(old, new).prefix { $0 == $1 }.count
        return new[index] == "\n" && Array(new[(index + 1)...]) == Array(old[index...])
    }
}

private struct TronTextEntryDoneModifier: ViewModifier {
    let lines: Binding<String>?
    let external: FocusState<Bool>.Binding?
    let onDone: () -> Void
    @FocusState private var owned: Bool

    func body(content: Content) -> some View {
        let focus = external ?? $owned
        content
            .focused(focus)
            .submitLabel(.done)
            .onSubmit { onDone(); focus.wrappedValue = false }
            .onChange(of: lines?.wrappedValue) { old, new in
                guard let lines, let old, let new, TronTextEntry.isTypedReturn(from: old, to: new) else { return }
                lines.wrappedValue = old
                onDone()
                focus.wrappedValue = false
            }
    }
}

enum TronReadOnlyTextStyle: Equatable, Sendable {
    case body
    case code
}

enum TronDocumentReaderLayoutPolicy {
    static let contentInsetAdjustmentBehavior: UIScrollView.ContentInsetAdjustmentBehavior = .never
}

@MainActor
final class TronDocumentTextView: UITextView {
    var readerInset: CGFloat = 18 {
        didSet { if readerInset != oldValue { setNeedsLayout() } }
    }
    var fitted = false {
        didSet { if fitted != oldValue { setNeedsLayout() } }
    }
    var onContentHeight: ((CGFloat) -> Void)?
    private var reportedHeight: CGFloat?

    override func layoutSubviews() {
        applyDocumentInsets()
        super.layoutSubviews()
        guard let onContentHeight, reportedHeight != contentSize.height else { return }
        reportedHeight = contentSize.height
        let height = contentSize.height
        DispatchQueue.main.async { onContentHeight(height) }
    }

    func applyDocumentInsets() {
        let inset = max(0, readerInset)
        let resolvedText = UIEdgeInsets(
            top: safeAreaInsets.top + inset, left: inset,
            bottom: inset, right: inset
        )
        if textContainerInset != resolvedText { textContainerInset = resolvedText }
        let resolvedContent = UIEdgeInsets(
            top: 0, left: 0, bottom: fitted ? 0 : max(24, safeAreaInsets.bottom), right: 0
        )
        if contentInset != resolvedContent { contentInset = resolvedContent }
        let indicators = UIEdgeInsets(
            top: safeAreaInsets.top, left: 0, bottom: resolvedContent.bottom, right: 0
        )
        if verticalScrollIndicatorInsets != indicators { verticalScrollIndicatorInsets = indicators }
    }

}

struct TronReadOnlyTextView: UIViewRepresentable {
    let text: String
    var style: TronReadOnlyTextStyle = .body
    var inset: CGFloat = 18
    var onContentHeight: ((CGFloat) -> Void)?

    func makeUIView(context: Context) -> TronDocumentTextView {
        let view = TronDocumentTextView()
        view.isEditable = false
        view.isSelectable = true
        view.alwaysBounceVertical = true
        view.contentInsetAdjustmentBehavior = TronDocumentReaderLayoutPolicy.contentInsetAdjustmentBehavior
        view.topEdgeEffect.style = .soft
        view.bottomEdgeEffect.style = .soft
        view.leftEdgeEffect.style = .soft
        view.rightEdgeEffect.style = .soft
        view.backgroundColor = .clear
        view.adjustsFontForContentSizeCategory = true
        view.textContainer.lineFragmentPadding = 0
        return view
    }

    func makeCoordinator() -> TronTopBlurScrollObservation { TronTopBlurScrollObservation() }

    func updateUIView(_ view: TronDocumentTextView, context: Context) {
        context.coordinator.attach(view, feed: context.environment.tronTopBlurFeed)
        view.scrollsToTop = !context.environment.chatOwnsStatusBar
        if view.text != text { view.text = text }
        let size = style == .code ? TronTypography.sizeBody3 : TronTypography.sizeBody
        let base = TronFontLoader.createUIFont(
            size: size,
            mono: style == .code
        )
        let font = UIFontMetrics(forTextStyle: style == .code ? .callout : .body)
            .scaledFont(for: base)
        if view.font?.fontName != font.fontName || view.font?.pointSize != font.pointSize {
            view.font = font
        }
        let textColor = UIColor(Color.tronTextPrimary)
        if view.textColor != textColor { view.textColor = textColor }
        let tintColor = UIColor(Color.tronPrimary)
        if view.tintColor != tintColor { view.tintColor = tintColor }
        view.readerInset = inset
        view.fitted = context.environment.tronSheetFitsContent
        view.alwaysBounceVertical = !view.fitted
        view.onContentHeight = onContentHeight
        view.applyDocumentInsets()
    }
}

extension View {
    func tronSaveToolbar(enabled: Bool = true, action: @escaping () -> Void) -> some View {
        modifier(TronSaveToolbarModifier(enabled: enabled, action: action))
    }
}

private struct TronSaveToolbarModifier: ViewModifier {
    let enabled: Bool
    let action: () -> Void
    @Environment(\.tronSettingsVisualTheme) private var theme

    func body(content: Content) -> some View {
        content.toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(action: action) {
                    Text("Save")
                        .font(TronTypography.buttonSM)
                        .tronToolbarAction()
                }
                .disabled(!enabled)
                .accessibilityIdentifier("tron-sheet-save")
            }
        }
    }
}

struct TronSearchBar: View {
    @Binding var text: String
    var prompt = "Search"
    var accent: Color = .tronPrimary
    var focusOnAppear = false
    var onClose: (() -> Void)?
    var onFocusChange: ((Bool) -> Void)?
    @FocusState private var focused: Bool
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        let accent = settingsTheme?.accent ?? accent
        HStack(spacing: 8) {
            HStack(spacing: TronSpacing.lg) {
                Image(systemName: "magnifyingglass")
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .medium))
                    .foregroundStyle(accent)
                    .accessibilityHidden(true)
                TextField(
                    "",
                    text: $text,
                    prompt: Text(focused ? "" : prompt).foregroundStyle(accent.opacity(0.68))
                )
                    .textFieldStyle(.plain)
                    .font(TronTypography.body)
                    .foregroundStyle(accent)
                    .tint(accent)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($focused)
                if !text.isEmpty {
                    Button {
                        text = ""
                        focused = true
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(TronTypography.body)
                            .foregroundStyle(accent.opacity(0.72))
                            .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.leading, TronSpacing.inputHorizontal)
            .padding(.trailing, text.isEmpty ? TronSpacing.inputHorizontal : 0)
            .frame(minHeight: 44)
            .glassEffect(.regular.tint(accent.opacity(0.16)).interactive(), in: .capsule)
            .contentShape(Capsule())
            .onTapGesture { focused = true }

            if let onClose {
                Button {
                    focused = false
                    onClose()
                } label: {
                    Image(systemName: "xmark")
                        .font(TronTypography.buttonSM)
                        .foregroundStyle(accent)
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                        .glassEffect(.regular.tint(accent.opacity(0.14)).interactive(), in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close search")
            }
        }
        .task(id: focusOnAppear) {
            guard focusOnAppear else { return }
            await Task.yield()
            focused = true
        }
        .onChange(of: focused) { _, isFocused in
            onFocusChange?(isFocused)
        }
        .animation(.easeInOut(duration: 0.15), value: text.isEmpty)
    }
}


struct TronSegmentedControl<Value: Hashable>: View {
    let options: [(label: String, value: Value)]
    @Binding var selection: Value
    var accent: Color = .tronPrimary
    var foreground: Color? = nil
    var minimumHeight: CGFloat = 44
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    private var resolvedAccent: Color { settingsTheme?.accent ?? accent }
    private var resolvedForeground: Color { settingsTheme?.accent ?? foreground ?? .tronAccentText }

    var body: some View {
        GlassEffectContainer(spacing: TronSpacing.xs) {
            HStack(spacing: TronSpacing.xs) {
                ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                    let selected = selection == option.value
                    Button {
                        guard !selected else { return }
                        withAnimation(.easeOut(duration: 0.12)) { selection = option.value }
                    } label: {
                        Text(option.label)
                            .font(TronTypography.sans(
                                size: TronTypography.sizeBody3,
                                weight: selected ? .semibold : .medium
                            ))
                            .foregroundStyle(resolvedForeground)
                            .frame(maxWidth: .infinity, minHeight: minimumHeight)
                            .contentShape(RoundedRectangle(cornerRadius: TronSpacing.cornerMD, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .glassEffect(
                        .regular.tint(resolvedAccent.opacity(selected ? 0.28 : 0.08)).interactive(),
                        in: RoundedRectangle(cornerRadius: TronSpacing.cornerMD, style: .continuous)
                    )
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
        }
    }
}

struct TronSheetTitle: View {
    let title: String
    var accent: Color = .tronPrimary
    var icon: String? = nil
    var truncationMode: Text.TruncationMode = .tail
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    private var resolvedAccent: Color { TronSheetTint.resolve(accent, theme: settingsTheme) }

    var body: some View {
        HStack(spacing: 7) {
            if let icon {
                Image(systemName: icon)
                    .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                    .foregroundStyle(resolvedAccent)
                    .accessibilityHidden(true)
            }
            TronTitleLabel(title: title, accent: resolvedAccent, truncationMode: truncationMode)
        }
    }
}

enum TronFloatingActionMetrics {
    static let size: CGFloat = 56
    static let bottomMargin: CGFloat = 8
}

struct TronDashboardFilterSheet<Content: View, LeadingActions: View, Floating: View>: View {
    let title: String
    let accent: Color
    let onDone: () -> Void
    private let content: Content
    private let leadingActions: LeadingActions
    private let floating: Floating

    init(
        title: String,
        accent: Color,
        onDone: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) where LeadingActions == EmptyView, Floating == EmptyView {
        self.init(title: title, accent: accent, onDone: onDone, leadingActions: { EmptyView() }, content: content, floating: { EmptyView() })
    }

    init(
        title: String,
        accent: Color,
        onDone: @escaping () -> Void,
        @ViewBuilder leadingActions: () -> LeadingActions,
        @ViewBuilder content: () -> Content,
        @ViewBuilder floating: () -> Floating
    ) {
        self.title = title
        self.accent = accent
        self.onDone = onDone
        self.leadingActions = leadingActions()
        self.content = content()
        self.floating = floating()
    }

    private var bottomPadding: CGFloat {
        guard Floating.self != EmptyView.self else { return TronSpacing.large }
        return TronFloatingActionMetrics.size + TronFloatingActionMetrics.bottomMargin + TronSpacing.md + TronSheetStage.bottomSafeArea
    }

    @ViewBuilder private var scroll: some View {
        let scroll = ScrollView(.vertical, showsIndicators: true) {
            VStack(alignment: .leading, spacing: TronSpacing.md) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, TronSpacing.xlarge)
            .padding(.top, TronSpacing.large)
            .padding(.bottom, bottomPadding)
        }
        if Floating.self == EmptyView.self { scroll } else { scroll.contentMargins(.bottom, 0, for: .scrollContent) }
    }

    var body: some View {
        NavigationStack {
            scroll
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .tronScrollEdgeChrome()
            .tronNavigationTitle(title, accent: accent)
            .toolbar {
                if LeadingActions.self != EmptyView.self {
                    ToolbarItemGroup(placement: .topBarLeading) { leadingActions }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(action: onDone) {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: accent)
                    }
                    .accessibilityLabel("Done")
                }
            }
        }
        .tronSettingsVisualTheme(accent: accent)
        .tronTopBlur(.sheet)
        .overlay(alignment: .bottomTrailing) { floating }
    }
}

struct TronDashboardFilterSectionTitle: View {
    let title: String
    var detail: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: TronSpacing.xs) {
            Text(title)
                .font(TronTypography.sheetSectionHeader)
                .foregroundStyle(Color.tronTextPrimary)
                .accessibilityAddTraits(.isHeader)
            if let detail {
                Text(detail)
                    .font(TronTypography.secondaryDescription)
                    .foregroundStyle(Color.tronTextMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct TronDashboardFilterOption: View {
    let title: String
    var detail: String? = nil
    let selected: Bool
    let accent: Color
    let inactiveAccent: Color
    let action: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button {
            withAnimation(reduceMotion ? nil : .smooth(duration: 0.18)) {
                action()
            }
        } label: {
            HStack(spacing: TronSpacing.xl) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selected ? accent : Color.tronTextMuted)
                    .frame(width: 20, height: 20, alignment: .center)
                    .contentTransition(.symbolEffect(.replace))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                        .foregroundStyle(Color.tronTextPrimary)
                        .lineLimit(1)
                    if let detail {
                        Text(detail)
                            .font(TronTypography.bodySM)
                            .foregroundStyle(Color.tronTextSecondary)
                            .lineLimit(1)
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: TronSpacing.md)
            }
            .padding(.horizontal, TronSpacing.xl)
            .padding(.vertical, TronSpacing.md)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .tronGlassSurface(
            accent: selected ? accent : inactiveAccent,
            cornerRadius: 12,
            tintOpacity: selected ? 0.18 : 0.08,
            interactive: true,
            respectsSettingsTheme: false
        )
        .accessibilityValue(selected ? "Selected" : "Not selected")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

enum TronConfirmationActionPlacement: Equatable, Sendable {
    case toolbar
    case content
}

enum TronConfirmationActionPlacementPolicy {
    static func placement(
        measuredTitleWidth: CGFloat,
        toolbarBudget: CGFloat,
        isAccessibilitySize: Bool,
        containsLineBreak: Bool
    ) -> TronConfirmationActionPlacement {
        guard !isAccessibilitySize, !containsLineBreak,
              measuredTitleWidth <= toolbarBudget else { return .content }
        return .toolbar
    }

    @MainActor
    static func placement(
        for title: String,
        containerWidth: CGFloat,
        dynamicTypeSize: DynamicTypeSize
    ) -> TronConfirmationActionPlacement {
        let baseFont = TronFontLoader.createUIFont(
            size: TronTypography.sizeBody,
            weight: .semibold
        )
        let font = UIFontMetrics(forTextStyle: .body).scaledFont(for: baseFont)
        let measuredWidth = ceil((title as NSString).size(withAttributes: [.font: font]).width)
        let toolbarBudget = min(150, max(72, containerWidth * 0.33))
        return placement(
            measuredTitleWidth: measuredWidth,
            toolbarBudget: toolbarBudget,
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize,
            containsLineBreak: title.contains(where: \.isNewline)
        )
    }
}

struct TronConfirmationSheet: View {
    let title: String
    let message: String
    let confirmTitle: String
    let destructiveGlyph: String?
    let secondaryTitle: String?
    let centersTitle: Bool
    let alwaysUsesToolbarActions: Bool
    let onConfirm: () -> Void
    let onSecondary: (() -> Void)?
    let additionalContent: AnyView?
    let messageContent: AnyView?
    let actionsContent: AnyView?
    let secondaryContent: AnyView?
    let canConfirm: Bool
    let icon: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    init(
        title: String,
        message: String,
        confirmTitle: String,
        destructiveGlyph: String? = nil,
        secondaryTitle: String? = nil,
        centersTitle: Bool = false,
        alwaysUsesToolbarActions: Bool = false,
        icon: String = "exclamationmark.triangle.fill",
        onConfirm: @escaping () -> Void,
        onSecondary: (() -> Void)? = nil,
        additionalContent: AnyView? = nil,
        messageContent: AnyView? = nil,
        actionsContent: AnyView? = nil,
        secondaryContent: AnyView? = nil,
        canConfirm: Bool = true
    ) {
        self.title = title
        self.message = message
        self.confirmTitle = confirmTitle
        self.destructiveGlyph = destructiveGlyph
        self.secondaryTitle = secondaryTitle
        self.centersTitle = centersTitle
        self.alwaysUsesToolbarActions = alwaysUsesToolbarActions
        self.icon = icon
        self.onConfirm = onConfirm
        self.onSecondary = onSecondary
        self.additionalContent = additionalContent
        self.messageContent = messageContent
        self.actionsContent = actionsContent
        self.secondaryContent = secondaryContent
        self.canConfirm = canConfirm
    }

    var body: some View {
        GeometryReader { geometry in
            let placement = alwaysUsesToolbarActions
                ? TronConfirmationActionPlacement.toolbar
                : TronConfirmationActionPlacementPolicy.placement(
                    for: confirmTitle,
                    containerWidth: geometry.size.width,
                    dynamicTypeSize: dynamicTypeSize
                )
            NavigationStack {
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(alignment: .center, spacing: 16) {
                        Image(systemName: icon)
                            .font(TronTypography.sans(size: TronTypography.sizeHero, weight: .semibold))
                            .foregroundStyle(accent)
                            .accessibilityHidden(true)
                        Text(title)
                            .font(TronTypography.largeTitle)
                            .foregroundStyle(Color.tronTextPrimary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: centersTitle ? .infinity : nil, alignment: .center)
                            .fixedSize(horizontal: false, vertical: true)
                        if messageContent != nil || !message.isEmpty {
                            Group {
                                if let messageContent { messageContent } else { Text(message) }
                            }
                            .font(TronTypography.body)
                            .foregroundStyle(Color.tronTextSecondary)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        if let additionalContent {
                            additionalContent
                                .frame(maxWidth: .infinity)
                        }
                        if let actionsContent {
                            actionsContent.padding(.top, 8)
                        } else if placement == .content {
                            confirmButton
                                .buttonStyle(TronActionButtonStyle(role: destructive ? .destructive : .primary))
                                .padding(.top, 8)
                                .accessibilityIdentifier("confirmation-primary-content")
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 280, alignment: .center)
                    .padding(24)
                }
                .tronScrollEdgeChrome()
                .tronNavigationTitle("Confirm", accent: .tronPrimary)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            dismiss()
                            onSecondary?()
                        } label: {
                            if let secondaryContent {
                                secondaryContent
                            } else {
                                TronToolbarTextLabel(secondaryTitle ?? "Cancel", systemImage: "xmark")
                            }
                        }
                        .tronToolbarAction(role: .neutral)
                        .accessibilityIdentifier("confirmation-cancel")
                    }
                    if actionsContent == nil && placement == .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            confirmButton
                                .tronToolbarAction(accent: .tronPrimary, role: destructive ? .destructive : .standard)
                                .accessibilityIdentifier("confirmation-primary-toolbar")
                        }
                    }
                }
            }
        }
        .tronTopBlur(.sheet)
    }

    private var confirmButton: some View {
        Button(role: destructive ? .destructive : nil) {
            dismiss()
            onConfirm()
        } label: {
            TronToolbarTextLabel(
                confirmTitle,
                systemImage: destructiveGlyph ?? "checkmark"
            )
        }
        .disabled(!canConfirm)
    }

    private var destructive: Bool { destructiveGlyph != nil }

    private var accent: Color { destructive ? .tronError : settingsTheme?.accent ?? .tronPrimary }
}

struct TronConfirmationButtonStyle: PrimitiveButtonStyle {
    let close: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        Button(role: configuration.role) {
            configuration.trigger()
            close()
        } label: {
            configuration.label
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(TronActionButtonStyle(
            role: configuration.role == .destructive ? .destructive : .primary,
            accent: configuration.role == .cancel ? .tronTextMuted : nil
        ))
    }
}

extension View {
    func tronConfirmation<Actions: View, Message: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        cancelTitle: String = "Cancel",
        onCancel: (() -> Void)? = nil,
        fileID: String = #fileID,
        line: Int = #line,
        @ViewBuilder actions: @escaping () -> Actions,
        @ViewBuilder message: @escaping () -> Message
    ) -> some View {
        tronManagedSheet(isPresented: isPresented, identity: "confirmation@\(fileID):\(line)", fileID: fileID, line: line) {
            TronConfirmationSheet(
                title: title, message: "", confirmTitle: "",
                secondaryTitle: cancelTitle, onConfirm: {}, onSecondary: onCancel,
                messageContent: AnyView(message()),
                actionsContent: AnyView(actions().buttonStyle(TronConfirmationButtonStyle { isPresented.wrappedValue = false }))
            )
        }
    }

    func tronConfirmation<Actions: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        fileID: String = #fileID,
        line: Int = #line,
        @ViewBuilder actions: @escaping () -> Actions
    ) -> some View {
        tronConfirmation(title, isPresented: isPresented, fileID: fileID, line: line,
                         actions: actions, message: { EmptyView() })
    }

    func tronConfirmation<Data, Actions: View, Message: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        presenting data: Data?,
        fileID: String = #fileID,
        line: Int = #line,
        @ViewBuilder actions: @escaping (Data) -> Actions,
        @ViewBuilder message: @escaping (Data) -> Message
    ) -> some View {
        tronConfirmation(title, isPresented: isPresented, fileID: fileID, line: line) {
            if let data { actions(data) }
        } message: {
            if let data { message(data) }
        }
    }
}

enum TronSheetTint {
    @MainActor static func resolve(_ accent: Color?, theme: TronSettingsVisualTheme?) -> Color {
        theme?.accent ?? accent ?? .tronPrimary
    }
}

enum TronToolbarActionRole {
    case standard
    case destructive
    case neutral
}

private struct TronToolbarActionAccent: ViewModifier {
    let accent: Color?
    let role: TronToolbarActionRole
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content.foregroundStyle(color)
    }

    private var color: Color {
        guard isEnabled else { return .tronTextMuted }
        return switch role {
        case .standard: TronSheetTint.resolve(accent, theme: settingsTheme)
        case .destructive: .tronError
        case .neutral: .tronTextSecondary
        }
    }
}

struct TronToolbarTextLabel: View {
    let title: String
    let systemImage: String
    let isWorking: Bool

    init(_ title: String, systemImage: String, isWorking: Bool = false) {
        self.title = title
        self.systemImage = systemImage
        self.isWorking = isWorking
    }

    var body: some View {
        HStack(spacing: 5) {
            if isWorking {
                TronPulseLoadingIndicator(size: 18)
            } else {
                Image(systemName: systemImage)
            }
            Text(title)
        }
    }
}

struct TronReloadToolbarButton: View {
    let isReloading: Bool
    let action: () -> Void
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        Button(action: action) {
            if isReloading {
                TronPulseLoadingIndicator(size: 18)
            } else {
                Image(systemName: "arrow.clockwise")
                    .font(TronTypography.buttonSM)
                    .tronToolbarAction()
            }
        }
        .disabled(isReloading)
        .accessibilityLabel("Reload")
        .accessibilityValue(isReloading ? "In progress" : "")
    }
}

private struct TronTitleLabel: UIViewRepresentable {
    let title: String
    let accent: Color
    let truncationMode: Text.TruncationMode

    func makeUIView(context: Context) -> UILabel {
        let label = UILabel()
        label.textAlignment = .center
        label.adjustsFontForContentSizeCategory = true
        label.accessibilityTraits.insert(.header)
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    func updateUIView(_ label: UILabel, context: Context) {
        let base = TronFontLoader.createUIFont(size: TronTypography.sizeTitle, weight: .semibold)
        label.font = UIFontMetrics(forTextStyle: .headline).scaledFont(for: base)
        label.text = title
        label.textColor = UIColor(accent)
        label.lineBreakMode = switch truncationMode {
        case .head: .byTruncatingHead
        case .middle: .byTruncatingMiddle
        case .tail: .byTruncatingTail
        @unknown default: .byTruncatingTail
        }
        label.accessibilityLabel = title
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UILabel, context: Context) -> CGSize? {
        let intrinsic = uiView.intrinsicContentSize
        return CGSize(width: min(proposal.width ?? intrinsic.width, intrinsic.width), height: intrinsic.height)
    }
}

struct TronGlassCard<Content: View>: View {
    let accent: Color
    let cornerRadius: CGFloat
    let interactive: Bool
    let content: Content
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    init(
        accent: Color = .tronPrimary,
        cornerRadius: CGFloat = 12,
        interactive: Bool = false,
        @ViewBuilder content: () -> Content
    ) {
        self.accent = accent
        self.cornerRadius = cornerRadius
        self.interactive = interactive
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronGlassSurface(
                accent: settingsTheme?.accent ?? accent,
                cornerRadius: cornerRadius,
                tintOpacity: 0.14,
                interactive: interactive
            )
    }
}

enum TronSettingsGroupSurfaceStyle: Equatable, Sendable {
    case uncontained
    case glass
    case scrollOptimized
}

struct TronSettingsGroup<Content: View>: View {
    let title: String?
    let detail: String?
    let inlineDetail: String?
    let trailingDetail: String?
    let accent: Color
    let surfaceStyle: TronSettingsGroupSurfaceStyle
    @Environment(\.tronSettingsSectionCount) private var sectionCount
    let content: Content
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    init(
        _ title: String?,
        detail: String? = nil,
        inlineDetail: String? = nil,
        trailingDetail: String? = nil,
        accent: Color = .tronPrimary,
        surfaceStyle: TronSettingsGroupSurfaceStyle = .glass,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.detail = detail
        self.inlineDetail = inlineDetail
        self.trailingDetail = trailingDetail
        self.accent = accent
        self.surfaceStyle = surfaceStyle
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: TronSpacing.md) {
            if (sectionCount != 1 && title != nil) || detail != nil {
                VStack(alignment: .leading, spacing: TronSpacing.xs) {
                    if let heading {
                        HStack(alignment: .firstTextBaseline, spacing: TronSpacing.md) {
                            heading.fixedSize(horizontal: false, vertical: true)
                                .accessibilityAddTraits(.isHeader)
                            if let trailingDetail {
                                Spacer(minLength: TronSpacing.md)
                                Text(trailingDetail)
                                    .font(TronTypography.settingsRowSubtext)
                                    .foregroundStyle(Color.tronTextSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .multilineTextAlignment(.trailing)
                            }
                        }
                    }
                    if let detail { TronSettingsCaption(detail, inset: 0) }
                }
            }
            switch surfaceStyle {
            case .uncontained:
                content
            case .glass:
                TronGlassCard(accent: settingsTheme?.accent ?? accent) { content }
            case .scrollOptimized:
                VStack(alignment: .leading, spacing: 0) { content }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .tronScrollSurface(accent: settingsTheme?.accent ?? accent, tintOpacity: 0.10)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var heading: Text? {
        guard sectionCount != 1, let title else { return nil }
        let label = Text(title).font(TronTypography.sheetSectionHeader).foregroundStyle(Color.tronTextPrimary)
        guard let inlineDetail else { return label }
        let note = Text(" (\(inlineDetail))").font(TronTypography.settingsRowSubtext).foregroundStyle(Color.tronTextSecondary)
        return Text("\(label)\(note)")
    }
}

struct TronSettingsRow<Trailing: View>: View {
    let icon: String?
    let iconIsLoading: Bool
    let title: String
    let subtitle: String?
    let subtitleIsLoading: Bool
    let subtitleLineLimit: Int?
    let subtitleIsMarkdown: Bool
    let titleIsIdentifier: Bool
    let accent: Color
    let titleFont: Font
    let titleColor: Color
    let subtitleColor: Color
    let subtitleFont: Font?
    let feedTrailing: String?
    let footnote: String?
    let footnoteIsIdentifier: Bool
    let trailing: Trailing
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronSettingsSecondaryTextSizeAdjustment) private var secondaryTextSizeAdjustment
    @Environment(\.controlSize) private var controlSize
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(
        icon: String?,
        title: String,
        subtitle: String? = nil,
        subtitleLineLimit: Int? = 2,
        subtitleIsMarkdown: Bool = false,
        titleIsIdentifier: Bool = false,
        accent: Color = .tronPrimary,
        titleFont: Font = TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold),
        titleColor: Color = .tronTextPrimary,
        subtitleColor: Color = .tronTextPrimary,
        subtitleFont: Font? = nil,
        feedTrailing: String? = nil,
        footnote: String? = nil,
        footnoteIsIdentifier: Bool = false,
        iconIsLoading: Bool = false,
        subtitleIsLoading: Bool = false,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.icon = icon
        self.title = title
        self.subtitle = subtitle
        self.subtitleIsLoading = subtitleIsLoading
        self.subtitleLineLimit = subtitleLineLimit
        self.subtitleIsMarkdown = subtitleIsMarkdown
        self.titleIsIdentifier = titleIsIdentifier
        self.accent = accent
        self.titleFont = titleFont
        self.titleColor = titleColor
        self.subtitleColor = subtitleColor
        self.subtitleFont = subtitleFont
        self.feedTrailing = feedTrailing
        self.footnote = footnote
        self.footnoteIsIdentifier = footnoteIsIdentifier
        self.iconIsLoading = iconIsLoading
        self.trailing = trailing()
    }

    private var stacksAtLargeText: Bool { dynamicTypeSize >= .xxxLarge }

    var body: some View {
        let labelsOwnInsets = controlSize == .small && !dynamicTypeSize.isAccessibilitySize
        TronSettingsRowLayout(
            spacing: TronSpacing.md,
            stackedSpacing: stacksAtLargeText ? TronSpacing.md : nil,
            stackedLeadingInset: icon == nil ? 0 : TronSettingsLayoutPolicy.iconSize + TronSpacing.xl
        ) {
            rowLabels
            HStack(spacing: TronSpacing.md) { trailing }
        }
        .padding(.horizontal, TronSettingsLayoutPolicy.rowHorizontalPadding)
        .padding(.vertical, labelsOwnInsets ? 0 : feedTrailing == nil ? TronSpacing.xl : TronSpacing.md)
        .frame(maxWidth: .infinity, minHeight: TronSettingsLayoutPolicy.rowMinimumHeight, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var rowLabels: some View {
        HStack(alignment: .center, spacing: TronSpacing.xl) {
            if let icon {
                Group {
                    if iconIsLoading {
                        TronPulseLoadingIndicator(accent: settingsTheme?.accent ?? accent, size: 14)
                    } else {
                        Image(systemName: icon)
                    }
                }
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                    .dynamicTypeSize(...DynamicTypeSize.large)
                    .foregroundStyle(settingsTheme?.accent ?? accent)
                    .frame(
                        width: TronSettingsLayoutPolicy.iconSize,
                        height: TronSettingsLayoutPolicy.iconSize,
                        alignment: .center
                    )
                    .accessibilityHidden(true)
                    .tronListMarker(.leading)
            }
            VStack(alignment: .leading, spacing: 3) {
                if titleIsIdentifier && !title.contains(where: \.isWhitespace) {
                    ScrollView(.horizontal) {
                        Text(title).font(titleFont).foregroundStyle(titleColor)
                            .fixedSize(horizontal: true, vertical: true)
                            .textSelection(.enabled)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .accessibilityLabel(title)
                    .tronListMarker(.title)
                } else if let feedTrailing {
                    HStack(alignment: .firstTextBaseline, spacing: TronSpacing.md) {
                        Text(title).font(titleFont).foregroundStyle(titleColor)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text(feedTrailing)
                            .font(TronTypography.settingsSubtext(adjustment: secondaryTextSizeAdjustment))
                            .foregroundStyle(Color.tronTextMuted)
                            .lineLimit(1)
                            .fixedSize()
                    }
                } else {
                    Text(title).font(titleFont).foregroundStyle(titleColor)
                        .fixedSize(horizontal: false, vertical: true)
                        .tronListMarker(.title)
                }
                if let subtitle, subtitleIsLoading {
                    TronLoadingPlaceholder(label: "Loading") {
                        Text(subtitle)
                            .font(subtitleFont ?? TronTypography.settingsSubtext(adjustment: secondaryTextSizeAdjustment))
                            .lineLimit(1)
                    }
                    .tronListMarker(.subtext)
                } else if let subtitle {
                    Text(subtitleIsMarkdown
                         ? MarkdownPresentation.Inline(source: subtitle).attributedString ?? AttributedString(subtitle)
                         : AttributedString(subtitle))
                        .font(subtitleFont ?? (feedTrailing == nil
                            ? TronTypography.settingsSubtext(adjustment: secondaryTextSizeAdjustment)
                            : TronTypography.body))
                        .foregroundStyle(subtitleColor)
                        .lineLimit(subtitleLineLimit)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: subtitleLineLimit == nil)
                        .tronListMarker(.subtext)
                }
                if let footnote {
                    Text(footnote)
                        .font(footnoteIsIdentifier
                            ? TronTypography.code(size: TronTypography.sizeSecondary + secondaryTextSizeAdjustment)
                            : TronTypography.settingsSubtext(adjustment: secondaryTextSizeAdjustment))
                        .foregroundStyle(Color.tronTextMuted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .tronListMarker(.metadata)
                }
            }

        }
        .padding(.vertical, controlSize == .small && !dynamicTypeSize.isAccessibilitySize ? TronSpacing.xl : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

private struct TronSettingsRowLayout: Layout {
    let spacing: CGFloat
    let stackedSpacing: CGFloat?
    let stackedLeadingInset: CGFloat

    private static let minimumLabelTextWidth: CGFloat = 96

    private struct Arrangement {
        var labels: CGFloat
        var trailing: CGFloat
        var stacked = false
    }

    private func arrange(_ subviews: Subviews, in width: CGFloat) -> Arrangement {
        guard subviews.count == 2 else { return Arrangement(labels: width, trailing: 0) }
        let trailingIdeal = subviews[1].sizeThatFits(.unspecified).width
        guard trailingIdeal > 0.5 else { return Arrangement(labels: width, trailing: 0) }
        let available = max(0, width - spacing)
        let labelsIdeal = subviews[0].sizeThatFits(.unspecified).width
        if labelsIdeal + trailingIdeal <= available {
            let room = available - labelsIdeal
            let trailing = max(trailingIdeal, min(room, subviews[1].sizeThatFits(ProposedViewSize(width: room, height: nil)).width))
            return Arrangement(labels: available - trailing, trailing: trailing)
        }
        let trailingMinimum = subviews[1].sizeThatFits(ProposedViewSize(width: 0, height: nil)).width
        let trailing = min(trailingIdeal, max(available * 0.45, trailingMinimum))
        if stackedSpacing != nil || available - trailing < stackedLeadingInset + Self.minimumLabelTextWidth {
            return Arrangement(labels: width, trailing: min(trailingIdeal, max(0, width - stackedLeadingInset)), stacked: true)
        }
        return Arrangement(labels: available - trailing, trailing: trailing)
    }

    private func heights(_ subviews: Subviews, _ arrangement: Arrangement) -> (labels: CGFloat, trailing: CGFloat) {
        (subviews.first?.sizeThatFits(ProposedViewSize(width: arrangement.labels, height: nil)).height ?? 0,
         subviews.count == 2 ? subviews[1].sizeThatFits(ProposedViewSize(width: arrangement.trailing, height: nil)).height : 0)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? subviews.reduce(0) { $0 + $1.sizeThatFits(.unspecified).width } + spacing
        let arrangement = arrange(subviews, in: width)
        let (labels, trailing) = heights(subviews, arrangement)
        let height = arrangement.stacked ? labels + (stackedSpacing ?? spacing) + trailing : max(labels, trailing)
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let arrangement = arrange(subviews, in: bounds.width)
        if arrangement.stacked {
            let (labels, _) = heights(subviews, arrangement)
            subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.minY), anchor: .topLeading,
                              proposal: ProposedViewSize(width: arrangement.labels, height: nil))
            subviews[1].place(at: CGPoint(x: bounds.maxX, y: bounds.minY + labels + (stackedSpacing ?? spacing)), anchor: .topTrailing,
                              proposal: ProposedViewSize(width: arrangement.trailing, height: nil))
            return
        }
        subviews.first?.place(at: CGPoint(x: bounds.minX, y: bounds.midY), anchor: .leading,
                              proposal: ProposedViewSize(width: arrangement.labels, height: nil))
        if subviews.count == 2 {
            subviews[1].place(at: CGPoint(x: bounds.maxX, y: bounds.midY), anchor: .trailing,
                              proposal: ProposedViewSize(width: arrangement.trailing, height: nil))
        }
    }
}

struct TronSetupCardLabel: View {
    let icon: String
    let title: String
    let value: String
    let caption: String
    let accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                    .frame(width: 16)
                Text(title)
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .bold))
                Spacer(minLength: 10)
                Text(value)
                    .font(TronTypography.sans(size: TronTypography.sizeXL, weight: .bold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.55)
                    .truncationMode(.middle)
            }
            .foregroundStyle(accent)
            HStack(alignment: .top, spacing: 8) {
                Color.clear.frame(width: 16, height: 1)
                VStack(alignment: .leading, spacing: 6) {
                    Text(caption)
                        .font(TronTypography.settingsRowSubtext)
                        .foregroundStyle(Color.tronTextMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .tronGlassSurface(accent: accent, cornerRadius: 12, tintOpacity: 0.15, interactive: true)
    }
}

extension TronSettingsRow where Trailing == EmptyView {
    init(
        icon: String?,
        title: String,
        subtitle: String? = nil,
        subtitleLineLimit: Int? = 2,
        subtitleIsMarkdown: Bool = false,
        titleIsIdentifier: Bool = false,
        accent: Color = .tronPrimary,
        titleFont: Font = TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold),
        titleColor: Color = .tronTextPrimary,
        subtitleColor: Color = .tronTextPrimary,
        subtitleFont: Font? = nil,
        feedTrailing: String? = nil
    ) {
        self.init(
            icon: icon,
            title: title,
            subtitle: subtitle,
            subtitleLineLimit: subtitleLineLimit,
            subtitleIsMarkdown: subtitleIsMarkdown,
            titleIsIdentifier: titleIsIdentifier,
            accent: accent,
            titleFont: titleFont,
            titleColor: titleColor,
            subtitleColor: subtitleColor,
            subtitleFont: subtitleFont,
            feedTrailing: feedTrailing
        ) { EmptyView() }
    }
}

struct TronInfoCard: View {
    let icon: String
    let text: String
    var accent: Color = .tronCyan
    var usesSemanticAccent = false
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    private var resolvedAccent: Color {
        guard !usesSemanticAccent else { return accent }
        return settingsTheme?.informationalAccent ?? accent
    }

    var body: some View {
        HStack(alignment: .center, spacing: TronSpacing.xl) {
            Image(systemName: icon)
                .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                .foregroundStyle(resolvedAccent)
                .frame(width: 22, height: 22, alignment: .center)
                .accessibilityHidden(true)
            Text(text)
                .font(TronTypography.bodySM)
                .foregroundStyle(Color.tronTextPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface(
            accent: resolvedAccent,
            tintOpacity: 0.09,
            respectsSettingsTheme: false
        )
    }
}

struct TronSettingsDivider: View {
    var accent: Color = .tronPrimary
    var leadingPadding = TronSettingsLayoutPolicy.dividerLeadingPadding
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        Divider()
            .overlay((settingsTheme?.accent ?? accent).opacity(0.14))
            .padding(.leading, leadingPadding)
    }
}

enum TronSettingsValuePlacement: Equatable, Sendable {
    case secondaryLine
    case trailing
}

enum TronSettingsRowSemantics {
    static func valuePlacement(hasTrailingControl: Bool) -> TronSettingsValuePlacement {
        hasTrailingControl ? .secondaryLine : .trailing
    }
}

struct TronDynamicValue: View {
    let text: String
    var color: Color = .tronTextPrimary
    @Environment(\.tronSettingsSecondaryTextSizeAdjustment) private var secondaryTextSizeAdjustment

    var body: some View {
        Text(text)
            .font(TronTypography.code(size: TronTypography.sizeSecondary + secondaryTextSizeAdjustment))
            .foregroundStyle(color)
            .lineLimit(1)
            .truncationMode(.middle)
            .multilineTextAlignment(.trailing)
            .minimumScaleFactor(0.75)
    }
}

struct TronValueRow<Trailing: View>: View {
    let icon: String
    let title: String
    let detail: String?
    let value: String?
    private let valuePlacement: TronSettingsValuePlacement
    let accent: Color
    let trailing: Trailing
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronSettingsSecondaryTextSizeAdjustment) private var secondaryTextSizeAdjustment

    init(
        icon: String,
        title: String,
        detail: String? = nil,
        value: String? = nil,
        accent: Color = .tronPrimary,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.icon = icon
        self.title = title
        self.detail = detail
        self.value = value
        valuePlacement = TronSettingsRowSemantics.valuePlacement(hasTrailingControl: true)
        self.accent = accent
        self.trailing = trailing()
    }

    private init(
        icon: String,
        title: String,
        detail: String?,
        value: String?,
        valuePlacement: TronSettingsValuePlacement,
        accent: Color,
        trailing: Trailing
    ) {
        self.icon = icon
        self.title = title
        self.detail = detail
        self.value = value
        self.valuePlacement = valuePlacement
        self.accent = accent
        self.trailing = trailing
    }

    private var secondaryText: String? {
        switch valuePlacement {
        case .secondaryLine: value ?? detail
        case .trailing: detail
        }
    }

    var body: some View {
        TronSettingsRow(icon: icon, title: title, subtitle: secondaryText, accent: accent) {
            if valuePlacement == .trailing, let value, !value.isEmpty {
                TronDynamicValue(text: value).layoutPriority(1)
            }
            trailing
        }
    }
}

extension TronValueRow where Trailing == EmptyView {
    init(
        icon: String,
        title: String,
        detail: String? = nil,
        value: String? = nil,
        accent: Color = .tronPrimary
    ) {
        self.init(
            icon: icon,
            title: title,
            detail: detail,
            value: value,
            valuePlacement: TronSettingsRowSemantics.valuePlacement(hasTrailingControl: false),
            accent: accent,
            trailing: EmptyView()
        )
    }
}

enum TronToggleMotionPolicy {
    static let controlWidth: CGFloat = 50
    static let controlHeight: CGFloat = 30
    static let stretchedThumbScale: CGFloat = 1.16

    static func thumbScale(isStretched: Bool, reduceMotion: Bool) -> CGFloat {
        reduceMotion || !isStretched ? 1 : stretchedThumbScale
    }
}

enum TronToggleContrastPolicy {
    static func trackColor(isOn: Bool, accent: Color, colorScheme: ColorScheme) -> Color {
        guard colorScheme == .dark else { return accent.opacity(isOn ? 0.28 : 0.08) }
        return isOn ? accent.opacity(0.52) : Color.white.opacity(0.18)
    }

    static func thumbColor(isOn: Bool, accent: Color, colorScheme: ColorScheme) -> Color {
        guard colorScheme == .dark else { return isOn ? accent : Color.tronTextMuted }
        return isOn ? .white : Color.white.opacity(0.78)
    }
}

struct TronToggleControl: View {
    let isOn: Bool
    let accent: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack(alignment: isOn ? .trailing : .leading) {
            Capsule().fill(TronToggleContrastPolicy.trackColor(
                isOn: isOn,
                accent: accent,
                colorScheme: colorScheme
            ))
            Circle()
                .fill(TronToggleContrastPolicy.thumbColor(
                    isOn: isOn,
                    accent: accent,
                    colorScheme: colorScheme
                ))
                .padding(4)
                .phaseAnimator([false, true, false], trigger: isOn) { thumb, isStretched in
                    thumb.scaleEffect(
                        x: TronToggleMotionPolicy.thumbScale(
                            isStretched: isStretched,
                            reduceMotion: reduceMotion
                        ),
                        y: 1
                    )
                } animation: { isStretched in
                    if reduceMotion {
                        .linear(duration: 0.01)
                    } else if isStretched {
                        .smooth(duration: 0.09)
                    } else {
                        .spring(duration: 0.16, bounce: 0.18)
                    }
                }
        }
        .frame(
            width: TronToggleMotionPolicy.controlWidth,
            height: TronToggleMotionPolicy.controlHeight
        )
        .glassEffect(.regular.tint(accent.opacity(isOn ? 0.14 : 0.05)), in: Capsule())
        .animation(reduceMotion ? .linear(duration: 0.12) : .snappy(duration: 0.18), value: isOn)
        .accessibilityHidden(true)
    }
}

struct TronToggleRow: View {
    let icon: String
    let title: String
    let detail: String?
    let accent: Color
    var isEnabled = true
    @Binding var isOn: Bool
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    init(
        icon: String,
        title: String,
        detail: String? = nil,
        accent: Color = .tronPrimary,
        isEnabled: Bool = true,
        isOn: Binding<Bool>
    ) {
        self.icon = icon
        self.title = title
        self.detail = detail
        self.accent = accent
        self.isEnabled = isEnabled
        _isOn = isOn
    }

    var body: some View {
        let resolvedAccent = settingsTheme?.accent ?? accent
        Button { TronHaptics.shared.toggleBinding($isOn, enabled: isEnabled).wrappedValue.toggle() } label: {
            TronValueRow(icon: icon, title: title, detail: detail, accent: resolvedAccent) {
                TronToggleControl(isOn: isOn, accent: resolvedAccent)
            }
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : 0.62)
        .accessibilityRepresentation {
            Toggle(isOn: TronHaptics.shared.toggleBinding($isOn, enabled: isEnabled)) { Text(title) }
                .disabled(!isEnabled)
                .accessibilityHint(detail ?? "")
        }
    }
}

struct TronInlineMenu<Content: View>: View {
    let title: String
    let accent: Color
    let content: Content

    init(_ title: String, accent: Color = .tronAccentText, @ViewBuilder content: () -> Content) {
        self.title = title
        self.accent = accent
        self.content = content()
    }

    var body: some View {
        Menu { content } label: {
            TronInlineActionLabel(title, accent: accent)
        }
        .accessibilityLabel(title)
    }
}

struct TronInlineActionLabel: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled
    let usesSemanticAccent: Bool
    let title: String
    var icon: String?
    var isWorking = false
    var accent: Color = .tronPrimary
    var fontSize: CGFloat?
    let alignment: Alignment
    @Environment(\.controlSize) private var controlSize
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    init(_ title: String, icon: String? = nil, isWorking: Bool = false, fontSize: CGFloat? = nil, alignment: Alignment = .trailing, accent: Color = .tronPrimary, usesSemanticAccent: Bool = false) {
        self.alignment = alignment
        self.usesSemanticAccent = usesSemanticAccent
        self.title = title
        self.icon = icon
        self.isWorking = isWorking
        self.fontSize = fontSize
        self.accent = accent
    }

    var body: some View {
        let resolvedAccent = settingsTheme?.accent ?? accent
        let iconOnly = title.isEmpty
        let height: CGFloat = controlSize == .small ? TronSettingsLayoutPolicy.compactPillHeight : 36
        HStack(spacing: 5) {
            if isWorking {
                TronPulseLoadingIndicator(accent: resolvedAccent, size: 14)
            } else if let icon {
                Image(systemName: icon)
            }
            if !iconOnly {
                Text(title)
                    .lineLimit(1)
                    .minimumScaleFactor(0.65)
            }
        }
        .font(TronTypography.sans(size: fontSize ?? TronTypography.sizeBodySM, weight: .semibold))
        .foregroundStyle(isEnabled
            ? (!usesSemanticAccent && TronSettingsButtonContrastPolicy.usesWhiteForeground(in: colorScheme) ? .white : resolvedAccent)
            : Color.tronTextMuted)
        .padding(.horizontal, iconOnly ? 0 : 10)
        .frame(width: iconOnly ? height : nil, height: iconOnly ? height : nil)
        .frame(minHeight: height)
        .glassEffect(.regular.tint(resolvedAccent.opacity(0.10)).interactive(), in: Capsule())
        .padding(
            .vertical,
            controlSize == .small
                ? (TronSettingsLayoutPolicy.compactPillTargetHeight - TronSettingsLayoutPolicy.compactPillHeight) / 2
                : 0
        )
        .frame(minWidth: controlSize == .small ? TronSettingsLayoutPolicy.compactPillTargetHeight : nil,
               alignment: alignment)
        .contentShape(Rectangle())
    }
}

struct TronCaption: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(TronTypography.settingsRowSubtext)
            .foregroundStyle(Color.tronTextMuted)
            .fixedSize(horizontal: false, vertical: true)
    }
}

enum TronDashboardContentMotion {
    static let duration: TimeInterval = 0.28

    static func animation(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeOut(duration: 0.12) : .smooth(duration: duration)
    }

    static func transition(reduceMotion: Bool) -> AnyTransition {
        reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.985))
    }

    static let sectionStaggerStep: TimeInterval = 0.08

    static func sectionRevealEnd(order: Int) -> TimeInterval {
        Double(max(order, 0)) * sectionStaggerStep + duration
    }
}

struct TronDashboardSectionReveal: ViewModifier {
    let order: Int
    let revealStart: Date?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: Bool

    init(order: Int, revealStart: Date?) {
        self.order = order
        self.revealStart = revealStart
        _shown = State(initialValue: revealStart.map {
            Date().timeIntervalSince($0) > TronDashboardContentMotion.sectionRevealEnd(order: order)
        } ?? false)
    }

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .scaleEffect(shown || reduceMotion ? 1 : 0.985)
            .onAppear { reveal() }
            .onChange(of: revealStart) { _, _ in reveal() }
    }

    private func reveal() {
        #if HOSTED_TEST
        if shown { TronDashboardRevealProbe.shared.shownOrders.insert(order) }
        #endif
        guard !shown, let revealStart else { return }
        let elapsed = max(0, Date().timeIntervalSince(revealStart))
        let animation = reduceMotion
            ? TronDashboardContentMotion.animation(reduceMotion: true)
            : TronDashboardContentMotion.animation(reduceMotion: false)
                .delay(max(0, Double(order) * TronDashboardContentMotion.sectionStaggerStep - elapsed))
        withAnimation(animation) { shown = true }
        #if HOSTED_TEST
        TronDashboardRevealProbe.shared.shownOrders.insert(order)
        TronDashboardRevealProbe.shared.reveals.append(order)
        #endif
    }
}

#if HOSTED_TEST
@MainActor @Observable
final class TronDashboardRevealProbe {
    static let shared = TronDashboardRevealProbe()
    var reveals: [Int] = []
    var shownOrders: Set<Int> = []

    var summary: String {
        "orders:\(shownOrders.sorted().map(String.init).joined(separator: ",")) reveals:\(reveals.count)"
    }
}
#endif

extension View {
    func tronDashboardSectionReveal(order: Int, revealStart: Date?) -> some View {
        modifier(TronDashboardSectionReveal(order: order, revealStart: revealStart))
    }
}

enum TronPulseLoadingIndicatorEngine {
    static let pulseCount = 3
    static let cycleDuration = 1.6
    static let visualFootprintScale: CGFloat = 1.2

    static func visualSize(for requestedSize: CGFloat) -> CGFloat {
        requestedSize * visualFootprintScale
    }

    static func animationPaused(
        reduceMotion: Bool,
        sceneActive: Bool,
        surfaceActive: Bool = true
    ) -> Bool {
        reduceMotion || !sceneActive || !surfaceActive
    }

    static func progress(pulse: Int, time: Double) -> Double {
        let offset = Double(pulse) / Double(pulseCount)
        let raw = time / cycleDuration - offset
        return raw - floor(raw)
    }

    static func scale(progress: Double) -> Double {
        0.08 + 0.92 * min(1, max(0, progress))
    }

    static func opacity(progress: Double) -> Double {
        let remaining = 1 - min(1, max(0, progress))
        return 0.62 * remaining * remaining
    }
}

struct TronPulseLoadingIndicator: View {
    var accent: Color = .tronPrimary
    var size: CGFloat = 18

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var isVisible = false

    var body: some View {
        let resolvedAccent = settingsTheme?.accent ?? accent
        let visualSize = TronPulseLoadingIndicatorEngine.visualSize(for: size)
        Group {
            if reduceMotion {
                Circle()
                    .fill(resolvedAccent.opacity(0.72))
                    .frame(width: visualSize * 0.48, height: visualSize * 0.48)
            } else {
                TronPulseRings(
                    accent: resolvedAccent,
                    animating: !TronPulseLoadingIndicatorEngine.animationPaused(
                        reduceMotion: reduceMotion,
                        sceneActive: scenePhase == .active,
                        surfaceActive: presentationActivity.allowsContinuousAnimation && isVisible
                    )
                )
            }
        }
        .frame(width: visualSize, height: visualSize)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        .accessibilityHidden(true)
    }
}

private struct TronPulseRings: UIViewRepresentable {
    let accent: Color
    let animating: Bool

    func makeUIView(context: Context) -> TronPulseRingsView { TronPulseRingsView() }

    func updateUIView(_ view: TronPulseRingsView, context: Context) {
        view.update(color: accent.resolve(in: context.environment).cgColor, animating: animating)
    }
}

final class TronPulseRingsView: UIView {
    private let rings = (0..<TronPulseLoadingIndicatorEngine.pulseCount).map { _ in CAShapeLayer() }
    private var animating: Bool?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        rings.forEach(layer.addSublayer)
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for ring in rings {
            ring.bounds = bounds
            ring.position = CGPoint(x: bounds.midX, y: bounds.midY)
            ring.path = UIBezierPath(ovalIn: bounds).cgPath
        }
        CATransaction.commit()
    }

    func update(color: CGColor, animating: Bool) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        rings.forEach { $0.fillColor = color }
        if animating != self.animating || (animating && rings.first?.animation(forKey: "pulse") == nil) {
            self.animating = animating
            animating ? start() : freeze()
        }
        CATransaction.commit()
    }

    private func start() {
        let now = CACurrentMediaTime()
        let cycle = TronPulseLoadingIndicatorEngine.cycleDuration
        for (pulse, ring) in rings.enumerated() {
            ring.transform = CATransform3DIdentity
            let begin = ring.convertTime(
                now - TronPulseLoadingIndicatorEngine.progress(pulse: pulse, time: now) * cycle, from: nil)
            let scale = CABasicAnimation(keyPath: "transform.scale")
            scale.fromValue = TronPulseLoadingIndicatorEngine.scale(progress: 0)
            scale.toValue = TronPulseLoadingIndicatorEngine.scale(progress: 1)
            let opacity = CABasicAnimation(keyPath: "opacity")
            opacity.fromValue = TronPulseLoadingIndicatorEngine.opacity(progress: 0)
            opacity.toValue = TronPulseLoadingIndicatorEngine.opacity(progress: 1)
            opacity.timingFunction = CAMediaTimingFunction(controlPoints: 1 / 3, 2 / 3, 2 / 3, 1)
            let group = CAAnimationGroup()
            group.animations = [scale, opacity]
            group.duration = cycle
            group.repeatCount = .infinity
            group.beginTime = begin
            group.isRemovedOnCompletion = false
            ring.add(group, forKey: "pulse")
        }
    }

    private func freeze() {
        let now = CACurrentMediaTime()
        for (pulse, ring) in rings.enumerated() {
            let progress = TronPulseLoadingIndicatorEngine.progress(pulse: pulse, time: now)
            ring.removeAnimation(forKey: "pulse")
            ring.setAffineTransform(CGAffineTransform(
                scaleX: TronPulseLoadingIndicatorEngine.scale(progress: progress),
                y: TronPulseLoadingIndicatorEngine.scale(progress: progress)))
            ring.opacity = Float(TronPulseLoadingIndicatorEngine.opacity(progress: progress))
        }
    }
}

struct TronPlaceholderState: View {
    let title: String
    var detail: String? = nil
    let icon: String
    var accent: Color? = nil
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        VStack(spacing: TronSpacing.md) {
            VStack(spacing: TronSpacing.md) {
                Image(systemName: icon)
                    .font(TronTypography.sans(size: 34, weight: .medium))
                    .foregroundStyle(accent ?? settingsTheme?.accent ?? .tronSlate)
                    .symbolRenderingMode(.hierarchical)
                    .accessibilityHidden(true)
                Text(title)
                    .font(TronTypography.headline)
                    .foregroundStyle(Color.tronTextPrimary)
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(TronTypography.bodySM)
                        .foregroundStyle(Color.tronTextSecondary)
                }
            }
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(TronActionButtonStyle(expands: false))
            }
        }
        .padding(TronSpacing.xl)
        .frame(maxWidth: .infinity)
    }
}

struct TronSheetLoadingState: View {
    let label: String
    var accent: Color = .tronPrimary
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
            .preference(
                key: TronSheetLoadingPreferenceKey.self,
                value: TronSheetLoadingRequest(label: label, accent: settingsTheme?.accent ?? accent)
            )
    }
}

struct TronSheetLoadingRequest: Equatable {
    let label: String
    let accent: Color
}

struct TronSheetLoadingPreferenceKey: PreferenceKey {
    static let defaultValue: TronSheetLoadingRequest? = nil
    static func reduce(value: inout TronSheetLoadingRequest?, nextValue: () -> TronSheetLoadingRequest?) {
        if value == nil { value = nextValue() }
    }
}

struct TronSheetLoadingHostModifier: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var loading = false

    func body(content: Content) -> some View {
        content
            .environment(\.tronSheetContentLoading, loading)
            .overlayPreferenceValue(TronSheetLoadingPreferenceKey.self) { request in
                ZStack {
                    if let request {
                        TronPulseLoadingIndicator(accent: request.accent, size: 44)
                            .padding(18)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(request.label)
                            .accessibilityIdentifier("sheet-loading")
                            .transition(.opacity)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea()
                .allowsHitTesting(false)
                .animation(TronDashboardContentMotion.animation(reduceMotion: reduceMotion),
                           value: request != nil)
            }
            #if HOSTED_TEST
            .backgroundPreferenceValue(TronSheetLoadingPreferenceKey.self) { request in
                if request != nil {
                    Color.clear
                        .contentShape(Rectangle())
                        .ignoresSafeArea()
                        .accessibilityElement()
                        .accessibilityIdentifier("sheet-loading-surface")
                }
            }
            #endif
            .onPreferenceChange(TronSheetLoadingPreferenceKey.self) { request in
                MainActor.assumeIsolated { loading = request != nil }
            }
            .transformPreference(TronSheetLoadingPreferenceKey.self) { $0 = nil }
    }
}

struct TronLoadingState: View {
    let label: String
    var accent: Color = .tronPrimary
    @Environment(\.tronSettingsVisualTheme) private var settingsTheme

    var body: some View {
        TronPulseLoadingIndicator(accent: settingsTheme?.accent ?? accent)
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
    }
}
