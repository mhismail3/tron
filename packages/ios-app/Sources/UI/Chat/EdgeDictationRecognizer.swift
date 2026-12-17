import AVFAudio
import Foundation
import Observation
import Speech

@MainActor @Observable
final class EdgeDictationRecognizer {
    enum Phase: Equatable {
        case idle
        case preparing
        case downloading
        case listening
        case unavailable(String)
    }

    private(set) var phase: Phase = .idle
    private(set) var text = ""
    private(set) var level: Double = 0

    @ObservationIgnored private var run: Run?
    @ObservationIgnored private var shown: Run?

    func start() {
        run?.teardown()
        let run = Run()
        self.run = run
        shown = run
        text = ""
        level = 0
        phase = .preparing
        Task { await prepare(run) }
    }

    func finish() async -> String {
        guard let run else { return "" }
        self.run = nil
        guard phase == .listening else {
            run.teardown()
            if case .unavailable = phase {} else { phase = .idle }
            return ""
        }
        level = 0
        run.stopAudio()
        if let analyzer = run.analyzer {
            if (try? await analyzer.finalizeAndFinishThroughEndOfInput()) != nil { await run.results?.value }
        }
        run.teardown()
        if shown === run { phase = .idle }
        return run.text
    }

    func cancel() {
        run?.teardown()
        run = nil
        level = 0
        if case .unavailable = phase { return }
        phase = .idle
    }

    private func prepare(_ run: Run) async {
        do {
            if let refusal = await Self.authorize() { return fail(run, refusal) }
            if abandoned(run) { return }
            guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: .current) else {
                return fail(run, "Dictation isn't available in this iPhone's language.")
            }
            let transcriber = DictationTranscriber(
                locale: locale,
                contentHints: [],
                transcriptionOptions: [.punctuation, .emoji],
                reportingOptions: [.volatileResults, .frequentFinalization],
                attributeOptions: []
            )
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                if abandoned(run) { return }
                phase = .downloading
                try await request.downloadAndInstall()
            }
            if abandoned(run) { return }
            let session = AVAudioSession.sharedInstance()
            run.restore = (session.category, session.mode, session.categoryOptions)
            try session.setCategory(.record, mode: .measurement)
            try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
            try session.setActive(true)
            run.sessionActive = true
            run.observeInterruptions { [weak self] in self?.interrupted(run) }
            let engine = AVAudioEngine()
            let natural = engine.inputNode.outputFormat(forBus: 0)
            guard natural.sampleRate > 0,
                  let format = await SpeechAnalyzer.bestAvailableAudioFormat(
                      compatibleWith: [transcriber], considering: natural
                  ) else {
                return fail(run, "No microphone is available.")
            }
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            run.analyzer = analyzer
            try await analyzer.prepareToAnalyze(in: format)
            if abandoned(run) { return }
            let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
            run.continuation = continuation
            run.results = Task { [weak self] in
                do {
                    for try await result in transcriber.results {
                        run.receive(String(result.text.characters), isFinal: result.isFinal)
                        self?.show(run)
                    }
                } catch {}
            }
            try await analyzer.start(inputSequence: stream)
            if abandoned(run) { return }
            let converter = natural == format ? nil : AVAudioConverter(from: natural, to: format)
            guard natural == format || converter != nil else {
                return fail(run, "No microphone is available.")
            }
            let feed = AudioFeed(
                converter: converter,
                format: format,
                continuation: continuation,
                onLevel: { [weak self] value in Task { @MainActor in self?.meter(value, from: run) } }
            )
            Self.installTap(on: engine.inputNode, format: natural, feed: feed)
            run.engine = engine
            try engine.start()
            phase = .listening
        } catch {
            fail(run, "Dictation couldn't start. Try again.")
        }
    }

    private func interrupted(_ run: Run) {
        level = 0
        guard self.run === run, text.isEmpty else { return }
        fail(run, "Dictation was interrupted. Try again.")
    }

    private func abandoned(_ run: Run) -> Bool {
        guard self.run !== run || run.ended else { return false }
        run.teardown()
        return true
    }

    private func show(_ run: Run) {
        guard shown === run else { return }
        text = run.text
    }

    private func meter(_ value: Double, from run: Run) {
        guard self.run === run, phase == .listening, run.engine != nil else { return }
        level += (value - level) * 0.35
    }

    private func fail(_ run: Run, _ message: String) {
        run.teardown()
        guard self.run === run else { return }
        phase = .unavailable(message)
    }

    private nonisolated static func authorize() async -> String? {
        let speech = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        switch speech {
        case .authorized: break
        case .restricted: return "Speech recognition is restricted on this iPhone."
        default: return "Allow Speech Recognition for Tron in Settings to dictate."
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            return "Allow Microphone for Tron in Settings to dictate."
        }
        return nil
    }

    private nonisolated static func installTap(on node: AVAudioInputNode, format: AVAudioFormat, feed: AudioFeed) {
        node.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in feed.consume(buffer) }
    }
}

@MainActor
private final class Run {
    var analyzer: SpeechAnalyzer?
    var continuation: AsyncStream<AnalyzerInput>.Continuation?
    var results: Task<Void, Never>?
    var engine: AVAudioEngine?
    var sessionActive = false
    private(set) var ended = false
    var restore: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    private var interruptions: (any NSObjectProtocol)?
    private var finalized = ""
    private var volatile = ""

    var text: String { (finalized + volatile).trimmingCharacters(in: .whitespacesAndNewlines) }

    func receive(_ segment: String, isFinal: Bool) {
        if isFinal {
            finalized += segment
            volatile = ""
        } else {
            volatile = segment
        }
    }

    func observeInterruptions(_ interrupted: @escaping @MainActor () -> Void) {
        interruptions = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                == AVAudioSession.InterruptionType.began.rawValue
            guard began else { return }
            MainActor.assumeIsolated {
                self?.stopAudio()
                interrupted()
            }
        }
    }

    func stopAudio() {
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
        continuation?.finish()
        continuation = nil
        if let interruptions { NotificationCenter.default.removeObserver(interruptions) }
        interruptions = nil
        let session = AVAudioSession.sharedInstance()
        if sessionActive {
            sessionActive = false
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
        }
        if let restore {
            self.restore = nil
            try? session.setCategory(restore.0, mode: restore.1, options: restore.2)
        }
    }

    func teardown() {
        ended = true
        stopAudio()
        results?.cancel()
        results = nil
        if let analyzer { Task { await analyzer.cancelAndFinishNow() } }
        analyzer = nil
    }
}

private final class AudioFeed: @unchecked Sendable {
    private let converter: AVAudioConverter?
    private let format: AVAudioFormat
    private let continuation: AsyncStream<AnalyzerInput>.Continuation
    private let onLevel: @Sendable (Double) -> Void

    init(
        converter: AVAudioConverter?,
        format: AVAudioFormat,
        continuation: AsyncStream<AnalyzerInput>.Continuation,
        onLevel: @escaping @Sendable (Double) -> Void
    ) {
        self.converter = converter
        self.format = format
        self.continuation = continuation
        self.onLevel = onLevel
    }

    func consume(_ buffer: AVAudioPCMBuffer) {
        onLevel(Self.level(of: buffer))
        guard let converter else {
            continuation.yield(AnalyzerInput(buffer: buffer))
            return
        }
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 1
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
        var supplied = false
        var error: NSError?
        _ = converter.convert(to: output, error: &error) { _, status in
            if supplied {
                status.pointee = .noDataNow
                return nil
            }
            supplied = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, output.frameLength > 0 else { return }
        continuation.yield(AnalyzerInput(buffer: output))
    }

    private static func level(of buffer: AVAudioPCMBuffer) -> Double {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        let count = Int(buffer.frameLength)
        var sum: Float = 0
        for index in 0..<count { sum += samples[index] * samples[index] }
        let decibels = 20 * log10(max(Double((sum / Float(count)).squareRoot()), 1e-6))
        return min(max((decibels + 50) / 40, 0), 1)
    }
}
