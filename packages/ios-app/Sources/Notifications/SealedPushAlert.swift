import CryptoKit
import Foundation
import Security
import UserNotifications

struct KeychainPushError: Error { let status: OSStatus }

enum PushSealKeychain {
    static func item(kid: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrAccessGroup: "MYGKXH6TY4.com.tron.push-seal",
         kSecAttrService: "com.tron.push-seal.v1", kSecAttrAccount: kid]
    }

    static func privateKey(kid: String) throws -> Curve25519.KeyAgreement.PrivateKey? {
        var query = item(kid: kid)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeychainPushError(status: status) }
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: data)
    }
}

enum PushAlertFallback: String, Error {
    case payload, key, keychain, open, expired, timeout
}

enum SealedPushAlert {
    private static let info = Data("tron-push-v1".utf8)
    private static let suite = HPKE.Ciphersuite(kem: .Curve25519_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .chaChaPoly)

    static func content(opening original: UNNotificationContent, now: Date) -> UNNotificationContent {
        let alert: (title: String, body: String, sessionId: String, machineId: String, decisions: [String: String]?)
        do { alert = try open(original.userInfo, now: now) }
        catch { return fallback(original, error) }
        let content = unrouted(original)
        content.title = alert.title
        content.body = alert.body
        if !alert.sessionId.isEmpty, !alert.machineId.isEmpty {
            content.threadIdentifier = alert.sessionId
            content.userInfo["sessionId"] = alert.sessionId
            content.userInfo["machineId"] = alert.machineId
        }
        if let decisions = alert.decisions { content.userInfo["decisions"] = decisions }
        return content
    }

    static func fallback(_ original: UNNotificationContent, _ reason: PushAlertFallback) -> UNNotificationContent {
        let content = unrouted(original)
        var tron = content.userInfo["tron"] as? [AnyHashable: Any] ?? [:]
        tron["fallback"] = reason.rawValue
        content.userInfo["tron"] = tron
        return content
    }

    private static func unrouted(_ original: UNNotificationContent) -> UNMutableNotificationContent {
        let content = original.mutableCopy() as! UNMutableNotificationContent
        content.threadIdentifier = ""
        content.userInfo["sessionId"] = nil
        content.userInfo["machineId"] = nil
        content.userInfo["decisions"] = nil
        return content
    }

    private static func open(_ userInfo: [AnyHashable: Any], now: Date) throws(PushAlertFallback) -> (title: String, body: String, sessionId: String, machineId: String, decisions: [String: String]?) {
        guard let tron = userInfo["tron"] as? [AnyHashable: Any],
              let kid = tron["kid"] as? String, let requestId = tron["requestId"] as? String,
              let kind = tron["kind"] as? String, let level = tron["level"] as? String,
              let expiresAt = (tron["expiresAt"] as? String).flatMap({ try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse($0) }),
              let expiresAtMs = UInt64(exactly: (expiresAt.timeIntervalSince1970 * 1_000).rounded()),
              let sealed = (tron["sealed"] as? String).flatMap(base64URLDecoded), sealed.count == 32 + 1_280 + 16
        else { throw .payload }
        let privateKey: Curve25519.KeyAgreement.PrivateKey?
        do { privateKey = try PushSealKeychain.privateKey(kid: kid) } catch { throw .keychain }
        guard let privateKey else { throw .key }
        var aad = Data()
        for text in ["tron-push-v1", kid, requestId, kind, level] { aad.append(field(Data(text.utf8))) }
        aad.append(field(withUnsafeBytes(of: expiresAtMs.bigEndian) { Data($0) }))
        let plaintext: [UInt8]
        do {
            var recipient = try HPKE.Recipient(privateKey: privateKey, ciphersuite: suite, info: info, encapsulatedKey: sealed.prefix(32))
            plaintext = Array(try recipient.open(sealed.dropFirst(32), authenticating: aad))
        } catch { throw .open }
        guard plaintext.first == 1 else { throw .open }
        var offset = 1
        func text() throws(PushAlertFallback) -> String {
            guard offset + 2 <= plaintext.count else { throw .open }
            let end = offset + 2 + (Int(plaintext[offset]) << 8 | Int(plaintext[offset + 1]))
            guard end <= plaintext.count, let text = String(bytes: plaintext[(offset + 2)..<end], encoding: .utf8) else { throw .open }
            offset = end
            return text
        }
        let fields = [try text(), try text(), try text(), try text()]
        guard offset + 9 <= plaintext.count else { throw .open }
        let expiry = plaintext[offset..<(offset + 8)].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
        guard Double(expiry) > now.timeIntervalSince1970 * 1_000 else { throw .expired }
        let target = plaintext[offset + 8]
        offset += 9
        let decisionID = try text()
        guard target == 1 || target == 0 && decisionID.isEmpty else { throw .open }
        let decisions: [String: String]? = target == 1 ? (decisionID.isEmpty ? [:] : ["id": decisionID]) : nil
        return (fields[0], fields[1], fields[2], fields[3], decisions)
    }

    private static func field(_ bytes: Data) -> Data {
        Data([UInt8(bytes.count >> 8 & 0xff), UInt8(bytes.count & 0xff)]) + bytes
    }

    private static func base64URLDecoded(_ text: String) -> Data? {
        let base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return Data(base64Encoded: base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4))
    }
}
