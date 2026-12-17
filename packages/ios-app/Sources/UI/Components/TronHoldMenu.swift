import UIKit

@MainActor
final class TronHoldMenu: NSObject {
    private let hold = UILongPressGestureRecognizer()
    private let presenter = UIButton(type: .custom)
    private let menu: @MainActor () -> UIMenu?

    var isEnabled: Bool {
        get { hold.isEnabled }
        set { hold.isEnabled = newValue }
    }

    init(on button: UIButton, menu: @escaping @MainActor () -> UIMenu?) {
        self.menu = menu
        super.init()
        presenter.showsMenuAsPrimaryAction = true
        presenter.preferredMenuElementOrder = button.preferredMenuElementOrder
        presenter.isUserInteractionEnabled = false
        presenter.isAccessibilityElement = false
        presenter.frame = button.bounds
        presenter.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        button.addSubview(presenter)
        button.addAction(UIAction { [weak self, weak button] _ in
            guard let self, self.hold.isEnabled, let button else { return }
            TronHaptics.shared.prepare(.menuOpened, in: button)
        }, for: .touchDown)
        hold.minimumPressDuration = TronFloatingActionMetrics.menuHoldDuration
        hold.addTarget(self, action: #selector(held(_:)))
        button.addGestureRecognizer(hold)
    }

    @objc private func held(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began, let view = gesture.view, let menu = menu() else { return }
        presenter.menu = menu
        TronHaptics.shared.play(.menuOpened, in: view, at: gesture.location(in: view))
        presenter.performPrimaryAction()
    }
}
