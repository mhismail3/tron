import Foundation

package struct GatewayRequest: Encodable, Sendable {
    let type = "request"
    let id: String
    let method: String
    let params: JSONValue

    package init(id: String, method: String, params: JSONValue) {
        self.id = id
        self.method = method
        self.params = params
    }
}

struct GatewayCancelFrame: Encodable, Sendable {
    let type = "cancel"
    let id: String
}

enum GatewayDisposableReadPolicy {
    static let disposableReadMethods: Set<String> = [
        "session.open",
        "session.list",
        "session.transcript",
        "session.history.list",
        "session.history.entry",
        "model.list",
        "provider.list",
        "provider.usage"
    ]

    static func admits(_ method: String) -> Bool { disposableReadMethods.contains(method) }

    static let busyRetryLimit = 1
    static let maximumRetryAfterDelay = Duration.seconds(10)

    static func retryAfterDelay(for failure: GatewayFailure, method: String) -> Duration? {
        guard admits(method),
              failure.code == "busy",
              failure.answeredByGateway == true,
              case .object(let details)? = failure.details,
              case .number(let milliseconds)? = details["retryAfterMs"],
              milliseconds > 0
        else { return nil }
        return min(.seconds(milliseconds / 1_000), maximumRetryAfterDelay)
    }
}

package struct GatewayResponse: Decodable, Sendable, Equatable {
    let type: String
    package let id: String
    let ok: Bool
    package let result: JSONValue?
    package let error: GatewayFailure?
}

package struct GatewayDefinitelyNotSentError: Error, Hashable, Sendable, LocalizedError {
    package let failure: GatewayFailure

    package init(failure: GatewayFailure) {
        self.failure = failure
    }

    package var errorDescription: String? { failure.message }
}

package struct GatewayPossiblySentError: Error, Hashable, Sendable, LocalizedError {
    package let failure: GatewayFailure

    package init(failure: GatewayFailure) {
        self.failure = failure
    }

    package var errorDescription: String? { failure.message }
}

package struct GatewayFailure: Codable, Error, Hashable, Sendable, LocalizedError {
    package let code: String
    package let message: String
    package let retryable: Bool
    package let details: JSONValue?
    package var answeredByGateway: Bool? = nil

    private enum CodingKeys: String, CodingKey {
        case code, message, retryable, details
    }

    package init(code: String, message: String, retryable: Bool, details: JSONValue?, answeredByGateway: Bool? = nil) {
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details
        self.answeredByGateway = answeredByGateway
    }

    package var errorDescription: String? { message }

    var stampedAsGatewayAnswer: GatewayFailure {
        var stamped = self
        stamped.answeredByGateway = true
        return stamped
    }
}

package enum PreparedSessionEventData: Sendable, Equatable {
    case configuration(SessionConfigurationBlocker?)
    case progress(TranscriptItem)
    case compaction(TranscriptItem)
    case toolProgress(ToolExecutionState)
    case transcriptDelta(SessionTranscriptDelta)
    case extensionActivity(ExtensionActivityDelta)
    case extensionPresentation(ExtensionPresentationMutation)
    case raw
    case invalid
}

package struct PreparedSessionEvent: Sendable, Equatable {
    package let envelope: SessionEventEnvelope
    package let data: PreparedSessionEventData
}

package struct PreparedSessionRebaseline: Sendable, Equatable {
    package let snapshot: SessionSnapshot
    package let subscriptionToken: String
}

package struct GatewayEventCursor: Sendable, Equatable {
    package let runtimeGeneration: String
    package let eventSequence: Int

    package init(runtimeGeneration: String, eventSequence: Int) {
        self.runtimeGeneration = runtimeGeneration
        self.eventSequence = eventSequence
    }
}

package enum GatewayEventPreparation: Sendable, Equatable {
    case none
    case sessionSummary(SessionSummaryUpdate)
    case sessionSnapshot(SessionSnapshot)
    case sessionRebaseline(PreparedSessionRebaseline)
    case sessionEvent(PreparedSessionEvent)
    case automationChanged(AutomationChanged)
    case notificationInboxChanged(NotificationInboxChanged)
}

package struct GatewayEvent: Decodable, Sendable, Equatable {
    let type: String
    package let topic: String
    package let sessionId: String?
    package let payload: JSONValue
    let admittedBytes: Int
    package let preparation: GatewayEventPreparation

    private enum CodingKeys: String, CodingKey {
        case type, topic, sessionId, payload
    }

    package init(type: String, topic: String, sessionId: String?, payload: JSONValue, admittedBytes: Int = 0) {
        self.type = type
        self.topic = topic
        self.sessionId = sessionId
        self.payload = payload
        self.admittedBytes = max(0, admittedBytes)
        preparation = Self.prepare(topic: topic, adapter: JSONValuePayloadAdapter(payload: payload))
    }

    func withAdmittedBytes(_ bytes: Int) -> Self {
        Self(
            type: type,
            topic: topic,
            sessionId: sessionId,
            payload: payload,
            admittedBytes: bytes,
            preparation: preparation
        )
    }

    private init(
        type: String,
        topic: String,
        sessionId: String?,
        payload: JSONValue,
        admittedBytes: Int,
        preparation: GatewayEventPreparation
    ) {
        self.type = type
        self.topic = topic
        self.sessionId = sessionId
        self.payload = payload
        self.admittedBytes = max(0, admittedBytes)
        self.preparation = preparation
    }

    fileprivate init(type: String, topic: String, sessionId: String?, admittedPayload payload: JSONValue) {
        self.type = type
        self.topic = topic
        self.sessionId = sessionId
        self.payload = payload
        admittedBytes = 0
        preparation = Self.prepare(topic: topic, adapter: AdmittedPayloadAdapter(payload: payload))
    }

    package init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        type = try container.decode(String.self, forKey: .type)
        topic = try container.decode(String.self, forKey: .topic)
        sessionId = try container.decodeIfPresent(String.self, forKey: .sessionId)
        payload = try container.decode(JSONValue.self, forKey: .payload)
        admittedBytes = 0
        let payloadDecoder = try container.superDecoder(forKey: .payload)
        preparation = Self.prepare(topic: topic, adapter: DecoderPayloadAdapter(decoder: payloadDecoder))
    }

    package var preparedSessionEvent: PreparedSessionEvent? {
        guard case .sessionEvent(let event) = preparation else { return nil }
        return event
    }

    package var preparedNotificationInboxChanged: NotificationInboxChanged? {
        guard case .notificationInboxChanged(let change) = preparation else { return nil }
        return change
    }

    package var sessionCursor: GatewayEventCursor? {
        switch preparation {
        case .sessionSnapshot(let snapshot):
            return .init(
                runtimeGeneration: snapshot.runtimeGeneration,
                eventSequence: snapshot.eventSequence
            )
        case .sessionRebaseline(let rebaseline):
            return .init(
                runtimeGeneration: rebaseline.snapshot.runtimeGeneration,
                eventSequence: rebaseline.snapshot.eventSequence
            )
        case .sessionEvent(let event):
            return .init(
                runtimeGeneration: event.envelope.runtimeGeneration,
                eventSequence: event.envelope.eventSequence
            )
        case .none, .sessionSummary, .automationChanged, .notificationInboxChanged:
            return nil
        }
    }

    var isConsumableSessionReplay: Bool {
        switch preparation {
        case .sessionSnapshot(let snapshot):
            return sessionId != nil && sessionId == snapshot.sessionId
        case .sessionRebaseline(let rebaseline):
            return sessionId != nil && sessionId == rebaseline.snapshot.sessionId
        case .sessionEvent(let event):
            if case .invalid = event.data { return false }
            return true
        case .none:
            return !topic.hasPrefix("session.")
        case .sessionSummary, .automationChanged, .notificationInboxChanged:
            return true
        }
    }

    private struct RebaselinePayload {
        let snapshot: SessionSnapshot
        let subscriptionToken: String

        static func decode(_ v: WireJSON, _ p: String) throws -> Self {
            let o = try wObj(v, p)
            guard let snapshot = o.value("snapshot"), let token = o.value("subscriptionToken") else {
                throw WireError(path: p, message: "a rebaseline without its snapshot or subscription token")
            }
            return Self(snapshot: try SessionSnapshot.decode(snapshot, p + ".snapshot"),
                        subscriptionToken: try wStr(token, p + ".subscriptionToken"))
        }
    }

    private protocol PayloadAdapter {
        func decode<T: Decodable>(_ type: T.Type) throws -> T
        func decodeWire<T>(_ decode: (WireJSON, String) throws -> T) throws -> T
        func envelope() -> SessionEventEnvelope?
    }

    private struct DecoderPayloadAdapter: PayloadAdapter {
        let decoder: Decoder
        func decode<T: Decodable>(_ type: T.Type) throws -> T { try T(from: decoder) }
        func decodeWire<T>(_ decode: (WireJSON, String) throws -> T) throws -> T { try JSONValue(from: decoder).decodeWire(decode) }
        func envelope() -> SessionEventEnvelope? { try? decode(SessionEventEnvelope.self) }
    }

    private struct JSONValuePayloadAdapter: PayloadAdapter {
        let payload: JSONValue
        func decode<T: Decodable>(_ type: T.Type) throws -> T { try payload.decode(type) }
        func decodeWire<T>(_ decode: (WireJSON, String) throws -> T) throws -> T { try payload.decodeWire(decode) }
        func envelope() -> SessionEventEnvelope? { try? decode(SessionEventEnvelope.self) }
    }

    private struct AdmittedPayloadAdapter: PayloadAdapter {
        let payload: JSONValue
        func decode<T: Decodable>(_ type: T.Type) throws -> T { try payload.decode(type) }
        func decodeWire<T>(_ decode: (WireJSON, String) throws -> T) throws -> T { try payload.decodeWire(decode) }
        func envelope() -> SessionEventEnvelope? {
            guard case .object(let members) = payload,
                  case .string(let runtimeGeneration)? = members["runtimeGeneration"],
                  let eventSequence = members["eventSequence"]?.intValue,
                  let revision = members["revision"]?.intValue,
                  let data = members["data"] else { return nil }
            return SessionEventEnvelope(runtimeGeneration: runtimeGeneration, eventSequence: eventSequence, revision: revision, data: data)
        }
    }

    private static func admitsSnapshot(_ snapshot: SessionSnapshot) -> Bool {
        SessionSnapshotTranscriptAdmissionPolicy.admit(snapshot)
            && SessionSnapshotQueueAdmissionPolicy.admit(snapshot)
            && ExtensionPresentationPolicy.admit(snapshot.extensionPresentation)
            && ExtensionActivityAdmissionPolicy.admitsSnapshotFacts(snapshot)
    }

    private static func prepare(topic: String, adapter: some PayloadAdapter) -> GatewayEventPreparation {
        switch topic {
        case "session.summary":
            guard let update = try? adapter.decodeWire(SessionSummaryUpdate.decode), update.admitted else { return .none }
            return .sessionSummary(update)
        case "automation.changed":
            return (try? adapter.decode(AutomationChanged.self)).map(GatewayEventPreparation.automationChanged) ?? .none
        case "notification.inbox.changed":
            guard let change = try? adapter.decode(NotificationInboxChanged.self),
                  NotificationInboxAdmissionPolicy.admits(change) else { return .none }
            return .notificationInboxChanged(change)
        case "session.snapshot":
            guard let snapshot = try? adapter.decodeWire(SessionSnapshot.decode), admitsSnapshot(snapshot) else { return .none }
            return .sessionSnapshot(snapshot)
        case "session.rebaseline":
            guard let payload = try? adapter.decodeWire(RebaselinePayload.decode),
                  GatewayTokenAdmissionPolicy.admit(payload.subscriptionToken),
                  admitsSnapshot(payload.snapshot) else { return .none }
            return .sessionRebaseline(PreparedSessionRebaseline(snapshot: payload.snapshot, subscriptionToken: payload.subscriptionToken))
        case let topic where topic.hasPrefix("session.") && topic != "session.listChanged":
            guard let envelope = adapter.envelope() else { return .none }
            let preparedData: PreparedSessionEventData
            switch topic {
            case "session.configuration":
                if let value = envelope.data.objectValue?["configurationBlocker"],
                   let blocker = try? value.decodeWire({ v, p in try wNullable(v) { try SessionConfigurationBlocker.decode($0, p) } }) {
                    preparedData = .configuration(blocker.value)
                }
                else { preparedData = .invalid }
            case "session.progress":
                if let message = envelope.data.objectValue?["message"], message != .null,
                   let item = try? message.decodeWire(TranscriptItem.decode),
                   SessionSnapshotTranscriptAdmissionPolicy.admitsItem(item) {
                    preparedData = .progress(item)
                }
                else { preparedData = .invalid }
            case "session.compaction":
                if let value = envelope.data.objectValue?["item"], value != .null,
                   let item = try? value.decodeWire(TranscriptItem.decode), item.kind == .compaction,
                   SessionSnapshotTranscriptAdmissionPolicy.admitsItem(item) {
                    preparedData = .compaction(item)
                } else {
                    preparedData = .invalid
                }
            case "session.transcriptDelta":
                if let delta = try? envelope.data.decodeWire(SessionTranscriptDelta.validated),
                   delta.snapshot.runtimeGeneration == envelope.runtimeGeneration,
                   delta.snapshot.eventSequence == envelope.eventSequence,
                   delta.snapshot.revision == envelope.revision,
                   admitsSnapshot(delta.snapshot),
                   delta.replaced.map(\.item).allSatisfy(SessionSnapshotTranscriptAdmissionPolicy.admitsItem) {
                    preparedData = .transcriptDelta(delta)
                } else { preparedData = .invalid }
            case "session.toolProgress":
                if let tool = try? envelope.data.decodeWire(ToolExecutionState.decode),
                   ExtensionActivityAdmissionPolicy.admitsToolFacts(tool) { preparedData = .toolProgress(tool) }
                else { preparedData = .invalid }
            case "session.extensionActivity":
                if let delta = try? envelope.data.decodeWire(ExtensionActivityDelta.decode),
                   ExtensionActivityAdmissionPolicy.admitsDelta(delta) { preparedData = .extensionActivity(delta) }
                else { preparedData = .invalid }
            case "session.extensionPresentation":
                if let mutation = try? envelope.data.decodeWire(ExtensionPresentationMutation.decode),
                   ExtensionPresentationPolicy.admit(mutation) { preparedData = .extensionPresentation(mutation) }
                else { preparedData = .invalid }
            default: preparedData = .raw
            }
            return .sessionEvent(PreparedSessionEvent(envelope: envelope, data: preparedData))
        default: return .none
        }
    }
}

package enum GatewayInboundFrame: Decodable, Sendable, Equatable {
    case response(GatewayResponse)
    case event(GatewayEvent)
    case unsupported

    private enum CodingKeys: String, CodingKey { case type }

    package init(from decoder: Decoder) throws {
        guard let container = try? decoder.container(keyedBy: CodingKeys.self),
              let type = try? container.decode(String.self, forKey: .type) else {
            self = .unsupported
            return
        }
        switch type {
        case "response": self = .response(try GatewayResponse(from: decoder))
        case "event": self = .event(try GatewayEvent(from: decoder))
        default: self = .unsupported
        }
    }

    init?(admitted data: Data) {
        guard case .object(let frame)? = JSONValue.admitted(data, limits: .gateway),
              case .string(let type)? = frame["type"] else { return nil }
        switch type {
        case "event":
            guard case .string(let topic)? = frame["topic"], let payload = frame["payload"],
                  let sessionId = Self.optional(frame["sessionId"], \.stringValue) else { return nil }
            self = .event(GatewayEvent(type: type, topic: topic, sessionId: sessionId, admittedPayload: payload))
        case "response":
            guard case .string(let id)? = frame["id"], case .bool(let ok)? = frame["ok"],
                  let result = Self.optional(frame["result"], { $0 }),
                  let error = Self.optional(frame["error"], Self.failure) else { return nil }
            self = .response(GatewayResponse(type: type, id: id, ok: ok, result: result, error: error))
        default: self = .unsupported
        }
    }

    private static func failure(_ value: JSONValue) -> GatewayFailure? {
        guard case .object(let members) = value,
              case .string(let code)? = members["code"], case .string(let message)? = members["message"],
              case .bool(let retryable)? = members["retryable"],
              let details = optional(members["details"], { $0 }) else { return nil }
        return GatewayFailure(code: code, message: message, retryable: retryable, details: details)
    }

    private static func optional<T>(_ value: JSONValue?, _ transform: (JSONValue) -> T?) -> T?? {
        guard let value, value != .null else { return .some(nil) }
        return transform(value).map { .some($0) }
    }
}

package enum GatewayFramePolicy {
    static let maximumInboundBytes = 1_048_576

    static func validateInboundBytes(_ data: Data) throws {
        guard data.count <= maximumInboundBytes else {
            throw GatewayFailure(
                code: "frame_too_large",
                message: "The Mac sent a Gateway frame larger than the supported protocol limit.",
                retryable: true,
                details: nil
            )
        }
    }
}

package enum GatewayTokenAdmissionPolicy {
    static let maximumUTF8Bytes = 200

    package static func admit(_ token: String) -> Bool {
        !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && token.utf8.count <= maximumUTF8Bytes
            && !token.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    }
}
package struct GatewayEventDelivery: Sendable, Equatable {
    package let connectionID: Int
    package let event: GatewayEvent

    package init(connectionID: Int, event: GatewayEvent) {
        self.connectionID = connectionID
        self.event = event
    }
}

package struct GatewayConnectionAdmission: Equatable, Sendable {
    let connectionID: Int?

    package init(connectionID: Int?) {
        self.connectionID = connectionID
    }
}

package struct GatewayConnectionIdentity: Sendable, Equatable {
    package let id: Int
    package let info: GatewayInfo
    package let gatewayConnectionID: String?

    package init(id: Int, info: GatewayInfo, gatewayConnectionID: String?) {
        self.id = id
        self.info = info
        self.gatewayConnectionID = gatewayConnectionID
    }
}

package struct GatewayHello: Decodable, Sendable {
    package let type: String
    package let gatewayVersion: String
    package let piVersion: String
    package let protocolVersion: Int
    package let minProtocolVersion: Int
    let machineId: String
    let machineGroupID: String?
    let machineName: String
    let capabilities: [String]
    let limits: GatewayLimits
    package let gatewayChannel: String
    let sourceRevision: String?
    let buildFingerprint: String?
    let runtimeEpoch: String?
    let pushRegistrationRevision: String?
    let connectionId: String?
    let lanEndpoints: [GatewayLanEndpoint]
    let lanPin: String?

    private enum CodingKeys: String, CodingKey {
        case type, gatewayVersion, piVersion, protocolVersion, minProtocolVersion,
             machineId, machineGroupID, machineName, capabilities, gatewayChannel,
             sourceRevision, buildFingerprint, runtimeEpoch, pushRegistrationRevision, connectionId,
             lanEndpoints, lanPin, limits
    }

    package init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decode(String.self, forKey: .type)
        gatewayVersion = try values.decode(String.self, forKey: .gatewayVersion)
        piVersion = try values.decode(String.self, forKey: .piVersion)
        protocolVersion = try values.decode(Int.self, forKey: .protocolVersion)
        minProtocolVersion = try values.decode(Int.self, forKey: .minProtocolVersion)
        machineId = try values.decode(String.self, forKey: .machineId)
        machineGroupID = try values.decodeIfPresent(String.self, forKey: .machineGroupID)
        machineName = try values.decode(String.self, forKey: .machineName)
        capabilities = try values.decode([String].self, forKey: .capabilities)
        limits = try values.decode(JSONValue.self, forKey: .limits).decodeWire(GatewayLimits.decode)
        gatewayChannel = try GatewayChannelPolicy.admit(values.decode(String.self, forKey: .gatewayChannel))
        sourceRevision = try values.decodeIfPresent(String.self, forKey: .sourceRevision)
        buildFingerprint = try values.decodeIfPresent(String.self, forKey: .buildFingerprint)
        runtimeEpoch = try values.decodeIfPresent(String.self, forKey: .runtimeEpoch)
        pushRegistrationRevision = try values.decodeIfPresent(String.self, forKey: .pushRegistrationRevision)
        connectionId = try values.decodeIfPresent(String.self, forKey: .connectionId)
        lanEndpoints = GatewayLanEndpoint.sanitized(
            (try? values.decodeIfPresent([GatewayLanEndpoint].self, forKey: .lanEndpoints)) ?? nil
        )
        let pin: String? = (try? values.decodeIfPresent(String.self, forKey: .lanPin)) ?? nil
        lanPin = pin.flatMap(GatewayLanPin.admit)
    }

    package var info: GatewayInfo {
        GatewayInfo(
            gatewayVersion: gatewayVersion,
            piVersion: piVersion,
            protocolVersion: protocolVersion,
            minProtocolVersion: minProtocolVersion,
            machineId: machineId,
            machineGroupID: machineGroupID,
            machineName: machineName,
            capabilities: capabilities,
            limits: limits,
            gatewayChannel: gatewayChannel,
            sourceRevision: sourceRevision,
            buildFingerprint: buildFingerprint,
            runtimeEpoch: runtimeEpoch,
            pushRegistrationRevision: pushRegistrationRevision,
            lanEndpoints: lanEndpoints,
            lanPin: lanPin
        )
    }
}

package struct EmptyParams: Codable, Sendable {
    package init() {}
}

package struct GatewaySessionTranscriptPage: Sendable {
    package let items: [TranscriptItem]
    package let start: Int
    package let end: Int?
    package let total: Int
    package let nextEntryId: String?
    package let runtimeGeneration: String?
    package let leafEntryId: String?
    package let leafEntryIdPresent: Bool
    package let forkBoundary: TranscriptForkBoundary?

    package static func decode(_ v: WireJSON, _ p: String) throws -> Self {
        let o = try wObj(v, p)
        func required(_ key: String) throws -> WireJSON {
            guard let value = o.value(key), value != .null else { throw WireError(path: p + "." + key, message: "missing") }
            return value
        }
        func optional<T>(_ key: String, _ decode: (WireJSON, String) throws -> T) throws -> T? {
            guard let value = o.value(key), value != .null else { return nil }
            return try decode(value, p + "." + key)
        }
        let integer = { (value: WireJSON, path: String) in try wInt(value, path, nat: false) }
        let page = Self(
            items: try wSeq(required("items"), p + ".items", TranscriptItem.decode),
            start: try integer(required("start"), p + ".start"),
            end: try optional("end", integer),
            total: try integer(required("total"), p + ".total"),
            nextEntryId: try optional("nextEntryId", wStr),
            runtimeGeneration: try optional("runtimeGeneration", wStr),
            leafEntryId: try optional("leafEntryId", wStr),
            leafEntryIdPresent: o.value("leafEntryId") != nil,
            forkBoundary: try optional("forkBoundary", TranscriptForkBoundary.decode)
        )
        guard page.items.allSatisfy(\.admitted), page.forkBoundary?.admitted ?? true else {
            throw WireError(path: p + ".items", message: "Invalid transcript page")
        }
        return page
    }
}

package struct GatewaySessionOpenResponse: Sendable {
    package let session: SessionSnapshot
    package let syncToken: String
    package let subscriptionToken: String
    package let completionRevision: Int

    package static func decode(_ v: WireJSON, _ p: String, base: SessionSnapshot?) throws -> Self {
        let o = try wObj(v, p)
        func field(_ key: String) throws -> WireJSON {
            guard let value = o.value(key) else { throw WireError(path: p + "." + key, message: "missing") }
            return value
        }
        let session: SessionSnapshot
        if let value = o.value("transcriptDelta") {
            let delta = try SessionTranscriptDelta.validated(value, p + ".transcriptDelta")
            guard delta.replaced.map(\.item).allSatisfy(SessionSnapshotTranscriptAdmissionPolicy.admitsItem),
                  let base, let rebuilt = delta.applied(to: base) else {
                throw WireError(path: p + ".transcriptDelta", message: "does not extend the offered transcript")
            }
            session = rebuilt
        } else {
            session = try SessionSnapshot.decode(try field("session"), p + ".session")
        }
        func invalid(_ key: String, _ message: String) -> WireError {
            WireError(path: p + ".session." + key, message: message)
        }
        guard SessionSnapshotTranscriptAdmissionPolicy.admit(session) else {
            throw invalid("transcript", "Invalid transcript snapshot")
        }
        guard ExtensionPresentationPolicy.admit(session.extensionPresentation) else {
            throw invalid("extensionPresentation", "Invalid extension presentation snapshot")
        }
        guard ExtensionActivityAdmissionPolicy.admitsSnapshotFacts(session) else {
            throw invalid("extensionActivities", "Invalid extension activity snapshot")
        }
        let syncToken = try wStr(try field("syncToken"), p + ".syncToken")
        let subscriptionToken = try wStr(try field("subscriptionToken"), p + ".subscriptionToken")
        let completionRevision = try o.value("completionRevision").map {
            try wInt($0, p + ".completionRevision", nat: true)
        } ?? 0
        guard GatewayTokenAdmissionPolicy.admit(syncToken) else {
            throw WireError(path: p + ".syncToken", message: "Invalid sync token")
        }
        guard GatewayTokenAdmissionPolicy.admit(subscriptionToken) else {
            throw WireError(path: p + ".subscriptionToken", message: "Invalid subscription token")
        }
        return Self(session: session, syncToken: syncToken, subscriptionToken: subscriptionToken,
                    completionRevision: completionRevision)
    }
}
