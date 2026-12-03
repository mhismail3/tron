import Foundation
import Security

package struct ScreenBroadcastPass: Codable, Sendable {
    package let profile: GatewayProfile
    package let token: String

    package init(profile: GatewayProfile, token: String) {
        self.profile = profile
        self.token = token
    }
}

package enum ScreenBroadcastPassStore {
    private static let accessGroup = "MYGKXH6TY4.com.tron.shared"
    private static let service = "com.tron.mobile.screen-broadcast"
    private static var app: String {
        let bundle = Bundle.main.bundleURL
        let container = bundle.pathExtension == "appex" ? bundle.deletingLastPathComponent().deletingLastPathComponent() : bundle
        return Bundle(url: container)?.bundleIdentifier ?? ""
    }

    private static var identity: [String: Any] { [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: app,
        kSecAttrAccessGroup as String: accessGroup,
    ] }

    @discardableResult
    package static func save(_ pass: ScreenBroadcastPass?) -> OSStatus {
        let deleted = SecItemDelete(identity as CFDictionary)
        guard deleted == errSecSuccess || deleted == errSecItemNotFound else { return deleted }
        guard let pass, let data = try? JSONEncoder.gateway.encode(pass) else { return errSecSuccess }
        var item = identity
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil)
    }

    package static func load() -> ScreenBroadcastPass? {
        var query = identity
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return try? JSONDecoder.gateway.decode(ScreenBroadcastPass.self, from: data)
    }
}

@MainActor
package final class ScreenBroadcastHost {
    package typealias Send = @MainActor (String, JSONValue) async throws -> Void
    package static let capability = "screen.broadcast"

    private let send: Send
    private let allowed: @MainActor () -> Bool
    private let picture: @MainActor () async -> Data?
    private let shown: @MainActor () -> Void
    private let now: @MainActor () -> Date

    package init(send: @escaping Send, allowed: @escaping @MainActor () -> Bool, picture: @escaping @MainActor () async -> Data?,
                 shown: @escaping @MainActor () -> Void, now: @escaping @MainActor () -> Date = Date.init) {
        self.send = send
        self.allowed = allowed
        self.picture = picture
        self.shown = shown
        self.now = now
    }

    package func handle(_ invoke: DeviceInvoke) async {
        guard let deadline = GatewayTimestamp.parse(invoke.deadline), deadline > now() else { return }
        guard invoke.capabilityId == Self.capability else {
            return await answer(invoke.invocationId, "refused", "The screen broadcast hosts only \(Self.capability).")
        }
        guard allowed() else {
            return await answer(invoke.invocationId, "refused", "Let Tron see this screen is off on this iPhone.")
        }
        guard let data = await picture() else {
            return await answer(invoke.invocationId, "error", "The screen broadcast has no picture yet.")
        }
        guard deadline > now() else { return }
        shown()
        await answer(invoke.invocationId, "ok", nil,
                     image: .object(["mimeType": .string("image/jpeg"), "data": .string(data.base64EncodedString())]))
    }

    private func answer(_ invocationID: String, _ outcome: String, _ text: String?, image: JSONValue? = nil) async {
        var params: [String: JSONValue] = [
            "commandId": .string(UUID().uuidString.lowercased()), "invocationId": .string(invocationID), "outcome": .string(outcome),
        ]
        if let text { params["text"] = .string(text) }
        if let image { params["image"] = image }
        try? await send("device.result", .object(params))
    }
}
