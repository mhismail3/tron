import Foundation
import Observation
import TronMobileCore

@MainActor
@Observable
final class DeviceCapabilityHost {
    typealias Send = @MainActor (String, JSONValue) async throws -> Void
    typealias SendPicture = @MainActor (JSONValue, @escaping GatewaySendCheck) async throws -> Void
    typealias Open = @MainActor (URL) async -> Bool
    typealias Capture = @MainActor () async -> (mimeType: String, data: Data)?

    static let shortcutCapabilities = ["shortcut.list", "shortcut.run"]
    private static let screenCapture = "screen.capture"
    static let listShortcutName = "Tron · List Shortcuts"
    private static let callbackHost = "device-result"
    private static let seenLimit = 64
    private static let strict: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-._~")
        return set
    }()

    private struct Running { let invocationID: String; let token: String; let deadline: Date }
    private struct Held { let deadline: Date; let params: [String: JSONValue] }

    @ObservationIgnored private let send: Send
    @ObservationIgnored private let open: Open
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let capture: Capture
    @ObservationIgnored private let now: @MainActor () -> Date
    @ObservationIgnored private var running: Running?
    @ObservationIgnored private var seen: [String] = []
    @ObservationIgnored private var held: [Held] = []

    @ObservationIgnored private var captureGeneration = 0

    private static let screenCaptureAllowedKey = "screenCaptureAllowed.v1"

    var screenCaptureAllowed: Bool {
        didSet {
            if !screenCaptureAllowed { captureGeneration &+= 1 }
            if oldValue != screenCaptureAllowed {
                ScreenBroadcastPublisher.shared.update(screenCaptureAllowed ? .enable : .disable)
            }
            defaults.set(screenCaptureAllowed, forKey: Self.screenCaptureAllowedKey)
        }
    }

    init(send: @escaping Send, open: @escaping Open, capture: @escaping Capture, defaults: UserDefaults = .standard,
         now: @escaping @MainActor () -> Date = Date.init) {
        self.send = send
        self.open = open
        self.capture = capture
        self.defaults = defaults
        self.now = now
        screenCaptureAllowed = defaults.bool(forKey: Self.screenCaptureAllowedKey)
    }

    var capabilities: [String] { Self.shortcutCapabilities + (screenCaptureAllowed ? [Self.screenCapture] : []) }

    func connected(appBuild: String) async {
        try? await send("device.manifest", .object([
            "commandId": .string(Self.commandID()), "appBuild": .string(appBuild),
            "capabilities": .array(capabilities.map(JSONValue.string)),
        ]))
        let pending = held
        held = []
        for item in pending where item.deadline > now() {
            do { try await send("device.result", .object(item.params)) }
            catch let failure as GatewayFailure where failure.answeredByGateway != true { held.append(item) }
            catch {}
        }
    }

    @discardableResult
    func receive(_ invoke: DeviceInvoke, sendPicture: @escaping SendPicture) -> Task<Void, Never> {
        let generation = captureGeneration
        let allowed = screenCaptureAllowed
        return Task { [self] in
            await handle(invoke, sendPicture: sendPicture, admitted: { [weak self] in
                allowed && self?.captureGeneration == generation
            })
        }
    }

    private func handle(_ invoke: DeviceInvoke, sendPicture: SendPicture, admitted: @escaping GatewaySendCheck) async {
        guard !seen.contains(invoke.invocationId) else { return }
        seen.append(invoke.invocationId)
        if seen.count > Self.seenLimit { seen.removeFirst(seen.count - Self.seenLimit) }
        guard let deadline = GatewayTimestamp.parse(invoke.deadline), deadline > now() else { return }
        if invoke.capabilityId == Self.screenCapture {
            guard admitted() else {
                return await answer(invoke.invocationId, deadline, "refused", "Let Tron see this screen is off on this iPhone.")
            }
            guard let picture = await capture() else {
                return await answer(invoke.invocationId, deadline, "error", "The Tron app could not take a picture of its screen.")
            }
            guard admitted(), deadline > now() else { return }
            try? await sendPicture(.object([
                "commandId": .string(Self.commandID()), "invocationId": .string(invoke.invocationId), "outcome": .string("ok"),
                "image": .object(["mimeType": .string(picture.mimeType), "data": .string(picture.data.base64EncodedString())]),
            ])) { [now] in admitted() && deadline > now() }
            return
        }
        if let running, running.deadline > now() {
            return await answer(invoke.invocationId, deadline, "error", "Another shortcut is still running on the iPhone.")
        }
        let name: String
        var text: String?
        switch invoke.capabilityId {
        case "shortcut.run":
            guard case .string(let value)? = invoke.input["name"], !value.isEmpty else {
                return await answer(invoke.invocationId, deadline, "error", "A shortcut name is required.")
            }
            name = value
            if case .string(let value)? = invoke.input["input"] { text = value }
        case "shortcut.list":
            name = Self.listShortcutName
        default:
            return await answer(invoke.invocationId, deadline, "refused", "This iPhone does not host \(invoke.capabilityId).")
        }
        let token = UUID().uuidString.lowercased()
        running = Running(invocationID: invoke.invocationId, token: token, deadline: deadline)
        guard let url = Self.runURL(name: name, input: text, token: token), await open(url) else {
            running = nil
            return await answer(invoke.invocationId, deadline, "error", "The Shortcuts app could not be opened.")
        }
    }

    func callback(_ url: URL) async -> Bool {
        guard url.scheme == "tron", url.host == Self.callbackHost else { return false }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let value = { (name: String) in items.first { $0.name == name }?.value }
        guard let current = running, value("token") == current.token else { return true }
        running = nil
        guard current.deadline > now() else { return true }
        switch value("outcome") {
        case "ok": await answer(current.invocationID, current.deadline, "ok", value("result").flatMap { $0.isEmpty ? nil : $0 })
        case "error": await answer(current.invocationID, current.deadline, "error", value("errorMessage") ?? "The shortcut failed.")
        default: await answer(current.invocationID, current.deadline, "refused", "The shortcut was cancelled on the iPhone.")
        }
        return true
    }

    private func answer(_ invocationID: String, _ deadline: Date, _ outcome: String, _ text: String?) async {
        var params: [String: JSONValue] = ["commandId": .string(Self.commandID()), "invocationId": .string(invocationID), "outcome": .string(outcome)]
        if let text { params["text"] = .string(text) }
        do { try await send("device.result", .object(params)) }
        catch let failure as GatewayFailure where failure.answeredByGateway != true { held.append(Held(deadline: deadline, params: params)) }
        catch {}
    }

    private static func commandID() -> String { UUID().uuidString.lowercased() }

    private static func encode(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: strict) ?? ""
    }

    static func runURL(name: String, input: String?, token: String) -> URL? {
        let callback = { (outcome: String) in "tron://\(callbackHost)?token=\(token)&outcome=\(outcome)" }
        var pairs = [("name", name)]
        if let input { pairs += [("input", "text"), ("text", input)] }
        pairs += [("x-success", callback("ok")), ("x-error", callback("error")), ("x-cancel", callback("refused"))]
        return URL(string: "shortcuts://x-callback-url/run-shortcut?" + pairs.map { "\($0.0)=\(encode($0.1))" }.joined(separator: "&"))
    }
}
