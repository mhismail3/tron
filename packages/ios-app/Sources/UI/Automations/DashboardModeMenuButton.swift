import SwiftUI
import UIKit

struct DashboardMenuAction {
    let title: String
    let symbol: String
    let perform: @MainActor () -> Void
}

struct DashboardMenuActions {
    var settings: (@MainActor () -> Void)? = nil
    let creation: [DashboardMenuAction]
}

struct DashboardHomeControl {
    let state: HomeButtonIndicatorState
    let open: @MainActor () -> Void
}

struct DashboardModeMenuButton: UIViewRepresentable {
    let onOpenAutomations: @MainActor () -> Void
    let onOpenArtifacts: @MainActor () -> Void
    let actions: DashboardMenuActions
    var home: DashboardHomeControl? = nil

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }
    func makeUIView(context: Context) -> UIButton {
        context.coordinator.makeButton()
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIButton, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? TronFloatingActionMetrics.size, height: proposal.height ?? TronFloatingActionMetrics.size)
    }
    func updateUIView(_ button: UIButton, context: Context) {
        context.coordinator.update(button, parent: self)
    }

    @MainActor
    final class Coordinator: NSObject {
        var parent: DashboardModeMenuButton
        private var holdMenu: TronHoldMenu?
        init(parent: DashboardModeMenuButton) { self.parent = parent }

        func makeButton() -> UIButton {
            let button = UIButton(type: .custom)
            button.preferredMenuElementOrder = .fixed
            button.accessibilityIdentifier = "dashboard.menu"
            button.addAction(UIAction { [weak self] _ in
                guard let home = self?.parent.home else { return }
                home.open()
            }, for: .primaryActionTriggered)
            button.addAction(UIAction { [weak button, weak self] _ in
                button?.menu = self?.makeMenu()
            }, for: .menuActionTriggered)
            holdMenu = TronHoldMenu(on: button) { [weak self] in self?.makeMenu() }
            return button
        }

        func update(_ button: UIButton, parent: DashboardModeMenuButton) {
            self.parent = parent
            let offersHome = parent.home != nil
            if offersHome == (button.menu != nil) {
                button.menu = offersHome ? nil : makeMenu()
            }
            button.showsMenuAsPrimaryAction = !offersHome
            holdMenu?.isEnabled = offersHome
            button.accessibilityLabel = offersHome ? "Home" : "Dashboard menu"
            button.accessibilityValue = parent.home?.state.accessibilityValue
            button.accessibilityHint = offersHome ? "Touch and hold for the dashboard menu." : nil
        }

        func makeMenu() -> UIMenu {
            let actions = parent.actions
            var groups: [UIMenuElement] = []
            if let open = actions.settings {
                groups.append(UIMenu(options: .displayInline, children: [
                    action(.init(title: "Settings", symbol: "gearshape", perform: open)),
                ]))
            }
            groups.append(UIMenu(options: .displayInline, children: [
                action("Automations", symbol: "clock.badge.checkmark", perform: parent.onOpenAutomations),
                action("Artifacts", symbol: "doc.richtext", perform: parent.onOpenArtifacts),
            ]))
            groups.append(UIMenu(options: .displayInline, children: actions.creation.map(action)))
            return UIMenu(children: groups)
        }

        private func action(_ item: DashboardMenuAction) -> UIAction {
            action(item.title, symbol: item.symbol, perform: item.perform)
        }

        private func action(_ title: String, symbol: String, perform: @escaping @MainActor () -> Void) -> UIAction {
            let image = UIImage(systemName: symbol)?.withTintColor(UIColor(Color.tronAccent), renderingMode: .alwaysOriginal)
            return UIAction(title: title, image: image) { _ in
                Task { @MainActor in
                    await Task.yield()
                    perform()
                }
            }
        }
    }
}
