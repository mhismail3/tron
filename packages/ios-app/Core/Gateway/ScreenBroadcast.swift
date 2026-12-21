import CoreMedia
import CoreVideo
import Foundation
import Security
import notify

package struct ScreenBroadcastPass: Codable, Equatable, Sendable {
    package let profile: GatewayProfile
    package let token: String

    package init(profile: GatewayProfile, token: String) {
        self.profile = profile
        self.token = token
    }
}

package struct ScreenBroadcastPassStore: Sendable {
    package static let shared = ScreenBroadcastPassStore(accessGroup: "MYGKXH6TY4.com.tron.shared")
    let accessGroup: String
    var owner: String?

    package init(accessGroup: String, owner: String? = nil) {
        self.accessGroup = accessGroup
        self.owner = owner
    }
    private var app: String {
        let bundle = Bundle.main.bundleURL
        let container = bundle.pathExtension == "appex" ? bundle.deletingLastPathComponent().deletingLastPathComponent() : bundle
        return Bundle(url: container)?.bundleIdentifier ?? ""
    }

    private var identity: [String: Any] { [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.tron.mobile.screen-broadcast",
        kSecAttrAccount as String: app,
        kSecAttrAccessGroup as String: accessGroup,
    ] }

    var notification: String { "\(app).screen-broadcast.revoked" }

    private var denial: [String: Any] {
        var query = identity
        query[kSecAttrService as String] = "com.tron.mobile.screen-broadcast.revoked"
        return query
    }

    private static let privateService = "com.tron.mobile.screen-broadcast.private"
    private static let clearedService = "com.tron.mobile.screen-broadcast.private-cleared"

    private func shared(_ service: String) -> [String: Any] { [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccessGroup as String: accessGroup,
    ] }

    private func owned(_ service: String) -> [String: Any] {
        var query = shared(service)
        query[kSecAttrAccount as String] = owner ?? app
        return query
    }

    package func presentsPrivate() -> Bool {
        var query = shared(Self.privateService)
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        return SecItemCopyMatching(query as CFDictionary, nil) != errSecItemNotFound
    }

    package func privateClearedAt() -> Double {
        var query = shared(Self.clearedService)
        query[kSecMatchLimit as String] = kSecMatchLimitAll
        query[kSecReturnData as String] = true
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecItemNotFound { return 0 }
        guard status == errSecSuccess, let items = found as? [Data], !items.isEmpty else { return .infinity }
        let times = items.map { item -> Double in
            let time = item.count == 8 ? item.withUnsafeBytes { $0.loadUnaligned(as: Double.self) } : .infinity
            return time.isFinite && time > 0 ? time : .infinity
        }
        return times.max() ?? .infinity
    }

    package func presentPrivate() throws {
        var item = owned(Self.privateService)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess || status == errSecDuplicateItem else {
            throw KeychainGatewayTokenStore.KeychainError(status: status)
        }
    }

    package func endPrivate(at time: Double) throws {
        var value = time
        let data = Data(bytes: &value, count: 8)
        var status = SecItemUpdate(owned(Self.clearedService) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var item = owned(Self.clearedService)
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainGatewayTokenStore.KeychainError(status: status) }
        let removed = SecItemDelete(owned(Self.privateService) as CFDictionary)
        guard removed == errSecSuccess || removed == errSecItemNotFound else {
            throw KeychainGatewayTokenStore.KeychainError(status: removed)
        }
    }

    func isDenied() throws -> Bool {
        let status = SecItemCopyMatching(denial as CFDictionary, nil)
        if status == errSecItemNotFound { return false }
        guard status == errSecSuccess else { throw KeychainGatewayTokenStore.KeychainError(status: status) }
        return true
    }

    func deny() throws {
        var item = denial
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess || status == errSecDuplicateItem else {
            throw KeychainGatewayTokenStore.KeychainError(status: status)
        }
    }

    func regrant() throws {
        try remove()
        let status = SecItemDelete(denial as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainGatewayTokenStore.KeychainError(status: status)
        }
    }

    func authorizedEntry() throws -> Entry? {
        guard try !isDenied() else { return nil }
        return try read()
    }

    struct Entry: Equatable {
        let pass: ScreenBroadcastPass
        let reference: Data
    }

    func read() throws -> Entry? {
        var query = identity
        query[kSecReturnData as String] = true
        query[kSecReturnPersistentRef as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainGatewayTokenStore.KeychainError(status: status) }
        guard let item = result as? [String: Any],
              let reference = item[kSecValuePersistentRef as String] as? Data, !reference.isEmpty,
              let data = item[kSecValueData as String] as? Data,
              let pass = try? JSONDecoder.gateway.decode(ScreenBroadcastPass.self, from: data),
              !pass.token.isEmpty, pass.profile.isEnabled else {
            throw KeychainGatewayTokenStore.KeychainError(status: errSecDecode)
        }
        return Entry(pass: pass, reference: reference)
    }

    func remove() throws {
        let status = SecItemDelete(identity as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainGatewayTokenStore.KeychainError(status: status)
        }
        guard try read() == nil else { throw KeychainGatewayTokenStore.KeychainError(status: errSecDuplicateItem) }
    }

    func insert(_ pass: ScreenBroadcastPass) throws {
        var item = identity
        item[kSecValueData as String] = try JSONEncoder.gateway.encode(pass)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainGatewayTokenStore.KeychainError(status: status) }
    }
}

package final class ScreenBroadcastGrant: @unchecked Sendable {
    private let store: ScreenBroadcastPassStore
    private let entry: ScreenBroadcastPassStore.Entry
    private let token: Int32
    private let lock = NSLock()
    private var retired = false

    package var pass: ScreenBroadcastPass { entry.pass }

    package init?(store: ScreenBroadcastPassStore = .shared) {
        var token: Int32 = 0
        guard notify_register_check(store.notification, &token) == NOTIFY_STATUS_OK else { return nil }
        var changed: Int32 = 0
        guard notify_check(token, &changed) == NOTIFY_STATUS_OK, let entry = try? store.authorizedEntry() else {
            notify_cancel(token)
            return nil
        }
        self.store = store
        self.entry = entry
        self.token = token
    }

    deinit { notify_cancel(token) }

    package func retire() { lock.withLock { retired = true } }

    @concurrent
    package func allowsSharing() async -> Bool { admit { true } }

    package func admit(_ body: () -> Bool) -> Bool {
        lock.withLock {
            var changed: Int32 = 0
            guard !retired, (try? store.authorizedEntry()) == entry,
                  notify_check(token, &changed) == NOTIFY_STATUS_OK, changed == 0 else {
                retired = true
                return false
            }
            return body()
        }
    }
}

package final class ScreenBroadcastFrames: @unchecked Sendable {
    private let lock = NSLock()
    private struct Frame {
        let pixels: CVPixelBuffer
        let presentationTime: CMTime
        let deliveryTime: CMTime
    }

    private var latest: Frame?
    private var connection: UUID?
    private var retired = false

    package init() {}

    package func begin() -> UUID? {
        lock.withLock {
            guard !retired else { return nil }
            latest = nil
            connection = UUID()
            return connection
        }
    }

    package func end() {
        lock.withLock {
            connection = nil
            latest = nil
        }
    }

    package func retire() {
        lock.withLock {
            retired = true
            connection = nil
            latest = nil
        }
    }

    package func admit(_ id: UUID, send: () -> Void) -> Bool {
        lock.withLock {
            guard connection == id else { return false }
            send()
            return true
        }
    }

    package func store(_ frame: CVPixelBuffer, presentationTime: CMTime, deliveryTime: CMTime) {
        lock.withLock {
            if connection != nil { latest = Frame(pixels: frame, presentationTime: presentationTime, deliveryTime: deliveryTime) }
        }
    }

    package func snapshot() -> CVPixelBuffer? { lock.withLock { latest?.pixels } }

    package func snapshot(after requestTime: CMTime) async -> CVPixelBuffer? {
        let deadline = CMTimeAdd(CMClockGetTime(CMClockGetHostTimeClock()), CMTime(seconds: 2, preferredTimescale: 1_000_000_000))
        while true {
            if let frame = lock.withLock({ latest }),
               CMTIME_IS_VALID(frame.presentationTime),
               CMTimeCompare(frame.presentationTime, requestTime) > 0,
               CMTimeCompare(frame.deliveryTime, requestTime) > 0 {
                return frame.pixels
            }
            let remaining = CMTimeSubtract(deadline, CMClockGetTime(CMClockGetHostTimeClock()))
            guard CMTimeCompare(remaining, .zero) > 0 else { return nil }
            let nanoseconds = min(20_000_000, UInt64(CMTimeGetSeconds(remaining) * 1_000_000_000))
            do { try await Task.sleep(for: .nanoseconds(Int64(nanoseconds))) } catch { return nil }
        }
    }
}

package final class ScreenBroadcastPublisher: @unchecked Sendable {
    package static let shared = ScreenBroadcastPublisher()

    package enum Change: Sendable {
        case disable
        case enable
        case profile(GatewayProfile?)
    }

    private let store: ScreenBroadcastPassStore
    let queue = DispatchQueue(label: "com.tron.screen-broadcast-pass")
    private let lock = NSLock()
    private var revision = 0
    private var removalRequired = false

    init(store: ScreenBroadcastPassStore = .shared) {
        self.store = store
    }

    @MainActor
    package func update(_ change: Change, log: AppLog = .shared) {
        let ticket = lock.withLock { revision += 1; return revision }
        switch change {
        case .disable, .profile(nil): notify_post(store.notification)
        default: break
        }
        queue.async { [self] in
            do {
                switch change {
                case .disable, .profile(nil):
                    if case .disable = change { try store.deny() }
                    try store.remove()
                case .enable:
                    try store.regrant()
                case .profile(let profile?):
                    guard current(ticket) else { return }
                    try publish(profile, ticket: ticket)
                }
                removalRequired = false
            } catch {
                notify_post(store.notification)
                var failure = error
                do { try store.remove(); removalRequired = false }
                catch { removalRequired = true; failure = error }
                let status = (failure as? KeychainGatewayTokenStore.KeychainError)?.status ?? errSecInternalError
                let outcome = removalRequired ? "revocation-unknown" : "failed"
                Task { await log.recordCausal(name: "device.screen-broadcast-pass", outcome: outcome, level: "warning", details: "status=\(status)") }
            }
        }
    }

    private func publish(_ profile: GatewayProfile, ticket: Int) throws {
        let denied = try store.isDenied()
        if removalRequired || denied { try store.remove() }
        guard !denied else { return }
        guard profile.isEnabled, let token = try KeychainGatewayTokenStore().read(profileID: profile.id), !token.isEmpty else {
            throw KeychainGatewayTokenStore.KeychainError(status: errSecItemNotFound)
        }
        let pass = ScreenBroadcastPass(profile: profile, token: token)
        if let previous = try store.read() {
            guard previous.pass != pass else { return }
            notify_post(store.notification)
            try store.remove()
        }
        guard current(ticket) else { return }
        try store.insert(pass)
        if !current(ticket) { try store.remove() }
    }

    private func current(_ ticket: Int) -> Bool { lock.withLock { revision == ticket } }
}

@MainActor
package final class ScreenBroadcastHost {
    package typealias Send = @MainActor (String, JSONValue) async throws -> Void
    package static let capability = "screen.broadcast"
    private static let privateRefusal = "The iPhone is showing private Mac control; nothing was shared."

    private let send: Send
    private let allowed: @MainActor () async -> Bool
    private let picture: @MainActor () async -> Data?
    private let freshPicture: (@MainActor (CMTime) async -> Data?)?
    private let shown: @MainActor () -> Void
    private let privateShown: @MainActor () -> Bool
    private let privateClearedAt: @MainActor () -> Double
    private let now: @MainActor () -> Date

    package init(send: @escaping Send, allowed: @escaping @MainActor () async -> Bool, picture: @escaping @MainActor () async -> Data?,
                 freshPicture: (@MainActor (CMTime) async -> Data?)? = nil, shown: @escaping @MainActor () -> Void,
                 privateShown: @escaping @MainActor () -> Bool, privateClearedAt: @escaping @MainActor () -> Double,
                 now: @escaping @MainActor () -> Date = Date.init) {
        self.send = send
        self.allowed = allowed
        self.privateShown = privateShown
        self.privateClearedAt = privateClearedAt
        self.picture = picture
        self.freshPicture = freshPicture
        self.shown = shown
        self.now = now
    }

    package func handle(_ invoke: DeviceInvoke) async {
        let requestTime = CMClockGetTime(CMClockGetHostTimeClock())
        let fresh = invoke.input["fresh"] == .boolean(true)
        guard let deadline = GatewayTimestamp.parse(invoke.deadline), deadline > now() else { return }
        guard invoke.capabilityId == Self.capability else {
            return await answer(invoke.invocationId, "refused", "The screen broadcast hosts only \(Self.capability).")
        }
        guard await allowed() else {
            return await answer(invoke.invocationId, "refused", "Let Tron see this screen is off on this iPhone.")
        }
        guard !privateShown() else { return await answer(invoke.invocationId, "refused", Self.privateRefusal) }
        let cleared = privateClearedAt(), requested = CMTimeGetSeconds(requestTime)
        let floor = fresh || !(cleared < requested) ? requestTime : CMTime(seconds: cleared, preferredTimescale: 1_000_000_000)
        let data: Data?
        if fresh || cleared > 0 { data = await freshPicture?(floor) }
        else { data = await picture() }
        guard let data else {
            if fresh {
                return await answer(invoke.invocationId, "refused", "No fresh screen frame arrived after the request.")
            }
            return await answer(invoke.invocationId, "error", "The screen broadcast has no picture yet.")
        }
        let image = JSONValue.object(["mimeType": .string("image/jpeg"), "data": .string(data.base64EncodedString())])
        guard await allowed(), !Task.isCancelled, deadline > now() else { return }
        guard !privateShown() else { return await answer(invoke.invocationId, "refused", Self.privateRefusal) }
        shown()
        await answer(invoke.invocationId, "ok", nil, image: image)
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
