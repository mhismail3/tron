#if HOSTED_TEST
import Foundation
import TronMobileCore

final class AutomationFixtureProfileStore: GatewayProfileMetadataStoring, GatewayTokenStoring {
    private var document: GatewayProfileDocument?
    private var tokens: [String: String] = [:]
    func load() throws -> GatewayProfileDocument? { document }
    func save(_ document: GatewayProfileDocument) throws { self.document = document }
    func save(_ token: String, profileID: String) throws { tokens[profileID] = token }
    func read(profileID: String) throws -> String? { tokens[profileID] }
    func delete(profileID: String) throws { tokens.removeValue(forKey: profileID) }
}
#endif
