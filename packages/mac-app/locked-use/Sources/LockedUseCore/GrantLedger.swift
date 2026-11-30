import Foundation

public struct Grant: Equatable, Sendable {
    public let turn: String
    public let nonce: String
    public let issued: Int64
    public let expires: Int64
}

public enum GrantRefusal: String, Error, Sendable {
    case malformed
    case tooLong = "too-long"
    case predatesBroker = "predates-broker"
    case notYetValid = "not-yet-valid"
    case expired
    case replayed
}

public struct GrantLedger: Sendable {
    public static let maxLifetimeMs: Int64 = 15_000
    public static let skewMs: Int64 = 2_000
    private static let keys: Set<String> = ["v", "turn", "nonce", "issued", "expires"]
    private let epochMs: Int64
    private var seen: [String: Int64] = [:]

    public init(epochMs: Int64) { self.epochMs = epochMs }

    public mutating func admit(_ text: String, nowMs: Int64) -> Result<Grant, GrantRefusal> {
        guard text.utf8.count <= 512, let grant = Self.parse(text) else { return .failure(.malformed) }
        guard grant.expires > grant.issued, grant.expires - grant.issued <= Self.maxLifetimeMs else { return .failure(.tooLong) }
        guard grant.issued <= nowMs + Self.skewMs else { return .failure(.notYetValid) }
        guard nowMs < grant.expires else { return .failure(.expired) }
        guard grant.issued >= epochMs else { return .failure(.predatesBroker) }
        seen = seen.filter { $0.value > nowMs }
        guard seen[grant.nonce] == nil else { return .failure(.replayed) }
        seen[grant.nonce] = grant.expires
        return .success(grant)
    }

    private static func parse(_ text: String) -> Grant? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              Set(object.keys) == keys,
              let version = object["v"] as? NSNumber, version == 1, !isBool(version),
              let turn = object["turn"] as? String, turn.range(of: "^[A-Za-z0-9._:/-]{1,128}$", options: .regularExpression) != nil,
              let nonce = object["nonce"] as? String, nonce.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil,
              let issued = integer(object["issued"]), let expires = integer(object["expires"]) else { return nil }
        return Grant(turn: turn, nonce: nonce, issued: issued, expires: expires)
    }

    private static func isBool(_ number: NSNumber) -> Bool { CFGetTypeID(number) == CFBooleanGetTypeID() }

    private static func integer(_ value: Any?) -> Int64? {
        guard let number = value as? NSNumber, !isBool(number), let exact = Int64(exactly: number.doubleValue), exact > 0 else { return nil }
        return exact
    }
}
