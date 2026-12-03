import Foundation
import InjectionLite
import UIKit

@_cdecl("tron_hot_reload_start")
public func tronHotReloadStart() {
    guard let folder = ProcessInfo.processInfo.environment["TRON_HOT_RELOAD_DIR"] else { return }
    UserDefaults.standard.set(folder + "/Logs/Build/latest.xcactivitylog", forKey: "HotReloadingBuildLogsDir")
    HotReload.shared.start(folder: folder)
}

final class HotReload: @unchecked Sendable {
    static let shared = HotReload()
    private let state = NSCondition()
    private var lines: [String] = []
    private var requested = 0
    private var seen = 0
    private var output: FileHandle?
    private var engine: FileHandle?
    private var file = ""
    private var started = Date()
    private var generation = 0
    private var reloaded = 0
    private let marker = "\u{1}tron-hot-reload-sync "

    func start(folder: String) {
        for name in ["hot-reload.jsonl", "engine.log"] {
            FileManager.default.createFile(atPath: "\(folder)/\(name)", contents: nil)
        }
        output = FileHandle(forWritingAtPath: "\(folder)/hot-reload.jsonl")
        engine = FileHandle(forWritingAtPath: "\(folder)/engine.log")
        captureStandardOutput()
        Recompiler.onCompilationEvent = { [self] name, status, _ in
            switch status {
            case "compiling":
                generation += 1
                file = name
                started = Date()
                state.withLock { lines.removeAll() }
            case "failed":
                fail(stage: "compile", errors: drain().filter { $0.contains(": error: ") })
            case "compiled":
                let current = generation
                DispatchQueue.main.async { DispatchQueue.main.async { [self] in
                    guard current == generation, reloaded != current else { return }
                    fail(stage: "load", errors: drain().filter { !$0.contains("Recompiling") && !$0.contains("Compiled in") })
                } }
            default:
                break
            }
        }
        NotificationCenter.default.addObserver(forName: Notification.Name("INJECTION_BUNDLE_NOTIFICATION"),
                                               object: nil, queue: nil) { [self] _ in
            reloaded = generation
            let graphs = MainActor.assumeIsolated { refresh() }
            let ms = Int(Date().timeIntervalSince(started) * 1000)
            emit(["event": "reloaded", "file": file, "started": started.timeIntervalSince1970, "ms": ms, "graphs": graphs])
            pill("Reloaded \(file) · \(ms) ms", color: .systemGreen)
        }
        DispatchQueue.main.async { [self] in
            FileManager.default.createFile(atPath: "\(folder)/Watch/warmup.txt", contents: Data("\(Date())".utf8))
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [self] in emit(["event": "ready"]) }
        }
    }

    private func fail(stage: String, errors: [String]) {
        emit(["event": "failed", "stage": stage, "file": file, "started": started.timeIntervalSince1970, "errors": errors])
        pill("\(file) didn't \(stage == "compile" ? "compile" : "load")", color: .systemRed)
    }

    private func emit(_ fields: [String: Any]) {
        guard var line = try? JSONSerialization.data(withJSONObject: fields, options: .sortedKeys) else { return }
        line.append(0x0A)
        output?.write(line)
    }

    private func captureStandardOutput() {
        setvbuf(stdout, nil, _IOLBF, 0)
        let pipe = Pipe()
        dup2(pipe.fileHandleForWriting.fileDescriptor, STDOUT_FILENO)
        Thread.detachNewThread { [self] in
            var pending = ""
            while true {
                let chunk = pipe.fileHandleForReading.availableData
                if chunk.isEmpty { return }
                pending += String(decoding: chunk, as: UTF8.self)
                while let end = pending.firstIndex(of: "\n") {
                    let line = String(pending[..<end])
                    pending.removeSubrange(...end)
                    if line.hasPrefix(marker), let sync = Int(line.dropFirst(marker.count)) {
                        state.withLock { seen = sync }
                        state.broadcast()
                        continue
                    }
                    engine?.write(Data((line + "\n").utf8))
                    state.withLock { lines.append(line.trimmingCharacters(in: .whitespaces)) }
                }
            }
        }
    }

    private func drain() -> [String] {
        requested += 1
        let sync = requested
        fflush(stdout)
        _ = "\(marker)\(sync)\n".withCString { write(STDOUT_FILENO, $0, strlen($0)) }
        let deadline = Date().addingTimeInterval(5)
        state.lock()
        while seen < sync && state.wait(until: deadline) {}
        defer { state.unlock() }
        return lines
    }

    @MainActor private func refresh() -> Int {
        let graphs = Graphs()
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows { graphs.invalidate(in: window) }
        }
        return graphs.count
    }

    private func pill(_ text: String, color: UIColor) {
        MainActor.assumeIsolated {
            guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .flatMap(\.windows).first(where: \.isKeyWindow) else { return }
            let label = PillLabel()
            label.text = text
            label.font = .monospacedSystemFont(ofSize: 12, weight: .semibold)
            label.textColor = .white
            label.backgroundColor = color.withAlphaComponent(0.9)
            label.layer.cornerRadius = 11
            label.clipsToBounds = true
            label.lineBreakMode = .byTruncatingMiddle
            label.sizeToFit()
            label.frame.size = CGSize(width: min(label.frame.width + 20, window.bounds.width - 32), height: 22)
            label.center = CGPoint(x: window.bounds.midX, y: window.safeAreaInsets.top + 15)
            window.subviews.compactMap { $0 as? PillLabel }.forEach { $0.removeFromSuperview() }
            window.addSubview(label)
            UIView.animate(withDuration: 0.3, delay: 2, options: []) { label.alpha = 0 } completion: { _ in
                label.removeFromSuperview()
            }
        }
    }
}

private final class PillLabel: UILabel {
    override func drawText(in rect: CGRect) { super.drawText(in: rect.insetBy(dx: 10, dy: 0)) }
}

@MainActor private final class Graphs {
    private let framework = dlopen("/System/Library/PrivateFrameworks/AttributeGraph.framework/AttributeGraph", RTLD_NOW)
    private lazy var typeID = unsafeBitCast(dlsym(framework, "AGGraphGetTypeID"), to: (@convention(c) () -> CFTypeID).self)()
    private lazy var invalidateAll = unsafeBitCast(dlsym(framework, "AGGraphInvalidateAllValues"),
                                                   to: (@convention(c) (UnsafeRawPointer) -> Void).self)
    private var seen = Set<UnsafeRawPointer>()
    var count: Int { seen.count }

    func invalidate(in view: UIView) {
        if String(describing: type(of: view)).contains("HostingView") {
            viewGraphs(in: view, depth: 0).compactMap(graph(in:)).forEach(invalidate(graph:))
        }
        view.setNeedsLayout()
        view.setNeedsDisplay()
        view.subviews.forEach(invalidate(in:))
    }

    private func viewGraphs(in value: Any, depth: Int) -> [AnyObject] {
        if depth > 0, String(describing: type(of: value)) == "ViewGraph" { return [value as AnyObject] }
        guard depth < 3 else { return [] }
        var found: [AnyObject] = []
        var mirror: Mirror? = Mirror(reflecting: value)
        while let current = mirror {
            for child in current.children where child.label == "viewGraph" || child.label == "_base" {
                found += viewGraphs(in: child.value, depth: depth + 1)
            }
            mirror = current.superclassMirror
        }
        return found
    }

    private func graph(in viewGraph: AnyObject) -> UnsafeRawPointer? {
        let base = UnsafeRawPointer(Unmanaged.passUnretained(viewGraph).toOpaque())
        for offset in stride(from: 16, to: 512, by: 8) {
            guard let candidate = base.load(fromByteOffset: offset, as: UnsafeRawPointer?.self),
                  malloc_zone_from_ptr(candidate) != nil,
                  CFGetTypeID(unsafeBitCast(candidate, to: CFTypeRef.self)) == typeID else { continue }
            return candidate
        }
        return nil
    }

    private func invalidate(graph: UnsafeRawPointer) {
        if seen.insert(graph).inserted { invalidateAll(graph) }
    }
}
