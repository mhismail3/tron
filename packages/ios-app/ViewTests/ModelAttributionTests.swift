import XCTest
@testable import TronMobileCore
@testable import TronMobile

final class ModelAttributionTests: XCTestCase {
    private let providers = ["antigravity-acp": ProviderSummary(id: "antigravity-acp", name: "Google Antigravity", configured: true,
                                                                usageSupported: nil, localOnly: nil, authSource: nil, credentialType: nil,
                                                                authMethods: [], modelCount: 1)]

    func testFooterNamesTheProviderAsItsCatalogDoes() {
        XCTAssertEqual(ChatModelAttribution.text(provider: "antigravity-acp", model: "gemini-4-neon", thinkingLevel: "high",
                                                 providers: providers),
                       "Google Antigravity / Gemini 4 Neon · \(ThinkingLevelPresentation.title("high"))")
        XCTAssertEqual(ChatModelAttribution.text(provider: "openai", model: "gpt-6-luna", thinkingLevel: nil, providers: [:]),
                       "OpenAI / GPT 6 Luna")
    }

    func testOtherModelSurfacesNameTheProviderAsItsCatalogDoes() throws {
        let model = ModelRef(provider: "antigravity-acp", id: "gemini-4-neon")
        XCTAssertEqual(ChatModelAttribution.reference(model, providers: providers), "Google Antigravity / Gemini 4 Neon")
        XCTAssertEqual(ChatModelAttribution.reference(model, providers: [:]), "Antigravity Acp / Gemini 4 Neon")

        let change = try JSONDecoder.gateway.decode(TranscriptItem.self, from: Data("""
        {"id":"model","timestamp":"2026-01-01T00:00:01Z","kind":"modelChange","modelRef":{"provider":"antigravity-acp","id":"gemini-4-neon"}}
        """.utf8))
        XCTAssertEqual(ChatNotificationPresentation.canonical(change, globalOrdinal: nil)?.detail(providers: providers),
                       "Google Antigravity / Gemini 4 Neon")

        let failure = try JSONDecoder.gateway.decode(TranscriptItem.self, from: Data("""
        {"id":"error","presentationId":"error","timestamp":"2026-01-01T00:00:02Z","kind":"message","role":"assistant","content":[],
         "provider":"antigravity-acp","modelId":"gemini-4-neon","errorMessage":"Overloaded"}
        """.utf8))
        XCTAssertEqual(try XCTUnwrap(ChatProviderErrorOccurrence(failure)).modelLabel(providers: providers),
                       "Google Antigravity · Gemini 4 Neon")
    }
}
