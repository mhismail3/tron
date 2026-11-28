import TronMobileCore
enum ProviderCatalogTarget: Hashable, Sendable {
    case global
    case session(id: String)

    var sessionID: String? {
        switch self {
        case .global: nil
        case let .session(id): id
        }
    }
}

struct ProviderCatalog {
    let providers: [ProviderSummary]
    let models: [ModelSummary]

    var providersByID: [String: ProviderSummary] {
        Dictionary(providers.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
}
