import SwiftUI
import UIKit

@MainActor protocol TronSheetDragExempt: UIView {}

enum TronSheetTarget: Equatable {
    case fit(CGFloat)
    case large
}

extension UIApplication {
    var tronKeyWindow: UIWindow? { connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first }
}

struct SheetDeck: Equatable, Sendable {
    var peek: CGFloat = 12
    var inset: CGFloat = 10
    var falloff: CGFloat = 0.62
    var visibleDepth: CGFloat = 6

    func steps(_ depth: CGFloat) -> CGFloat {
        depth > 0 ? (1 - pow(falloff, depth)) / (1 - falloff) : 0
    }

    func contentOpacity(_ depth: CGFloat) -> CGFloat {
        let t = min(max((depth - 0.55) / 0.45, 0), 1)
        return 1 - t * t * (3 - 2 * t)
    }

    func card(behind front: CGRect, depth: CGFloat) -> CGRect {
        let back = steps(depth)
        let dx = min(inset * back, front.width * 0.25)
        return CGRect(x: front.minX + dx, y: front.minY - peek * back, width: front.width - 2 * dx,
                      height: front.height + peek * back)
    }
}

@MainActor
@Observable
final class TronSheetKeyboard {
    static let shared = TronSheetKeyboard()
    private(set) var screenFrame: CGRect?
    @ObservationIgnored private var tokens: [NSObjectProtocol] = []

    func start() {
        guard tokens.isEmpty else { return }
        let names = [UIResponder.keyboardWillShowNotification, UIResponder.keyboardWillChangeFrameNotification,
                     UIResponder.keyboardWillHideNotification]
        tokens = names.map { name in
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
                let info = note.userInfo ?? [:]
                guard info[UIResponder.keyboardIsLocalUserInfoKey] as? Bool != false else { return }
                let hidden = note.name == UIResponder.keyboardWillHideNotification
                let frame = hidden ? nil : (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue
                let begin = (info[UIResponder.keyboardFrameBeginUserInfoKey] as? NSValue)?.cgRectValue
                let duration = info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
                let curve = info[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt ?? 7
                MainActor.assumeIsolated {
                    if frame != nil, begin == frame, TronSheetKeyboard.shared.screenFrame != nil { return }
                    TronSheetKeyboard.shared.screenFrame = frame
                    TronSheetStage.keyboardMoved(duration: duration, curve: curve)
                }
            }
        }
    }

    var overlapsKeyWindow: Bool { UIApplication.shared.tronKeyWindow.map(overlaps) ?? false }

    func overlaps(_ view: UIView) -> Bool { top(in: view) < view.bounds.maxY }

    func top(in view: UIView) -> CGFloat {
        guard let screenFrame, let window = (view as? UIWindow) ?? view.window else { return .infinity }
        let local = view.convert(screenFrame, from: window.screen.coordinateSpace)
        return local.maxY >= view.bounds.maxY - 0.5 && local.minY < view.bounds.maxY ? local.minY : .infinity
    }
}

@MainActor
final class TronSheetTransitioningDelegate: NSObject, UIViewControllerTransitioningDelegate {
    static let shared = TronSheetTransitioningDelegate()

    func animationController(forPresented presented: UIViewController, presenting: UIViewController,
                             source: UIViewController) -> (any UIViewControllerAnimatedTransitioning)? {
        TronSheetTransition(presenting: true)
    }

    func animationController(forDismissed dismissed: UIViewController) -> (any UIViewControllerAnimatedTransitioning)? {
        TronSheetTransition(presenting: false)
    }
}

@MainActor
private final class TronSheetTransition: NSObject, UIViewControllerAnimatedTransitioning {
    let presenting: Bool

    init(presenting: Bool) { self.presenting = presenting }

    func transitionDuration(using context: (any UIViewControllerContextTransitioning)?) -> TimeInterval {
        presenting ? TronSheetStage.openResponse : TronSheetStage.response
    }

    func animateTransition(using context: any UIViewControllerContextTransitioning) {
        guard let controller = context.viewController(forKey: presenting ? .to : .from),
              let stage = TronSheetStage.stage(of: controller) else { return context.completeTransition(!context.transitionWasCancelled) }
        if presenting { stage.open(context) } else { stage.close(context) }
    }
}

private final class TronSheetCardView: UIView {
    var escape: (() -> Bool)?
    var safeAreaChanged: (() -> Void)?
    override func accessibilityPerformEscape() -> Bool { escape?() ?? false }
    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        safeAreaChanged?()
    }
}

@MainActor
final class TronSheetStage: NSObject, UIGestureRecognizerDelegate {
    private enum Phase { case measuring, shown, dismissing }

    static let response: TimeInterval = 0.45
    static let openResponse: TimeInterval = 0.36
    private static let inset: CGFloat = 8
    private static let toolbarDrop: CGFloat = 16
    private static let dimming: CGFloat = 0.478
    static let topRadius: CGFloat = 38
    private static let restingBottomRadius: CGFloat = 54
    private static let keyboardCornerRadius: CGFloat = 27
    private static let scrubFling: CGFloat = 800
    private static let catchTime: TimeInterval = 0.2
    private static let holeBorder: CGFloat = 2000
    private static let deck = SheetDeck()
    private static var live: [TronSheetStage] = []

    static var isEnabled: Bool { UIDevice.current.userInterfaceIdiom == .phone }

    var dismissAction: DismissAction?
    var animates = true
    var holdsHeight = false
    private weak var presentedViewController: UIViewController?
    private weak var containerView: UIView?
    private let card = TronSheetCardView()
    private let glass = UIVisualEffectView(effect: UIGlassEffect())
    private let hole = UIView()
    private let backdrop = UIView()
    private let pan = UIPanGestureRecognizer()
    private let scrubPan = UIPanGestureRecognizer()
    private var scrubbing: Scrub?
    private var bottomRadius: CGFloat = 0
    private var placed = CGRect.zero
    private var phase = Phase.measuring
    private var target = TronSheetTarget.large
    private var drag: CGFloat = 0
    private var lastTranslation: CGFloat = 0
    private weak var dragScroll: UIScrollView?
    private var releaseVelocity: CGFloat = 0
    private var below = 0
    private var opening: (any UIViewControllerContextTransitioning)?
    private var openedAt: CFTimeInterval = 0
    private var measured: TronSheetTarget?

    private struct Scrub {
        let top: CGFloat
        let travel: CGFloat
        let held: CGRect
        let began: CFTimeInterval
        var position: CGFloat
        var focus: Int
    }

    static func adopt(_ presented: UIViewController, animated: Bool) {
        TronSheetKeyboard.shared.start()
        let stage = stage(of: presented) ?? TronSheetStage(presented)
        stage.animates = animated
        if !live.contains(where: { $0 === stage }) { live.append(stage) }
        presented.transitioningDelegate = TronSheetTransitioningDelegate.shared
    }

    static func stage(of controller: UIViewController) -> TronSheetStage? {
        live.removeAll { $0.presentedViewController == nil }
        return live.first { $0.presentedViewController === controller }
    }

    private init(_ presented: UIViewController) {
        presentedViewController = presented
        super.init()
        presented.traitOverrides.userInterfaceLevel = .elevated
        roundCorners(bottom: Self.restingBottomRadius)
        card.layer.anchorPoint = CGPoint(x: 0.5, y: 0)
        card.clipsToBounds = true
        card.accessibilityViewIsModal = true
        card.escape = { [weak self] in self?.requestDismiss(velocity: 0); return true }
        card.safeAreaChanged = { [weak self] in self?.reconcileInsets() }
        card.addSubview(glass)
        hole.layer.borderColor = UIColor.black.cgColor
        hole.layer.borderWidth = Self.holeBorder
        glass.mask = hole
        pan.addTarget(self, action: #selector(panned(_:)))
        pan.delegate = self
        card.addGestureRecognizer(pan)
        backdrop.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))
        scrubPan.addTarget(self, action: #selector(scrubbed(_:)))
        scrubPan.delegate = self
        backdrop.addGestureRecognizer(scrubPan)
        #if HOSTED_TEST
        HostedPresentationProbe.sheetDrag = { controller, state, translation, velocity in
            TronSheetStage.stage(of: controller)?.drag(state, translation: translation, velocity: velocity)
        }
        HostedPresentationProbe.sheetDragBegins = { controller, point in
            guard let stage = TronSheetStage.stage(of: controller) else { return false }
            return stage.beginsDrag(at: stage.card.convert(point, from: nil))
        }
        HostedPresentationProbe.sheetScrubBegins = { controller, point in
            guard let stage = TronSheetStage.stage(of: controller) else { return false }
            return stage.beginsScrub(at: stage.backdrop.convert(point, from: nil))
        }
        HostedPresentationProbe.sheetScrub = { controller, state, translation, velocity in
            guard let stage = TronSheetStage.stage(of: controller) else { return nil }
            stage.scrub(state, translation: translation, velocity: velocity)
            return stage.scrubbing?.position
        }
        #endif
    }

    func presentationDidEnd() {
        guard card.superview == nil, let presented = presentedViewController,
              let container = presented.view.superview else { return }
        install(in: container, content: presented.view)
        phase = .shown
        UIView.performWithoutAnimation { Self.layoutStack(in: container.window) }
    }

    private func install(in containerView: UIView, content: UIView) {
        guard card.superview == nil else { return }
        self.containerView = containerView
        backdrop.frame = containerView.bounds
        backdrop.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        backdrop.backgroundColor = .clear
        containerView.addSubview(backdrop)
        containerView.addSubview(card)
        content.autoresizingMask = []
        card.addSubview(content)
        below = Self.stack(in: containerView.window).count
        place(offscreen(restRect))
    }

    private func retire() {
        let window = containerView?.window
        pan.removeTarget(nil, action: nil)
        scrubPan.removeTarget(nil, action: nil)
        card.gestureRecognizers?.forEach(card.removeGestureRecognizer)
        backdrop.gestureRecognizers?.forEach(backdrop.removeGestureRecognizer)
        card.removeFromSuperview()
        backdrop.removeFromSuperview()
        Self.live.removeAll { $0 === self }
        UIView.performWithoutAnimation { Self.layoutStack(in: window) }
    }

    func appearance(_ style: UIUserInterfaceStyle) {
        card.overrideUserInterfaceStyle = style
    }

    func contentTarget(_ next: TronSheetTarget) {
        guard next != target, !holdsHeight else { return }
        target = next
        switch phase {
        case .measuring:
            if card.superview != nil { place(offscreen(restRect)) }
        case .shown:
            let window = containerView?.window
            if UIAccessibility.isReduceMotionEnabled { Self.layoutStack(in: window) } else { animate { Self.layoutStack(in: window) } }
        case .dismissing:
            break
        }
    }

    fileprivate func open(_ context: any UIViewControllerContextTransitioning) {
        guard let content = context.view(forKey: .to) ?? presentedViewController?.view else {
            return context.completeTransition(false)
        }
        install(in: context.containerView, content: content)
        card.layoutIfNeeded()
        opening = context
        openedAt = CACurrentMediaTime()
        measured = nil
        measureTick()
    }

    private func measureTick() {
        guard let context = opening else { return }
        presentedViewController?.view.layoutIfNeeded()
        let fitted = if case .fit = target { true } else { false }
        guard (fitted && measured == target) || CACurrentMediaTime() - openedAt > 0.12 else {
            measured = target
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(8))
                self?.measureTick()
            }
            return
        }
        opening = nil
        phase = .shown
        let window = containerView?.window
        let finish = {
            let completed = !context.transitionWasCancelled
            if !completed { self.retire() }
            context.completeTransition(completed)
        }
        if UIAccessibility.isReduceMotionEnabled || !animates {
            UIView.performWithoutAnimation { Self.layoutStack(in: window) }
            finish()
        } else {
            animate(response: Self.openResponse, { Self.layoutStack(in: window) }) { _ in finish() }
        }
    }

    fileprivate func close(_ context: any UIViewControllerContextTransitioning) {
        let window = containerView?.window
        let rest = restRect
        let away = offscreen(rest)
        let velocity = releaseVelocity / max(away.minY - rest.minY, 1)
        phase = .dismissing
        releaseVelocity = 0
        let finish = { (_: Bool) in
            let completed = !context.transitionWasCancelled
            if completed { self.retire() } else { self.phase = .shown; Self.layoutStack(in: window) }
            context.completeTransition(completed)
        }
        let changes = {
            self.place(away)
            self.backdrop.backgroundColor = .clear
            Self.layoutStack(in: window)
        }
        guard animates, !UIAccessibility.isReduceMotionEnabled else {
            UIView.performWithoutAnimation(changes)
            return finish(true)
        }
        animate(velocity: velocity, changes, completion: finish)
    }

    private var isFront: Bool { Self.stack(in: containerView?.window).last === self }

    private static func stack(in window: UIWindow?) -> [TronSheetStage] {
        live.removeAll { $0.presentedViewController == nil }
        return live.filter { $0.containerView?.window === window && $0.phase == .shown }
    }

    private static func layoutStack(in window: UIWindow?) {
        let sheets = stack(in: window)
        guard let front = sheets.last else { return }
        let lifted = front.containerView.map(TronSheetKeyboard.shared.overlaps) ?? false
        let bounds = front.containerView?.bounds ?? .zero
        let bottom = bottomRadius(lifted: lifted, width: bounds.width)
        for sheet in sheets { sheet.roundCorners(bottom: bottom) }
        if let scrub = front.scrubbing, !lifted { return layoutScrub(sheets, scrub, in: bounds) }
        let frontRect = front.restRect
        let shift = front.drag > 0 ? min(front.drag / max(frontRect.height, 1), 1) : 0
        let rects = sheets.enumerated().map { index, sheet in
            let depth = CGFloat(sheets.count - 1 - index)
            let back = depth - shift
            let card = deck.card(behind: frontRect, depth: max(back, 1))
            return depth == 0 ? frontRect : back >= 1 ? card : sheet.restRect.blend(to: card, back)
        } + departing(over: front)
        for (index, sheet) in sheets.enumerated() {
            let depth = CGFloat(sheets.count - 1 - index)
            let back = depth - shift
            sheet.place(rects[index], under: rects.dropFirst(index + 1).first)
            sheet.card.alpha = depth > deck.visibleDepth ? 0 : 1
            sheet.presentedViewController?.view.alpha = deck.contentOpacity(max(back, 0))
            sheet.backdrop.backgroundColor = index > 0 ? .clear : lifted ? cover(sheet.card.traitCollection) : UIColor.black.withAlphaComponent(dimming)
        }
    }

    private static func departing(over front: TronSheetStage) -> [CGRect] {
        live.drop { $0 !== front }.first { $0.containerView?.window === front.containerView?.window && $0.phase == .dismissing }
            .map { [$0.placed] } ?? []
    }

    private static func layoutScrub(_ sheets: [TronSheetStage], _ scrub: Scrub, in bounds: CGRect) {
        let rects = sheets.indices.map { index in
            let depth = scrub.position - CGFloat(index)
            let away = scrub.held.offsetBy(dx: 0, dy: -depth * (bounds.maxY - scrub.held.minY))
            return depth >= 0 ? deck.card(behind: scrub.held, depth: depth) : away
        } + (sheets.last.map(departing) ?? [])
        for (index, sheet) in sheets.enumerated() {
            let depth = scrub.position - CGFloat(index)
            sheet.place(rects[index], under: rects.dropFirst(index + 1).first)
            sheet.card.alpha = depth > deck.visibleDepth ? 0 : 1
            sheet.presentedViewController?.view.alpha = deck.contentOpacity(max(depth, 0))
            sheet.backdrop.backgroundColor = index > 0 ? .clear
                : UIColor.black.withAlphaComponent(dimming * (1 + min(scrub.position, 0)))
        }
    }

    private func roundCorners(bottom: CGFloat) {
        guard abs(bottom - bottomRadius) > 0.01 else { return }
        bottomRadius = bottom
        let corners = UICornerConfiguration.corners(topLeftRadius: .fixed(Self.topRadius), topRightRadius: .fixed(Self.topRadius),
                                                    bottomLeftRadius: .fixed(bottom), bottomRightRadius: .fixed(bottom))
        card.cornerConfiguration = corners
        glass.cornerConfiguration = corners
    }

    private static func cover(_ traits: UITraitCollection) -> UIColor {
        let base = UIColor(Color.tronBackground).resolvedColor(with: traits)
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        base.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        return UIColor(red: red * (1 - dimming), green: green * (1 - dimming), blue: blue * (1 - dimming), alpha: 1)
    }

    static var maximumHeight: CGFloat {
        guard let window = UIApplication.shared.tronKeyWindow else { return .infinity }
        return cap(in: window.bounds, top: window.safeAreaInsets.top + deck.peek, keyboard: .infinity)
    }

    var fitCap: CGFloat {
        guard let containerView else { return Self.maximumHeight }
        return Self.cap(in: containerView.bounds, top: containerView.safeAreaInsets.top + max(room, Self.deck.peek), keyboard: capKeyboard)
    }

    static var bottomSafeArea: CGFloat { UIApplication.shared.tronKeyWindow?.safeAreaInsets.bottom ?? 0 }

    static func surfaceBottomRadius(minimum: CGFloat) -> CGFloat {
        let width = UIApplication.shared.tronKeyWindow?.bounds.width ?? 0
        return max(bottomRadius(lifted: TronSheetKeyboard.shared.overlapsKeyWindow, width: width) - TronSheetLayout.inset, minimum)
    }

    private static func bottomRadius(lifted: Bool, width: CGFloat) -> CGFloat {
        lifted ? keyboardCornerRadius / scale(CGRect(x: 0, y: 0, width: width, height: 0)) : restingBottomRadius
    }

    private static func scale(_ bounds: CGRect) -> CGFloat { (bounds.width - 2 * inset) / max(bounds.width, 1) }

    private static func cap(in bounds: CGRect, top: CGFloat, keyboard: CGFloat) -> CGFloat {
        (min(bounds.maxY, keyboard) - inset - top) / scale(bounds)
    }

    private var keyboardTop: CGFloat {
        guard isFront || phase != .shown, let containerView else { return .infinity }
        return TronSheetKeyboard.shared.top(in: containerView)
    }

    private var capKeyboard: CGFloat { holdsHeight ? .infinity : keyboardTop }

    private var room: CGFloat { Self.deck.peek * Self.deck.steps(CGFloat(below)) }

    private var layoutHeight: CGFloat {
        guard let containerView else { return 0 }
        let cap = Self.cap(in: containerView.bounds, top: containerView.safeAreaInsets.top + room, keyboard: capKeyboard)
        return switch target {
        case .fit(let height): min(height, cap)
        case .large: cap
        }
    }

    private var anchor: CGRect {
        guard let containerView else { return .zero }
        let bounds = containerView.bounds
        let height = layoutHeight * Self.scale(bounds)
        let bottom = min(bounds.maxY, keyboardTop) - Self.inset
        let top = max(bottom - height, containerView.safeAreaInsets.top + room)
        return CGRect(x: Self.inset, y: top, width: bounds.width - 2 * Self.inset, height: height)
    }

    private var restRect: CGRect {
        let rest = anchor
        let shown = drag >= 0 ? drag : -(1 - 1 / (-drag * 0.55 / max(rest.height, 1) + 1)) * rest.height
        return rest.offsetBy(dx: 0, dy: shown)
    }

    private func offscreen(_ rect: CGRect) -> CGRect {
        rect.offsetBy(dx: 0, dy: (containerView?.bounds.maxY ?? rect.maxY) - rect.minY)
    }

    private func place(_ rect: CGRect, under front: CGRect? = nil) {
        guard let containerView, let presented = presentedViewController else { return }
        let bounds = containerView.bounds
        let height = layoutHeight
        let scale = rect.width / max(bounds.width, 1)
        card.bounds = CGRect(x: 0, y: 0, width: bounds.width, height: rect.height / max(scale, 0.01))
        card.center = CGPoint(x: rect.midX, y: rect.minY)
        card.transform = CGAffineTransform(scaleX: scale, y: scale)
        glass.frame = card.bounds
        placed = rect
        let cover = front ?? CGRect(x: rect.minX, y: max(bounds.maxY, rect.maxY), width: rect.width, height: 0)
        let local = max(scale, 0.01)
        let radius = Self.topRadius * cover.width / max(bounds.width, 1) / local
        hole.frame = CGRect(x: (cover.minX - rect.minX) / local, y: (cover.minY - rect.minY) / local, width: cover.width / local,
                            height: card.bounds.height + Self.holeBorder).insetBy(dx: -Self.holeBorder, dy: -Self.holeBorder)
        hole.layer.cornerRadius = radius + Self.holeBorder
        presented.view.frame = CGRect(x: 0, y: 0, width: bounds.width, height: height)
        reconcileInsets()
    }

    private func reconcileInsets() {
        guard let presented = presentedViewController, presented.view.superview === card else { return }
        let current = presented.additionalSafeAreaInsets
        let inherited = (top: max(card.safeAreaInsets.top - presented.view.frame.minY, 0),
                         bottom: max(card.safeAreaInsets.bottom - (card.bounds.height - presented.view.frame.maxY), 0))
        let wanted = UIEdgeInsets(top: Self.toolbarDrop - inherited.top, left: 0, bottom: Self.bottomSafeArea - inherited.bottom, right: 0)
        if abs(wanted.top - current.top) > 0.5 || abs(wanted.bottom - current.bottom) > 0.5 { presented.additionalSafeAreaInsets = wanted }
    }

    private func animate(velocity: CGFloat = 0, response: TimeInterval = response, _ changes: @escaping () -> Void,
                         completion: ((Bool) -> Void)? = nil) {
        UIView.animate(springDuration: response, bounce: 0, initialSpringVelocity: velocity, delay: 0,
                       options: [.allowUserInteraction, .beginFromCurrentState], animations: changes, completion: completion)
    }

    private func requestDismiss(velocity: CGFloat) {
        guard phase == .shown, isFront, let presented = presentedViewController else { return }
        if presented.isModalInPresentation {
            if let controller = presented.presentationController { controller.delegate?.presentationControllerDidAttemptToDismiss?(controller) }
            settle(velocity: velocity)
            return
        }
        releaseVelocity = max(velocity, 0)
        animates = true
        dismissAction?()
    }

    private func settle(velocity: CGFloat) {
        let distance = drag
        drag = 0
        let window = containerView?.window
        animate(velocity: distance > 0 ? -velocity / distance : 0) { Self.layoutStack(in: window) }
    }

    @objc private func tapped() { requestDismiss(velocity: 0) }

    @objc private func panned(_ gesture: UIPanGestureRecognizer) {
        pan(gesture.state, at: gesture.location(in: card),
            translation: gesture.translation(in: containerView).y, velocity: gesture.velocity(in: containerView).y)
    }

    fileprivate func pan(_ state: UIGestureRecognizer.State, at point: CGPoint, translation: CGFloat, velocity: CGFloat) {
        if state == .began { dragScroll = scrollView(at: point) }
        drag(state, translation: translation, velocity: velocity)
    }

    fileprivate func drag(_ state: UIGestureRecognizer.State, translation: CGFloat, velocity: CGFloat) {
        guard phase == .shown, let containerView else { return }
        switch state {
        case .began:
            lastTranslation = translation
        case .changed:
            let delta = translation - lastTranslation
            lastTranslation = translation
            if let scroll = dragScroll {
                if drag <= 0, delta < 0 || scroll.tronVisualTopDistance > 0.5 { return }
                drag = max(drag + delta, 0)
                scroll.contentOffset.y = scroll.tronVisualTopOffset
            } else {
                drag += delta
            }
            Self.layoutStack(in: containerView.window)
        case .ended where drag > 0 && (velocity > 1000 || drag + velocity * 0.2 > restRect.height / 2):
            requestDismiss(velocity: velocity)
        case .ended, .cancelled, .failed:
            dragScroll = nil
            settle(velocity: velocity)
        default:
            break
        }
    }

    private func scrollView(at point: CGPoint) -> UIScrollView? {
        var view = card.hitTest(point, with: nil)
        while let current = view, current !== card {
            if let scroll = current as? UIScrollView, scroll.isScrollEnabled,
               scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom > scroll.bounds.height + 0.5 {
                return scroll
            }
            view = current.superview
        }
        return nil
    }

    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        if gesture === scrubPan {
            let velocity = scrubPan.velocity(in: containerView)
            return velocity.y > abs(velocity.x) && beginsScrub(at: scrubPan.location(in: backdrop))
        }
        guard gesture === pan else { return true }
        let velocity = pan.velocity(in: containerView)
        return abs(velocity.y) > abs(velocity.x) && beginsDrag(at: pan.location(in: card))
    }

    private func beginsScrub(at point: CGPoint) -> Bool {
        guard phase == .shown, isFront, scrubbing == nil, !keyboardTop.isFinite else { return false }
        let sheets = Self.stack(in: containerView?.window)
        guard sheets.count > 1, !sheets.contains(where: { $0.presentedViewController?.isModalInPresentation != false }) else { return false }
        let front = restRect
        let deckTop = front.minY - Self.deck.peek * Self.deck.steps(min(CGFloat(sheets.count - 1), Self.deck.visibleDepth))
        return point.y < front.minY && point.y > deckTop - 44 && point.x > front.minX && point.x < front.maxX
    }

    @objc private func scrubbed(_ gesture: UIPanGestureRecognizer) {
        scrub(gesture.state, translation: gesture.translation(in: containerView).y, velocity: gesture.velocity(in: containerView).y)
    }

    fileprivate func scrub(_ state: UIGestureRecognizer.State, translation: CGFloat, velocity: CGFloat) {
        guard phase == .shown, let containerView else { return }
        let window = containerView.window
        switch state {
        case .began:
            let top = CGFloat(Self.stack(in: window).count - 1)
            let held = restRect
            let travel = min(max((containerView.bounds.maxY - held.minY) / (top + 1.5), 60), 144)
            scrubbing = Scrub(top: top, travel: travel, held: held, began: CACurrentMediaTime(), position: top, focus: Int(top))
        case .changed:
            guard var current = scrubbing else { return }
            if keyboardTop.isFinite {
                scrubbing = nil
                return release(to: Int(current.top), held: current.held)
            }
            current.position = min(max(current.top - translation / current.travel, -1), current.top)
            let focus = Int((current.position + 0.5).rounded(.down))
            if focus != current.focus { TronHaptics.shared.play(.selectionChanged, in: card) }
            current.focus = focus
            scrubbing = current
            if CACurrentMediaTime() - current.began < Self.catchTime, !UIAccessibility.isReduceMotionEnabled {
                animate(response: Self.catchTime) { Self.layoutStack(in: window) }
            } else {
                Self.layoutStack(in: window)
            }
        case .ended, .cancelled, .failed:
            guard let current = scrubbing else { return }
            scrubbing = nil
            let committed = state == .ended && !keyboardTop.isFinite
            var target = committed ? current.focus : Int(current.top)
            if committed, velocity > Self.scrubFling, current.position.rounded(.up) - current.position >= 0.3 {
                target = Int(current.position.rounded(.down))
            }
            if committed, velocity < -Self.scrubFling { target = Int(current.position.rounded(.up)) }
            release(to: max(target, -1), held: current.held)
        default:
            break
        }
    }

    private func release(to target: Int, held: CGRect) {
        let window = containerView?.window
        let doomed = Array(Self.stack(in: window).dropFirst(target + 1))
        for sheet in doomed { sheet.phase = .dismissing }
        let changes = {
            for sheet in doomed {
                sheet.place(sheet.offscreen(held))
                sheet.backdrop.backgroundColor = .clear
            }
            Self.layoutStack(in: window)
        }
        let finish = { (_: Bool) -> Void in if let first = doomed.first { first.dismissAction?() } }
        guard !UIAccessibility.isReduceMotionEnabled else {
            UIView.performWithoutAnimation(changes)
            return finish(true)
        }
        animate(changes, completion: finish)
    }

    private func beginsDrag(at point: CGPoint) -> Bool {
        guard phase == .shown, isFront, scrubbing == nil, !keyboardTop.isFinite else { return false }
        var view = card.hitTest(point, with: nil)
        while let current = view, current !== card {
            if current is TronSheetDragExempt { return false }
            view = current.superview
        }
        return true
    }

    func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        other.view is UIScrollView
    }

    private static func revealFocusedEnd(in window: UIWindow) {
        guard TronSheetKeyboard.shared.overlapsKeyWindow, let front = stack(in: window).last,
              let content = front.presentedViewController?.view,
              let focused = firstResponder(in: content) else { return }
        content.layoutIfNeeded()
        guard let scroll = scrollingAncestor(of: focused) else { return }
        let end = scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height
        let field = scroll.convert(focused.bounds, from: focused)
        guard end > scroll.contentOffset.y, field.minY - end >= scroll.adjustedContentInset.top else { return }
        scroll.contentOffset.y = end
    }

    private static func scrollingAncestor(of view: UIView) -> UIScrollView? {
        var node = view.superview
        while let candidate = node {
            if let scroll = candidate as? UIScrollView, scroll.contentSize.height > scroll.bounds.height { return scroll }
            node = candidate.superview
        }
        return nil
    }

    private static func firstResponder(in view: UIView) -> UIView? {
        if view.isFirstResponder { return view }
        for child in view.subviews { if let found = firstResponder(in: child) { return found } }
        return nil
    }

    static func keyboardMoved(duration: Double, curve: UInt) {
        var windows: [UIWindow] = []
        for stage in live { if let window = stage.containerView?.window, !windows.contains(window) { windows.append(window) } }
        for window in windows {
            for stage in live where stage.phase == .measuring && stage.containerView?.window === window {
                UIView.performWithoutAnimation { stage.place(stage.offscreen(stage.restRect)) }
            }
            if duration > 0 {
                UIView.animate(withDuration: duration, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction,
                                                                          UIView.AnimationOptions(rawValue: curve << 16)]) {
                    layoutStack(in: window)
                    revealFocusedEnd(in: window)
                }
            } else {
                UIView.animate(springDuration: response, bounce: 0, initialSpringVelocity: 0, delay: 0,
                               options: [.allowUserInteraction, .beginFromCurrentState]) {
                    layoutStack(in: window)
                    revealFocusedEnd(in: window)
                }
            }
        }
    }
}

private extension CGRect {
    func blend(to other: CGRect, _ amount: CGFloat) -> CGRect {
        CGRect(x: minX + (other.minX - minX) * amount, y: minY + (other.minY - minY) * amount,
               width: width + (other.width - width) * amount, height: height + (other.height - height) * amount)
    }
}

extension UIScrollView {
    var tronDrawsFlipped: Bool { convert(CGPoint(x: 0, y: 1), to: nil).y < convert(CGPoint.zero, to: nil).y }

    var tronVisualTopOffset: CGFloat {
        let layoutTop = -adjustedContentInset.top
        guard tronDrawsFlipped else { return layoutTop }
        return max(layoutTop, contentSize.height + adjustedContentInset.bottom - bounds.height)
    }

    var tronVisualTopDistance: CGFloat {
        tronDrawsFlipped ? tronVisualTopOffset - contentOffset.y : contentOffset.y - tronVisualTopOffset
    }
}
