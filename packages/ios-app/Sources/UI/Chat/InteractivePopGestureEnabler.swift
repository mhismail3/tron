import SwiftUI
import UIKit

struct InteractivePopKeyboardHold: ViewModifier {
    let keyboardVisible: Bool
    @State private var liveBottomInset: CGFloat = 0
    @State private var heldBottomInset: CGFloat?
    @State private var popCancelled = false

    func body(content: Content) -> some View {
        content
            .safeAreaPadding(.bottom, heldBottomInset ?? 0)
            .ignoresSafeArea(heldBottomInset == nil ? [] : .all, edges: .bottom)
            .background {
                Color.clear.onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { inset in
                    liveBottomInset = inset
                    releaseIfRestored()
                }
            }
            .background(InteractivePopGestureEnabler(
                onPopBegan: {
                    popCancelled = false
                    guard keyboardVisible, heldBottomInset == nil else { return }
                    heldBottomInset = liveBottomInset
                },
                onPopEnded: { cancelled in
                    guard cancelled, heldBottomInset != nil else { return }
                    popCancelled = true
                    releaseIfRestored()
                }
            ))
            .task(id: popCancelled) {
                guard popCancelled else { return }
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                release()
            }
    }

    private func releaseIfRestored() {
        guard popCancelled, let heldBottomInset, abs(liveBottomInset - heldBottomInset) < 1 else { return }
        release()
    }

    private func release() {
        heldBottomInset = nil
        popCancelled = false
    }
}

struct InteractivePopGestureEnabler: UIViewRepresentable {
    let onPopBegan: @MainActor () -> Void
    let onPopEnded: @MainActor (_ cancelled: Bool) -> Void

    func makeUIView(context: Context) -> PopGestureView {
        PopGestureView()
    }

    func updateUIView(_ uiView: PopGestureView, context: Context) {
        uiView.onPopBegan = onPopBegan
        uiView.onPopEnded = onPopEnded
        uiView.configureNavigationController()
    }

    final class PopGestureView: UIView {
        var onPopBegan: (@MainActor () -> Void)?
        var onPopEnded: (@MainActor (_ cancelled: Bool) -> Void)?
        private weak var observedPopGesture: UIGestureRecognizer?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window == nil {
                observedPopGesture?.removeTarget(self, action: #selector(popGestureChanged(_:)))
                observedPopGesture = nil
            } else {
                configureNavigationController()
            }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            configureNavigationController()
        }

        func configureNavigationController() {
            guard let navigationController = findNavigationController(),
                  let popGesture = navigationController.interactivePopGestureRecognizer else { return }
            popGesture.isEnabled = true
            popGesture.delegate = nil
            guard observedPopGesture !== popGesture else { return }
            observedPopGesture?.removeTarget(self, action: #selector(popGestureChanged(_:)))
            popGesture.addTarget(self, action: #selector(popGestureChanged(_:)))
            observedPopGesture = popGesture
        }

        @objc private func popGestureChanged(_ gesture: UIGestureRecognizer) {
            guard gesture.state == .began,
                  let coordinator = findNavigationController()?.transitionCoordinator,
                  coordinator.isInteractive,
                  let poppedView = coordinator.viewController(forKey: .from)?.view,
                  isDescendant(of: poppedView) else { return }
            onPopBegan?()
            coordinator.animate(alongsideTransition: nil) { [weak self] context in
                let cancelled = context.isCancelled
                MainActor.assumeIsolated { self?.onPopEnded?(cancelled) }
            }
        }

        private func findNavigationController() -> UINavigationController? {
            var responder: UIResponder? = self
            while let next = responder?.next {
                if let navigationController = next as? UINavigationController {
                    return navigationController
                }
                responder = next
            }
            return nil
        }
    }
}
