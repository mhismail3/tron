import TronMobileCore
import UIKit

@MainActor
final class ChatSelectionTrace: NSObject {
    static let shared = ChatSelectionTrace()

    private weak var text: UIView?
    private var link: CADisplayLink?
    private var tokens: [NSObjectProtocol] = []
    private var started = CACurrentMediaTime()
    private var until = CACurrentMediaTime()
    private var last = ""
    private var lines = 0
    private var traceID = 0
    private var sequence = 0

    func begin(_ view: UIView, _ reason: String) {
        text = view
        traceID += 1
        started = CACurrentMediaTime()
        until = started + 4
        last = ""
        lines = 0
        emit("begin \(reason)")
        if tokens.isEmpty {
            let names = [UIResponder.keyboardWillShowNotification, UIResponder.keyboardWillHideNotification,
                         UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardDidChangeFrameNotification]
            tokens = names.map { name in
                NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
                    let info = note.userInfo ?? [:]
                    let begin = (info[UIResponder.keyboardFrameBeginUserInfoKey] as? NSValue)?.cgRectValue ?? .null
                    let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .null
                    let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? -1
                    let local = (info[UIResponder.keyboardIsLocalUserInfoKey] as? NSNumber)?.boolValue
                    let short = name.rawValue.replacingOccurrences(of: "UIKeyboard", with: "").replacingOccurrences(of: "Notification", with: "")
                    MainActor.assumeIsolated {
                        ChatSelectionTrace.shared.emit("note \(short) \(Self.rect(begin))->\(Self.rect(end)) dur=\(duration) local=\(String(describing: local))")
                        if name == UIResponder.keyboardWillHideNotification { ChatSelectionTrace.shared.stack("will-hide") }
                    }
                }
            }
        }
        if link == nil {
            let link = CADisplayLink(target: self, selector: #selector(tick))
            link.add(to: .main, forMode: .common)
            self.link = link
        }
    }

    func mark(_ event: String) {
        guard link != nil else { return }
        emit("mark \(event)")
    }

    func stack(_ label: String) {
        guard link != nil else { return }
        let frames = Thread.callStackSymbols.dropFirst(2).prefix(36).map { frame in
            frame.split(separator: " ", omittingEmptySubsequences: true).dropFirst(3).joined(separator: " ")
        }
        var chunk = ""
        var part = 0
        for frame in frames {
            if chunk.count + frame.count > 380 { emit("stack \(label) #\(part) \(chunk)"); part += 1; chunk = "" }
            chunk += (chunk.isEmpty ? "" : " | ") + frame
        }
        if !chunk.isEmpty { emit("stack \(label) #\(part) \(chunk)") }
    }

    @objc private func tick() {
        guard CACurrentMediaTime() < until, let text, let window = text.window else {
            link?.invalidate()
            link = nil
            tokens.forEach(NotificationCenter.default.removeObserver)
            tokens = []
            emit("end")
            return
        }
        var scroll: UIScrollView?
        var node = text.superview
        while let view = node, scroll == nil { scroll = view as? UIScrollView; node = view.superview }
        let responder = ChatTextInputFocus.firstResponder
        let composer = (responder as? UIView).map { Self.rect($0.convert($0.bounds, to: nil)) } ?? "-"
        let state = [
            "text=\(Self.rect(text.convert(text.bounds, to: nil)))",
            "kbGuide=\(Self.rect(window.keyboardLayoutGuide.layoutFrame))",
            "fr=\(responder.map { String(describing: type(of: $0)) } ?? "nil")@\(composer)",
            "off=\(Int((scroll?.contentOffset.y ?? 0).rounded())) size=\(Int(scroll?.contentSize.height ?? 0))",
            "ins=\(Int(scroll?.adjustedContentInset.top ?? 0)),\(Int(scroll?.adjustedContentInset.bottom ?? 0))",
            "safe=\(Int(scroll?.superview?.safeAreaInsets.bottom ?? 0))",
            "scrollFrame=\(Self.rect(scroll.map { $0.convert($0.bounds, to: nil) } ?? .null))",
        ].joined(separator: " ")
        guard state != last else { return }
        last = state
        emit(state)
    }

    private func emit(_ line: String) {
        guard lines < 240 else { return }
        lines += 1
        let ms = Int((CACurrentMediaTime() - started) * 1000)
        sequence += 1
        let details = "trace=\(traceID) seq=\(sequence) t=\(ms) \(line)"
        Task { await AppLog.shared.recordCausal(name: "chat.selection.trace", level: "info", details: details) }
    }

    private static func rect(_ rect: CGRect) -> String {
        rect.isNull ? "null" : "\(Int(rect.minX)),\(Int(rect.minY)),\(Int(rect.width))x\(Int(rect.height))"
    }
}
