import CoreImage
import CoreMedia
import ImageIO
import ReplayKit
import TronMobileCore
import UserNotifications

final class SampleHandler: RPBroadcastSampleHandler, @unchecked Sendable {
    private let frames = LatestFrame()
    private var session: Task<Void, Never>?
    private var watch: Task<Void, Never>?

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard ScreenBroadcastPassStore.load() != nil else {
            finishBroadcastWithError(NSError(domain: "Tron", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Turn on Let Tron see this screen in Tron's settings, then start the broadcast again.",
            ]))
            return
        }
        let frames = frames
        let running = Task { @MainActor in await ScreenBroadcastSession.run(frames: frames) }
        session = running
        watch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                guard ScreenBroadcastPassStore.load() == nil else { continue }
                running.cancel()
                self?.finishBroadcastWithError(NSError(domain: "Tron", code: 2, userInfo: [
                    NSLocalizedDescriptionKey: "Let Tron see this screen was turned off, so Tron stopped watching your screen.",
                ]))
                return
            }
        }
    }

    override func broadcastFinished() {
        watch?.cancel()
        session?.cancel()
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        guard sampleBufferType == .video, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        frames.store(pixels)
    }
}

final class LatestFrame: @unchecked Sendable {
    private static let maximumBytes = 600 * 1_024
    private let lock = NSLock()
    private let context = CIContext()
    private var latest: CVPixelBuffer?

    func store(_ pixels: CVPixelBuffer) {
        lock.lock(); defer { lock.unlock() }
        latest = pixels
    }

    func jpeg() -> Data? {
        lock.lock(); defer { lock.unlock() }
        guard let latest, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let image = CIImage(cvPixelBuffer: latest)
        for scale in [0.5, 0.35] {
            let scaled = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            if let data = context.jpegRepresentation(of: scaled, colorSpace: space, options: [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.6,
            ]), data.count <= Self.maximumBytes {
                return data
            }
        }
        return nil
    }
}

@MainActor
enum ScreenBroadcastSession {
    static func run(frames: LatestFrame) async {
        while !Task.isCancelled, let pass = ScreenBroadcastPassStore.load() {
            let client = GatewayClient()
            if let connection = try? await client.connectForLifecycle(profile: pass.profile, token: pass.token),
               (try? await client.activateEvents(connectionID: connection.id)) != nil {
                let host = ScreenBroadcastHost(
                    send: { method, params in _ = try await client.requestValue(method, params) },
                    allowed: { ScreenBroadcastPassStore.load() != nil },
                    picture: { frames.jpeg() },
                    shown: { ScreenBroadcastNotice.show() }
                )
                _ = try? await client.requestValue("device.manifest", JSONValue.object([
                    "commandId": .string(UUID().uuidString.lowercased()),
                    "appBuild": .string(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"),
                    "capabilities": .array([.string(ScreenBroadcastHost.capability)]),
                ]))
                for await delivery in client.events {
                    if Task.isCancelled || delivery.event.topic == "transport.disconnected" { break }
                    guard delivery.event.topic == "device.invoke",
                          let invoke = try? delivery.event.payload.decodeWire(DeviceInvoke.decode) else { continue }
                    await host.handle(invoke)
                }
            }
            await client.close()
            try? await Task.sleep(for: .seconds(3))
        }
    }
}

@MainActor
enum ScreenBroadcastNotice {
    static func show() {
        let content = UNMutableNotificationContent()
        content.title = "Tron looked"
        content.body = "Tron took a picture of your screen."
        let identifier = UUID().uuidString
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
        Task {
            try? await Task.sleep(for: .seconds(3))
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [identifier])
        }
    }
}
