import CryptoKit
import Foundation
import Security
@testable import TronMobile
import UserNotifications
import XCTest

final class SealedPushAlertTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Alert: Decodable {
            struct Decisions: Decodable { let id: String }
            let kid, requestId, notificationKind, interruptionLevel, title, body, sessionId, machineId: String
            let expiresAtMs: Double
            let decisions: Decisions
        }
        let recipientPrivateKey: String
        let alert: Alert
        let sealed: String
    }

    private var fixture: Fixture!

    override func setUpWithError() throws {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "push-seal", withExtension: "json"))
        fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        let key = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: XCTUnwrap(Data(base64Encoded: fixture.recipientPrivateKey)))
        SecItemDelete(PushSealKeychain.item(kid: fixture.alert.kid) as CFDictionary)
        var item = PushSealKeychain.item(kid: fixture.alert.kid)
        item[kSecValueData] = key.rawRepresentation
        XCTAssertEqual(SecItemAdd(item as CFDictionary, nil), errSecSuccess, "the test host holds the push-seal group")
    }

    override func tearDown() {
        SecItemDelete(PushSealKeychain.item(kid: fixture.alert.kid) as CFDictionary)
    }

    private var expiry: Date { Date(timeIntervalSince1970: fixture.alert.expiresAtMs / 1_000) }

    private func delivered(_ change: (inout [String: Any]) -> Void = { _ in }) -> UNNotificationContent {
        var tron: [String: Any] = [
            "requestId": fixture.alert.requestId, "kid": fixture.alert.kid, "kind": fixture.alert.notificationKind,
            "level": fixture.alert.interruptionLevel, "sealed": fixture.sealed,
            "expiresAt": Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(expiry),
        ]
        change(&tron)
        let content = UNMutableNotificationContent()
        content.title = "Tron"
        content.body = "Input needed"
        content.threadIdentifier = "relay-thread"
        content.userInfo = ["tron": tron, "sessionId": "relay-session", "machineId": "relay-machine"]
        return content
    }

    private func assertFallback(_ content: UNNotificationContent, _ reason: String, _ message: String) {
        XCTAssertEqual((content.userInfo["tron"] as? [AnyHashable: Any])?["fallback"] as? String, reason, message)
        XCTAssertEqual([content.title, content.body], ["Tron", "Input needed"], message)
        XCTAssertNil(PushNotificationTap.admit(content.userInfo).route, message)
        XCTAssertNil(PushNotificationTap.admit(content.userInfo).decisions, message)
        XCTAssertEqual(content.threadIdentifier, "", message)
    }

    func testProtocolFixtureOpensToItsContentAndRoute() {
        let content = SealedPushAlert.content(opening: delivered(), now: expiry.addingTimeInterval(-60))
        XCTAssertEqual(content.title, fixture.alert.title)
        XCTAssertEqual(content.body, fixture.alert.body)
        XCTAssertEqual(content.threadIdentifier, fixture.alert.sessionId)
        let tap = PushNotificationTap.admit(content.userInfo)
        XCTAssertEqual(tap.route?.sessionID, fixture.alert.sessionId, "tap routing reads the opened session")
        XCTAssertEqual(tap.route?.machineID, fixture.alert.machineId, "tap routing reads the opened machine")
        XCTAssertEqual(tap.requestID, fixture.alert.requestId)
        XCTAssertEqual(tap.decisions, PushNotificationTap.Decisions(id: fixture.alert.decisions.id), "a decision push taps into its Decision Center card")
        XCTAssertNil((content.userInfo["tron"] as? [AnyHashable: Any])?["fallback"])
    }

    func testWrongKidFallsBack() {
        assertFallback(SealedPushAlert.content(opening: delivered { $0["kid"] = "AAAAAAAAAAA" }, now: expiry.addingTimeInterval(-60)),
                       "key", "no seal key is stored under another kid")
    }

    func testAlteredAadFieldFallsBack() {
        let altered: [String: Any] = [
            "requestId": "0f8b5e2c-6a1d-4f7e-9c3b-2d4a8e1f6b71", "kind": "explicit", "level": "active",
            "expiresAt": Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(expiry.addingTimeInterval(0.001)),
        ]
        for (field, value) in altered {
            assertFallback(SealedPushAlert.content(opening: delivered { $0[field] = value }, now: expiry.addingTimeInterval(-60)),
                           "open", "a relay that changes \(field) cannot open the alert")
        }
    }

    func testExpiredPayloadFallsBack() {
        assertFallback(SealedPushAlert.content(opening: delivered(), now: expiry), "expired", "an alert at its expiry is refused")
    }
}
