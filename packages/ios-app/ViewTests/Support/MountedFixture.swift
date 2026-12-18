import SwiftUI
import UIKit
import XCTest
@testable import TronMobile

struct FixtureNotReady: Error, CustomStringConvertible {
    let description: String
}

@MainActor
final class MountedFixture {
    static let hangFrames = 600

    let window: UIWindow
    private let host: UIHostingController<AnyView>
    private let savedArguments: [String]
    private let savedFilter: DashboardServerFilterState

    init(_ arguments: [String]) throws {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
            throw FixtureNotReady(description: "the hosted app has no window scene")
        }
        Self.enableAccessibility()
        UIView.setAnimationsEnabled(false)
        savedArguments = HostedLaunch.arguments
        HostedLaunch.arguments = ["TronMobile"] + arguments
        savedFilter = AppLocalBehaviorSettings.shared.dashboardFilter
        HostedFixtureRoot.prepareLaunch()
        AppLocalBehaviorSettings.shared.dashboardFilter = DashboardServerFilterPreferences.load()
        host = UIHostingController(rootView: AnyView(HostedFixtureRoot(hostedModel: AppModel())
            .environment(\.scenePhase, .active)
            .transaction { $0.animation = nil; $0.disablesAnimations = true }))
        window = UIWindow(windowScene: scene)
        window.frame = scene.screen.bounds
        window.windowLevel = .normal + 1
        window.rootViewController = host
        window.makeKeyAndVisible()
    }

    func close() {
        host.dismiss(animated: false)
        window.isHidden = true
        window.rootViewController = nil
        HostedLaunch.arguments = savedArguments
        AppLocalBehaviorSettings.shared.dashboardFilter = savedFilter
        UIView.setAnimationsEnabled(true)
    }

    var top: UIView {
        var controller: UIViewController = host
        while let next = controller.presentedViewController, !next.isBeingDismissed { controller = next }
        return controller.view
    }

    var sheets: [UIViewController] {
        var chain: [UIViewController] = []
        var next = host.presentedViewController
        while let controller = next, !controller.isBeingDismissed { chain.append(controller); next = controller.presentedViewController }
        return chain
    }

    var settled: Bool {
        var controller: UIViewController? = host
        while let current = controller {
            if current.isBeingPresented || current.isBeingDismissed || current.transitionCoordinator != nil { return false }
            controller = current.presentedViewController
        }
        return !Self.animating(window.layer)
    }

    private static func animating(_ layer: CALayer) -> Bool {
        if layer.animationKeys()?.contains(where: { key in
            layer.animation(forKey: key).map { $0.duration.isFinite && $0.repeatCount < .greatestFiniteMagnitude } == true
        }) == true { return true }
        return layer.sublayers?.contains(where: animating) ?? false
    }

    func until(_ what: String, _ condition: () -> Bool) async throws {
        for _ in 0..<Self.hangFrames {
            if settled, condition() { return }
            await Self.nextFrame()
        }
        throw FixtureNotReady(description: "\(what)\n\(tree())")
    }

    func element(_ key: String) -> NSObject? {
        Self.elements(in: top).last { node in
            Self.identifier(node) == key || node.accessibilityLabel == key
        }
    }

    func activate(_ key: String) async throws {
        var target: NSObject?
        try await until("\(key) is on screen") {
            target = element(key)
            return target.map { !$0.accessibilityTraits.contains(.notEnabled) } ?? false
        }
        guard target?.accessibilityActivate() == true else { throw FixtureNotReady(description: "\(key) refused activation") }
    }

    func animations() -> [String] {
        var found: [String] = []
        func visit(_ layer: CALayer) {
            if let keys = layer.animationKeys(), !keys.isEmpty {
                found.append("\(type(of: layer)) \(layer.delegate.map { String(describing: type(of: $0)) } ?? "-") \(keys) \(keys.compactMap { layer.animation(forKey: $0).map { "\($0.duration)/\($0.repeatCount)" } })")
            }
            layer.sublayers?.forEach(visit)
        }
        visit(window.layer)
        return found
    }

    func tree() -> String {
        "ANIMATIONS\n" + animations().joined(separator: "\n") + "\n" +
        Self.views(UINavigationBar.self, in: top).map { "bar \($0.convert($0.bounds, to: nil)) hidden=\($0.isHidden) alpha=\($0.alpha)" }
            .joined(separator: "\n") + "\n" + Self.elements(in: top).compactMap { node in
            let id = Self.identifier(node) ?? ""
            let label = node.accessibilityLabel ?? ""
            return id.isEmpty && label.isEmpty ? nil : "\(type(of: node)) id=\(id) label=\(label) traits=\(node.accessibilityTraits.rawValue) element=\(node.isAccessibilityElement) frame=\(node.accessibilityFrame)"
        }.joined(separator: "\n")
    }

    static func elements(in root: NSObject) -> [NSObject] {
        var found: [NSObject] = []
        var stack: [NSObject] = [root]
        var seen = Set<ObjectIdentifier>()
        while let node = stack.popLast(), found.count < 50_000 {
            guard seen.insert(ObjectIdentifier(node)).inserted else { continue }
            if let view = node as? UIView, view.isHidden || view.alpha == 0 { continue }
            found.append(node)
            if let view = node as? UIView { stack.append(contentsOf: view.subviews.reversed()) }
            if let children = node.accessibilityElements as? [NSObject] { stack.append(contentsOf: children.reversed()) }
            let count = node.accessibilityElementCount()
            if count != NSNotFound, count > 0 {
                stack.append(contentsOf: (0..<count).reversed().compactMap { node.accessibilityElement(at: $0) as? NSObject })
            }
        }
        return found
    }

    static func identifier(_ node: NSObject) -> String? {
        let getter = NSSelectorFromString("accessibilityIdentifier")
        return node.responds(to: getter) ? node.perform(getter)?.takeUnretainedValue() as? String : nil
    }

    static func views<T: UIView>(_ type: T.Type, in root: UIView) -> [T] {
        ((root as? T).map { [$0] } ?? []) + root.subviews.flatMap { views(type, in: $0) }
    }

    static func nextFrame() async {
        await withCheckedContinuation { continuation in
            FrameWaiter.shared.add(continuation)
        }
    }

    private static func enableAccessibility() {
        guard let library = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW),
              let symbol = dlsym(library, "_AXSSetAutomationEnabled") else { return }
        typealias Setter = @convention(c) (Int32) -> Void
        unsafeBitCast(symbol, to: Setter.self)(1)
    }
}

@MainActor
private final class FrameWaiter: NSObject {
    static let shared = FrameWaiter()
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var link: CADisplayLink?

    func add(_ continuation: CheckedContinuation<Void, Never>) {
        waiters.append(continuation)
        if link == nil {
            let link = CADisplayLink(target: self, selector: #selector(tick))
            link.add(to: .main, forMode: .common)
            self.link = link
        }
    }

    @objc private func tick() {
        let ready = waiters
        waiters.removeAll()
        link?.invalidate()
        link = nil
        ready.forEach { $0.resume() }
    }
}

extension XCTestCase {
    @MainActor
    func mounted(_ arguments: [String], _ body: (MountedFixture) async throws -> Void) async throws {
        let fixture = try MountedFixture(arguments)
        defer { fixture.close() }
        do { try await body(fixture) } catch let error as FixtureNotReady {
            XCTFail(error.description)
        }
    }
}
