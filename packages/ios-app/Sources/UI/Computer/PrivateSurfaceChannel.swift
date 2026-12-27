#if TRON_PRIVATE_COMPUTER
import CryptoKit
import Foundation

enum SurfaceFailure: Error { case refused }

struct PrivateSurfaceChannel {
    typealias Key = Curve25519.KeyAgreement.PrivateKey
    private let outbound: SymmetricKey
    private let inbound: SymmetricKey

    init(key: Key, peer: String, control: String, offer: String, challenge: String) throws {
        guard UUID(uuidString: control) != nil, UUID(uuidString: offer) != nil, UUID(uuidString: challenge) != nil,
              let raw = Data(base64Encoded: peer) else { throw SurfaceFailure.refused }
        let secret = try key.sharedSecretFromKeyAgreement(with: .init(rawRepresentation: raw))
        func derive(_ direction: String) -> SymmetricKey {
            secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data("\(control)/\(offer)/\(challenge)".utf8), sharedInfo: Data("computer-private-synthetic.v1/verify-channel/\(direction)".utf8), outputByteCount: 32)
        }
        outbound = derive("request")
        inbound = derive("reply")
    }

    func seal(_ message: [String: String]) throws -> String {
        let data = try JSONEncoder().encode(message)
        guard let box = try AES.GCM.seal(data, using: outbound).combined else { throw SurfaceFailure.refused }
        return box.base64EncodedString()
    }

    func open(_ envelope: String) throws -> [String: String] {
        guard let raw = Data(base64Encoded: envelope) else { throw SurfaceFailure.refused }
        let data = try AES.GCM.open(.init(combined: raw), using: inbound)
        return try JSONDecoder().decode([String: String].self, from: data)
    }
}
#endif
