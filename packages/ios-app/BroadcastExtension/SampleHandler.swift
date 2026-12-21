import CoreImage
import CoreMedia
import ImageIO
import ReplayKit
import TronMobileCore
import UserNotifications

final class SampleHandler: RPBroadcastSampleHandler, @unchecked Sendable {
    private let lock = NSLock()
    private var grant: ScreenBroadcastGrant?
    private var frames: ScreenBroadcastFrames?
    private var session: Task<Void, Never>?
    private var watch: Task<Void, Never>?

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        broadcastFinished()
        guard let grant = ScreenBroadcastGrant() else {
            finishBroadcastWithError(NSError(domain: "Tron", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Turn on Let Tron see this screen in Tron's settings, then start the broadcast again.",
            ]))
            return
        }
        lock.withLock {
            self.grant = grant
            watch = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    guard await !grant.allowsSharing() else { continue }
                    self?.revoked(grant)
                    return
                }
            }
        }
        broadcastResumed()
    }

    override func broadcastPaused() {
        lock.withLock { stopSession() }
    }

    override func broadcastResumed() {
        lock.withLock {
            guard let grant, frames == nil else { return }
            let frames = ScreenBroadcastFrames()
            self.frames = frames
            session = Task { await ScreenBroadcastSession.run(grant: grant, frames: frames) }
        }
    }

    override func broadcastFinished() {
        lock.withLock { retire() }
    }

    private func revoked(_ expected: ScreenBroadcastGrant) {
        let ended = lock.withLock {
            guard grant === expected else { return false }
            retire()
            return true
        }
        if ended {
            finishBroadcastWithError(NSError(domain: "Tron", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Let Tron see this screen was turned off, so Tron stopped watching your screen.",
            ]))
        }
    }

    private func retire() {
        grant?.retire()
        grant = nil
        watch?.cancel()
        watch = nil
        stopSession()
    }

    private func stopSession() {
        frames?.retire()
        frames = nil
        session?.cancel()
        session = nil
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        let deliveryTime = CMClockGetTime(CMClockGetHostTimeClock())
        guard sampleBufferType == .video, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        lock.withLock { frames }?.store(pixels, presentationTime: CMSampleBufferGetPresentationTimeStamp(sampleBuffer), deliveryTime: deliveryTime)
    }
}

@MainActor
enum ScreenBroadcastSession {
    private static let context = CIContext()

    private static func jpeg(_ pixels: CVPixelBuffer?) -> Data? {
        guard let latest = pixels, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let image = CIImage(cvPixelBuffer: latest)
        for scale in [0.5, 0.35] {
            let scaled = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            if let data = context.jpegRepresentation(of: scaled, colorSpace: space, options: [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.6,
            ]), data.count <= 600 * 1_024 {
                return data
            }
        }
        return nil
    }

    static func run(grant: ScreenBroadcastGrant, frames: ScreenBroadcastFrames) async {
        let pass = grant.pass
        while !Task.isCancelled, await grant.allowsSharing(), let id = frames.begin() {
            let client = GatewayClient(socketFactory: .urlSession { send in
                grant.admit { frames.admit(id, send: send) }
            })
            if let connection = try? await client.connectForLifecycle(profile: pass.profile, token: pass.token),
               (try? await client.activateEvents(connectionID: connection.id)) != nil {
                let host = ScreenBroadcastHost(
                    send: { method, params in _ = try await client.requestValue(method, params) },
                    allowed: { await grant.allowsSharing() && !Task.isCancelled },
                    picture: { jpeg(frames.snapshot()) },
                    freshPicture: { jpeg(await frames.snapshot(after: $0)) },
                    shown: { ScreenBroadcastNotice.show() },
                    privateShown: { ScreenBroadcastPassStore.shared.presentsPrivate() },
                    privateClearedAt: { ScreenBroadcastPassStore.shared.privateClearedAt() }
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
            frames.end()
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
