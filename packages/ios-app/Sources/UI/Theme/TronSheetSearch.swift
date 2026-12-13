import SwiftUI
import UIKit

struct TronSheetSearchScope<Value: Hashable>: Identifiable {
    let label: String
    let value: Value
    var id: Value { value }
}

private enum TronSheetSearchMetrics {
    static let control: CGFloat = 44
    static let gap: CGFloat = 8
    static let padding: CGFloat = 8
    static let scopes: CGFloat = 44

    static func motion(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeInOut(duration: 0.2) : .smooth(duration: 0.22)
    }
}

private struct TronSheetSearchModifier<Scope: Hashable, Results: View>: ViewModifier {
    @Binding var text: String
    @Binding var isPresented: Bool
    let prompt: String
    let scope: Binding<Scope>?
    let scopes: [TronSheetSearchScope<Scope>]
    let placement: ToolbarItemPlacement
    let results: Results
    @Environment(\.tronSettingsVisualTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focused: Bool
    @State private var mounted = false
    @State private var button: CGRect?
    @State private var stage = CGRect.zero
    @State private var column: CGFloat?
    @State private var closing = 0

    private typealias M = TronSheetSearchMetrics
    private var accent: Color { TronSheetTint.resolve(nil, theme: theme) }
    private var morphs: Bool { !reduceMotion }
    private var fieldRow: CGFloat { M.control + 2 * M.padding }
    private var chrome: CGFloat { fieldRow + (scope == nil ? 0 : M.scopes) }
    private var motion: Animation { M.motion(reduceMotion: reduceMotion) }
    private var inPlace: Bool { Results.self == EmptyView.self }

    func body(content: Content) -> some View {
        ZStack(alignment: .top) {
            if inPlace {
                content
                    .environment(\.tronSheetKeyboardLifts, false)
                    .scrollDismissesKeyboard(.interactively)
                    .environment(\.tronTopBlurExtent, isPresented ? chrome : 0)
                    .safeAreaPadding(.top, isPresented ? chrome : 0)
                    .transaction { if !morphs { $0.animation = nil } }
            } else {
                content
                    .environment(\.tronSheetKeyboardLifts, false)
                    .offset(y: isPresented && morphs ? chrome : 0)
                    .opacity(isPresented ? 0 : 1)
                    .allowsHitTesting(!isPresented)
                    .accessibilityHidden(isPresented)
            }
            if mounted, !inPlace {
                results
                    .environment(\.tronSheetFitsContent, false)
                    .tronSheetFitReports(false)
                    .scrollDismissesKeyboard(.interactively)
                    .environment(\.tronTopBlurExtent, chrome)
                    .safeAreaPadding(.top, chrome)
                    .offset(y: isPresented || !morphs ? 0 : -chrome)
                    .opacity(isPresented ? 1 : 0)
                    .allowsHitTesting(isPresented)
                    .accessibilityHidden(!isPresented)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("tron-sheet-search-results")
                    .transition(.asymmetric(insertion: morphs ? .opacity.combined(with: .offset(y: -chrome)) : .opacity, removal: .identity))
            }
            bar
        }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { stage = $0 }
        .background { TronNavigationBarColumn { column = $0 } }
        .onChange(of: isPresented, initial: true) { _, now in if now { mounted = true } }
        .tronSheetHoldsHeight(isPresented || mounted)
        .interactiveDismissDisabled(isPresented)
        .toolbar {
            if !isPresented {
                ToolbarItem(placement: placement) {
                    Button(action: open) {
                        Image(systemName: "magnifyingglass")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction()
                            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { button = $0 }
                    }
                    .accessibilityLabel("Search")
                    .accessibilityIdentifier("tron-sheet-search-button")
                }
            }
        }
    }

    private var bar: some View {
        let center = column ?? stage.width - TronSheetLayout.inset - M.control / 2
        let cancel = CGRect(x: center - M.control / 2, y: M.padding, width: M.control, height: M.control)
        let full = CGRect(x: TronSheetLayout.inset, y: M.padding,
                          width: max(M.control, cancel.minX - M.gap - TronSheetLayout.inset), height: M.control)
        let closed = morphs ? button.map {
            CGRect(x: $0.midX - stage.minX - M.control / 2, y: $0.midY - stage.minY - M.control / 2, width: M.control, height: M.control)
        } ?? CGRect(origin: full.origin, size: CGSize(width: M.control, height: M.control)) : full
        let field = isPresented ? full : closed
        let cancelFrame = isPresented || !morphs ? cancel : CGRect(x: closed.maxX - M.control, y: closed.minY, width: M.control, height: M.control)
        return ZStack(alignment: .topLeading) {
            GlassEffectContainer(spacing: M.gap) {
                ZStack(alignment: .topLeading) {
                    fieldCapsule
                        .frame(width: field.width, height: field.height)
                        .offset(x: field.minX, y: field.minY)
                    cancelButton
                        .scaleEffect(isPresented || !morphs ? 1 : 0.5)
                        .offset(x: cancelFrame.minX, y: cancelFrame.minY)
                }
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            if let scope {
                chips(scope)
                    .frame(height: M.scopes)
                    .offset(y: isPresented || !morphs ? fieldRow : field.minY)
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .foregroundStyle(accent)
        .opacity(isPresented ? 1 : 0)
        .allowsHitTesting(isPresented)
        .accessibilityHidden(!isPresented)
        .accessibilitySortPriority(1)
    }

    private var fieldCapsule: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                .accessibilityHidden(true)
            if mounted {
                TextField(prompt, text: $text)
                    .font(TronTypography.sans(size: TronTypography.sizeBody))
                    .foregroundStyle(Color.tronPrimary)
                    .tint(accent)
                    .focused($focused)
                    .onChange(of: isPresented, initial: true) { _, open in if open { focused = true } }
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("tron-sheet-search-field")
                    .transition(.asymmetric(insertion: .opacity, removal: .identity))
            }
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(TronTypography.sans(size: TronTypography.sizeBody))
                        .frame(minWidth: 28, minHeight: M.control)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear")
                .accessibilityIdentifier("tron-sheet-search-clear")
            }
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .clipShape(Capsule())
        .glassEffect(.regular.interactive(), in: Capsule())
    }

    private var cancelButton: some View {
        Button(action: close) {
            Image(systemName: "xmark")
                .font(TronTypography.buttonSM)
                .frame(width: M.control, height: M.control)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Circle())
        .accessibilityLabel("Cancel search")
        .accessibilityIdentifier("tron-sheet-search-cancel")
    }

    private func open() {
        withAnimation(motion) {
            mounted = true
            isPresented = true
        }
    }

    private func close() {
        focused = false
        closing += 1
        let pass = closing
        withAnimation(motion) {
            text = ""
            isPresented = false
        } completion: {
            if !isPresented, pass == closing { mounted = false }
        }
    }

    private func chips(_ scope: Binding<Scope>) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(scopes) { option in
                    let selected = scope.wrappedValue == option.value
                    Button { scope.wrappedValue = option.value } label: {
                        Text(option.label)
                            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 12).frame(minHeight: 32)
                            .glassEffect(.regular.tint(accent.opacity(selected ? 0.22 : 0)).interactive(), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .frame(minHeight: M.control)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(.horizontal, TronSheetLayout.inset)
        }
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("tron-sheet-search-scopes")
    }
}

private struct TronNavigationBarColumn: UIViewRepresentable {
    let report: (CGFloat) -> Void

    func makeUIView(context: Context) -> Probe {
        let probe = Probe()
        probe.isUserInteractionEnabled = false
        probe.report = report
        return probe
    }

    func updateUIView(_ probe: Probe, context: Context) {
        probe.report = report
        probe.setNeedsLayout()
    }

    final class Probe: UIView {
        var report: ((CGFloat) -> Void)?
        private var reported: CGFloat?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            measure()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            measure()
        }

        private func measure() {
            var responder: UIResponder? = self
            while let next = responder, !(next is UIViewController) { responder = next.next }
            guard window != nil, let bar = (responder as? UIViewController)?.navigationController?.navigationBar else { return }
            let trailing = Self.controls(in: bar).map { $0.convert($0.bounds, to: bar) }.filter { $0.midX > bar.bounds.midX }.max { $0.maxX < $1.maxX }
            if trailing == nil, reported != nil { return }
            let edge = bar.bounds.maxX - bar.directionalLayoutMargins.trailing - TronSheetSearchMetrics.control / 2
            let center = bar.convert(CGPoint(x: trailing?.midX ?? edge, y: 0), to: self).x
            guard center != reported else { return }
            reported = center
            DispatchQueue.main.async { [report] in report?(center) }
        }

        private static func controls(in view: UIView) -> [UIControl] {
            view.subviews.filter { !$0.isHidden && $0.alpha > 0 }.flatMap { child in
                (child as? UIControl).map { [$0] } ?? controls(in: child)
            }
        }
    }
}

extension View {
    func tronSheetSearch(text: Binding<String>, isPresented: Binding<Bool>, prompt: String,
                         placement: ToolbarItemPlacement = .topBarTrailing) -> some View {
        tronSheetSearch(text: text, isPresented: isPresented, prompt: prompt, placement: placement) { EmptyView() }
    }

    func tronSheetSearch<Results: View>(text: Binding<String>, isPresented: Binding<Bool>, prompt: String,
                                        placement: ToolbarItemPlacement = .topBarTrailing, @ViewBuilder results: () -> Results) -> some View {
        modifier(TronSheetSearchModifier<Int, Results>(text: text, isPresented: isPresented, prompt: prompt,
                                                       scope: nil, scopes: [], placement: placement, results: results()))
    }

    func tronSheetSearch<Scope: Hashable, Results: View>(
        text: Binding<String>, isPresented: Binding<Bool>, prompt: String, scope: Binding<Scope>,
        scopes: [TronSheetSearchScope<Scope>], placement: ToolbarItemPlacement,
        @ViewBuilder results: () -> Results
    ) -> some View {
        modifier(TronSheetSearchModifier(text: text, isPresented: isPresented, prompt: prompt,
                                         scope: scope, scopes: scopes, placement: placement, results: results()))
    }
}

enum TronSymbol {
    static let filter = "line.3.horizontal.decrease"
    static let filterActive = "line.3.horizontal.decrease.circle.fill"
}

struct TronFilterMenu<Content: View>: View {
    let isFiltered: Bool
    let identifier: String
    var value: String? = nil
    var reset: (title: String, action: () -> Void)? = nil
    @ViewBuilder let content: () -> Content

    var body: some View {
        Menu {
            if let reset {
                Toggle(reset.title, isOn: Binding(get: { !isFiltered }, set: { if $0 { reset.action() } }))
                content().pickerStyle(.menu)
            } else {
                content()
            }
        } label: {
            Image(systemName: isFiltered ? TronSymbol.filterActive : TronSymbol.filter)
                .font(TronTypography.buttonSM)
                .contentTransition(.symbolEffect(.replace))
                .tronToolbarAction()
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Filter")
        .accessibilityValue(value ?? (isFiltered ? "Filtered" : "All"))
        .accessibilityIdentifier(identifier)
    }
}

struct TronFilterPicker<Value: Hashable>: View {
    let title: String
    @Binding var selection: Value
    let options: [(title: String, value: Value)]

    var body: some View {
        Picker(title, selection: $selection) {
            ForEach(options, id: \.value) { Text($0.title).tag($0.value) }
        }
    }
}
