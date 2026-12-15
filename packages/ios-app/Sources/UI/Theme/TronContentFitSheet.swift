import SwiftUI
import UIKit

private struct TronSheetHeightHoldKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

private struct TronSheetFitKey: PreferenceKey {
    static let defaultValue: CGFloat? = nil
    static func reduce(value: inout CGFloat?, nextValue: () -> CGFloat?) {
        if let next = nextValue() { value = next }
    }
}

private struct TronSheetEndsWithTextKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

extension EnvironmentValues {
    @Entry var tronSheetFitsContent = false
    @Entry var tronSheetMeasuresContent = false
    @Entry var tronSheetKeyboardLifts = true
    @Entry var tronSheetLastSurfaceHoldsText = false
}

private struct TronContentFitSheetModifier: ViewModifier {
    @State private var measured: CGFloat?
    @State private var settled: CGFloat?
    @State private var loading = false
    @State private var holdsHeight = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.tronPadSheetScene) private var padScene
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false
    @State private var stage = TronSheetStageReference()

    private var settledContent: CGFloat? {
        guard padScene?.mode == nil, !dynamicTypeSize.isAccessibilitySize else { return nil }
        return loading || holdsHeight ? settled : measured
    }

    private var fitHeight: CGFloat? {
        guard TronSheetStage.isEnabled, let content = settledContent else { return nil }
        let height = content.rounded(.up)
        return height < (stage.value?.fitCap ?? TronSheetStage.maximumHeight) ? height : nil
    }

    private var nativeTarget: TronSheetTarget {
        guard !TronSheetStage.isEnabled, let content = settledContent else { return .large }
        let window = TronSheetWindowMetrics.current
        let keyboard = TronSheetKeyboard.shared.screenFrame.map(TronSheetWindowMetrics.keyboardLift) ?? 0
        let height = (content - window.bottomInset + keyboard).rounded(.up)
        return height < window.maximumDetent ? .fit(height) : .large
    }

    private func update(_ change: () -> Void) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction, change)
    }

    func body(content: Content) -> some View {
        let nativeTarget = nativeTarget
        let fitHeight = fitHeight
        content
            .environment(\.tronSheetFitsContent, !loading && (fitHeight != nil || nativeTarget != .large))
            .environment(\.tronSheetMeasuresContent, true)
            .onPreferenceChange(TronSheetFitKey.self) { next in
                guard next.map({ abs($0 - (measured ?? -1)) >= 0.5 }) ?? (measured != nil) else { return }
                update {
                    measured = next
                    if !loading, !holdsHeight { settled = next }
                }
            }
            .transformPreference(TronSheetFitKey.self) { $0 = nil }
            .onPreferenceChange(TronSheetHeightHoldKey.self) { held in
                holdsHeight = held
                if !loading { settled = measured }
            }
            .transformPreference(TronSheetHeightHoldKey.self) { $0 = false }
            .onPreferenceChange(TronSheetLoadingPreferenceKey.self) { request in
                let next = request != nil
                guard next != loading else { return }
                update { loading = next }
            }
            .background { TronSheetTargetReporter(target: fitHeight.map { .fit($0) } ?? .large, holdsHeight: holdsHeight, attach: { stage.value = $0 }, dismiss: dismiss,
                                                   style: colorScheme == .dark ? .dark : .light) }
            .onAppear { appeared = true }
            .modifier(TronSheetCover(nativeTarget: nativeTarget, animated: appeared && !reduceMotion))
    }
}

private struct TronSheetCover: ViewModifier {
    let nativeTarget: TronSheetTarget
    let animated: Bool

    func body(content: Content) -> some View {
        if TronSheetStage.isEnabled {
            content.presentationCompactAdaptation(.fullScreenCover).presentationBackground(.clear)
        } else {
            content
                .background { TronSheetDetentDriver(target: nativeTarget, animated: animated) }
                .presentationDragIndicator(.hidden)
        }
    }
}

private struct TronSheetStageReference {
    weak var value: TronSheetStage?
}

private struct TronSheetTargetReporter: UIViewControllerRepresentable {
    let target: TronSheetTarget
    let holdsHeight: Bool
    let attach: @MainActor (TronSheetStage) -> Void
    let dismiss: DismissAction
    let style: UIUserInterfaceStyle

    final class Controller: UIViewController {
        var target = TronSheetTarget.large
        var holdsHeight = false
        var attach: (@MainActor (TronSheetStage) -> Void)?
        private weak var attached: TronSheetStage?
        var dismiss: DismissAction?
        var style = UIUserInterfaceStyle.unspecified

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            report()
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            report()
        }

        func report() {
            var root: UIViewController = self
            while let parent = root.parent { root = parent }
            guard root.presentingViewController != nil, let sheet = TronSheetStage.stage(of: root) else { return }
            sheet.dismissAction = dismiss
            if attached !== sheet, let attach {
                attached = sheet
                Task { @MainActor in attach(sheet) }
            }
            sheet.appearance(style)
            sheet.holdsHeight = holdsHeight
            sheet.presentationDidEnd()
            sheet.contentTarget(target)
        }
    }

    func makeUIViewController(context: Context) -> Controller {
        let controller = Controller()
        controller.view.isUserInteractionEnabled = false
        controller.view.isHidden = true
        return controller
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.target = target
        controller.holdsHeight = holdsHeight
        controller.attach = attach
        controller.dismiss = dismiss
        controller.style = style
        controller.report()
    }
}

private struct TronSheetDetentDriver: UIViewControllerRepresentable {
    let target: TronSheetTarget
    let animated: Bool

    final class Controller: UIViewController {
        var target = TronSheetTarget.large
        var animated = false
        private var applied: TronSheetTarget?
        private static let appliedByRoot = NSMapTable<UIViewController, Box>.weakToStrongObjects()
        private final class Box { let target: TronSheetTarget; init(_ target: TronSheetTarget) { self.target = target } }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            apply()
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            apply()
        }

        private func floored(_ target: TronSheetTarget, under presenter: TronSheetTarget?) -> TronSheetTarget {
            switch (target, presenter) {
            case (.fit(let height), .fit(let floor)): .fit(max(height, floor))
            case (.fit, .large): .large
            default: target
            }
        }

        func apply() {
            var root: UIViewController = self
            while let parent = root.parent { root = parent }
            guard !root.isBeingDismissed, root.presentedViewController == nil, let sheet = root.sheetPresentationController else { return }
            let target = floored(target, under: root.presentingViewController.flatMap { Self.appliedByRoot.object(forKey: $0)?.target })
            Self.appliedByRoot.setObject(Box(target), forKey: root)
            let detent: UISheetPresentationController.Detent = switch target {
            case .fit(let height): .custom(identifier: .init("tron.content-fit")) { _ in height }
            case .large: .large()
            }
            guard applied != target || sheet.detents.map(\.identifier) != [detent.identifier] else { return }
            let first = applied == nil
            applied = target
            let change = {
                sheet.detents = [detent]
                sheet.selectedDetentIdentifier = detent.identifier
            }
            if animated, !first, !root.isBeingPresented { sheet.animateChanges(change) } else { change() }
        }
    }

    func makeUIViewController(context: Context) -> Controller {
        let controller = Controller()
        controller.view.isUserInteractionEnabled = false
        controller.view.isHidden = true
        return controller
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.target = target
        controller.animated = animated
        controller.apply()
        DispatchQueue.main.async { controller.apply() }
    }
}

private struct TronSheetWindowMetrics {
    let bottomInset: CGFloat
    let maximumDetent: CGFloat

    @MainActor static var current: TronSheetWindowMetrics {
        guard let window = UIApplication.shared.tronKeyWindow else {
            return TronSheetWindowMetrics(bottomInset: 0, maximumDetent: .infinity)
        }
        let insets = window.safeAreaInsets
        return TronSheetWindowMetrics(bottomInset: insets.bottom,
                                      maximumDetent: window.bounds.height - insets.top - insets.bottom)
    }

    @MainActor static func keyboardLift(_ screenFrame: CGRect) -> CGFloat {
        guard let window = UIApplication.shared.tronKeyWindow else { return 0 }
        let frame = window.convert(screenFrame, from: window.screen.coordinateSpace)
        let bottom = window.bounds.maxY
        guard frame.maxY >= bottom - 0.5 else { return 0 }
        return max(bottom - frame.minY - window.safeAreaInsets.bottom, 0)
    }
}

@MainActor private final class TronSheetFitDelivery {
    private var height: CGFloat?

    func send(_ next: CGFloat, to deliver: @escaping @MainActor (CGFloat) -> Void) {
        guard next != height else { return }
        height = next
        Task { if let height { deliver(height) } }
    }
}

struct TronSheetFitScrollModifier: ViewModifier {
    @State private var needed: CGFloat?
    @State private var delivery = TronSheetFitDelivery()
    @State private var endsWithText = false
    @Environment(\.tronSheetMeasuresContent) private var measures
    @Environment(\.tronSheetFitsContent) private var fits
    @Environment(\.tronSheetKeyboardLifts) private var lifts

    func body(content: Content) -> some View {
        if measures {
            content
                .environment(\.tronSheetMeasuresContent, false)
                .ignoresSafeArea(.container, edges: .bottom)
                .onPreferenceChange(TronSheetEndsWithTextKey.self) { endsWithText = $0 }
                .contentMargins(.bottom, fits || endsWithText || lifts && TronSheetStage.isEnabled && TronSheetKeyboard.shared.overlapsKeyWindow ? 0 : TronSheetWindowMetrics.current.bottomInset)
                .scrollBounceBehavior(.basedOnSize, axes: .vertical)
                .scrollClipDisabled(fits)
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    let insets = geometry.contentInsets
                    guard insets.top > 0 || insets.bottom > 0 else { return false }
                    delivery.send(insets.top + geometry.contentSize.height) { needed = $0 }
                    return true
                } action: { _, _ in }
                .preference(key: TronSheetFitKey.self, value: needed)
        } else {
            content
        }
    }
}

enum TronSurfaceShape {
    static func resolve(cornerRadius: CGFloat, inFittedSheet: Bool) -> AnyShape {
        guard inFittedSheet else { return AnyShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)) }
        return AnyShape(ConcentricRectangle(uniformTopCorners: .fixed(cornerRadius),
                                            uniformBottomCorners: .concentric(minimum: .fixed(cornerRadius))))
    }
}

struct TronSheetLastSurfaceClearance: ViewModifier {
    var radius: CGFloat?
    @Environment(\.tronSheetFitsContent) private var fits
    @Environment(\.tronSheetLastSurfaceHoldsText) private var holdsText
    @State private var last = false

    private var clearance: CGFloat {
        (radius.map(TronSheetStage.lastSurfaceClearance) ?? 0) + (holdsText ? TronSheetStage.bottomSafeArea : 0)
    }

    func body(content: Content) -> some View {
        content
            .padding(.bottom, TronSheetStage.isEnabled && fits && last ? clearance : 0)
            .onGeometryChange(for: Bool.self) { proxy in
                guard let sheet = proxy.bounds(of: .named(TronSheetLayout.contentSpace)) else { return false }
                return abs(sheet.height - proxy.frame(in: .named(TronSheetLayout.contentSpace)).maxY) < 1
            } action: { last = $0 }
    }
}

enum TronSheetLayout {
    static let inset: CGFloat = 18
    static let contentSpace = "tron.sheet.content"
}

extension View {
    func tronSheetContentInsets(top: CGFloat = TronSheetLayout.inset) -> some View {
        coordinateSpace(.named(TronSheetLayout.contentSpace))
            .padding(.horizontal, TronSheetLayout.inset).padding(.top, top).padding(.bottom, TronSheetLayout.inset)
    }

    func tronSheetEndsWithText(_ endsWithText: Bool = true) -> some View {
        padding(.bottom, endsWithText ? TronSheetStage.bottomSafeArea : 0)
            .preference(key: TronSheetEndsWithTextKey.self, value: endsWithText)
    }

    func tronSheetLastSurfaceHoldsText(_ holdsText: Bool) -> some View {
        environment(\.tronSheetLastSurfaceHoldsText, holdsText)
    }

    func tronContentFitSheet() -> some View {
        modifier(TronContentFitSheetModifier())
    }

    func tronSheetFitHeight(_ height: CGFloat?) -> some View {
        preference(key: TronSheetFitKey.self, value: height)
    }

    func tronSheetFitReports(_ reports: Bool) -> some View {
        transformPreference(TronSheetFitKey.self) { if !reports { $0 = nil } }
    }

    func tronSheetHoldsHeight(_ held: Bool) -> some View {
        preference(key: TronSheetHeightHoldKey.self, value: held)
    }
}
