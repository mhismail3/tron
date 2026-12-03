#if HOSTED_TEST
import SwiftUI
import UIKit

@MainActor
@Observable
final class HostedSelectionJumpRecorder: NSObject {
    private(set) var trace: [String] = []
    @ObservationIgnored private var link: CADisplayLink?
    @ObservationIgnored private var last = ""
    @ObservationIgnored private var keyboardEnd = "none"
    @ObservationIgnored private var tokens: [NSObjectProtocol] = []
    @ObservationIgnored weak var window: UIWindow?

    func start() {
        guard link == nil else { return }
        if let type = NSClassFromString("UIKeyboardImpl") as? NSObject.Type,
           let impl = type.perform(NSSelectorFromString("sharedInstance"))?.takeUnretainedValue() as? NSObject {
            let selector = NSSelectorFromString("setAutomaticMinimizationEnabled:")
            if impl.responds(to: selector) {
                typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
                unsafeBitCast(impl.method(for: selector), to: Setter.self)(impl, selector, false)
            }
        }
        tokens = [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification].map { name in
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .null
                MainActor.assumeIsolated { self?.keyboardEnd = "\(name == UIResponder.keyboardWillHideNotification ? "hide" : "chg")\(Int(end.minY))" }
            }
        }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func tick() {
        guard let window = window ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .flatMap(\.windows).first(where: \.isKeyWindow) else { return }
        let texts = Self.views(ChatSelectableTextView.self, in: window).filter { $0.window != nil }
        var scroll: UIScrollView?
        var node = texts.first?.superview
        while let view = node, scroll == nil { scroll = view as? UIScrollView; node = view.superview }
        let ys = texts.map { Int(($0.convert($0.bounds, to: nil).minY * 2).rounded()) }.sorted()
        let responder = ChatTextInputFocus.firstResponder.map { String(describing: type(of: $0)) } ?? "nil"
        let state = "become=\(ChatSelectableTextView.hostedFirstResponderRequests) kb=\(Int(window.keyboardLayoutGuide.layoutFrame.height)) note=\(keyboardEnd) fr=\(responder) off=\(Int((scroll?.contentOffset.y ?? 0).rounded())) ins=\(Int(scroll?.adjustedContentInset.top ?? 0)),\(Int(scroll?.adjustedContentInset.bottom ?? 0)) ys=\(ys.prefix(6))"
        guard state != last else { return }
        last = state
        trace.append(state)
        if trace.count > 80 { trace.removeFirst(trace.count - 80) }
    }

    private static func views<T: UIView>(_ type: T.Type, in root: UIView) -> [T] {
        ((root as? T).map { [$0] } ?? []) + root.subviews.flatMap { views(type, in: $0) }
    }
}

struct HostedSelectionJumpProbe: View {
    @State private var recorder = HostedSelectionJumpRecorder()

    var body: some View {
        Color.clear
            .frame(width: 1, height: 1)
            .allowsHitTesting(false)
            .accessibilityElement()
            .accessibilityIdentifier("selection-jump-probe")
            .accessibilityLabel("\(recorder.trace.count)|" + recorder.trace.joined(separator: "\n"))
            .onAppear { recorder.start() }
    }
}
#endif
