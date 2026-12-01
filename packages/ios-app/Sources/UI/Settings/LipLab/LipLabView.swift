import AVFoundation
import SwiftUI

@MainActor
@Observable
final class LipLabModel {
    static let sentences = [
        "The birch canoe slid on the smooth planks", "Glue the sheet to the dark blue background",
        "It's easy to tell the depth of a well", "These days a chicken leg is a rare dish",
        "Rice is often served in round bowls", "The juice of lemons makes fine punch",
        "The box was thrown beside the parked truck", "Four hours of steady work faced us",
        "The boy was there when the sun rose", "A rod is used to catch pink salmon",
        "Kick the ball straight and follow through", "Help the woman get back to her feet",
        "A pot of tea helps to pass the evening", "The soft cushion broke the man's fall",
        "The salt breeze came across from the sea", "The small pup gnawed a hole in the sock",
        "Two blue fish swam in the tank", "Her purse was full of useless trash",
        "Read verse out loud for pleasure", "Take the winding path to reach the lake",
        "Mend the coat before you go out", "The young girl gave no clear response",
        "What joy there is in living", "The wide road shimmered in the hot sun",
    ]

    let engine = LipLabEngine()
    var server = UserDefaults.standard.string(forKey: "lipLab.server") ?? "" {
        didSet { UserDefaults.standard.set(server, forKey: "lipLab.server") }
    }
    var path = LipPath.device
    var variant = "stock8"
    var installed = LipStore.installed()
    var loaded: String?
    var status = "Idle"
    var progress: Double?
    var live = LipLive(face: false, frames: 0, crop: nil, partial: "", visionMillis: 0)
    var holding = false
    var results: [LipResult] = []
    var practice = false
    var sentence = 0
    var lastClip: [[UInt8]] = []
    var saved = LipStore.savedClips()
    var cameraReady = false
    var visible = false
    var benchmarking = false
    var reportResults = true

    var serverURL: URL? { URL(string: server.trimmingCharacters(in: .whitespaces)) }

    func appear(defaultHost: String?) {
        visible = true
        if server.isEmpty, let defaultHost { server = "http://\(defaultHost):9871" }
        sentence = min(saved.count, Self.sentences.count - 1)
        AVCaptureDevice.requestAccess(for: .video) { granted in
            Task { @MainActor in
                guard granted else { self.status = "Camera access is off"; return }
                guard self.visible else { return }
                self.engine.start(onLive: { live in Task { @MainActor in self.live = live } }) { error in
                    Task { @MainActor in
                        self.cameraReady = error == nil
                        if let error { self.status = error }
                    }
                }
            }
        }
        if loaded == nil, let first = installed.first(where: { $0 == variant }) ?? installed.first { load(first) }
        applyPath()
    }

    func disappear() {
        visible = false
        engine.stop()
    }

    func applyPath() {
        engine.use(path: path, server: serverURL, model: "personal")
    }

    func download() {
        guard let url = serverURL else { status = "Set the Mac address"; return }
        let variant = variant
        progress = 0
        status = "Downloading \(variant)"
        Task {
            do {
                try await LipStore.download(server: url, variant: variant) { self.progress = $0 }
                installed = LipStore.installed()
                progress = nil
                load(variant)
            } catch {
                progress = nil
                status = error.localizedDescription
            }
        }
    }

    func load(_ name: String) {
        status = "Loading \(name)"
        engine.use(nil)
        loaded = nil
        Task.detached {
            let before = LipDevice.footprintMB()
            do {
                let recognizer = try LipStore.load(name)
                let after = LipDevice.footprintMB()
                await MainActor.run {
                    self.engine.use(recognizer)
                    self.loaded = name
                    self.status = String(format: "%@ ready, %.0f MB on disk, +%.0f MB memory", name,
                                         Double(LipStore.size(name)) / 1_048_576, after - before)
                }
            } catch {
                await MainActor.run { self.status = error.localizedDescription }
            }
        }
    }

    func press() {
        guard !holding, !benchmarking else { return }
        holding = true
        engine.begin(transcribe: !practice)
    }

    func release() {
        guard holding else { return }
        holding = false
        let practicing = practice
        engine.end(transcribe: !practicing) { clip, result, error in
            Task { @MainActor in
                self.lastClip = clip
                if let error { self.status = error }
                if let result {
                    self.results.insert(result, at: 0)
                    self.report(result)
                }
                if practicing { self.status = "\(clip.count) frames recorded. Save or redo." }
            }
        }
    }

    func saveClip() {
        guard lastClip.count >= 10 else { status = "Too short, hold while you mouth the whole sentence"; return }
        do {
            _ = try LipStore.save(clip: lastClip, text: Self.sentences[sentence])
            lastClip = []
            saved = LipStore.savedClips()
            sentence = min(sentence + 1, Self.sentences.count - 1)
            status = "Saved \(saved.count) of \(Self.sentences.count)"
        } catch {
            status = error.localizedDescription
        }
    }

    func uploadClips() {
        guard let url = serverURL else { return }
        status = "Sending clips to the Mac"
        Task {
            do {
                let sent = try await LipStore.upload(server: url)
                saved = LipStore.savedClips()
                status = "Sent \(sent) clips to the Mac"
            } catch {
                status = error.localizedDescription
            }
        }
    }

    func benchmark(seconds: Double) {
        guard !holding, !benchmarking else { return }
        guard let url = serverURL, let model = loaded else { status = "Load a model and set the Mac address"; return }
        benchmarking = true
        status = "Fetching benchmark clips"
        Task {
            do {
                let clips = try await LipStore.bench(server: url)
                status = seconds > 0 ? "Sustained run, \(Int(seconds)) s" : "Running \(clips.count) clips"
                UIDevice.current.isBatteryMonitoringEnabled = true
                let thermal = LipDevice.thermal, battery = UIDevice.current.batteryLevel
                engine.benchmark(clips: clips, seconds: seconds) { rows, error in
                    Task { @MainActor in
                        self.benchmarking = false
                        UIDevice.current.isBatteryMonitoringEnabled = false
                        let errors = rows.reduce(0) { $0 + $1.errors }, words = rows.reduce(0) { $0 + $1.words }
                        let sorted = rows.map(\.releaseMillis).sorted()
                        let median = sorted.isEmpty ? 0 : sorted[sorted.count / 2]
                        let p95 = sorted.isEmpty ? 0 : sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.95))]
                        let peak = rows.map(\.footprintMB).max() ?? 0
                        self.status = error ?? String(format: "%@: %d runs, WER %.1f%%, release→text median %.0f ms p95 %.0f ms, peak %.0f MB, thermal %@→%@",
                                                      model, rows.count, 100 * Double(errors) / Double(max(words, 1)), median, p95, peak,
                                                      thermal, rows.last?.thermal ?? "?")
                        let encoded = (try? JSONEncoder().encode(rows)).flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? []
                        await LipStore.report(server: url, ["kind": "bench", "model": model, "seconds": seconds,
                                                            "batteryStart": battery, "batteryEnd": UIDevice.current.batteryLevel,
                                                            "rows": encoded])
                    }
                }
            } catch {
                benchmarking = false
                status = error.localizedDescription
            }
        }
    }

    func macBenchmark() {
        guard let url = serverURL else { return }
        status = "Fetching benchmark clips"
        Task {
            do {
                let clips = try await LipStore.bench(server: url).filter { $0.crops.count <= 256 }
                var rows: [[String: Any]] = []
                var errors = 0, words = 0, latencies: [Double] = []
                for clip in clips {
                    let link = LipMacLink(base: url, model: "stock")
                    defer { link.close() }
                    for start in stride(from: 0, to: clip.crops.count, by: 8) {
                        link.send(Array(clip.crops[start..<min(start + 8, clip.crops.count)]))
                    }
                    let t0 = LipDevice.now()
                    let reply: LipMacReply = try await withCheckedThrowingContinuation { cont in link.end { cont.resume(with: $0) } }
                    let ms = LipDevice.now() - t0
                    let wer = LipCTC.wordErrors(reply.text, clip.text)
                    errors += wer.errors; words += wer.words; latencies.append(ms)
                    rows.append(["frames": reply.frames, "releaseMillis": ms, "serverMs": reply.serverMs, "wireBytes": reply.wireBytes,
                                 "errors": wer.errors, "words": wer.words])
                    status = "Mac path \(rows.count)/\(clips.count)"
                }
                guard !latencies.isEmpty else { status = "No benchmark clips"; return }
                latencies.sort()
                status = String(format: "Mac path: %d clips, WER %.1f%%, release→text median %.0f ms p95 %.0f ms", rows.count,
                                100 * Double(errors) / Double(max(words, 1)), latencies[latencies.count / 2],
                                latencies[min(latencies.count - 1, Int(Double(latencies.count) * 0.95))])
                await LipStore.report(server: url, ["kind": "macbench", "rows": rows])
            } catch {
                status = error.localizedDescription
            }
        }
    }

    private func report(_ result: LipResult) {
        guard reportResults, let url = serverURL else { return }
        let payload: [String: Any] = ["kind": "live", "path": result.path.rawValue, "text": result.text, "frames": result.frames,
                                      "releaseMillis": result.releaseMillis, "detail": result.detail, "model": loaded ?? "",
                                      "thermal": LipDevice.thermal, "footprintMB": LipDevice.footprintMB()]
        Task { await LipStore.report(server: url, payload) }
    }
}

struct LipLabView: View {
    @Environment(AppModel.self) private var app
    @PresentationState private var model = LipLabModel()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                TronGlassCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Picker("Path", selection: Binding(get: { model.path }, set: { model.path = $0; model.applyPath() })) {
                            ForEach(LipPath.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        Toggle("Practice recording", isOn: Binding(get: { model.practice }, set: { model.practice = $0 }))
                        Toggle("Log results to the Mac", isOn: Binding(get: { model.reportResults }, set: { model.reportResults = $0 }))
                        TextField("Mac lab server", text: Binding(get: { model.server }, set: { model.server = $0 }))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(TronFont.mono(12))
                            .onSubmit { model.applyPath() }
                        Text(model.status).font(TronFont.mono(11)).foregroundStyle(Color.tronTextSecondary)
                        if let progress = model.progress { ProgressView(value: progress) }
                    }
                    .padding(14)
                }
                if model.practice { practiceCard }
                captureCard
                if !model.practice { resultsCard }
                modelCard
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 16)
        }
        .navigationTitle("Lip Reading Lab")
        .onAppear { model.appear(defaultHost: app.profiles.selected?.host) }
        .onDisappear { model.disappear() }
    }

    private var captureCard: some View {
        TronGlassCard {
            VStack(spacing: 10) {
                HStack(spacing: 12) {
                    Group {
                        if let crop = model.live.crop {
                            Image(decorative: crop, scale: 1).resizable().interpolation(.medium)
                        } else {
                            Color.black.opacity(0.3)
                        }
                    }
                    .frame(width: 96, height: 96)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    VStack(alignment: .leading, spacing: 4) {
                        Label(model.live.face ? "Face found" : "No face", systemImage: model.live.face ? "face.smiling" : "eye.slash")
                            .foregroundStyle(model.live.face ? Color.green : Color.orange)
                        Text("\(model.live.frames) frames").font(TronFont.mono(11))
                        Text(String(format: "Vision %.1f ms/frame", model.live.visionMillis)).font(TronFont.mono(11))
                        if model.holding && !model.live.partial.isEmpty {
                            Text(model.live.partial.lowercased()).font(TronFont.mono(11)).lineLimit(2)
                        }
                    }
                    Spacer(minLength: 0)
                }
                Text(model.holding ? "Mouthing… release to read" : "Hold and mouth words silently")
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                    .frame(maxWidth: .infinity, minHeight: 64)
                    .background(model.holding ? Color.tronPrimary.opacity(0.35) : Color.tronPrimary.opacity(0.15),
                                in: RoundedRectangle(cornerRadius: 14))
                    .gesture(DragGesture(minimumDistance: 0)
                        .onChanged { _ in model.press() }
                        .onEnded { _ in model.release() })
                    .accessibilityIdentifier("liplab-hold")
            }
            .padding(14)
        }
    }

    private var practiceCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 10) {
                Text("Sentence \(model.sentence + 1) of \(LipLabModel.sentences.count) · \(model.saved.count) saved")
                    .font(TronFont.mono(11)).foregroundStyle(Color.tronTextSecondary)
                Text(LipLabModel.sentences[model.sentence])
                    .font(TronTypography.sans(size: TronTypography.sizeXL, weight: .semibold))
                HStack {
                    Button("Previous") { model.sentence = max(0, model.sentence - 1) }
                    Spacer()
                    Button("Save clip") { model.saveClip() }.disabled(model.lastClip.isEmpty)
                    Spacer()
                    Button("Skip") { model.sentence = min(LipLabModel.sentences.count - 1, model.sentence + 1) }
                }
                Button("Send \(model.saved.filter { !$0.sent }.count) clips to the Mac") { model.uploadClips() }
                    .disabled(model.saved.allSatisfy(\.sent))
            }
            .padding(14)
        }
    }

    private var resultsCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 8) {
                if model.results.isEmpty {
                    Text("Results appear here").foregroundStyle(Color.tronTextMuted)
                }
                ForEach(model.results.prefix(8)) { result in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(result.text.isEmpty ? "(nothing read)" : result.text.lowercased())
                            .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .medium))
                        Text(String(format: "%@ · %d frames · %.0f ms after release", result.path.rawValue, result.frames, result.releaseMillis))
                            .font(TronFont.mono(10)).foregroundStyle(Color.tronTextSecondary)
                        Text(result.detail).font(TronFont.mono(10)).foregroundStyle(Color.tronTextMuted)
                    }
                }
            }
            .padding(14)
        }
    }

    private var modelCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 8) {
                Picker("Model", selection: Binding(get: { model.variant }, set: { model.variant = $0 })) {
                    ForEach(["stock8", "stock6", "personal8"], id: \.self) { Text($0).tag($0) }
                }
                .pickerStyle(.segmented)
                HStack {
                    Button("Download") { model.download() }
                    Spacer()
                    Button("Load") { model.load(model.variant) }.disabled(!model.installed.contains(model.variant))
                }
                Text("Installed: \(model.installed.joined(separator: ", ")) · loaded: \(model.loaded ?? "none")")
                    .font(TronFont.mono(10)).foregroundStyle(Color.tronTextMuted)
                HStack {
                    Button("Bench iPhone") { model.benchmark(seconds: 0) }
                    Spacer()
                    Button("2-min run") { model.benchmark(seconds: 120) }
                    Spacer()
                    Button("Bench Mac") { model.macBenchmark() }
                }
            }
            .padding(14)
        }
    }
}
