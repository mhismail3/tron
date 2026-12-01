import AVFoundation
import SwiftUI

enum LipLabMode: String, CaseIterable {
    case practice = "Record practice"
    case read = "Try reading"
}

struct LipNotice: Equatable {
    var text: String
    var isError: Bool
}

@MainActor
@Observable
final class LipLabModel {
    static let builtIn = [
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
    static let minimumFrames = 10

    let engine = LipLabEngine()
    let store = LipClipStore.standard
    var server = UserDefaults.standard.string(forKey: "lipLab.server") ?? "" {
        didSet { UserDefaults.standard.set(server, forKey: "lipLab.server") }
    }
    var mode = LipLabMode.practice
    var path = LipPath.device
    var variant = "stock8"
    var installed = LipStore.installed()
    var loaded: String?
    var loading = false
    var downloadProgress: Double?
    var notice: LipNotice?
    var live = LipLive(face: false, frames: 0, crop: nil, visionMillis: 0)
    var cameraNote: String?
    var usingSample = false
    var recordStart: Date?
    var take: [[UInt8]]?
    var takeImages: [CGImage] = []
    var replayStart: Date?
    var sentence = 0
    var sentences = LipLabModel.builtIn
    var states: [LipSentenceState] = []
    var unsent = 0
    var sending: (done: Int, total: Int)?
    var macClips: Int?
    var macReachable: Bool?
    var results: [LipResult] = []
    var reading = false
    var visible = false
    var benchmarking = false
    var reportResults = true
    var benchStatus: String?

    var serverURL: URL? { URL(string: server.trimmingCharacters(in: .whitespaces)) }
    var recording: Bool { recordStart != nil }
    var savedCount: Int { states.filter { $0 != .todo }.count }
    var sentCount: Int { states.filter { $0 == .sent }.count }

    var modelStatus: String {
        if let downloadProgress { return String(format: "Downloading %.0f%%", downloadProgress * 100) }
        if loading { return "Loading into memory…" }
        if let loaded { return "Ready (\(loaded))" }
        if installed.contains(variant) { return "Downloaded, not loaded" }
        return "Not downloaded"
    }

    func appear(defaultHost: String?) {
        visible = true
        if server.isEmpty, let defaultHost { server = "http://\(defaultHost):9871" }
        refresh()
        sentence = states.firstIndex(of: .todo) ?? 0
        loadSentences()
        let onLive: @Sendable (LipLive) -> Void = { [weak self] live in Task { @MainActor in self?.live = live } }
        if AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front) == nil {
            engine.start(onLive: onLive) { _ in }
            useSample()
        } else {
            AVCaptureDevice.requestAccess(for: .video) { granted in
                Task { @MainActor in
                    guard granted else { self.cameraNote = "Camera access is off. Allow it in iOS Settings → Tron."; return }
                    guard self.visible else { return }
                    self.engine.start(onLive: onLive) { error in
                        Task { @MainActor in if let error { self.cameraNote = error } }
                    }
                }
            }
        }
        if loaded == nil, !loading, let first = installed.first(where: { $0 == variant }) ?? installed.first { load(first) }
        applyPath()
        checkMac()
    }

    func loadSentences() {
        guard let url = serverURL else { return }
        Task {
            guard let list = try? await LipStore.sentences(server: url), !list.isEmpty, list != sentences, !recording, take == nil else { return }
            sentences = list
            refresh()
            sentence = states.firstIndex(of: .todo) ?? 0
        }
    }

    func disappear() {
        visible = false
        recordStart = nil
        engine.stop()
    }

    private func useSample() {
        guard let url = serverURL else { cameraNote = "No front camera, and no Mac address to fetch a sample clip from."; return }
        Task {
            do {
                engine.useSample(try await LipStore.sample(server: url))
                usingSample = true
                checkMac()
                cameraNote = "No front camera here: recording replays a sample clip from the Mac."
            } catch {
                cameraNote = "No front camera. " + LipStore.explain(error, server: server)
            }
        }
    }

    func refresh() {
        states = store.states(for: sentences)
        unsent = store.unsent().count
    }

    func applyPath() { engine.use(path: path, server: serverURL, model: "personal") }

    func checkMac() {
        guard let url = serverURL else { macReachable = false; return }
        Task {
            do {
                let health = try await LipStore.health(server: url)
                macReachable = true
                macClips = usingSample ? health.demoClips : health.clips
            } catch {
                macReachable = false
            }
        }
    }

    func toggleRecord() {
        if recording { stop() } else { start() }
    }

    private func start() {
        guard !recording, !benchmarking, take == nil, !reading else { return }
        if mode == .read, loaded == nil, path == .device {
            notice = LipNotice(text: "Download the model first (step 1) to read on the iPhone.", isError: true)
            return
        }
        notice = nil
        recordStart = Date()
        engine.begin(transcribe: mode == .read)
    }

    private func stop() {
        guard recording else { return }
        recordStart = nil
        let practicing = mode == .practice
        reading = !practicing
        engine.end(transcribe: !practicing) { clip, result, error in
            Task { @MainActor in
                self.reading = false
                if practicing {
                    self.take = clip
                    self.takeImages = clip.compactMap(LipDevice.image)
                    self.replayStart = nil
                    if clip.count < Self.minimumFrames {
                        self.notice = LipNotice(text: "Only \(clip.count) mouth frames were captured. Keep your face in the frame and retake.",
                                                isError: true)
                    }
                    return
                }
                if let error { self.notice = LipNotice(text: error, isError: true) }
                if let result {
                    self.results.insert(result, at: 0)
                    self.report(result)
                } else if error == nil {
                    self.notice = LipNotice(text: "Too short to read. Record for at least a second.", isError: true)
                }
            }
        }
    }

    func keep() {
        guard sending == nil, let take, take.count >= Self.minimumFrames else { return }
        do {
            try store.save(take, text: sentences[sentence], replay: usingSample)
            self.take = nil
            takeImages = []
            replayStart = nil
            refresh()
            notice = LipNotice(text: "Saved \(savedCount) of \(sentences.count) on this iPhone.", isError: false)
            let order = Array(sentence + 1..<sentences.count) + Array(0..<sentence)
            sentence = order.first { states[$0] == .todo } ?? sentence
        } catch {
            refresh()
            notice = LipNotice(text: "Could not save the clip: \(error.localizedDescription)", isError: true)
        }
    }

    func retake() {
        take = nil
        takeImages = []
        replayStart = nil
        notice = nil
    }

    func select(_ index: Int) {
        guard !recording else { return }
        retake()
        sentence = index
    }

    func send() {
        guard sending == nil, let url = serverURL else { return }
        notice = nil
        sending = (0, unsent)
        Task {
            do {
                let before = try await LipStore.upload(server: url, store: store) { done, total in self.sending = (done, total) }
                refresh()
                let health = try? await LipStore.health(server: url)
                macReachable = true
                macClips = health.map { usingSample ? $0.demoClips : $0.clips }
                let held = macClips.map { " The Mac now holds \($0) \(usingSample ? "sample-replay" : "practice") clips." } ?? ""
                notice = LipNotice(text: "Mac received \(before) clip\(before == 1 ? "" : "s").\(held)", isError: false)
            } catch {
                refresh()
                notice = LipNotice(text: "Sending stopped: " + LipStore.explain(error, server: server)
                                   + " \(unsent) clip\(unsent == 1 ? "" : "s") still to send; tap Send again.", isError: true)
            }
            sending = nil
        }
    }

    func download() {
        guard let url = serverURL else { notice = LipNotice(text: "Set the Mac address under Advanced.", isError: true); return }
        let variant = variant
        downloadProgress = 0
        Task {
            do {
                try await LipStore.download(server: url, variant: variant) { self.downloadProgress = $0 }
                installed = LipStore.installed()
                downloadProgress = nil
                load(variant)
            } catch {
                downloadProgress = nil
                notice = LipNotice(text: "Download failed: " + LipStore.explain(error, server: server), isError: true)
            }
        }
    }

    func load(_ name: String) {
        loading = true
        engine.use(nil)
        loaded = nil
        Task.detached {
            do {
                let recognizer = try LipStore.load(name)
                await MainActor.run {
                    self.engine.use(recognizer)
                    self.loaded = name
                    self.loading = false
                }
            } catch {
                await MainActor.run {
                    self.loading = false
                    self.notice = LipNotice(text: "Could not load the model: \(error.localizedDescription)", isError: true)
                }
            }
        }
    }

    func benchmark(seconds: Double) {
        guard !recording, !benchmarking else { return }
        guard let url = serverURL, let model = loaded else { benchStatus = "Load a model first"; return }
        benchmarking = true
        benchStatus = "Fetching benchmark clips"
        Task {
            do {
                let clips = try await LipStore.bench(server: url)
                benchStatus = seconds > 0 ? "Sustained run, \(Int(seconds)) s" : "Running \(clips.count) clips"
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
                        self.benchStatus = error ?? String(format: "%@: %d runs, WER %.1f%%, stop→text median %.0f ms p95 %.0f ms, peak %.0f MB, thermal %@→%@",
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
                benchStatus = LipStore.explain(error, server: server)
            }
        }
    }

    func macBenchmark() {
        guard let url = serverURL, !benchmarking else { return }
        benchmarking = true
        benchStatus = "Fetching benchmark clips"
        Task {
            defer { benchmarking = false }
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
                    benchStatus = "Mac path \(rows.count)/\(clips.count)"
                }
                guard !latencies.isEmpty else { benchStatus = "No benchmark clips"; return }
                latencies.sort()
                benchStatus = String(format: "Mac path: %d clips, WER %.1f%%, stop→text median %.0f ms p95 %.0f ms", rows.count,
                                     100 * Double(errors) / Double(max(words, 1)), latencies[latencies.count / 2],
                                     latencies[min(latencies.count - 1, Int(Double(latencies.count) * 0.95))])
                await LipStore.report(server: url, ["kind": "macbench", "rows": rows])
            } catch {
                benchStatus = LipStore.explain(error, server: server)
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
    @Environment(\.dismiss) private var dismiss
    @PresentationState private var model = LipLabModel()
    @PresentationState private var advanced = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                stepsCard
                if let notice = model.notice { noticeBanner(notice) }
                Picker("Mode", selection: Binding(get: { model.mode }, set: { model.mode = $0; model.retake() })) {
                    ForEach(LipLabMode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .disabled(model.recording)
                .accessibilityIdentifier("liplab-mode")
                if model.mode == .practice { sentenceCard }
                cameraCard
                if model.mode == .practice {
                    sendCard
                } else {
                    resultsCard
                }
                modelCard
                advancedCard
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 16)
        }
        .navigationTitle("Lip Reading Lab")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button { dismiss() } label: {
                    Image(systemName: "checkmark").font(TronTypography.buttonSM).tronToolbarAction(accent: .tronPrimary)
                }
                .accessibilityLabel("Done")
            }
        }
        .onAppear { model.appear(defaultHost: app.profiles.selected?.host) }
        .onDisappear { model.disappear() }
    }

    private func label(_ text: String, _ color: Color = .tronTextSecondary) -> some View {
        Text(text).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(color)
    }

    private var stepsCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 10) {
                step(1, "Get the model", model.loaded != nil, detail: model.modelStatus)
                step(2, "Record the \(model.sentences.count) sentences", model.savedCount == model.sentences.count,
                     detail: "\(model.savedCount) of \(model.sentences.count) saved on this iPhone")
                step(3, "Send them to the Mac", model.savedCount > 0 && model.unsent == 0 && model.sentCount == model.savedCount,
                     detail: model.unsent > 0 ? "\(model.unsent) waiting to send" : "\(model.sentCount) sent")
            }
            .padding(14)
        }
        .accessibilityIdentifier("liplab-steps")
    }

    private func step(_ number: Int, _ title: String, _ done: Bool, detail: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: done ? "checkmark.circle.fill" : "\(number).circle")
                .font(TronTypography.sans(size: TronTypography.sizeHero, weight: .semibold))
                .foregroundStyle(done ? Color.tronSuccess : Color.tronTextMuted)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                label(detail)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    private func noticeBanner(_ notice: LipNotice) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.seal.fill")
            Text(notice.text).font(TronTypography.sans(size: TronTypography.sizeBody, weight: .medium))
            Spacer(minLength: 0)
        }
        .foregroundStyle(notice.isError ? Color.tronError : Color.tronSuccess)
        .padding(12)
        .background((notice.isError ? Color.tronError : Color.tronSuccess).opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
        .accessibilityIdentifier("liplab-notice")
    }

    private var sentenceCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    label("Sentence \(model.sentence + 1) of \(model.sentences.count)")
                    Spacer()
                    stateTag(model.states.indices.contains(model.sentence) ? model.states[model.sentence] : .todo)
                }
                Text(model.sentences[model.sentence])
                    .font(TronTypography.sans(size: TronTypography.sizeXL, weight: .semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("liplab-sentence")
                ProgressView(value: Double(model.savedCount), total: Double(model.sentences.count))
                    .tint(Color.tronSuccess)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 12), spacing: 6) {
                    ForEach(model.sentences.indices, id: \.self) { index in
                        Button { model.select(index) } label: { dot(index) }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Sentence \(index + 1), \(stateText(model.states.indices.contains(index) ? model.states[index] : .todo))")
                    }
                }
                label("Green: sent to the Mac · Amber: saved on iPhone · Tap a dot to redo a sentence.", .tronTextMuted)
            }
            .padding(14)
        }
    }

    private func stateText(_ state: LipSentenceState) -> String {
        switch state {
        case .todo: "not recorded"
        case .saved: "saved, not sent"
        case .sent: "sent to the Mac"
        }
    }

    private func stateTag(_ state: LipSentenceState) -> some View {
        let color: Color = switch state {
        case .todo: .tronTextMuted
        case .saved: .tronAmber
        case .sent: .tronSuccess
        }
        return Text(stateText(state)).font(TronTypography.sans(size: TronTypography.sizeBody2, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(color.opacity(0.14), in: Capsule())
    }

    private func dot(_ index: Int) -> some View {
        let state = model.states.indices.contains(index) ? model.states[index] : .todo
        let fill: Color = switch state {
        case .todo: .clear
        case .saved: .tronAmber
        case .sent: .tronSuccess
        }
        return ZStack {
            Circle().fill(fill)
            Circle().strokeBorder(index == model.sentence ? Color.tronPrimary : Color.tronBorder, lineWidth: index == model.sentence ? 3 : 1.5)
            Text("\(index + 1)").font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .semibold))
                .foregroundStyle(state == .todo ? Color.tronTextSecondary : Color.white)
        }
        .frame(height: 24)
    }

    private var cameraCard: some View {
        TronGlassCard {
            VStack(spacing: 12) {
                if model.mode == .practice, let take = model.take {
                    review(take)
                } else {
                    preview
                    recordButton
                    label(model.mode == .practice
                          ? "Tap Start, say or whisper the sentence above, then tap Stop. Use even light on your face. You'll check the take before it's saved."
                          : "Tap Start, mouth a few words silently, then tap Stop. The text appears below.", .tronTextMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let note = model.cameraNote { label(note, .tronAmber).frame(maxWidth: .infinity, alignment: .leading) }
            }
            .padding(14)
        }
    }

    private var preview: some View {
        ZStack(alignment: .top) {
            Group {
                if let crop = model.live.crop {
                    Image(decorative: crop, scale: 1).resizable().interpolation(.medium).scaledToFill()
                } else {
                    ZStack {
                        Color.black.opacity(0.35)
                        VStack(spacing: 6) {
                            Image(systemName: "face.dashed").font(TronTypography.sans(size: TronTypography.sizeDisplay))
                            label("Hold the iPhone at arm's length,\nface the front camera", .white.opacity(0.85))
                                .multilineTextAlignment(.center)
                        }
                        .foregroundStyle(.white.opacity(0.85))
                    }
                }
            }
            .frame(width: 200, height: 200)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(model.recording ? Color.tronError : .clear, lineWidth: 4))
            HStack {
                lockBadge
                Spacer()
                if model.recording {
                    Label("REC", systemImage: "circle.fill")
                        .font(TronTypography.sans(size: TronTypography.sizeBody2, weight: .bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(Color.tronError, in: Capsule())
                }
            }
            .padding(8)
            .frame(width: 200)
        }
        .frame(maxWidth: .infinity)
        .accessibilityIdentifier("liplab-preview")
    }

    private var lockBadge: some View {
        let (text, icon, color): (String, String, Color) = model.usingSample
            ? ("Sample clip", "film", .tronInfo)
            : model.live.face ? ("Mouth locked", "checkmark.circle.fill", .tronSuccess) : ("Finding face", "viewfinder", .tronAmber)
        return Label(text, systemImage: icon)
            .font(TronTypography.sans(size: TronTypography.sizeBody2, weight: .bold))
            .foregroundStyle(.white)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(color, in: Capsule())
    }

    private var recordButton: some View {
        Button { model.toggleRecord() } label: {
            if let start = model.recordStart {
                TimelineView(.periodic(from: start, by: 0.1)) { context in
                    let seconds = max(0, context.date.timeIntervalSince(start))
                    HStack(spacing: 10) {
                        Image(systemName: "stop.fill")
                        Text(String(format: "Stop  ·  %d:%04.1f  ·  %d frames", Int(seconds) / 60, seconds.truncatingRemainder(dividingBy: 60),
                                    model.live.frames))
                            .monospacedDigit()
                    }
                }
            } else if model.reading {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Reading…")
                }
            } else {
                HStack(spacing: 10) {
                    Image(systemName: "record.circle")
                    Text("Start recording")
                }
            }
        }
        .buttonStyle(TronActionButtonStyle(role: model.recording ? .destructive : .primary))
        .disabled(model.benchmarking || model.reading || model.sending != nil)
        .accessibilityIdentifier("liplab-record")
    }

    private func review(_ take: [[UInt8]]) -> some View {
        let enough = take.count >= LipLabModel.minimumFrames
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Check this take").font(TronTypography.headline)
                Spacer()
                label(String(format: "%d frames · %.1f s", take.count, Double(take.count) / 25))
            }
            HStack(alignment: .top, spacing: 12) {
                replay
                VStack(alignment: .leading, spacing: 8) {
                    label("Did the lips stay in the box the whole time? Play it back to check.")
                    Button {
                        model.replayStart = model.replayStart == nil ? Date() : nil
                    } label: {
                        Label(model.replayStart == nil ? "Play back" : "Pause", systemImage: model.replayStart == nil ? "play.fill" : "pause.fill")
                    }
                    .buttonStyle(TronActionButtonStyle(role: .standard))
                    .disabled(model.takeImages.isEmpty)
                    .accessibilityIdentifier("liplab-replay")
                }
            }
            strip
            HStack(spacing: 10) {
                Button { model.retake() } label: { Label("Retake", systemImage: "arrow.counterclockwise") }
                    .buttonStyle(TronActionButtonStyle(role: .standard))
                    .disabled(model.sending != nil)
                    .accessibilityIdentifier("liplab-retake")
                Button { model.keep() } label: { Label("Keep", systemImage: "checkmark") }
                    .buttonStyle(TronActionButtonStyle(role: .primary))
                    .disabled(!enough || model.sending != nil)
                    .accessibilityIdentifier("liplab-keep")
            }
        }
    }

    private var replay: some View {
        Group {
            if let start = model.replayStart, !model.takeImages.isEmpty {
                let images = model.takeImages
                TimelineView(.periodic(from: start, by: 0.04)) { context in
                    let index = max(0, Int(context.date.timeIntervalSince(start) * 25)) % images.count
                    Image(decorative: images[index], scale: 1).resizable()
                }
            } else if let middle = model.takeImages.dropFirst(model.takeImages.count / 2).first {
                Image(decorative: middle, scale: 1).resizable()
            } else {
                Color.black.opacity(0.35)
            }
        }
        .frame(width: 120, height: 120)
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }

    private var strip: some View {
        let images = model.takeImages
        let picks = images.isEmpty ? [] : (0..<6).map { images[min(images.count - 1, $0 * images.count / 6)] }
        return HStack(spacing: 4) {
            ForEach(picks.indices, id: \.self) { index in
                Image(decorative: picks[index], scale: 1).resizable().aspectRatio(1, contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }
        }
        .accessibilityIdentifier("liplab-strip")
    }

    private var sendCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 10) {
                if let sending = model.sending {
                    label("Sending clip \(min(sending.done + 1, sending.total)) of \(sending.total) to the Mac…")
                    ProgressView(value: Double(sending.done), total: Double(max(sending.total, 1)))
                }
                Button { model.send() } label: {
                    Label(model.unsent == 0 ? "Nothing new to send" : "Send \(model.unsent) clip\(model.unsent == 1 ? "" : "s") to the Mac",
                          systemImage: "arrow.up.circle.fill")
                }
                .buttonStyle(TronActionButtonStyle(role: .primary))
                .disabled(model.unsent == 0 || model.sending != nil || model.recording || model.serverURL == nil)
                .accessibilityIdentifier("liplab-send")
                label(macLine, model.macReachable == false ? .tronError : .tronTextMuted)
            }
            .padding(14)
        }
    }

    private var macLine: String {
        switch model.macReachable {
        case .some(true):
            let held = model.macClips.map { " · holds \($0) of your clips" } ?? ""
            return "Mac lab server connected\(held). Clips stay on this iPhone until you send them."
        case .some(false):
            return "Mac lab server unreachable at \(model.server). Check the address under Advanced."
        case .none:
            return "Checking the Mac lab server…"
        }
    }

    private var resultsCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 8) {
                if model.results.isEmpty { label("What you mouth appears here.", .tronTextMuted) }
                ForEach(model.results.prefix(8)) { result in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(result.text.isEmpty ? "(nothing read)" : result.text.lowercased())
                            .font(TronTypography.sans(size: TronTypography.sizeBodyLG, weight: .medium))
                        label(String(format: "%@ · %d frames · %.0f ms after Stop", result.path.rawValue, result.frames, result.releaseMillis))
                    }
                }
            }
            .padding(14)
        }
    }

    private var modelCard: some View {
        TronGlassCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Model").font(TronTypography.headline)
                    Spacer()
                    label(model.modelStatus, model.loaded != nil ? .tronSuccess : .tronTextSecondary)
                }
                if let progress = model.downloadProgress { ProgressView(value: progress) }
                Picker("Model", selection: Binding(get: { model.variant }, set: { model.variant = $0 })) {
                    ForEach(["stock8", "stock6", "personal8"], id: \.self) { Text($0).tag($0) }
                }
                .pickerStyle(.segmented)
                label("stock8 is the standard model (~190 MB). personal8 appears after training on your clips. Recording practice works without a model.",
                      .tronTextMuted)
                HStack(spacing: 10) {
                    Button { model.download() } label: { Label("Download", systemImage: "arrow.down.circle") }
                        .buttonStyle(TronActionButtonStyle(role: model.installed.contains(model.variant) ? .standard : .primary))
                        .disabled(model.downloadProgress != nil || model.loading)
                        .accessibilityIdentifier("liplab-download")
                    Button { model.load(model.variant) } label: { Label("Load", systemImage: "cpu") }
                        .buttonStyle(TronActionButtonStyle(role: .standard))
                        .disabled(!model.installed.contains(model.variant) || model.loading || model.loaded == model.variant)
                }
            }
            .padding(14)
        }
    }

    private var advancedCard: some View {
        TronGlassCard {
            DisclosureGroup(isExpanded: $advanced) {
                VStack(alignment: .leading, spacing: 10) {
                    Picker("Where reading runs", selection: Binding(get: { model.path }, set: { model.path = $0; model.applyPath() })) {
                        ForEach(LipPath.allCases, id: \.self) { Text("Read on \($0.rawValue)").tag($0) }
                    }
                    .pickerStyle(.segmented)
                    TextField("Mac lab server", text: Binding(get: { model.server }, set: { model.server = $0 }))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(TronFont.mono(12))
                        .onSubmit { model.applyPath(); model.checkMac() }
                    Toggle("Log readings to the Mac", isOn: Binding(get: { model.reportResults }, set: { model.reportResults = $0 }))
                    HStack(spacing: 8) {
                        Button("Bench iPhone") { model.benchmark(seconds: 0) }
                        Button("2-min run") { model.benchmark(seconds: 120) }
                        Button("Bench Mac") { model.macBenchmark() }
                    }
                    .buttonStyle(TronActionButtonStyle(role: .standard))
                    .disabled(model.benchmarking || model.recording)
                    if let status = model.benchStatus { Text(status).font(TronFont.mono(11)).foregroundStyle(Color.tronTextSecondary) }
                    label(String(format: "Face tracking %.1f ms per frame", model.live.visionMillis), .tronTextMuted)
                }
                .padding(.top, 10)
            } label: {
                Text("Advanced").font(TronTypography.headline)
            }
            .padding(14)
        }
        .accessibilityIdentifier("liplab-advanced")
    }
}
