@preconcurrency import AVFoundation
import CoreML
import Foundation
import UIKit
import Vision

enum LipPath: String, CaseIterable, Sendable {
    case device = "iPhone"
    case mac = "Mac"
}

struct LipLive: @unchecked Sendable {
    var face: Bool
    var frames: Int
    var crop: CGImage?
    var partial: String
    var visionMillis: Double
}

struct LipResult: Sendable, Identifiable {
    let id = UUID()
    var path: LipPath
    var text: String
    var frames: Int
    var releaseMillis: Double
    var detail: String
}

struct LipMacReply: Decodable, Sendable {
    var text: String
    var frames: Int
    var serverMs: Double
    var encodeMs: Double?
    var decodeMs: Double?
    var wireBytes: Int
    var model: String
}

enum LipDevice {
    static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
    }

    static var thermal: String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: "nominal"
        case .fair: "fair"
        case .serious: "serious"
        case .critical: "critical"
        @unknown default: "unknown"
        }
    }

    static func image(_ crop: [UInt8]) -> CGImage? {
        guard let provider = CGDataProvider(data: Data(crop) as CFData) else { return nil }
        return CGImage(width: 96, height: 96, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: 96,
                       space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: 0),
                       provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    }

    static func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e6 }
}

final class LipMacLink: @unchecked Sendable {
    private let task: URLSessionWebSocketTask
    private(set) var wireBytes = 0

    init(base: URL, model: String) {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/ws"
        components.queryItems = [URLQueryItem(name: "model", value: model)]
        task = URLSession.shared.webSocketTask(with: components.url!)
        task.maximumMessageSize = 8 << 20
        task.resume()
    }

    func reset() {
        wireBytes = 0
        task.send(.string("reset")) { _ in }
    }

    func send(_ crops: [[UInt8]], completion: @escaping @Sendable () -> Void = {}) {
        guard !crops.isEmpty, let packed = try? (Data(crops.joined()) as NSData).compressed(using: .zlib) as Data else {
            completion()
            return
        }
        wireBytes += packed.count
        task.send(.data(packed)) { _ in completion() }
    }

    func end(_ completion: @escaping @Sendable (Result<LipMacReply, Error>) -> Void) {
        task.send(.string("end")) { [task] error in
            if let error { completion(.failure(error)); return }
            task.receive { result in
                completion(result.flatMap { message in
                    guard case .string(let text) = message else { return .failure(LipLabError.link("unexpected reply")) }
                    return Result { try JSONDecoder().decode(LipMacReply.self, from: Data(text.utf8)) }
                })
            }
        }
    }

    func close() { task.cancel(with: .normalClosure, reason: nil) }
}

final class LipLabEngine: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "app.tron.liplab", qos: .userInitiated)
    private let inference = DispatchQueue(label: "app.tron.liplab.inference", qos: .userInitiated)
    private let output = AVCaptureVideoDataOutput()
    private var configured = false
    private var recognizer: LipRecognizer?
    private var link: LipMacLink?
    private var path = LipPath.device
    private var stream = LipCropStream()
    private var crops: [[UInt8]] = []
    private var pending: [[UInt8]] = []
    private var recording = false
    private var streaming = false
    private var lastFace: VNFaceObservation?
    private var sinceDetect = 0
    private var lastTime: Double?
    private var lastBox = CGRect.zero
    private var lastEmit = 0.0
    private var visionMillis = 0.0
    private var partial = ""
    private var onLive: (@Sendable (LipLive) -> Void)?
    private var sample: [[UInt8]]?
    private var sampleTimer: DispatchSourceTimer?
    private var sampleIndex = 0

    func start(onLive: @escaping @Sendable (LipLive) -> Void, completion: @escaping @Sendable (String?) -> Void) {
        queue.async { [self] in
            self.onLive = onLive
            do {
                if !configured { try configure() }
                session.startRunning()
                completion(nil)
            } catch {
                completion(error.localizedDescription)
            }
        }
    }

    func stop() {
        queue.async { [self] in
            recording = false
            sampleTimer?.cancel()
            sampleTimer = nil
            session.stopRunning()
            onLive = nil
            link?.close()
            link = nil
        }
    }

    func use(_ recognizer: LipRecognizer?) { queue.async { self.recognizer = recognizer } }

    func useSample(_ crops: [[UInt8]]?) {
        queue.async { [self] in
            sample = crops
            publish(face: crops != nil, image: crops?.first.flatMap(LipDevice.image))
        }
    }

    private func publish(face: Bool, image: CGImage?) {
        onLive?(LipLive(face: face, frames: crops.count, crop: image, partial: partial, visionMillis: visionMillis))
    }

    private func tickSample() {
        guard recording, let sample, !sample.isEmpty else { return }
        let crop = sample[sampleIndex % sample.count]
        sampleIndex += 1
        accept(crop)
        if sampleIndex % 3 == 0 { publish(face: true, image: LipDevice.image(crop)) }
    }

    func use(path: LipPath, server: URL?, model: String) {
        queue.async { [self] in
            self.path = path
            link?.close()
            link = path == .mac ? server.map { LipMacLink(base: $0, model: model) } : nil
        }
    }

    private func configure() throws {
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front) else {
            throw LipLabError.model("no front camera")
        }
        let input = try AVCaptureDeviceInput(device: device)
        session.beginConfiguration()
        session.sessionPreset = .hd1280x720
        guard session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            throw LipLabError.model("camera busy")
        }
        session.addInput(input)
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: queue)
        session.addOutput(output)
        if let connection = output.connection(with: .video) {
            let angle = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: nil).videoRotationAngleForHorizonLevelCapture
            if connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = false
        }
        session.commitConfiguration()
        try device.lockForConfiguration()
        if device.activeFormat.videoSupportedFrameRateRanges.contains(where: { $0.minFrameRate <= 25 && $0.maxFrameRate >= 25 }) {
            device.activeVideoMinFrameDuration = CMTime(value: 1, timescale: 25)
            device.activeVideoMaxFrameDuration = CMTime(value: 1, timescale: 25)
        }
        device.unlockForConfiguration()
        configured = true
    }

    func begin(transcribe: Bool) {
        queue.async { [self] in
            streaming = transcribe && path == .mac
            stream = LipCropStream()
            crops.removeAll()
            pending.removeAll()
            partial = ""
            lastTime = nil
            let recognizer = recognizer
            inference.async { recognizer?.reset() }
            link?.reset()
            recording = true
            if sample != nil {
                sampleIndex = 0
                let timer = DispatchSource.makeTimerSource(queue: queue)
                timer.schedule(deadline: .now(), repeating: .milliseconds(40))
                timer.setEventHandler { [weak self] in self?.tickSample() }
                timer.resume()
                sampleTimer = timer
            }
        }
    }

    func end(transcribe: Bool, completion: @escaping @Sendable ([[UInt8]], LipResult?, String?) -> Void) {
        queue.async { [self] in
            recording = false
            sampleTimer?.cancel()
            sampleTimer = nil
            defer { streaming = false }
            let released = LipDevice.now()
            for crop in stream.finish() { accept(crop) }
            let clip = crops
            guard transcribe, clip.count >= 4 else { completion(clip, nil, nil); return }
            switch path {
            case .device:
                guard let recognizer else { completion(clip, nil, "Load a model first"); return }
                inference.async { do {
                    let frontendBefore = recognizer.frontendMillis
                    _ = try recognizer.finish()
                    let tail = recognizer.frontendMillis - frontendBefore
                    let t0 = LipDevice.now()
                    let lp = try recognizer.logProbs(frames: clip.count)
                    let t1 = LipDevice.now()
                    let text = LipCTC.text(LipCTC.beam(lp), tokens: recognizer.tokens)
                    let t2 = LipDevice.now()
                    var detail = String(format: "frontend tail %.0f ms, conformer %.0f ms, beam %.0f ms, frontend total %.0f ms",
                                        tail, t1 - t0, t2 - t1, recognizer.frontendMillis)
                    if clip.count > LipRecognizer.buckets.last! { detail += ", only the first 256 frames (10 s) were read" }
                    completion(clip, LipResult(path: .device, text: text, frames: clip.count, releaseMillis: t2 - released, detail: detail), nil)
                } catch {
                    completion(clip, nil, error.localizedDescription)
                } }
            case .mac:
                guard let link else { completion(clip, nil, "Mac link is not set up"); return }
                link.send(pending)
                pending.removeAll()
                link.end { result in
                    let done = LipDevice.now()
                    switch result {
                    case .success(let reply):
                        let detail = String(format: "server %.0f ms (encode %.0f, beam+LM %.0f), %d KB sent, %@",
                                            reply.serverMs, reply.encodeMs ?? 0, reply.decodeMs ?? 0, reply.wireBytes / 1024, reply.model)
                        completion(clip, LipResult(path: .mac, text: reply.text, frames: reply.frames, releaseMillis: done - released, detail: detail), nil)
                    case .failure(let error):
                        completion(clip, nil, error.localizedDescription)
                    }
                }
            }
        }
    }

    private func accept(_ crop: [UInt8]) {
        crops.append(crop)
        switch path {
        case .device:
            guard let recognizer else { return }
            let refresh = crops.count % 25 == 0
            inference.async { [self] in
                try? recognizer.append(crop)
                guard refresh, let lp = try? recognizer.logProbs(frames: recognizer.readyFrames) else { return }
                let text = LipCTC.text(LipCTC.greedy(lp), tokens: recognizer.tokens)
                queue.async { self.partial = text }
            }
        case .mac:
            guard streaming else { return }
            pending.append(crop)
            if pending.count >= 8 {
                link?.send(pending)
                pending.removeAll()
            }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let time = CMSampleBufferGetPresentationTimeStamp(sampleBuffer).seconds
        let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer)
        let t0 = LipDevice.now()
        let request = LipGeometry.landmarksRequest()
        if let lastFace, sinceDetect < 6 {
            request.inputFaceObservations = [lastFace]
            sinceDetect += 1
        } else {
            sinceDetect = 0
        }
        try? VNImageRequestHandler(cvPixelBuffer: buffer, orientation: .up).perform([request])
        let face = request.results?.first
        let anchors = face.flatMap { LipGeometry.anchors($0, width: width, height: height) }
        if anchors == nil { lastFace = nil } else { lastFace = face }
        visionMillis = 0.9 * visionMillis + 0.1 * (LipDevice.now() - t0)
        if recording {
            if let face { lastBox = Self.box(face, width: width, height: height) }
            if lastBox.isEmpty { lastBox = CGRect(x: 0, y: 0, width: width, height: height) }
            let gray = Self.luma(buffer, lastBox)
            let repeats = lastTime.map { max(1, min(3, Int(((time - $0) * 25).rounded()))) } ?? 1
            lastTime = time
            for _ in 0..<repeats {
                for crop in stream.push(gray, anchors: anchors) { accept(crop) }
            }
        }
        let now = LipDevice.now()
        if now - lastEmit > 100, onLive != nil {
            lastEmit = now
            var image = recording ? crops.last.flatMap(LipDevice.image) : nil
            if !recording, let face, let anchors {
                image = LipDevice.image(LipGeometry.previewCrop(Self.luma(buffer, Self.box(face, width: width, height: height)), anchors))
            }
            publish(face: anchors != nil, image: image)
        }
    }

    private static func box(_ face: VNFaceObservation, width: Int, height: Int) -> CGRect {
        let box = VNImageRectForNormalizedRect(face.boundingBox, width, height)
        let side = max(box.width, box.height) * 1.6
        return CGRect(x: box.midX - side / 2, y: CGFloat(height) - box.midY - side / 2, width: side, height: side)
            .integral.intersection(CGRect(x: 0, y: 0, width: width, height: height))
    }

    private static func luma(_ buffer: CVPixelBuffer, _ box: CGRect) -> LipGray {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let x0 = Int(box.minX), y0 = Int(box.minY), w = Int(box.width), h = Int(box.height)
        var pixels = [UInt8](repeating: 0, count: w * h)
        if let base = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) {
            let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
            let src = base.assumingMemoryBound(to: UInt8.self)
            pixels.withUnsafeMutableBufferPointer { dst in
                for y in 0..<h {
                    (dst.baseAddress! + y * w).update(from: src + (y0 + y) * stride + x0, count: w)
                }
            }
        }
        return LipGray(pixels: pixels, width: w, height: h, originX: x0, originY: y0)
    }

    func benchmark(clips: [(crops: [[UInt8]], text: String)], seconds: Double,
                   completion: @escaping @Sendable ([LipBenchRow], String?) -> Void) {
        queue.async { [self] in
            guard let recognizer else { completion([], "Load a model first"); return }
            inference.async { Self.run(recognizer, clips: clips, seconds: seconds, completion: completion) }
        }
    }

    private static func run(_ recognizer: LipRecognizer, clips: [(crops: [[UInt8]], text: String)], seconds: Double,
                            completion: @escaping @Sendable ([LipBenchRow], String?) -> Void) {
        var rows: [LipBenchRow] = []
        let started = LipDevice.now()
        repeat {
            for clip in clips where clip.crops.count <= 256 {
                do {
                    recognizer.reset()
                    for crop in clip.crops { try recognizer.append(crop) }
                    let t0 = LipDevice.now()
                    _ = try recognizer.finish()
                    let lp = try recognizer.logProbs(frames: clip.crops.count)
                    let text = LipCTC.text(LipCTC.beam(lp), tokens: recognizer.tokens)
                    let wer = LipCTC.wordErrors(text, clip.text)
                    rows.append(LipBenchRow(frames: clip.crops.count, releaseMillis: LipDevice.now() - t0,
                                            frontendMillis: recognizer.frontendMillis, errors: wer.errors, words: wer.words,
                                            thermal: LipDevice.thermal, footprintMB: LipDevice.footprintMB(),
                                            elapsed: (LipDevice.now() - started) / 1000))
                } catch {
                    completion(rows, error.localizedDescription)
                    return
                }
            }
        } while LipDevice.now() - started < seconds * 1000
        recognizer.reset()
        completion(rows, nil)
    }
}

struct LipBenchRow: Sendable, Encodable {
    var frames: Int
    var releaseMillis: Double
    var frontendMillis: Double
    var errors: Int
    var words: Int
    var thermal: String
    var footprintMB: Double
    var elapsed: Double
}

enum LipStore {
    static var root: URL {
        URL.applicationSupportDirectory.appendingPathComponent("LipLab", isDirectory: true)
    }

    static func model(_ variant: String) -> URL { root.appendingPathComponent("models/\(variant)", isDirectory: true) }

    static func installed() -> [String] {
        let dir = root.appendingPathComponent("models", isDirectory: true)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        return names.filter { FileManager.default.fileExists(atPath: model($0).appendingPathComponent("units.txt").path) }.sorted()
    }

    static func size(_ variant: String) -> Int64 {
        let enumerator = FileManager.default.enumerator(at: model(variant), includingPropertiesForKeys: [.fileSizeKey])
        var total: Int64 = 0
        while let url = enumerator?.nextObject() as? URL {
            total += Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        return total
    }

    static func load(_ variant: String) throws -> LipRecognizer {
        let dir = model(variant)
        let units = try String(contentsOf: dir.appendingPathComponent("units.txt"), encoding: .utf8)
        let recognizer = try LipRecognizer(frontend: dir.appendingPathComponent("LipFrontend.mlmodelc"),
                                           conformer: dir.appendingPathComponent("LipConformer.mlmodelc"),
                                           tokens: LipRecognizer.tokens(units: units), units: .cpuAndNeuralEngine)
        try recognizer.warmUp()
        return recognizer
    }

    struct Entry: Decodable { var path: String; var size: Int }

    static func fetch(_ url: URL) async throws -> Data {
        let (data, response) = try await URLSession.shared.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw LipLabError.link("\(url.lastPathComponent) not served") }
        return data
    }

    static func download(server: URL, variant: String, progress: @escaping @MainActor (Double) -> Void) async throws {
        let data = try await fetch(server.appendingPathComponent("models/manifest.json"))
        guard let files = try JSONDecoder().decode([String: [Entry]].self, from: data)[variant] else {
            throw LipLabError.link("variant \(variant) not on the Mac")
        }
        let staging = root.appendingPathComponent("staging/\(variant)", isDirectory: true)
        try? FileManager.default.removeItem(at: staging)
        let total = Double(files.reduce(0) { $0 + $1.size }), fm = FileManager.default
        var done = 0.0
        for file in files {
            var url = server.appendingPathComponent("models/\(variant)")
            for part in file.path.split(separator: "/") { url.appendPathComponent(String(part)) }
            let (temp, response) = try await URLSession.shared.download(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw LipLabError.link("\(file.path) not served") }
            let target = staging.appendingPathComponent(file.path)
            try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            try fm.moveItem(at: temp, to: target)
            done += Double(file.size)
            await progress(done / max(total, 1))
        }
        let final = model(variant)
        try? fm.removeItem(at: final)
        try fm.createDirectory(at: final, withIntermediateDirectories: true)
        for name in ["LipFrontend", "LipConformer"] {
            let compiled = try await MLModel.compileModel(at: staging.appendingPathComponent("\(name).mlpackage"))
            try fm.moveItem(at: compiled, to: final.appendingPathComponent("\(name).mlmodelc"))
        }
        try fm.moveItem(at: staging.appendingPathComponent("units.txt"), to: final.appendingPathComponent("units.txt"))
        try? fm.removeItem(at: staging)
    }

    struct ClipReply: Decodable { var total: Int }

    static func upload(server: URL, store: LipClipStore, progress: @escaping @MainActor (Int, Int) -> Void) async throws -> Int? {
        let pending = store.unsent()
        var total: Int?
        for (index, clip) in pending.enumerated() {
            await progress(index, pending.count)
            var request = URLRequest(url: server.appendingPathComponent("clips"))
            request.httpMethod = "POST"
            request.timeoutInterval = 20
            request.setValue(clip.name, forHTTPHeaderField: "X-Name")
            request.setValue(clip.text, forHTTPHeaderField: "X-Text")
            request.setValue(clip.replay ? "1" : "0", forHTTPHeaderField: "X-Replay")
            let (data, response) = try await URLSession.shared.upload(for: request, from: try store.crops(of: clip))
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard code == 200 else { throw LipLabError.link("the Mac refused clip \(index + 1) of \(pending.count) (HTTP \(code))") }
            total = try JSONDecoder().decode(ClipReply.self, from: data).total
            try store.markSent(clip.name)
        }
        await progress(pending.count, pending.count)
        return total
    }

    struct Health: Decodable { var clips: Int; var demoClips: Int }

    static func health(server: URL) async throws -> Health {
        var request = URLRequest(url: server.appendingPathComponent("health"))
        request.timeoutInterval = 5
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw LipLabError.link("health check refused") }
        return try JSONDecoder().decode(Health.self, from: data)
    }

    static func sample(server: URL) async throws -> [[UInt8]] {
        let bytes = [UInt8](try await fetch(server.appendingPathComponent("bench/00.u8")))
        return (0..<(bytes.count / 9216)).map { Array(bytes[($0 * 9216)..<(($0 + 1) * 9216)]) }
    }

    static func explain(_ error: Error, server: String) -> String {
        if let url = error as? URLError {
            switch url.code {
            case .cannotConnectToHost, .cannotFindHost, .timedOut, .networkConnectionLost, .notConnectedToInternet, .dnsLookupFailed:
                return "Can't reach the Mac lab server at \(server). Check this iPhone is on the tailnet and the server is running."
            default: break
            }
        }
        return error.localizedDescription
    }

    static func bench(server: URL) async throws -> [(crops: [[UInt8]], text: String)] {
        struct Item: Decodable { var name: String; var frames: Int; var text: String }
        let data = try await fetch(server.appendingPathComponent("bench/meta.json"))
        var clips: [(crops: [[UInt8]], text: String)] = []
        for item in try JSONDecoder().decode([Item].self, from: data) {
            let raw = try await fetch(server.appendingPathComponent("bench/\(item.name).u8"))
            let bytes = [UInt8](raw)
            clips.append(((0..<(bytes.count / 9216)).map { Array(bytes[($0 * 9216)..<(($0 + 1) * 9216)]) }, item.text))
        }
        return clips
    }

    @MainActor static func report(server: URL, _ payload: [String: Any]) async {
        var request = URLRequest(url: server.appendingPathComponent("metrics"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = payload
        body["device"] = UIDevice.current.model
        body["system"] = UIDevice.current.systemVersion
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return }
        _ = try? await URLSession.shared.upload(for: request, from: data)
    }
}
