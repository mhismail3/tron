import Foundation
import TronMobileCore

@MainActor
final class DeviceCapabilityHost {
    typealias Send = @MainActor (String, JSONValue) async throws -> Void
    typealias Open = @MainActor (URL) async -> Bool

    static let capabilities = ["shortcut.list", "shortcut.run"]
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

    private let send: Send
    private let open: Open
    private let now: @MainActor () -> Date
    private var running: Running?
    private var seen: [String] = []
    private var held: [Held] = []

    init(send: @escaping Send, open: @escaping Open, now: @escaping @MainActor () -> Date = Date.init) {
        self.send = send
        self.open = open
        self.now = now
    }

    func connected(appBuild: String) async {
        try? await send("device.manifest", .object([
            "commandId": .string(Self.commandID()), "appBuild": .string(appBuild),
            "capabilities": .array(Self.capabilities.map(JSONValue.string)),
        ]))
        let pending = held
        held = []
        for item in pending where item.deadline > now() {
            do { try await send("device.result", .object(item.params)) }
            catch let failure as GatewayFailure where failure.answeredByGateway != true { held.append(item) }
            catch {}
        }
    }

    func handle(_ invoke: DeviceInvoke) async {
        guard !seen.contains(invoke.invocationId) else { return }
        seen.append(invoke.invocationId)
        if seen.count > Self.seenLimit { seen.removeFirst(seen.count - Self.seenLimit) }
        guard let deadline = GatewayTimestamp.parse(invoke.deadline), deadline > now() else { return }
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
