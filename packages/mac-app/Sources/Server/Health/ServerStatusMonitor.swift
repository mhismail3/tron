import Foundation

enum StableProbe: Equatable, Sendable {
    case admitted(StableGatewayObserver.Admission)
    case refused(StableGatewayObserver.Refusal, selected: GatewayPayloadValidationResult?)
}

actor StableProbeCache {
    enum Mode: Sendable {
        case reusable
        case explicit
    }

    private let runtimeFence: @Sendable () async -> StableGatewayObserver.RuntimeFence?
    private let fullProbe: @Sendable (ServerPingInfo) async -> StableProbe
    private var entry: (fence: StableGatewayObserver.RuntimeFence, admission: StableGatewayObserver.Admission)?

    init(
        runtimeFence: @escaping @Sendable () async -> StableGatewayObserver.RuntimeFence?,
        fullProbe: @escaping @Sendable (ServerPingInfo) async -> StableProbe
    ) {
        self.runtimeFence = runtimeFence
        self.fullProbe = fullProbe
    }

    func probe(info: ServerPingInfo, mode: Mode) async -> StableProbe {
        guard let fence = await runtimeFence() else {
            let probe = await fullProbe(info)
            if case .refused = probe { entry = nil }
            return probe
        }
        if mode == .reusable, let entry, entry.fence == fence, entry.admission.info == info {
            return .admitted(Self.republished(entry.admission, uptime: fence.process.elapsedTime))
        }
        let probe = await fullProbe(info)
        switch probe {
        case .admitted(let admission): entry = (fence, admission)
        case .refused: entry = nil
        }
        return probe
    }

    private static func republished(
        _ admission: StableGatewayObserver.Admission,
        uptime: String
    ) -> StableGatewayObserver.Admission {
        StableGatewayObserver.Admission(
            processID: admission.processID,
            uptime: uptime,
            payload: admission.payload,
            info: admission.info
        )
    }
}

enum ServerStatusObservation: Sendable {
    case snapshot(ServerStatusSnapshot)
    case draining(Bool)
}

struct ServerStatusMonitor: Sendable {
    static let reconcileInterval: TimeInterval = 300
    static let reconnectInterval: TimeInterval = 10
    static let restartGrace: Int64 = 60

    private let setup: EnvironmentSetup
    private let probeCache: StableProbeCache

    init(
        setup: EnvironmentSetup,
        runtimeFence: (@Sendable () async -> StableGatewayObserver.RuntimeFence?)? = nil
    ) {
        self.setup = setup
        self.probeCache = StableProbeCache(
            runtimeFence: runtimeFence ?? {
                await StableGatewayObserver.RuntimeFence.read(
                    label: setup.launchAgentLabel,
                    store: GatewayPayloadStore(home: setup.tronHome, channel: setup.profile.channel),
                    bundledPayloadRoot: TronPaths.gatewayPayloadRoot
                )
            },
            fullProbe: { info in await ServerStatusMonitor.fullProbe(setup: setup, info: info) }
        )
    }

    func observations() -> AsyncStream<ServerStatusObservation> {
        let setup = self.setup
        let probeCache = self.probeCache
        return AsyncStream(bufferingPolicy: .bufferingNewest(8)) { continuation in
            let task = Task {
                await ServerStatusMonitor.run(setup: setup, probeCache: probeCache, continuation: continuation)
                continuation.finish()
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    func explicitSnapshot() async -> ServerStatusSnapshot {
        await ServerStatusMonitor.singleSnapshot(
            setup: setup, probeCache: probeCache, probeMode: .explicit
        )
    }

    private static func run(
        setup: EnvironmentSetup,
        probeCache: StableProbeCache,
        continuation: AsyncStream<ServerStatusObservation>.Continuation
    ) async {
        var nextLaunchdProbe = ContinuousClock.now
        while !Task.isCancelled {
            switch await setup.openStatusSocket(setup.readBearerToken()) {
            case .open(let info, let connection):
                let base = await snapshot(for: .success(info), setup: setup, probeCache: probeCache, probeMode: .reusable)
                guard !Task.isCancelled else { connection.close(); return }
                let stopping = await follow(connection, base: base, continuation: continuation)
                connection.close()
                nextLaunchdProbe = ContinuousClock.now.advanced(by: .seconds(stopping ? restartGrace : 0))
            case .closed(let result):
                let now = ContinuousClock.now
                if result == .unauthorized || now >= nextLaunchdProbe {
                    if result != .unauthorized { nextLaunchdProbe = now.advanced(by: .seconds(Int64(reconcileInterval))) }
                    let snapshot = await snapshot(for: result, setup: setup, probeCache: probeCache, probeMode: .reusable)
                    guard !Task.isCancelled else { return }
                    continuation.yield(.snapshot(snapshot))
                }
            }
            guard await pause(reconnectInterval) else { return }
        }
    }

    private static func pause(_ interval: TimeInterval) async -> Bool {
        do {
            try await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
            return true
        } catch {
            return false
        }
    }

    private static func follow(
        _ connection: GatewayWebSocketTransport.Connection,
        base: ServerStatusSnapshot,
        continuation: AsyncStream<ServerStatusObservation>.Continuation
    ) async -> Bool {
        let deadline = GatewayWebSocketTransport.Deadline(timeout: reconcileInterval)
        let request: [String: Any] = ["type": "request", "id": drainRequestID, "method": "gateway.drain.status", "params": [:]]
        guard (try? await connection.send(jsonObject: request, deadline: deadline)) != nil else { return false }
        var seeded = base
        var published = false
        while let data = try? await connection.receiveData(deadline: deadline) {
            switch statusFrame(data: data) {
            case .stopping:
                return true
            case .drainStatus(let draining):
                guard !published else { continue }
                seeded.draining = draining
                published = true
                continuation.yield(.snapshot(seeded))
            case .draining(let draining):
                if published {
                    continuation.yield(.draining(draining))
                } else {
                    seeded.draining = draining
                }
            case .ignore:
                continue
            }
        }
        return false
    }

    static let drainRequestID = "mac-drain-status"

    enum StatusFrame: Equatable {
        case drainStatus(Bool)
        case draining(Bool)
        case stopping
        case ignore
    }

    static func statusFrame(data: Data) -> StatusFrame {
        guard let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .ignore }
        if frame["type"] as? String == "response", frame["id"] as? String == drainRequestID {
            guard frame["ok"] as? Bool == true,
                  let draining = draining(phase: (frame["result"] as? [String: Any])?["phase"]) else { return .drainStatus(false) }
            return .drainStatus(draining)
        }
        guard frame["type"] as? String == "event" else { return .ignore }
        switch frame["topic"] as? String {
        case "system.stopping":
            return .stopping
        case "system.status":
            return draining(phase: (frame["payload"] as? [String: Any])?["drainPhase"]).map(StatusFrame.draining) ?? .ignore
        default:
            return .ignore
        }
    }

    private static func draining(phase: Any?) -> Bool? {
        switch phase as? String {
        case "preparing", "waiting", "complete": return true
        case "idle", "failed": return false
        default: return nil
        }
    }

    static func singleSnapshot(
        setup: EnvironmentSetup,
        probeCache: StableProbeCache? = nil,
        probeMode: StableProbeCache.Mode = .reusable
    ) async -> ServerStatusSnapshot {
        guard !Task.isCancelled else { return ServerStatusSnapshot(state: .checking) }
        let token = setup.readBearerToken()
        if setup.profile == .debug {
            switch await setup.observeDebugGateway(token) {
            case .admitted(let admission):
                guard !Task.isCancelled else { return ServerStatusSnapshot(state: .checking) }
                return ServerStatusSnapshot(
                    state: .running(version: admission.info.version, port: setup.serverPort),
                    tailscaleIP: admission.pairingTransportAvailable ? admission.transportHost : nil,
                    processID: admission.processID,
                    uptime: admission.uptime,
                    debugAdmission: admission
                )
            case .unauthorized:
                return ServerStatusSnapshot(state: .unauthorized)
            case .unavailable:
                return ServerStatusSnapshot(state: .paused)
            }
        }
        return await snapshot(for: await setup.pingServer(token), setup: setup, probeCache: probeCache, probeMode: probeMode)
    }

    private static func snapshot(
        for result: ServerPingResult,
        setup: EnvironmentSetup,
        probeCache: StableProbeCache?,
        probeMode: StableProbeCache.Mode
    ) async -> ServerStatusSnapshot {
        guard !Task.isCancelled else { return ServerStatusSnapshot(state: .checking) }
        switch result {
        case .success(let info):
            let probe: StableProbe
            if let probeCache {
                probe = await probeCache.probe(info: info, mode: probeMode)
            } else {
                probe = await fullProbe(setup: setup, info: info)
            }
            guard !Task.isCancelled else { return ServerStatusSnapshot(state: .checking) }
            let installationState: ServerStatusState
            let processID: Int?
            let uptime: String?
            switch probe {
            case .admitted(let admission):
                installationState = .running(version: info.version, port: setup.serverPort)
                processID = admission.processID
                uptime = admission.uptime
            case .refused(let refusal, let selected):
                processID = nil
                uptime = nil
                if setup.profile.channel == "stable",
                   let running = info.buildFingerprint,
                   let selected,
                   running != selected.manifest.payloadFingerprint {
                    installationState = .updateIncomplete(
                        running: String(running.prefix(12)), selected: selected.manifest.version
                    )
                } else {
                    installationState = .needsRepair(
                        version: info.version,
                        port: setup.serverPort,
                        reason: "Stable admission refused: \(refusal.rawValue)"
                    )
                }
            }
            return ServerStatusSnapshot(
                state: installationState,
                tailscaleIP: setup.readTailscaleIPFromSettings(),
                processID: processID,
                uptime: uptime
            )
        case .unauthorized:
            return ServerStatusSnapshot(
                state: .unauthorized,
                tailscaleIP: setup.readTailscaleIPFromSettings()
            )
        case .unreachable:
            return await launchdStateSnapshot(setup: setup, reason: "unreachable")
        case .timeout:
            return await launchdStateSnapshot(setup: setup, reason: "timeout")
        case .malformedResponse:
            return await launchdStateSnapshot(setup: setup, reason: "malformed response")
        }
    }

    static func fullProbe(setup: EnvironmentSetup, info: ServerPingInfo) async -> StableProbe {
        let refusal: StableGatewayObserver.Refusal
        switch await setup.admitStableRuntime(info) {
        case .success(let admission): return .admitted(admission)
        case .failure(let refused): refusal = refused
        }
        guard setup.profile.channel == "stable", info.buildFingerprint != nil else {
            return .refused(refusal, selected: nil)
        }
        let store = GatewayPayloadStore(home: setup.tronHome, channel: setup.profile.channel)
        guard case .success(let selected) = GatewayPayloadValidator.validateSelection(store: store) else {
            return .refused(refusal, selected: nil)
        }
        return .refused(refusal, selected: selected)
    }

    private static func launchdStateSnapshot(setup: EnvironmentSetup, reason: String) async -> ServerStatusSnapshot {
        let isLoaded = await setup.launchAgentManager.isLoaded(label: setup.launchAgentLabel)
        guard !Task.isCancelled else { return ServerStatusSnapshot(state: .checking) }
        return ServerStatusSnapshot(
            state: isLoaded == false ? .paused : .failed(reason: reason),
            tailscaleIP: setup.readTailscaleIPFromSettings()
        )
    }
}
