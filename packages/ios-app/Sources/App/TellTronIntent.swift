import AppIntents
import Foundation
import TronMobileCore

struct TellTronFailure: Error, CustomLocalizedStringResourceConvertible {
    let message: String
    var localizedStringResource: LocalizedStringResource { LocalizedStringResource(stringLiteral: message) }
}

struct TellTronIntent: AppIntent {
    static let title: LocalizedStringResource = "Tell Tron"
    static let description = IntentDescription("Send an event and its details to Tron Home on your Mac. Use it as the action of a Shortcuts automation, for example When I get a notification.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Event", description: "What happened, for example the app whose notification arrived.")
    var event: String

    @Parameter(title: "Details", description: "Optional text, for example the notification's title and body.")
    var details: String?

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value: try await TellTron.send(event: event, payload: details))
    }
}

@MainActor
enum TellTron {
    static let deadline: Duration = .seconds(25)

    static func send(event: String, payload: String?, profiles: GatewayProfileStore = GatewayProfileStore(),
                     client: GatewayClient = GatewayClient(), deadline: Duration = deadline) async throws -> String {
        guard let profile = profiles.selected, let token = try? profiles.token(for: profile) else {
            throw TellTronFailure(message: "Tron is not paired with a Mac on this iPhone.")
        }
        do {
            let eventID = try await withThrowingTaskGroup(of: String.self) { group in
                group.addTask { try await deliver(client: client, profile: profile, token: token, event: event, payload: payload) }
                group.addTask {
                    try await Task.sleep(for: deadline)
                    throw TellTronFailure(message: "Tron's Mac did not confirm within \(deadline.components.seconds) seconds; the event may or may not have reached Home. Nothing is queued on this iPhone.")
                }
                defer { group.cancelAll() }
                return try await group.next()!
            }
            await client.close()
            return eventID
        } catch {
            await client.close()
            if let failure = error as? TellTronFailure { throw failure }
            throw TellTronFailure(message: "Tron could not deliver this event: \((error as? GatewayFailure)?.message ?? error.localizedDescription)")
        }
    }

    private static func deliver(client: GatewayClient, profile: GatewayProfile, token: String, event: String, payload: String?) async throws -> String {
        let connection = try await client.connectForLifecycle(profile: profile, token: token)
        try await client.activateEvents(connectionID: connection.id)
        guard connection.info.capabilities.contains("device.v1") else {
            throw TellTronFailure(message: "The Tron Gateway on your Mac is too old to receive iPhone events.")
        }
        var params: [String: JSONValue] = ["commandId": .string(UUID().uuidString.lowercased()), "event": .string(event)]
        if let payload, !payload.isEmpty { params["payload"] = .string(payload) }
        let accepted = try await client.requestValue("device.event", JSONValue.object(params))
        return accepted.objectValue?["eventId"]?.stringValue ?? ""
    }
}
