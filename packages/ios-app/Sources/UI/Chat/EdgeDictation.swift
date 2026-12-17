import SwiftUI
import UIKit.UIGestureRecognizerSubclass

enum EdgeDictationMetrics {
    static let stripWidth: CGFloat = ChatChromeMetrics.inset
    static let holdDuration: TimeInterval = 0.3
    static let slop: CGFloat = 10
    static let armDistance: CGFloat = 72
    static let disc: CGFloat = 52
    static let lift: CGFloat = 64
    static let notice: Duration = .milliseconds(1600)
    static let shownCharacters = 160

    static func appear(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.34, dampingFraction: 0.8)
    }
    static func arm(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeOut(duration: 0.12) : .snappy(duration: 0.22)
    }
    static func land(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeOut(duration: 0.18) : .spring(response: 0.42, dampingFraction: 0.9)
    }
}

@MainActor @Observable
final class EdgeDictationController {
    enum Stage: Equatable { case hidden, holding, finishing, landing }

    let recognizer = EdgeDictationRecognizer()
    private(set) var stage: Stage = .hidden
    private(set) var armed = false
    private(set) var anchorY: CGFloat = 0
    private(set) var drag: CGFloat = 0
    var band: CGRect = .zero
    var composerFrame: CGRect = .zero
    @ObservationIgnored private var originX: CGFloat = 0
    @ObservationIgnored private var generation = 0

    func track(_ state: UIGestureRecognizer.State, at point: CGPoint, reduceMotion: Bool, commit: @escaping @MainActor (String) -> Void) {
        switch state {
        case .began: begin(at: point, reduceMotion: reduceMotion)
        case .changed: move(to: point, reduceMotion: reduceMotion)
        case .ended where !armed && stage == .holding: release(reduceMotion: reduceMotion, commit: commit)
        default: discard(reduceMotion: reduceMotion)
        }
    }

    func discard(reduceMotion: Bool) {
        guard stage != .hidden else { return }
        generation &+= 1
        recognizer.cancel()
        dismiss(reduceMotion: reduceMotion)
    }

    private func begin(at point: CGPoint, reduceMotion: Bool) {
        generation &+= 1
        originX = point.x
        let margin = min(EdgeDictationMetrics.disc, band.height / 2)
        anchorY = min(max(point.y - EdgeDictationMetrics.lift, band.minY + margin), band.maxY - margin)
        TronHaptics.shared.play(.dictationStarted)
        recognizer.start()
        drag = 0
        armed = false
        withAnimation(EdgeDictationMetrics.appear(reduceMotion: reduceMotion)) { stage = .holding }
    }

    private func move(to point: CGPoint, reduceMotion: Bool) {
        guard stage == .holding else { return }
        drag = max(0, originX - point.x)
        let arming = drag > EdgeDictationMetrics.armDistance
        guard arming != armed else { return }
        TronHaptics.shared.play(.selectionChanged)
        withAnimation(EdgeDictationMetrics.arm(reduceMotion: reduceMotion)) { armed = arming }
    }

    private func release(reduceMotion: Bool, commit: @escaping @MainActor (String) -> Void) {
        let release = generation
        withAnimation(EdgeDictationMetrics.arm(reduceMotion: reduceMotion)) {
            stage = .finishing
            drag = 0
        }
        Task {
            let text = await recognizer.finish()
            if !text.isEmpty { commit(text) }
            guard release == generation else { return }
            if text.isEmpty, case .unavailable = recognizer.phase {
                try? await Task.sleep(for: EdgeDictationMetrics.notice)
                guard release == generation else { return }
            }
            guard !text.isEmpty else { return dismiss(reduceMotion: reduceMotion) }
            withAnimation(EdgeDictationMetrics.land(reduceMotion: reduceMotion)) {
                stage = .landing
            } completion: {
                guard release == self.generation else { return }
                self.stage = .hidden
            }
        }
    }

    private func dismiss(reduceMotion: Bool) {
        withAnimation(EdgeDictationMetrics.appear(reduceMotion: reduceMotion)) {
            stage = .hidden
            armed = false
            drag = 0
        }
    }
}

struct EdgeDictationStrip: ViewModifier {
    let controller: EdgeDictationController
    let isEnabled: Bool
    let reduceMotion: Bool
    let commit: @MainActor (String) -> Void
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { proxy in
                let frame = proxy.frame(in: .global)
                let insets = proxy.safeAreaInsets
                return CGRect(
                    x: frame.minX,
                    y: frame.minY + insets.top,
                    width: frame.width,
                    height: max(0, frame.height - insets.top - insets.bottom)
                )
            } action: { controller.band = $0 }
            .gesture(EdgeDictationGesture(band: controller.band, isEnabled: isEnabled) { state, point in
                controller.track(state, at: point, reduceMotion: reduceMotion, commit: commit)
            })
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { controller.discard(reduceMotion: reduceMotion) }
            }
            .onDisappear { controller.discard(reduceMotion: reduceMotion) }
    }
}

struct EdgeDictationOverlay: View {
    let controller: EdgeDictationController
    let reduceMotion: Bool
    @State private var cardHeight: CGFloat = 44

    var body: some View {
        GeometryReader { proxy in
            if controller.stage != .hidden {
                let origin = proxy.frame(in: .global).origin
                let width = proxy.size.width
                let landing = controller.stage == .landing && !reduceMotion
                let bar = controller.composerFrame
                let discX = width - ChatChromeMetrics.inset - EdgeDictationMetrics.disc / 2
                    - (reduceMotion ? 0 : min(controller.drag, 120) * 0.5)
                let cardWidth = max(0, discX - EdgeDictationMetrics.disc / 2 - 8 - 56)
                let y = controller.anchorY - origin.y
                let top = controller.band.minY - origin.y + cardHeight / 2
                let bottom = controller.band.maxY - origin.y - cardHeight / 2
                let cardY = top > bottom ? (top + bottom) / 2 : min(max(y, top), bottom)
                ZStack {
                    card(width: cardWidth)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { cardHeight = $0 }
                        .scaleEffect(landing ? 0.94 : 1)
                        .position(
                            x: landing ? bar.midX - origin.x : discX - EdgeDictationMetrics.disc / 2 - 8 - cardWidth / 2,
                            y: landing ? bar.midY - origin.y : cardY
                        )
                    disc
                        .frame(width: EdgeDictationMetrics.disc, height: EdgeDictationMetrics.disc)
                        .scaleEffect(landing ? 0.3 : 1)
                        .position(x: discX, y: y)
                }
                .opacity(controller.stage == .landing ? 0 : 1)
                .transition(
                    reduceMotion
                        ? .opacity
                        : .scale(scale: 0.5, anchor: .trailing)
                            .combined(with: .offset(x: 32))
                            .combined(with: .opacity)
                )
            }
        }
        .allowsHitTesting(false)
    }

    private var recognizer: EdgeDictationRecognizer { controller.recognizer }

    private func card(width: CGFloat) -> some View {
        let message = self.message
        return Text(message.text)
            .font(TronTypography.input)
            .foregroundStyle(message.isPlaceholder ? Color.inputPlaceholder : Color.promptText)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 44)
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .opacity(controller.armed ? 0.5 : 1)
            .animation(.smooth(duration: 0.18), value: message.text)
            .frame(width: width, alignment: .trailing)
    }

    private var message: (text: String, isPlaceholder: Bool) {
        if case let .unavailable(reason) = recognizer.phase { return (reason, false) }
        let text = recognizer.text
        if text.count > EdgeDictationMetrics.shownCharacters {
            return ("…" + text.suffix(EdgeDictationMetrics.shownCharacters), false)
        }
        if !text.isEmpty { return (text, false) }
        if controller.armed { return ("Release to cancel", true) }
        return switch recognizer.phase {
        case .idle, .preparing: ("Starting…", true)
        case .downloading: ("Downloading speech model…", true)
        default: ("Listening…", true)
        }
    }

    private var disc: some View {
        let armed = controller.armed
        let level = controller.stage == .holding ? recognizer.level : 0
        let waiting = recognizer.phase == .preparing || recognizer.phase == .downloading
        return ZStack {
            Circle()
                .fill(Color.tronAccent.opacity(reduceMotion ? 0.1 + 0.3 * level : 0.2))
                .scaleEffect(reduceMotion ? 1.15 : 1.1 + 0.45 * level)
                .opacity(armed ? 0 : 1)
                .animation(.smooth(duration: 0.12), value: level)
            Image(systemName: armed ? "trash.fill" : "mic.fill")
                .font(TronTypography.sans(size: 20, weight: .semibold))
                .foregroundStyle(armed ? Color.white : Color.tronAccent)
                .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                .symbolEffect(.pulse, isActive: waiting && !reduceMotion)
                .frame(width: EdgeDictationMetrics.disc, height: EdgeDictationMetrics.disc)
                .glassEffect(armed ? .regular.tint(Color.tronError) : .regular, in: .circle)
        }
        .scaleEffect(armed && !reduceMotion ? 1.08 : 1)
    }
}

struct EdgeDictationGesture: UIGestureRecognizerRepresentable {
    let band: CGRect
    let isEnabled: Bool
    let onAction: (UIGestureRecognizer.State, CGPoint) -> Void

    func makeUIGestureRecognizer(context: Context) -> Recognizer {
        Recognizer()
    }

    func updateUIGestureRecognizer(_ recognizer: Recognizer, context: Context) {
        recognizer.band = band
        recognizer.isEnabled = isEnabled
    }

    func handleUIGestureRecognizerAction(_ recognizer: Recognizer, context: Context) {
        onAction(recognizer.state, recognizer.location(in: nil))
    }

    final class Recognizer: UILongPressGestureRecognizer {
        var band: CGRect = .zero

        override init(target: Any?, action: Selector?) {
            super.init(target: target, action: action)
            minimumPressDuration = EdgeDictationMetrics.holdDuration
            allowableMovement = EdgeDictationMetrics.slop
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            if state == .possible {
                guard touches.count == 1, let point = touches.first?.location(in: nil),
                      band.contains(point), point.x >= band.maxX - EdgeDictationMetrics.stripWidth else {
                    state = .failed
                    return
                }
            }
            super.touchesBegan(touches, with: event)
        }
    }
}
