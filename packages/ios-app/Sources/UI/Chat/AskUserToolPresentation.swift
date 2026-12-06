import SwiftUI
import TronMobileCore

typealias PendingExtensionInteractionPresenter = @MainActor @Sendable (ExtensionInteraction) -> Void

private struct PendingExtensionInteractionPresenterKey: EnvironmentKey {
    static let defaultValue: PendingExtensionInteractionPresenter? = nil
}

extension EnvironmentValues {
    var pendingExtensionInteractionPresenter: PendingExtensionInteractionPresenter? {
        get { self[PendingExtensionInteractionPresenterKey.self] }
        set { self[PendingExtensionInteractionPresenterKey.self] = newValue }
    }
}

enum PendingExtensionInteractionToolPresentation {
    @MainActor
    static func interaction(
        tools: [ChatToolDescriptor],
        sessionID: String,
        model: AppModel
    ) -> ExtensionInteraction? {
        interaction(
            tools: tools,
            pendingInteractions: model.authoritativeSnapshot(for: sessionID)?
                .extensionPresentation.pendingInteractions ?? []
        )
    }

    static func interaction(
        tools: [ChatToolDescriptor],
        pendingInteractions: [ExtensionInteraction]
    ) -> ExtensionInteraction? {
        guard !tools.isEmpty, !pendingInteractions.isEmpty else { return nil }

        let operationMatches = pendingInteractions.filter { interaction in
            guard let operationID = interaction.operationId else { return false }
            return tools.contains { tool in
                tool.isRunning
                    && toolOperationID(tool) == operationID
                    && (ownersMatch(interaction: interaction, tool: tool) || hostsNestedAskUserForm(interaction, tool))
                    && (interaction.method != .form || isAskUser(tool) || hostsNestedAskUserForm(interaction, tool))
            }
        }
        if operationMatches.count == 1 { return operationMatches[0] }
        guard operationMatches.isEmpty else { return nil }

        let askUserTools = tools.filter { tool in
            tool.isRunning && (isAskUser(tool) || tool.hostsRunningNestedAskUser)
        }
        guard askUserTools.count == 1, let tool = askUserTools.first else { return nil }
        let formMatches = pendingInteractions.filter { interaction in
            interaction.method == .form
                && (ownersMatch(interaction: interaction, tool: tool) || hostsNestedAskUserForm(interaction, tool))
        }
        return formMatches.count == 1 ? formMatches[0] : nil
    }

    private static func isAskUser(_ tool: ChatToolDescriptor) -> Bool {
        tool.toolName == "ask_user"
            && Self.isAskUserSource(tool.extensionOrigin?.owner?.source)
    }

    private static func hostsNestedAskUserForm(_ interaction: ExtensionInteraction, _ tool: ChatToolDescriptor) -> Bool {
        interaction.method == .form
            && tool.hostsRunningNestedAskUser
            && Self.isAskUserSource(interaction.owner?.source)
    }

    private static func toolOperationID(_ tool: ChatToolDescriptor) -> String? {
        guard let segment = tool.toolSegmentId,
              segment.hasPrefix("tool-segment:") else { return nil }
        let encoded = segment.dropFirst("tool-segment:".count)
        return try? JSONDecoder().decode(String.self, from: Data(encoded.utf8))
    }

    static let tronAskUserSource = "tron:ask-user.v1"

    private static func isAskUserSource(_ source: String?) -> Bool {
        source == tronAskUserSource || source == "npm:@zhushanwen/pi-ask-user@7.0.15"
    }

    private static func ownersMatch(
        interaction: ExtensionInteraction,
        tool: ChatToolDescriptor
    ) -> Bool {
        guard let interactionOwner = interaction.owner,
              let toolOwner = tool.extensionOrigin?.owner else { return false }
        return interactionOwner == toolOwner
    }
}
