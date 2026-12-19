import Network
import SwiftUI
import TronMobileCore

@MainActor
final class GatewayPathDiagnosticsObserver {
    private let monitor = NWPathMonitor()
    private let delivery = GatewayPathDiagnosticCoalescer()
    private let lanPermission = GatewayLanPermissionRecord()
    private let record: @MainActor @Sendable (String) -> Void
    private let pathHint: @MainActor @Sendable (Bool, String?) -> Void

    init(model: AppModel) {
        record = { [weak model] in model?.lifecycleRecordDiagnostic(event: "path.changed", message: $0) }
        pathHint = { [weak model] satisfied, signature in
            model?.lifecycleNotePathHint(satisfied: satisfied, signature: signature)
        }
        let lanPermission = self.lanPermission
        monitor.pathUpdateHandler = { [delivery, record, pathHint, lanPermission] path in
            GatewayNetworkPathSnapshot.shared.update(interfaces: Self.interfaces(path))
            lanPermission.update(systemDenied: Self.localNetworkDenied(path))
            Task { @MainActor in pathHint(path.status == .satisfied, Self.routeSignature(path)) }
            Self.offer(Self.facts(path), delivery: delivery, record: record)
        }
        monitor.start(queue: DispatchQueue(label: "tron.gateway.path-monitor"))
    }

    func setSceneActive(_ active: Bool) {
        delivery.setActive(active)
        if active {
            let path = monitor.currentPath
            lanPermission.update(systemDenied: Self.localNetworkDenied(path))
            pathHint(path.status == .satisfied, Self.routeSignature(path))
            Self.offer(Self.facts(path), delivery: delivery, record: record)
        }
    }

    private nonisolated static func localNetworkDenied(_ path: NWPath) -> Bool {
        path.unsatisfiedReason == .localNetworkDenied
    }

    private nonisolated static func offer(
        _ facts: String, delivery: GatewayPathDiagnosticCoalescer,
        record: @escaping @MainActor @Sendable (String) -> Void
    ) {
        guard delivery.offer(facts) else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(250))
            if let message = delivery.take(), !Task.isCancelled { record(message) }
        }
    }

    private nonisolated static func facts(_ path: NWPath) -> String {
        let status: String
        switch path.status {
        case .satisfied: status = "satisfied"
        case .unsatisfied: status = "unsatisfied"
        case .requiresConnection: status = "requires-connection"
        @unknown default: status = "unknown"
        }
        return "status=\(status) interfaces=\(interfaces(path)) expensive=\(path.isExpensive) constrained=\(path.isConstrained)"
    }

    private nonisolated static func interfaces(_ path: NWPath) -> String {
        let interfaces: [(NWInterface.InterfaceType, String)] = [
            (.wifi, "wifi"), (.cellular, "cellular"), (.wiredEthernet, "wired"), (.loopback, "loopback"), (.other, "other")
        ]
        let used = interfaces.filter { path.usesInterfaceType($0.0) }.map(\.1).joined(separator: ",")
        return used.isEmpty ? "unknown" : used
    }

    private nonisolated static func routeSignature(_ path: NWPath) -> String {
        interfaces(path)
    }

    deinit {
        delivery.setActive(false)
        monitor.cancel()
    }
}

@MainActor
final class ProductionSceneOwner: ObservableObject {
    let model: AppModel
    let appearance = AppearanceSettings.shared
    let backgroundCheckpoints = AppBackgroundCheckpointCoordinator()
    let pushNotifications: PushNotificationCoordinator
    let pendingShares = UserDefaultsPendingShareStore()
    let pathDiagnostics: GatewayPathDiagnosticsObserver

    init(model: AppModel) {
        self.model = model
        pushNotifications = PushNotificationCoordinator(log: model.appLog)
        pathDiagnostics = GatewayPathDiagnosticsObserver(model: model)
    }
}

struct ProductionSceneRoot: View {
    let owner: ProductionSceneOwner
    let pushDelegate: AppDelegate?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        SceneRootView(
            model: owner.model,
            colorScheme: owner.appearance.mode.colorScheme
        )
            .environment(owner.model)
            .environment(\.pushRegistrationRetryApproval, PushRegistrationRetryApproval(
                connection: { owner.model.pushRetryConnection },
                coordinator: owner.pushNotifications
            ))
            .tronPresentation()
            .preferredColorScheme(owner.appearance.mode.colorScheme)
            .task {
                owner.pathDiagnostics.setSceneActive(scenePhase == .active)
                configurePushNotifications()
                await owner.model.start(scenePhase: appScenePhase(scenePhase))
                await reconcilePushNotifications()
                await owner.pushNotifications.logDeliveredFallbacks()
            }
            .onChange(of: owner.model.connectionState) { old, new in
                Task {
                    await owner.model.appLog.recordCausal(
                        name: "connection.state-changed", outcome: String(describing: new),
                        connectionID: owner.model.diagnosticConnectionID,
                        details: "old=\(old) new=\(new) gatewayEpoch=\(owner.model.gatewayInfo?.runtimeEpoch ?? "unknown")"
                    )
                    await reconcilePushNotifications()
                    await owner.model.announceDeviceCapabilities()
                }
            }
            .onChange(of: owner.model.profileRevision) { _, _ in
                Task { await reconcilePushNotifications() }
            }
            .onChange(of: AppLocalBehaviorSettings.shared.pushPreviewsEnabled) { _, _ in
                Task { await reconcilePushNotifications() }
            }
            .onOpenURL { url in
                if url.scheme == "tron", url.host == "device-result" {
                    Task { _ = await owner.model.deviceHost.callback(url) }
                } else if let invitation = PairingInvitationParser.parse(url) {
                    Task {
                        await owner.model.appLog.recordCausal(name: "pairing.link", outcome: "received")
                        do { try await owner.model.pair(invitation) }
                        catch is CancellationError {
                            await owner.model.appLog.recordCausal(name: "pairing.link", outcome: "cancelled", level: "warning")
                        }
                        catch { owner.model.presentError(error) }
                    }
                } else if url.scheme == "tron", url.host == "pair" {
                    Task { await owner.model.appLog.recordCausal(name: "pairing.link", outcome: "unparsed", level: "warning") }
                } else if url.host == "share",
                          let shared = owner.pendingShares.load()?.buildSharePrompt(),
                          let target = owner.model.mountedPresentationTarget {
                    Task {
                        do {
                            try await owner.model.sendSharedContent(shared.prompt, target: target)
                            owner.pendingShares.clear()
                        } catch is CancellationError {
                            return
                        } catch {
                            owner.model.presentError(error)
                        }
                    }
                }
            }
            .onChange(of: scenePhase) { _, phase in
                switch appScenePhase(phase) {
                case .active:
                    owner.pathDiagnostics.setSceneActive(true)
                    Task {
                        await reconcilePushNotifications()
                        await owner.pushNotifications.logDeliveredFallbacks()
                    }
                    owner.model.becameActive()
                case .inactive:
                    owner.pathDiagnostics.setSceneActive(false)
                    owner.model.becameInactive()
                case .background:
                    owner.pathDiagnostics.setSceneActive(false)
                    owner.backgroundCheckpoints.retain(owner.model.enteredBackground())
                }
            }
    }

    @MainActor
    private func configurePushNotifications() {
        guard let pushDelegate else { return }
        pushDelegate.onDeviceToken = { [pushNotifications = owner.pushNotifications] token in
            pushNotifications.receiveDeviceToken(token)
        }
        pushDelegate.onRegistrationFailure = { [pushNotifications = owner.pushNotifications] in
            pushNotifications.receiveRegistrationFailure()
        }
        pushDelegate.admitsForegroundNotification = { [model = owner.model] sessionID in
            model.admitsForegroundNotification(sessionID: sessionID)
        }
        pushDelegate.installNotificationTapHandler { [model = owner.model] tap in
            model.requestPushNavigation(tap)
        }
    }

    @MainActor
    private func appScenePhase(_ phase: ScenePhase) -> AppModel.AppScenePhase {
        switch phase {
        case .active: .active
        case .inactive: .inactive
        case .background: .background
        @unknown default: .inactive
        }
    }

    @MainActor
    private func reconcilePushNotifications() async {
        await owner.pushNotifications.reconcile(
            profile: owner.model.profiles.selected,
            connected: owner.model.connectionState == .connected,
            gatewayRuntimeEpoch: owner.model.gatewayInfo?.runtimeEpoch,
            pushRegistrationRevision: owner.model.gatewayInfo?.pushRegistrationRevision,
            previewsEnabled: AppLocalBehaviorSettings.shared.pushPreviewsEnabled,
            client: owner.model.client
        )
    }
}
