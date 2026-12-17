import SwiftUI
import UIKit.UIGestureRecognizerSubclass

enum EdgeDictationMetrics {
    static let stripWidth: CGFloat = ChatChromeMetrics.inset
    static let holdDuration: TimeInterval = 0.3
    static let slop: CGFloat = 10
    static let armDistance: CGFloat = 72
    static let disc: CGFloat = 48
    static let gap: CGFloat = 10
    static let leading: CGFloat = 56
    static let clearance: CGFloat = 64
    static let lift: CGFloat = 64
    static let cardDelay: Duration = .milliseconds(90)
    static let notice: Duration = .milliseconds(1600)
    static let shownCharacters = 120

    static func appear(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.36, dampingFraction: 0.88)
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
    private(set) var showsCard = false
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
        let margin = min(EdgeDictationMetrics.clearance, band.height / 2)
        anchorY = min(max(point.y - EdgeDictationMetrics.lift, band.minY + margin), band.maxY - margin)
        TronHaptics.shared.play(.dictationStarted)
        recognizer.start()
        drag = 0
        armed = false
        showsCard = false
        withAnimation(EdgeDictationMetrics.appear(reduceMotion: reduceMotion)) { stage = .holding }
        let start = generation
        Task {
            try? await Task.sleep(for: EdgeDictationMetrics.cardDelay)
            guard start == generation, stage != .hidden else { return }
            withAnimation(EdgeDictationMetrics.appear(reduceMotion: reduceMotion)) { showsCard = true }
        }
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
                self.showsCard = false
            }
        }
    }

    private func dismiss(reduceMotion: Bool) {
        withAnimation(EdgeDictationMetrics.appear(reduceMotion: reduceMotion)) {
            stage = .hidden
            showsCard = false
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
    @Namespace private var glass
    @State private var stackHeight: CGFloat = EdgeDictationMetrics.disc

    var body: some View {
        GeometryReader { proxy in
            let frame = proxy.frame(in: .global)
            let row = frame.width - ChatChromeMetrics.inset
            let cardWidth = max(0, row - EdgeDictationMetrics.disc - EdgeDictationMetrics.gap - EdgeDictationMetrics.leading)
            let landing = controller.stage == .landing
            GlassEffectContainer(spacing: EdgeDictationMetrics.gap) {
                HStack(spacing: EdgeDictationMetrics.gap) {
                    if controller.showsCard {
                        card(width: cardWidth)
                            .scaleEffect(landing && !reduceMotion ? 0.94 : 1)
                            .offset(landing && !reduceMotion ? landingOffset(frame: frame, row: row, cardWidth: cardWidth) : .zero)
                            .opacity(landing ? 0 : 1)
                    }
                    if controller.stage != .hidden {
                        EdgeDictationDisc(controller: controller, reduceMotion: reduceMotion, glass: glass)
                            .opacity(landing ? 0 : 1)
                    }
                }
                .frame(width: row, alignment: .trailing)
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { stackHeight = $0 }
            .position(
                x: row / 2 - (reduceMotion ? 0 : min(controller.drag, 120) * 0.5),
                y: stackY - frame.minY
            )
        }
        .allowsHitTesting(false)
    }

    private var stackY: CGFloat {
        let band = controller.band
        let top = band.minY + stackHeight / 2, bottom = band.maxY - stackHeight / 2
        return top > bottom ? band.midY : min(max(controller.anchorY, top), bottom)
    }

    private func landingOffset(frame: CGRect, row: CGFloat, cardWidth: CGFloat) -> CGSize {
        let bar = controller.composerFrame
        let centre = row - EdgeDictationMetrics.disc - EdgeDictationMetrics.gap - cardWidth / 2
        return CGSize(width: bar.midX - frame.minX - centre, height: bar.midY - stackY)
    }

    private var recognizer: EdgeDictationRecognizer { controller.recognizer }

    private func card(width: CGFloat) -> some View {
        let message = self.message
        return Text(message.text)
            .font(message.alert ? TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .semibold) : TronTypography.input)
            .foregroundStyle(message.ink)
            .contentTransition(.opacity)
            .fixedSize(horizontal: false, vertical: true)
            .frame(width: max(0, width - 32), alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(minHeight: EdgeDictationMetrics.disc)
            .background(Color.tronSurface.opacity(0.88), in: RoundedRectangle(cornerRadius: EdgeDictationMetrics.disc / 2, style: .continuous))
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: EdgeDictationMetrics.disc / 2, style: .continuous))
            .glassEffectID("edge-dictation-card", in: glass)
            .glassEffectTransition(reduceMotion ? .identity : .matchedGeometry)
            .transition(.opacity)
            .animation(.smooth(duration: 0.2), value: message.text)
    }

    private var message: (text: String, ink: Color, alert: Bool) {
        if controller.armed { return ("Release to cancel", .tronError, true) }
        if case let .unavailable(reason) = recognizer.phase { return (reason, .tronPrimary, false) }
        let text = recognizer.text
        if text.count > EdgeDictationMetrics.shownCharacters {
            return ("…" + text.suffix(EdgeDictationMetrics.shownCharacters), .promptText, false)
        }
        if !text.isEmpty { return (text, .promptText, false) }
        return switch recognizer.phase {
        case .idle, .preparing: ("Starting…", .tronTextMuted, false)
        case .downloading: ("Downloading speech model…", .tronTextMuted, false)
        default: ("Listening…", .tronTextMuted, false)
        }
    }
}

private struct EdgeDictationDisc: View {
    let controller: EdgeDictationController
    let reduceMotion: Bool
    let glass: Namespace.ID

    var body: some View {
        let recognizer = controller.recognizer
        let armed = controller.armed
        let listening = recognizer.phase == .listening && controller.stage == .holding && !armed
        let level = listening ? recognizer.level : 0
        let waiting = recognizer.phase == .preparing || recognizer.phase == .downloading
        Image(systemName: armed ? "trash.fill" : "mic.fill")
            .font(TronTypography.sans(size: 18, weight: .semibold))
            .foregroundStyle(armed ? Color.white : Color.tronAccent)
            .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
            .symbolEffect(.pulse, isActive: waiting && !reduceMotion)
            .symbolEffect(.breathe, isActive: listening && !reduceMotion)
            .frame(width: EdgeDictationMetrics.disc, height: EdgeDictationMetrics.disc)
            .glassEffect(
                .regular.tint(armed ? Color.tronError : Color.tronAccent.opacity(0.08 + 0.3 * level)),
                in: .circle
            )
            .glassEffectID("edge-dictation-disc", in: glass)
            .glassEffectTransition(reduceMotion ? .identity : .materialize)
            .transition(.opacity)
            .scaleEffect(reduceMotion ? 1 : 1 + 0.12 * level)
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
