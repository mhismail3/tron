import CryptoKit
import DeviceCheck
import Foundation
import Security
import SwiftUI
import TronMobileCore
import UIKit
import UserNotifications

enum PushRoute: String, Codable, Sendable {
    case beta
    case productionSandbox = "production-sandbox"
    case production

    static func current(bundle: Bundle = .main) -> Self? {
        guard let raw = bundle.object(forInfoDictionaryKey: "TRONPushRoute") as? String else {
            return nil
        }
        return Self(rawValue: raw)
    }

    static var current: Self? { current() }
}

enum PushRegistrationDiagnostic: String, Equatable, Sendable {
    case idle = "Idle"
    case waitingForToken = "Waiting for APNs"
    case requestingChallenge = "Requesting challenge"
    case generatingKey = "Generating App Attest key"
    case generatingAttestation = "Generating attestation"
    case generatingAssertion = "Generating assertion"
    case submittingProof = "Submitting proof"
    case retryBackoff = "Retry backoff"
    case transferringGrant = "Transferring grant"
    case complete = "Complete"
    case stoppedRejected = "Stopped: rejected"
    case stoppedInvalidKey = "Stopped: invalid key"
    case stoppedInvalidResponse = "Stopped: invalid response"
    case stoppedPersistence = "Stopped: credential storage"
    case stoppedExhausted = "Stopped: retry limit"
    case stoppedUnavailable = "Stopped: unavailable"
    case stoppedDenied = "Stopped: notifications denied"
    case stoppedPermissionRequest = "Stopped: permission request failed"
}

struct PushGrant: Codable, Equatable, Sendable {
    let profileID: String
    let installationID: String
    let grantID: String
    let grantSecret: String
    let tokenHash: String
    var relayOrigin: String? = nil
    var route: PushRoute? = nil
    var sealKid: String? = nil
    var acknowledgedRuntime: String? = nil
    var acknowledgedRegistrationRevision: String? = nil
    var acknowledgedPreviews: Bool? = nil
}

struct PushCredentialDocument: Codable, Equatable, Sendable {
    var appAttestKeyID: String?
    var apnsToken: String?
    var grants: [String: PushGrant]
    var appAttestKeyRejected: Bool? = nil

    static let empty = PushCredentialDocument(appAttestKeyID: nil, apnsToken: nil, grants: [:])
}

protocol PushCredentialStoring: Sendable {
    func load() throws -> PushCredentialDocument?
    func save(_ document: PushCredentialDocument) throws
}

struct KeychainPushCredentialStore: PushCredentialStoring {
    private let service = "com.tron.mobile.push.v1"
    private let account = "installation"

    func load() throws -> PushCredentialDocument? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeychainPushError(status: status) }
        guard data.count <= 32 * 1024 else { throw PushRegistrationError.invalidCredentialState }
        return try JSONDecoder().decode(PushCredentialDocument.self, from: data)
    }

    func save(_ document: PushCredentialDocument) throws {
        let data = try JSONEncoder().encode(document)
        guard data.count <= 32 * 1024 else { throw PushRegistrationError.invalidCredentialState }
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let values: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let update = SecItemUpdate(identity as CFDictionary, values as CFDictionary)
        if update == errSecSuccess { return }
        guard update == errSecItemNotFound else { throw KeychainPushError(status: update) }
        let add = SecItemAdd(identity.merging(values) { _, value in value } as CFDictionary, nil)
        guard add == errSecSuccess else { throw KeychainPushError(status: add) }
    }
}

struct PushSealKey: Encodable, Equatable, Sendable {
    let kid: String
    let publicKey: String

    init(_ key: Curve25519.KeyAgreement.PublicKey) {
        let raw = key.rawRepresentation
        kid = Data(SHA256.hash(data: raw).prefix(8)).base64URLEncodedString()
        publicKey = raw.base64URLEncodedString()
    }
}

struct KeychainPushSealKeyStore: Sendable {
    func create() throws -> PushSealKey {
        let privateKey = Curve25519.KeyAgreement.PrivateKey()
        let key = PushSealKey(privateKey.publicKey)
        var item = PushSealKeychain.item(kid: key.kid)
        item[kSecValueData] = privateKey.rawRepresentation
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainPushError(status: status) }
        return key
    }

    func load(kid: String) throws -> PushSealKey? {
        guard let privateKey = try PushSealKeychain.privateKey(kid: kid) else { return nil }
        let key = PushSealKey(privateKey.publicKey)
        guard key.kid == kid else { throw PushRegistrationError.invalidCredentialState }
        return key
    }

    func delete(kid: String) {
        SecItemDelete(PushSealKeychain.item(kid: kid) as CFDictionary)
    }
}

enum PushAuthorization: Equatable, Sendable {
    case notDetermined, denied, allowed
}

struct PushNotificationSystem: Sendable {
    let authorization: @Sendable () async -> PushAuthorization
    let requestAuthorization: @Sendable () async throws -> Bool
    let registerForRemoteNotifications: @MainActor @Sendable () -> Void

    static let live = PushNotificationSystem(
        authorization: {
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            switch settings.authorizationStatus {
            case .notDetermined: return .notDetermined
            case .denied: return .denied
            case .authorized, .provisional, .ephemeral: return .allowed
            @unknown default: return .denied
            }
        },
        requestAuthorization: {
            try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        },
        registerForRemoteNotifications: {
            UIApplication.shared.registerForRemoteNotifications()
        }
    )
}

struct PushAppAttestClient: @unchecked Sendable {
    let isSupported: @Sendable () -> Bool
    let generateKey: @Sendable () async throws -> String
    let attest: @Sendable (String, Data) async throws -> Data
    let assert: @Sendable (String, Data) async throws -> Data

    static let live = PushAppAttestClient(
        isSupported: { DCAppAttestService.shared.isSupported },
        generateKey: { try await DCAppAttestService.shared.generateKey() },
        attest: { keyID, hash in try await DCAppAttestService.shared.attestKey(keyID, clientDataHash: hash) },
        assert: { keyID, hash in try await DCAppAttestService.shared.generateAssertion(keyID, clientDataHash: hash) }
    )
}

struct PushProductConfiguration: Equatable, Sendable {
    let origin: URL

    static func bundled(_ bundle: Bundle = .main) -> PushProductConfiguration? {
        guard let raw = bundle.object(forInfoDictionaryKey: "TRONPushServiceOrigin") as? String,
              let url = URL(string: raw) else { return nil }
        return admit(url)
    }

    static func admit(_ url: URL) -> PushProductConfiguration? {
        guard url.scheme == "https", let host = url.host?.lowercased(),
              url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, url.port == nil,
              url.path.isEmpty || url.path == "/",
              host.utf8.count <= 253, host.contains("."), host != "localhost",
              !host.hasSuffix(".localhost"), !host.hasSuffix(".local"), !host.hasSuffix(".internal"),
              !host.contains(":"), !host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({ $0.allSatisfy(\.isNumber) }) else { return nil }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, labels.allSatisfy(Self.isPublicDNSLabel) else { return nil }
        return PushProductConfiguration(origin: url)
    }

    private static func isPublicDNSLabel(_ label: Substring) -> Bool {
        let bytes = Array(label.utf8)
        guard !bytes.isEmpty, bytes.count <= 63 else { return false }
        func alphanumeric(_ byte: UInt8) -> Bool {
            (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
        }
        return alphanumeric(bytes[0]) && alphanumeric(bytes[bytes.count - 1])
            && bytes.allSatisfy { alphanumeric($0) || $0 == 45 }
    }

    func endpoint(_ path: String) -> URL {
        origin.appending(path: path.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
    }
}

enum PushRegistrationError: Error {
    case unavailable
    case invalidConfiguration
    case invalidCredentialState
    case invalidResponse
    case rejected(Int, reason: String? = nil)
    case persistence
    case invalidAppAttestKey
    case retryExhausted
}

struct PushWorkerClient: Sendable {
    private struct Refusal: Decodable {
        let error: String?
        let reason: String?
    }

    private struct ChallengeRequest: Encodable, Sendable {
        let version: Int
        let keyId: String
        let route: PushRoute
    }

    struct Challenge: Decodable, Sendable {
        let challengeId: String
        let challenge: String
        let expiresAt: String
    }

    struct RegistrationPayload: Codable, Equatable, Sendable {
        let version: Int
        let challengeId: String
        let challenge: String
        let keyId: String
        let apnsToken: String
        let route: PushRoute
        let bindingHash: String
    }

    private struct RegistrationRequest: Encodable, Sendable {
        let version: Int
        let proof: String
        let challengeId: String
        let challenge: String
        let keyId: String
        let apnsToken: String
        let route: PushRoute
        let bindingHash: String
        let attestationObject: String?
        let assertionObject: String?

        enum CodingKeys: String, CodingKey {
            case version, proof, challengeId, challenge, keyId, apnsToken, route, bindingHash, attestationObject, assertionObject
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(version, forKey: .version)
            try container.encode(proof, forKey: .proof)
            try container.encode(challengeId, forKey: .challengeId)
            try container.encode(challenge, forKey: .challenge)
            try container.encode(keyId, forKey: .keyId)
            try container.encode(apnsToken, forKey: .apnsToken)
            try container.encode(route, forKey: .route)
            try container.encode(bindingHash, forKey: .bindingHash)
            if let attestationObject { try container.encode(attestationObject, forKey: .attestationObject) }
            if let assertionObject { try container.encode(assertionObject, forKey: .assertionObject) }
        }
    }

    struct RegistrationResponse: Decodable, Sendable {
        let installationId: String
        let grantId: String
        let grantSecret: String
        let route: PushRoute
    }

    private let configuration: PushProductConfiguration
    private let transport: BoundedHTTPDataTransport

    var relayOrigin: String { configuration.origin.absoluteString }

    init(configuration: PushProductConfiguration, transport: BoundedHTTPDataTransport = .noRedirects) {
        self.configuration = configuration
        self.transport = transport
    }

    func challenge(keyId: String, route: PushRoute) async throws -> Challenge {
        try await post(
            path: "/v4/attestation/challenge", body: ChallengeRequest(version: 1, keyId: keyId, route: route),
            acceptedStatus: 200, as: Challenge.self
        )
    }

    func register(
        payload: RegistrationPayload,
        mode: String,
        proof: Data
    ) async throws -> RegistrationResponse {
        guard mode == "attestation" || mode == "assertion" else { throw PushRegistrationError.invalidResponse }
        let encodedProof = proof.base64URLEncodedString()
        let request = RegistrationRequest(
            version: 1, proof: mode,
            challengeId: payload.challengeId, challenge: payload.challenge,
            keyId: payload.keyId, apnsToken: payload.apnsToken,
            route: payload.route, bindingHash: payload.bindingHash,
            attestationObject: mode == "attestation" ? encodedProof : nil,
            assertionObject: mode == "assertion" ? encodedProof : nil
        )
        return try await post(path: "/v4/installations", body: request, acceptedStatus: 201, as: RegistrationResponse.self)
    }

    static func canonicalData(_ payload: RegistrationPayload) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(payload)
        guard data.count <= 8 * 1024 else { throw PushRegistrationError.invalidResponse }
        return data
    }

    private func post<Body: Encodable, Response: Decodable>(
        path: String,
        body: Body,
        acceptedStatus: Int,
        as type: Response.Type
    ) async throws -> Response {
        let timeout: TimeInterval = path == "/v4/installations" ? 60 : 15
        var request = URLRequest(url: configuration.endpoint(path), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let encoded = try encoder.encode(body)
        guard encoded.count <= 16 * 1024 else { throw PushRegistrationError.invalidResponse }
        request.httpBody = encoded
        let (data, response) = try await transport.data(for: request, maximumBytes: 16 * 1024)
        guard response.url == request.url,
              response.statusCode == acceptedStatus else {
            let refusal = try? JSONDecoder().decode(Refusal.self, from: data)
            let reason = [refusal?.reason, refusal?.error].compactMap { $0 }.first {
                (1...64).contains($0.utf8.count) && $0.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "_" }
            }
            throw PushRegistrationError.rejected(response.statusCode, reason: reason)
        }
        return try JSONDecoder().decode(type, from: data)
    }
}

struct PushConnectionIdentity: Equatable, Sendable {
    let profileID: String
    let machineID: String
    let runtimeEpoch: String
    let admissionGeneration: Int
    let connectionID: Int?
}

struct PushRetryFence: Equatable, Sendable {
    let connection: PushConnectionIdentity
    let deviceID: String
    let generation: Int
}

enum PushRetryRefusal: Error, Equatable, LocalizedError {
    case notThisConnection
    case changedBeforeRetry

    var errorDescription: String? {
        switch self {
        case .notThisConnection:
            "This approval belongs to another Mac connection. Nothing was approved or retried."
        case .changedBeforeRetry:
            "The connection changed after approval. The request was sent, but this iPhone did not retry push registration."
        }
    }
}

typealias PushRetryAnswer = @MainActor () async throws -> Void
typealias PushRetryGate = @MainActor (PushRetryAnswer) async throws -> Void

@MainActor
struct PushRegistrationRetryApproval {
    let connection: @MainActor () -> PushConnectionIdentity?
    let coordinator: PushNotificationCoordinator

    func approve(_ review: ChangeReview, answer: PushRetryAnswer) async throws {
        guard let current = connection(), let fence = coordinator.retryFence(for: review, connection: current) else {
            throw PushRetryRefusal.notThisConnection
        }
        try await answer()
        try coordinator.retryAfterApprovedCard(fence, current: connection())
    }
}

private struct PushRegistrationRetryApprovalKey: EnvironmentKey {
    static let defaultValue: PushRegistrationRetryApproval? = nil
}

extension EnvironmentValues {
    var pushRegistrationRetryApproval: PushRegistrationRetryApproval? {
        get { self[PushRegistrationRetryApprovalKey.self] }
        set { self[PushRegistrationRetryApprovalKey.self] = newValue }
    }
}

private struct PushRegistrationTransfer: Encodable, Sendable {
    let commandId: String
    let installationId: String
    let grantId: String
    let secret: String
    let previewsEnabled: Bool
    let relayOrigin: String
    let sealKey: PushSealKey
}

private struct PushRegistrationRemoval: Encodable, Sendable { let commandId: String }
struct PushRegistrationStatus: Decodable, Sendable {
    let available: Bool
    let registered: Bool
    let deviceRegistered: Bool
    let enabledDeviceCount: Int
    let relayOrigin: String?
    let requiresGrantRotation: Bool?
}
private struct PushRegistrationRemovalResult: Decodable, Sendable { let removed: Bool }

@MainActor
final class PushNotificationCoordinator {
    private struct Context: Sendable {
        let profile: GatewayProfile
        let client: GatewayClient
        let runtimeIdentity: String?
        let registrationRevision: String?
        let previewsEnabled: Bool
    }

    private let credentials: any PushCredentialStoring
    private let sealKeys = KeychainPushSealKeyStore()
    private let notifications: PushNotificationSystem
    private let appAttest: PushAppAttestClient
    private let worker: PushWorkerClient?
    private let uuid: @Sendable () -> UUID
    private let clock: MonotonicClock
    private let log: AppLog
    private let credentialLoadFailed: Bool
    private var document: PushCredentialDocument
    private var context: Context?
    private var registrationTask: Task<Void, Never>?
    private var registrationGeneration = 0
    private var admissionGeneration = 0
    private var registrationAdmitted = false

    private(set) var diagnostic: PushRegistrationDiagnostic = .idle {
        didSet {
            let details = rejectionDetail
            rejectionDetail = nil
            guard diagnostic != oldValue else { return }
            let previous = logTail, log = log, stage = diagnostic.rawValue
            let level = stage.hasPrefix("Stopped") ? "warning" : nil
            logTail = Task { await previous?.value; await log.recordCausal(name: "push.registration", outcome: stage, level: level, details: details) }
        }
    }
    private var rejectionDetail: String?
    private var logTail: Task<Void, Never>?
    private var loggedFallbacks: Set<String> = []
    private var automaticRetryAvailable = true

    convenience init(log: AppLog) {
        self.init(
            credentials: KeychainPushCredentialStore(),
            notifications: .live,
            appAttest: .live,
            configuration: PushProductConfiguration.bundled(),
            log: log
        )
    }

    init(
        credentials: any PushCredentialStoring,
        notifications: PushNotificationSystem,
        appAttest: PushAppAttestClient,
        configuration: PushProductConfiguration?,
        transport: BoundedHTTPDataTransport = .noRedirects,
        uuid: @escaping @Sendable () -> UUID = UUID.init,
        clock: MonotonicClock = .continuous,
        log: AppLog
    ) {
        self.log = log
        self.credentials = credentials
        self.notifications = notifications
        self.appAttest = appAttest
        self.worker = configuration.map { PushWorkerClient(configuration: $0, transport: transport) }
        self.uuid = uuid
        self.clock = clock
        do {
            self.document = try credentials.load() ?? .empty
            self.credentialLoadFailed = false
        } catch {
            self.document = .empty
            self.credentialLoadFailed = true
        }
    }

    func reconcile(
        profile: GatewayProfile?,
        connected: Bool,
        gatewayRuntimeEpoch: String?,
        pushRegistrationRevision: String? = nil,
        previewsEnabled: Bool,
        client: GatewayClient
    ) async {
        admissionGeneration &+= 1
        let reconciliationAdmission = admissionGeneration
        guard let profile else {
            invalidateRegistration(admission: false)
            context = nil
            diagnostic = .idle
            return
        }
        if context?.profile.id != profile.id {
            invalidateRegistration(admission: false)
        }
        let runtimeIdentity = gatewayRuntimeEpoch.map { "\(profile.machineId):\($0)" }
        context = Context(
            profile: profile,
            client: client,
            runtimeIdentity: runtimeIdentity,
            registrationRevision: pushRegistrationRevision,
            previewsEnabled: previewsEnabled
        )
        guard !credentialLoadFailed, worker != nil, appAttest.isSupported() else {
            invalidateRegistration(admission: false)
            diagnostic = .stoppedUnavailable
            return
        }

        var status = await notifications.authorization()
        guard admissionGeneration == reconciliationAdmission,
              context?.profile.id == profile.id else { return }
        if status == .notDetermined {
            invalidateRegistration(admission: false)
            do {
                status = try await notifications.requestAuthorization() ? .allowed : .denied
            } catch {
                guard admissionGeneration == reconciliationAdmission,
                      context?.profile.id == profile.id else { return }
                diagnostic = .stoppedPermissionRequest
                return
            }
            guard admissionGeneration == reconciliationAdmission,
                  context?.profile.id == profile.id else { return }
        }
        guard status == .allowed else {
            invalidateRegistration(admission: false)
            let denialGeneration = registrationGeneration
            diagnostic = .stoppedDenied
            if connected {
                await removeRegistration(
                    for: profile,
                    client: client,
                    generation: denialGeneration
                )
            }
            return
        }

        registrationAdmitted = true
        notifications.registerForRemoteNotifications()
        guard document.apnsToken != nil else {
            diagnostic = .waitingForToken
            return
        }
        scheduleRegistration()
    }

    func receiveDeviceToken(_ token: Data) {
        guard !credentialLoadFailed, !token.isEmpty, token.count <= 256 else { return }
        let encoded = token.map { String(format: "%02x", $0) }.joined()
        if document.apnsToken != encoded {
            registrationGeneration &+= 1
            registrationTask?.cancel()
            registrationTask = nil
        }
        var updated = document
        updated.apnsToken = encoded
        do { try credentials.save(updated) }
        catch {
            diagnostic = .stoppedPersistence
            return
        }
        document = updated
        scheduleRegistration()
    }

    func receiveRegistrationFailure() {
        guard registrationAdmitted else { return }
        diagnostic = .stoppedUnavailable
    }

    func logDeliveredFallbacks() async {
        var counts: [String: Int] = [:]
        for notification in await UNUserNotificationCenter.current().deliveredNotifications() {
            guard let raw = (notification.request.content.userInfo["tron"] as? [AnyHashable: Any])?["fallback"] as? String,
                  let reason = PushAlertFallback(rawValue: raw),
                  loggedFallbacks.insert(notification.request.identifier).inserted else { continue }
            counts[reason.rawValue, default: 0] += 1
        }
        for (reason, count) in counts.sorted(by: { $0.key < $1.key }) {
            await log.recordCausal(name: "push.decrypt-fallback", outcome: reason, count: count, level: "warning")
        }
    }

    func retryFence(for review: ChangeReview, connection: PushConnectionIdentity) -> PushRetryFence? {
        guard review.intent == .pushRegistrationRetry, review.requiresTap, !credentialLoadFailed, registrationAdmitted,
              let context, let deviceID = context.profile.deviceId, !deviceID.isEmpty,
              context.profile.id == connection.profileID,
              context.runtimeIdentity == Self.runtimeIdentity(connection) else { return nil }
        return PushRetryFence(connection: connection, deviceID: deviceID, generation: registrationGeneration)
    }

    func retryAfterApprovedCard(_ fence: PushRetryFence, current: PushConnectionIdentity?) throws {
        guard !credentialLoadFailed, let context, registrationAdmitted,
              current == fence.connection,
              context.profile.id == fence.connection.profileID,
              context.profile.deviceId == fence.deviceID,
              context.runtimeIdentity == Self.runtimeIdentity(fence.connection),
              registrationGeneration == fence.generation,
              document.appAttestKeyID != nil,
              document.appAttestKeyRejected == true,
              registrationTask == nil else { throw PushRetryRefusal.changedBeforeRetry }
        registrationGeneration &+= 1
        try rotateInvalidKey()
        diagnostic = .idle
        scheduleRegistration()
    }

    private static func runtimeIdentity(_ connection: PushConnectionIdentity) -> String {
        "\(connection.machineID):\(connection.runtimeEpoch)"
    }

    private func scheduleRegistration() {
        guard registrationAdmitted,
              registrationTask == nil,
              context != nil,
              document.apnsToken != nil else { return }
        registrationGeneration &+= 1
        let generation = registrationGeneration
        registrationTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.registrationGeneration == generation { self.registrationTask = nil }
            }
            do {
                try await self.registerCurrent(generation: generation)
            }
            catch is CancellationError { return }
            catch let error as PushRegistrationError {
                guard self.registrationIsValid(generation: generation) else { return }
                if case let .rejected(status, reason) = error {
                    self.rejectionDetail = "status=\(status)" + (reason.map { " reason=\($0)" } ?? "")
                }
                self.diagnostic = Self.diagnostic(for: error)
            } catch {
                guard self.registrationIsValid(generation: generation) else { return }
                self.diagnostic = .stoppedUnavailable
            }
        }
    }

    private enum ProofMode: String { case attestation, assertion }
    private enum RelayRefusal {
        case unusableKey, staleChallenge, unrecognized

        init(reason: String?) {
            switch reason {
            case "unknown_attestation_key":
                self = .unusableKey
            case "challenge_mismatch", "challenge_expired", "challenge_replayed":
                self = .staleChallenge
            default:
                self = .unrecognized
            }
        }
    }
    private static let retryBackoffs: [Duration] = [.milliseconds(250), .milliseconds(750)]

    private func registerCurrent(generation: Int) async throws {
        guard let admittedContext = context, let worker, let token = document.apnsToken else {
            throw PushRegistrationError.unavailable
        }
        guard let profileDeviceID = admittedContext.profile.deviceId,
              !profileDeviceID.isEmpty else {
            throw PushRegistrationError.invalidCredentialState
        }
        try validateRegistration(generation: generation, profileID: admittedContext.profile.id, token: token)
        let tokenHash = Self.hash("tron-apns-token-v1\0" + token)
        let currentGrant = document.grants[admittedContext.profile.id]
        let currentSealKey = try currentGrant?.sealKid.flatMap { try loadSealKey(kid: $0) }
        if let grant = currentGrant,
           grant.tokenHash == tokenHash,
           grant.relayOrigin == worker.relayOrigin,
           grant.route == PushRoute.current,
           let sealKey = currentSealKey {
            if let runtimeIdentity = admittedContext.runtimeIdentity,
               let registrationRevision = admittedContext.registrationRevision,
               grant.acknowledgedRuntime == runtimeIdentity,
               grant.acknowledgedRegistrationRevision == registrationRevision,
               grant.acknowledgedPreviews == admittedContext.previewsEnabled {
                diagnostic = .complete
                return
            }
            diagnostic = .transferringGrant
            switch try await transfer(
                grant,
                sealKey: sealKey,
                relayOrigin: worker.relayOrigin,
                client: admittedContext.client,
                generation: generation,
                profileID: admittedContext.profile.id,
                token: token,
                runtimeIdentity: admittedContext.runtimeIdentity,
                registrationRevision: admittedContext.registrationRevision,
                previewsEnabled: admittedContext.previewsEnabled
            ) {
            case .ready:
                diagnostic = .complete
                return
            case .rotate:
                try discardGrant(profileID: admittedContext.profile.id)
            case .configurationMismatch, .unavailable:
                diagnostic = .stoppedUnavailable
                return
            }
        }

        if document.appAttestKeyID != nil, document.appAttestKeyRejected == true {
            guard automaticRetryAvailable else { throw PushRegistrationError.rejected(401) }
            try rotateInvalidKey()
        }
        guard let route = PushRoute.current else {
            throw PushRegistrationError.invalidConfiguration
        }
        var mode: ProofMode = document.appAttestKeyID == nil ? .attestation : .assertion
        var retryIndex = 0
        var challengeRetried = false

        while true {
            try validateRegistration(generation: generation, profileID: admittedContext.profile.id, token: token)
            do {
                var keyID = document.appAttestKeyID
                if keyID == nil {
                    diagnostic = .generatingKey
                    keyID = try await appAttest.generateKey()
                    try validateRegistration(generation: generation, profileID: admittedContext.profile.id, token: token)
                    try persistAppAttestKeyID(keyID, rejected: false)
                    mode = .attestation
                }
                guard let keyID, !keyID.isEmpty, keyID.utf8.count <= 512 else {
                    throw PushRegistrationError.invalidCredentialState
                }
                let credentialID = try Self.canonicalAppAttestCredentialID(keyID)
                diagnostic = .requestingChallenge
                let challenge = try await worker.challenge(keyId: credentialID, route: route)
                try validateRegistration(generation: generation, profileID: admittedContext.profile.id, token: token)
                guard challenge.challengeId.utf8.count <= 160,
                      challenge.challenge.utf8.count <= 512,
                      !challenge.challengeId.isEmpty,
                      !challenge.challenge.isEmpty else { throw PushRegistrationError.invalidResponse }
                let bindingHash = Self.hash(
                    "tron-push-binding-v1\0\(admittedContext.profile.machineId)\0\(profileDeviceID)"
                )
                let payload = PushWorkerClient.RegistrationPayload(
                    version: 1,
                    challengeId: challenge.challengeId,
                    challenge: challenge.challenge,
                    keyId: credentialID,
                    apnsToken: token,
                    route: route,
                    bindingHash: bindingHash
                )
                let clientDataHash = Data(SHA256.hash(data: try PushWorkerClient.canonicalData(payload)))
                let proof: Data
                do {
                    diagnostic = mode == .attestation ? .generatingAttestation : .generatingAssertion
                    proof = mode == .attestation
                        ? try await appAttest.attest(keyID, clientDataHash)
                        : try await appAttest.assert(keyID, clientDataHash)
                } catch {
                    guard mode == .assertion, Self.isInvalidAppAttestKey(error) else {
                        if Self.isInvalidAppAttestKey(error) { throw PushRegistrationError.invalidAppAttestKey }
                        throw error
                    }
                    guard try discardUnusableKey() else { throw PushRegistrationError.invalidAppAttestKey }
                    mode = .attestation
                    continue
                }
                try validateRegistration(generation: generation, profileID: admittedContext.profile.id, token: token)
                diagnostic = .submittingProof
                do {
                    let response = try await worker.register(payload: payload, mode: mode.rawValue, proof: proof)
                    try validateRegistration(
                        generation: generation,
                        profileID: admittedContext.profile.id,
                        token: token
                    )
                    guard response.route == payload.route,
                          Self.isOpaqueID(response.installationId),
                          Self.isOpaqueID(response.grantId),
                          response.grantSecret.utf8.count >= 32,
                          response.grantSecret.utf8.count <= 512 else {
                        throw PushRegistrationError.invalidResponse
                    }
                    let sealKey: PushSealKey
                    if let currentSealKey { sealKey = currentSealKey }
                    else {
                        do { sealKey = try sealKeys.create() }
                        catch { throw PushRegistrationError.persistence }
                    }
                    let grant = PushGrant(
                        profileID: admittedContext.profile.id,
                        installationID: response.installationId,
                        grantID: response.grantId,
                        grantSecret: response.grantSecret,
                        tokenHash: tokenHash,
                        relayOrigin: worker.relayOrigin,
                        route: payload.route,
                        sealKid: sealKey.kid
                    )
                    var updated = document
                    updated.grants[admittedContext.profile.id] = grant
                    updated.appAttestKeyRejected = false
                    do { try credentials.save(updated) }
                    catch {
                        if currentSealKey == nil { sealKeys.delete(kid: sealKey.kid) }
                        throw PushRegistrationError.persistence
                    }
                    document = updated
                    diagnostic = .transferringGrant
                    let transferResult = try await transfer(
                        grant,
                        sealKey: sealKey,
                        relayOrigin: worker.relayOrigin,
                        client: admittedContext.client,
                        generation: generation,
                        profileID: admittedContext.profile.id,
                        token: token,
                        runtimeIdentity: admittedContext.runtimeIdentity,
                        registrationRevision: admittedContext.registrationRevision,
                        previewsEnabled: admittedContext.previewsEnabled
                    )
                    try validateRegistration(
                        generation: generation,
                        profileID: admittedContext.profile.id,
                        token: token
                    )
                    switch transferResult {
                    case .ready:
                        diagnostic = .complete
                    case .rotate:
                        try discardGrant(profileID: admittedContext.profile.id)
                        diagnostic = .stoppedUnavailable
                    case .configurationMismatch, .unavailable:
                        diagnostic = .stoppedUnavailable
                    }
                    return
                } catch PushRegistrationError.rejected(401, let reason) {
                    switch RelayRefusal(reason: reason) {
                    case .unusableKey:
                        guard try discardUnusableKey() else { throw PushRegistrationError.rejected(401, reason: reason) }
                        mode = .attestation
                        continue
                    case .staleChallenge where !challengeRetried:
                        challengeRetried = true
                        continue
                    case .staleChallenge, .unrecognized:
                        throw PushRegistrationError.rejected(401, reason: reason)
                    }
                } catch {
                    if mode == .attestation, Self.isRetryable(error) { mode = .assertion }
                    throw error
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                guard Self.isRetryable(error) else { throw error }
                guard retryIndex < Self.retryBackoffs.count else {
                    throw PushRegistrationError.retryExhausted
                }
                diagnostic = .retryBackoff
                let delay = Self.retryBackoffs[retryIndex]
                retryIndex &+= 1
                try await clock.sleep(delay)
                try validateRegistration(generation: generation, profileID: admittedContext.profile.id, token: token)
            }
        }
    }

    private func validateRegistration(generation: Int, profileID: String, token: String) throws {
        try Task.checkCancellation()
        guard registrationIsValid(
            generation: generation,
            profileID: profileID,
            token: token
        ) else { throw CancellationError() }
    }

    private func registrationIsValid(
        generation: Int,
        profileID: String? = nil,
        token: String? = nil
    ) -> Bool {
        guard registrationAdmitted,
              registrationGeneration == generation else { return false }
        if let profileID, context?.profile.id != profileID { return false }
        if let token, document.apnsToken != token { return false }
        return true
    }

    private func invalidateRegistration(admission: Bool) {
        registrationAdmitted = admission
        registrationGeneration &+= 1
        registrationTask?.cancel()
        registrationTask = nil
    }

    private func rotateInvalidKey() throws {
        try persistAppAttestKeyID(nil, rejected: false)
        automaticRetryAvailable = false
    }

    private func discardUnusableKey() throws -> Bool {
        guard automaticRetryAvailable else {
            try persistAppAttestKeyID(document.appAttestKeyID, rejected: true)
            return false
        }
        try rotateInvalidKey()
        return true
    }

    private func persistAppAttestKeyID(_ keyID: String?, rejected: Bool) throws {
        var updated = document
        updated.appAttestKeyID = keyID
        updated.appAttestKeyRejected = rejected
        do { try credentials.save(updated) }
        catch { throw PushRegistrationError.persistence }
        document = updated
    }

    private static func isInvalidAppAttestKey(_ error: Error) -> Bool {
        let value = error as NSError
        return value.domain == DCError.errorDomain
            && value.code == DCError.Code.invalidKey.rawValue
    }

    private static func isRetryable(_ error: Error) -> Bool {
        if case PushRegistrationError.rejected(let status, _) = error {
            return (500...599).contains(status)
        }
        let value = error as NSError
        return value.domain == NSURLErrorDomain && value.code == URLError.timedOut.rawValue
    }

    private static func diagnostic(for error: PushRegistrationError) -> PushRegistrationDiagnostic {
        switch error {
        case .rejected: .stoppedRejected
        case .invalidCredentialState, .invalidResponse, .invalidConfiguration: .stoppedInvalidResponse
        case .persistence: .stoppedPersistence
        case .invalidAppAttestKey: .stoppedInvalidKey
        case .retryExhausted: .stoppedExhausted
        case .unavailable: .stoppedUnavailable
        }
    }

    private enum GrantTransferResult { case ready, rotate, configurationMismatch, unavailable }

    private func loadSealKey(kid: String) throws -> PushSealKey? {
        do { return try sealKeys.load(kid: kid) }
        catch { throw PushRegistrationError.persistence }
    }

    private func transfer(
        _ grant: PushGrant,
        sealKey: PushSealKey,
        relayOrigin: String,
        client: GatewayClient,
        generation: Int,
        profileID: String,
        token: String,
        runtimeIdentity: String?,
        registrationRevision: String?,
        previewsEnabled: Bool
    ) async throws -> GrantTransferResult {
        try validateRegistration(generation: generation, profileID: profileID, token: token)
        do {
            let status: PushRegistrationStatus = try await client.request(
                "push.registration.upsert",
                PushRegistrationTransfer(
                    commandId: uuid().uuidString,
                    installationId: grant.installationID,
                    grantId: grant.grantID,
                    secret: grant.grantSecret,
                    previewsEnabled: previewsEnabled,
                    relayOrigin: relayOrigin,
                    sealKey: sealKey
                )
            )
            try validateRegistration(generation: generation, profileID: profileID, token: token)
            guard status.relayOrigin == relayOrigin else { return .configurationMismatch }
            if status.requiresGrantRotation == true { return .rotate }
            guard status.available && status.registered && status.deviceRegistered && status.enabledDeviceCount > 0 else {
                return .unavailable
            }
            try acknowledgeRegistration(
                grant,
                profileID: profileID,
                runtimeIdentity: runtimeIdentity,
                registrationRevision: registrationRevision,
                previewsEnabled: previewsEnabled
            )
            return .ready
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            try validateRegistration(generation: generation, profileID: profileID, token: token)
            return .unavailable
        }
    }

    private func acknowledgeRegistration(
        _ grant: PushGrant,
        profileID: String,
        runtimeIdentity: String?,
        registrationRevision: String?,
        previewsEnabled: Bool
    ) throws {
        guard var updated = document.grants[profileID],
              updated.grantID == grant.grantID,
              updated.acknowledgedRuntime != runtimeIdentity
                || updated.acknowledgedRegistrationRevision != registrationRevision
                || updated.acknowledgedPreviews != previewsEnabled else { return }
        updated.acknowledgedRuntime = runtimeIdentity
        updated.acknowledgedRegistrationRevision = registrationRevision
        updated.acknowledgedPreviews = previewsEnabled
        var next = document
        next.grants[profileID] = updated
        do { try credentials.save(next) }
        catch { throw PushRegistrationError.persistence }
        document = next
    }

    private func discardGrant(profileID: String) throws {
        var updated = document
        updated.grants.removeValue(forKey: profileID)
        do { try credentials.save(updated) }
        catch { throw PushRegistrationError.persistence }
        document = updated
    }

    private func removeRegistration(
        for profile: GatewayProfile,
        client: GatewayClient,
        generation: Int
    ) async {
        guard var grant = document.grants[profile.id] else { return }
        if grant.acknowledgedRuntime != nil || grant.acknowledgedRegistrationRevision != nil {
            grant.acknowledgedRuntime = nil
            grant.acknowledgedRegistrationRevision = nil
            var cleared = document
            cleared.grants[profile.id] = grant
            document = cleared
            do { try credentials.save(cleared) }
            catch {
                diagnostic = .stoppedPersistence
            }
        }
        do {
            let result: PushRegistrationRemovalResult = try await client.request(
                "push.registration.remove",
                PushRegistrationRemoval(commandId: uuid().uuidString)
            )
            guard registrationGeneration == generation,
                  !registrationAdmitted,
                  context?.profile.id == profile.id else { return }
            _ = result.removed
            var updated = document
            updated.grants.removeValue(forKey: profile.id)
            try credentials.save(updated)
            document = updated
        } catch {
        }
    }

    private static func canonicalAppAttestCredentialID(_ keyID: String) throws -> String {
        guard let credentialID = Data(base64Encoded: keyID), credentialID.count == 32 else {
            throw PushRegistrationError.invalidCredentialState
        }
        return credentialID.base64URLEncodedString()
    }

    private static func hash(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func isOpaqueID(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 160 && value.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) || "-_".unicodeScalars.contains($0)
        }
    }
}

private extension Data {
    func base64URLEncodedString() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
