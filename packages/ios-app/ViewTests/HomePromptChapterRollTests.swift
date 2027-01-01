@testable import TronMobile
@testable import TronMobileCore
import XCTest

@MainActor
final class HomePromptChapterRollTests: XCTestCase {
    private static let rolled: [String: JSONValue] = ["reason": .string("home-chapter-rolled"), "admitted": .bool(false)]

    private static func failure(_ code: String = "conflict", retryable: Bool = true, details: [String: JSONValue]? = rolled) -> JSONValue {
        var error: [String: JSONValue] = ["code": .string(code), "message": .string("Refused"), "retryable": .bool(retryable)]
        if let details { error["details"] = .object(details) }
        return .object(error)
    }

    private func send(answering failures: [JSONValue]) async throws -> (result: Result<String, Error>, sent: [JSONValue?]) {
        let gateway = SnapshotCacheFixtureGateway(offline: false)
        await gateway.fail("home.prompt", with: failures)
        let client = GatewayClient(socketFactory: GatewaySocketFactory { _ in SnapshotCacheFixtureSocket(gateway: gateway) })
        let store = AutomationFixtureProfileStore()
        let lifecycle = GatewayLifecycleCoordinator(
            client: client, profiles: GatewayProfileStore(metadata: store, tokens: store), clock: .continuous,
            reconnectDelayPolicy: .standard, uuidSource: .random, pairer: GatewayPairer(), pairingCommit: { _, _ in },
            profileTokenLookup: { _ in nil }
        )
        try await lifecycle.connectHosted(profile: GatewayProfile(id: "roll-fixture", label: "Roll", host: "roll.example.test", port: 9847,
            machineId: "cache-fixture-machine", deviceId: "fixture-device"), token: "fixture-only-token")
        let service = SessionMutationService(client: client, executor: ConfirmedMutationExecutor(
            client: client, lifecycle: lifecycle, clock: .continuous, performanceSignposts: SystemPerformanceSignposts.shared
        ), uuidSource: .random)
        let result: Result<String, Error>
        do {
            result = .success(try await service.submitComposer("After rollover", route: .home, sessionID: "home",
                uploadIDs: [], behavior: nil, resourceInvocations: []))
        } catch { result = .failure(error) }
        await lifecycle.teardown()
        return (result, await gateway.sent["home.prompt"] ?? [])
    }

    func testResendsAPromptTheGatewayRefusedBeforeItsFirstWriteOnceWithTheSameCommand() async throws {
        let (result, sent) = try await send(answering: [Self.failure()])
        XCTAssertEqual(try result.get(), "home-operation-2", "the resend's admission is returned")
        XCTAssertEqual(sent.count, 2, "exactly one resend")
        XCTAssertEqual(sent.first, sent.last, "the resend carries the same command and text")
    }

    func testSurfacesASecondRefusalWithoutAnotherResend() async throws {
        let (result, sent) = try await send(answering: [Self.failure(), Self.failure()])
        XCTAssertEqual(sent.count, 2)
        guard case .failure(let error as GatewayFailure) = result else { return XCTFail("the second refusal surfaces: \(result)") }
        XCTAssertEqual(error.details, .object(Self.rolled))
    }

    func testSurfacesAnotherAnswerAfterTheResendWithoutAThirdSend() async throws {
        let (result, sent) = try await send(answering: [Self.failure(), Self.failure("busy", details: nil)])
        XCTAssertEqual(sent.count, 2)
        guard case .failure(let error as GatewayFailure) = result else { return XCTFail("busy surfaces: \(result)") }
        XCTAssertEqual(error.code, "busy")
    }

    func testNeverResendsAnyOtherRefusal() async throws {
        let others: [(String, JSONValue)] = [
            ("sealed chapter from an older Gateway", Self.failure(retryable: false, details: nil)),
            ("not marked unadmitted", Self.failure(details: ["reason": .string("home-chapter-rolled")])),
            ("admitted", Self.failure(details: ["reason": .string("home-chapter-rolled"), "admitted": .bool(true)])),
            ("outcome unknown", Self.failure(details: Self.rolled.merging(["outcomeUnknown": .bool(true)]) { $1 })),
            ("outcome unknown after the start receipt", Self.failure(retryable: false, details: ["outcomeUnknown": .bool(true)])),
            ("not retryable", Self.failure(retryable: false)),
            ("busy", Self.failure("busy")),
            ("another reason", Self.failure(details: ["reason": .string("binding-stale"), "admitted": .bool(false)])),
        ]
        for (name, refusal) in others {
            let (result, sent) = try await send(answering: [refusal])
            XCTAssertEqual(sent.count, 1, "\(name): sent once")
            guard case .failure(let error as GatewayFailure) = result else { XCTFail("\(name) surfaces: \(result)"); continue }
            XCTAssertEqual(error.answeredByGateway, true, "\(name): the Gateway's own answer surfaces")
        }
        XCTAssertFalse(SessionMutationService.isUnadmittedChapterRoll(GatewayFailure(
            code: "conflict", message: "Local", retryable: true, details: .object(Self.rolled))), "only a Gateway answer counts")
    }
}
