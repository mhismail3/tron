#if HOSTED_TEST
import SwiftUI
import TronMobileCore

@MainActor
struct HostedSessionConfigurationFixture: View {
    @State private var model: AppModel
    @State private var ready = false
    @State private var presented = false
    @State private var deliveredSupersededReceipt = false
    @State private var decisionState = "none"
    @State private var subagent: SessionProcessActivity?
    @State private var subagentFinished = false
    @State private var subagentLeases = ""
    @State private var error: String?
    @State private var modelRequests = 0
    @State private var presentationActivity = PresentationActivityCoordinator()
    private let socket: HostedSessionConfigurationSocket
    private let profile: GatewayProfile
    private let snapshot: SessionSnapshot

    init() {
        let store = AutomationFixtureProfileStore()
        let profiles = GatewayProfileStore(metadata: store, tokens: store)
        profile = GatewayProfile(id: "configuration-fixture", label: "Fixture", host: "gateway.test", port: 9847,
            machineId: "fixture-machine", deviceId: "fixture-device")
        try! profiles.save(profile, token: "fixture-token")
        snapshot = SessionSnapshot(
            sessionId: "configuration-fixture", runtimeGeneration: "fixture-runtime", revision: 1, eventSequence: 1,
            phase: .running, acceptsQueuedPrompts: true, configurationBlocker: .nonNull(.running), name: "Configuration fixture", cwd: "/workspace",
            parentSessionId: nil, model: ModelRef(provider: "fixture", id: "model"),
            thinkingLevel: "off", availableThinkingLevels: ["off", "high"], contextUsage: HostedManageSessionReview.contextUsage,
            stats: SessionStats(userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
                tokens: .init(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0), latestCacheHitRate: nil, cost: 0),
            queueRevision: 0, queuedItems: [], automaticCompactionEnabled: true, transcript: [], transcriptStart: 0,
            transcriptTotal: 0, streaming: nil, leafEntryId: HostedLargeHistory.enabled ? HostedLargeHistory.leafID : nil, operation: nil, retry: nil, toolExecutions: [], liveActivityRevision: 0, extensionActivityAsOf: "2026-01-01T00:00:00.000Z",
            extensionPresentation: ExtensionPresentationState(version: .v3, hostEpoch: "fixture-host", revision: 1,
                capabilities: [], diagnostics: [], semanticState: .init(statuses: WireMap([]), statusOwners: WireMap([]), working: .init(visible: false, indicator: .init(kind: .default_, frames: [])),
                    hiddenThinkingLabel: nil, widgets: [], title: nil, toolsExpanded: false, editorRevision: 0, editorText: ""),
                surfaces: [], pendingInteractions: []), diagnostics: [])
        socket = HostedSessionConfigurationSocket(snapshot: snapshot)
        _model = State(initialValue: AppModel(client: GatewayClient(socketFactory: GatewaySocketFactory { [socket] _ in socket }),
            profiles: profiles,
            cache: SnapshotCache(root: FileManager.default.temporaryDirectory.appending(path: "session-configuration-fixture"))))
    }

    var body: some View {
        NavigationStack {
            if ready {
                Button("Manage running session") {
                    presented = true
                    Task { await socket.streamRunningRebaselines() }
                }
                Button("Stop session") {
                    Task {
                        await model.abort(sessionID: snapshot.sessionId)
                        presented = true
                    }
                }
                if HostedSubagentTranscript.enabled {
                    Button("Open subagent") { subagent = HostedSubagentTranscript.activity(finished: subagentFinished) }
                    Button("Finish subagent") { subagentFinished = true }
                    Button("Hold subagent opens") { Task { await socket.holdSubagentOpens() } }
                    Button("Release subagent opens") { Task { try? await socket.releaseSubagentOpens() } }
                    Text(subagentLeases).accessibilityIdentifier("fixture.subagent-leases")
                }
            } else if let error { Text(error) }
        }
        .tronManagedSheet(isPresented: $presented, identity: "session-configuration") {
            SessionContextSheet(sessionID: snapshot.sessionId, onForkCreated: { _ in })
                .safeAreaInset(edge: .bottom) {
                    if !HostedManageSessionReview.enabled { probes }
                }
        }
        .tronManagedSheet(item: $subagent, identity: { "fixture.subagent.\($0.id)" }) { process in
            ReadOnlySubagentSessionSheet(parentSessionID: snapshot.sessionId, process: process)
        }
        .environment(model)
        .environment(\.tronPresentationActivityCoordinator, presentationActivity)
        .background {
            InAppNoticeWindowInstaller(model: model, colorScheme: .light, presentationActivity: presentationActivity)
                .frame(width: 0, height: 0).allowsHitTesting(false)
            if HostedSessionConfigurationSocket.gatesModelReceipts {
                HostedReceiptGateWindowInstaller { [socket] in Task { await socket.releaseModelReceipt() } }
                    .frame(width: 0, height: 0)
            }
        }
        .preferredColorScheme(HostedLaunch.arguments.contains("dark") ? .dark : .light)
        .tronPresentation()
        .task {
            do {
                try await model.connectHostedGateway(profile: profile, token: "fixture-token")
                model.invalidateHostedPendingPresentation()
                model.installHostedSubscribedSnapshot(snapshot)
                let catalog = HostedSessionConfigurationSocket.models
                model.installHostedProviderCatalog(ProviderCatalog(providers: [], models: catalog), for: .session(id: snapshot.sessionId))
                ready = true
            } catch { self.error = String(describing: error) }
        }
        .task {
            while !Task.isCancelled {
                decisionState = await socket.decisionSummary()
                subagentLeases = await socket.subagentLeaseSummary()
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
    }

    private var probes: some View {
        VStack {
            Button("Release terminal settlement") { Task { try? await socket.releaseSettlement() } }
            Button("Complete superseded thinking") {
                Task { deliveredSupersededReceipt = (try? await socket.completeSupersededThinking()) == true }
            }
            if deliveredSupersededReceipt { Text("Superseded receipt delivered") }
            Text("decisions:\(decisionState)").accessibilityIdentifier("fixture.session-settings-decisions")
            Text("Model requests: \(modelRequests)").accessibilityIdentifier("fixture.model-requests")
        }
        .dynamicTypeSize(.large)
        .task {
            for await count in socket.modelRequestCounts {
                modelRequests = count
            }
        }.padding()
    }
}

private actor HostedSessionConfigurationSocket: GatewaySocketConnection {
    static let models = try! ModelPage.decode(wParse(#"{"models":[{"provider":"fixture","providerName":"Fixture","id":"model","name":"Fixture Model","latest":false,"reasoning":true,"input":["text"],"contextWindow":200000,"maxTokens":32000,"available":true,"releaseDate":"2026-01-01"},{"provider":"fixture","providerName":"Fixture","id":"alternative","name":"Alternative Model","latest":false,"reasoning":true,"input":["text"],"contextWindow":200000,"maxTokens":32000,"available":true,"releaseDate":"2026-01-02"}]}"#)).models
    private var bookmarkLabel: String?
    private var snapshot: SessionSnapshot
    private var hello = true
    private var receiver: CheckedContinuation<Data, Error>?
    private var pending: [Data] = []
    private var closed = false
    private var pendingThinking: (id: String, revision: Int)?
    private var modelRequests = 0
    private var modelDelivery: Task<Void, Error>?
    nonisolated static var gatesModelReceipts: Bool {
        HostedLaunch.arguments.contains { $0.hasPrefix("-model-ack-") }
    }
    private var modelReceiptGate: CheckedContinuation<Void, Never>?
    private var releasedModelReceipts = 0
    nonisolated let modelRequestCounts: AsyncStream<Int>
    private let modelRequestContinuation: AsyncStream<Int>.Continuation
    private var decisions: [String] = []
    private var subagentLeases: Set<String> = []
    private var subagentOpening: Set<String> = []
    private var heldSubagentOpens: [(id: String, viewer: String)] = []
    private var holdsSubagentOpens = false
    init(snapshot: SessionSnapshot) {
        self.snapshot = snapshot
        (modelRequestCounts, modelRequestContinuation) = AsyncStream.makeStream(of: Int.self)
    }
    private static let scopeReviewCatalog = HostedSettingsReviewSchema.tools + (16...52).map { "tool_\($0)" }
    private static func scopeReviewResolution() -> JSONValue {
        let thinking = HostedSettingsReviewSchema.additionalKeys.filter { $0.objectValue?["key"]?.stringValue == "model.thinking[role=chat]" }
        let keys = [
            HostedSettingsReviewSchema.key("model.ref[role=chat]", "model", .object(["provider": .string("anthropic"), "id": .string("claude-opus-5-5")]), "Claude Opus 5.5"),
        ] + thinking + [
            HostedSettingsReviewSchema.key("model.contextWindow", "model", .null, "Not set"),
            HostedSettingsReviewSchema.key("tools.active", "tools", .array(scopeReviewCatalog.prefix(27).map(JSONValue.string)), "27 tools", layer: "session"),
        ] + HostedSettingsReviewSchema.additionalKeys.filter {
            $0.objectValue?["group"]?.stringValue != "workers"
                && !["tools.active", "model.thinking[role=chat]"].contains($0.objectValue?["key"]?.stringValue ?? "")
        }
        return .object(["keys": .array(keys.map { value in
            guard var row = value.objectValue else { return value }
            let session = row["layer"]?.stringValue == "session"
            if row["key"]?.stringValue == "model.contextWindow" {
                row["qualifiers"] = .object(["model": .string("anthropic/claude-opus-5-5")])
            }
            row["overridden"] = .bool(session)
            return .object(row)
        })])
    }

    func decisionSummary() -> String { decisions.isEmpty ? "none" : decisions.joined(separator: ",") }
    func subagentLeaseSummary() -> String { "leases:\(subagentLeases.count) opening:\(subagentOpening.count)" }
    func holdSubagentOpens() { holdsSubagentOpens = true }
    func releaseSubagentOpens() throws {
        holdsSubagentOpens = false
        let held = heldSubagentOpens
        heldSubagentOpens.removeAll()
        for open in held { try completeSubagentOpen(id: open.id, viewer: open.viewer) }
    }
    private func completeSubagentOpen(id: String, viewer: String) throws {
        guard subagentOpening.remove(viewer) != nil else {
            try enqueue(.object(["type": .string("response"), "id": .string(id), "ok": .bool(false),
                "error": .object(["code": .string("conflict"), "message": .string("Subagent viewer opening was retired"), "retryable": .bool(true)])]))
            return
        }
        subagentLeases.insert(viewer)
        try enqueue(.object(["type": .string("response"), "id": .string(id), "ok": .bool(true), "result": HostedSubagentTranscript.lease(viewer: viewer)]))
    }
    func resume() async { }
    func ping() async throws { }
    func send(_ data: Data) async throws {
        let frame = try JSONDecoder.gateway.decode(JSONValue.self, from: data)
        guard let id = frame.objectValue?["id"]?.stringValue, let method = frame.objectValue?["method"]?.stringValue else { return }
        let params = frame.objectValue?["params"]?.objectValue ?? [:]
        var result: JSONValue
        switch method {
        case "session.rename":
            snapshot.name = params["name"]?.stringValue
            snapshot.revision += 1; snapshot.eventSequence += 1
            try enqueue(.object(["type": .string("event"), "topic": .string("session.snapshot"),
                "sessionId": .string(snapshot.sessionId), "payload": try JSONValue.wire(snapshot.encode())]))
            result = .object(["updated": .bool(true)])
        case "session.label":
            bookmarkLabel = params["label"]?.stringValue
            result = .object(["updated": .bool(true)])
        case "session.abort":
            snapshot.phase = .idle
            snapshot.configurationBlocker = .nonNull(.settling)
            snapshot.eventSequence += 1
            snapshot.revision += 1
            try enqueue(.object(["type": .string("event"), "topic": .string("session.snapshot"),
                "sessionId": .string(snapshot.sessionId), "payload": try JSONValue.wire(snapshot.encode())]))
            result = .object(["aborted": .bool(true)])
        case "settings.resolve" where HostedSettingsReviewSchema.scopeReview:
            result = Self.scopeReviewResolution()
        case "settings.resolve":
            result = .object(["keys": .array([.object([
                "key": .string("model.thinking[role=chat]"), "group": .string("model"),
                "value": .string(snapshot.thinkingLevel), "display": .string(snapshot.thinkingLevel.capitalized),
                "layer": .string("session"), "applied": .bool(true), "overridden": .bool(true),
                "layers": .array([.object(["layer": .string("session"), "value": .string(snapshot.thinkingLevel), "display": .string(snapshot.thinkingLevel.capitalized), "applied": .bool(true)])]),
                "badges": .array([]),
            ]), .object([
                "key": .string("context.compaction.enabled"), "group": .string("context"),
                "value": .bool(true), "display": .string("On"), "layer": .string("global"),
                "applied": .bool(false), "badges": .array([]),
                "layers": .array([.object(["layer": .string("session")]), .object(["layer": .string("global")])]),
            ]), HostedSettingsReviewSchema.key("model.ref[role=chat]", "model", try snapshot.model.map { try JSONValue.wire($0.encode()) } ?? .null, snapshot.model?.id == "alternative" ? "Alternative Model" : "Fixture Model", layer: "session"),
                HostedSettingsReviewSchema.key("model.contextWindow", "model", .number(200_000), "200K tokens", qualifiers: ["model": "\(snapshot.model?.provider ?? "fixture")/\(snapshot.model?.id ?? "model")"]),
                HostedSettingsReviewSchema.key("model.queue[role=background]", "workers", .array([.string("fixture/memory-a"), .string("fixture/memory-b")]), "2 models")
            ] + HostedSettingsReviewSchema.additionalKeys.filter {
                !["model.thinking[role=chat]", "context.compaction.enabled"].contains($0.objectValue?["key"]?.stringValue ?? "")
            })])
        case "session.context":
            result = .object(["activeTools": .array(HostedSettingsReviewSchema.tools.map(JSONValue.string)),
                "instructions": .object(["text": .string("You are Tron.\n\nFollow AGENTS.md."), "sections": .array([
                    .object(["id": .string("preamble"), "text": .string("You are Tron.")]),
                    .object(["id": .string("project"), "text": .string("Follow AGENTS.md.")])])])])
        case let method where HostedManageSessionReview.enabled && HostedManageSessionReview.handles(method):
            if method == "session.workspace.inspect", HostedLaunch.arguments.contains("-workspace-capture-delay") {
                try await Task.sleep(for: .seconds(1))
            }
            result = HostedManageSessionReview.response(method)
        case "settings.change":
            let params = frame.objectValue?["params"]?.objectValue ?? [:]
            let change = params["changes"]?.arrayValue?.first?.objectValue
            if params["dryRun"]?.boolValue == true {
                result = .object(["tier": .string("quiet"), "changes": .array([])])
                break
            }
            if change?["key"]?.stringValue == "model.ref[role=chat]" {
                modelRequests += 1
                modelRequestContinuation.yield(modelRequests)
                guard let provider = change?["value"]?.objectValue?["provider"]?.stringValue, let modelID = change?["value"]?.objectValue?["id"]?.stringValue,
                      change?["layer"]?.stringValue == "session", change?["op"]?.stringValue == "set",
                      params["target"]?.objectValue?["sessionId"]?.stringValue == snapshot.sessionId,
                      params["commandId"]?.stringValue != nil,
                      params["fence"]?.objectValue?["runtimeGeneration"]?.stringValue == snapshot.runtimeGeneration,
                      params["fence"]?.objectValue?["model"] == (try snapshot.model.map { try JSONValue.wire($0.encode()) } ?? .null) else {
                    throw GatewayFailure(code: "invalid_request", message: "Model change lacked its session fence", retryable: false, details: nil)
                }
                let scenario = HostedLaunch.arguments.first { $0.hasPrefix("-model-ack-") } ?? "-model-ack-snapshot-first"
                modelDelivery = Task {
                    if Self.gatesModelReceipts {
                        await withTaskCancellationHandler { await self.awaitModelReceiptRelease() }
                            onCancel: { Task { await self.releaseModelReceipt() } }
                        try Task.checkCancellation()
                    } else {
                        try await Task.sleep(for: .seconds(3))
                    }
                    if scenario == "-model-ack-failure", modelRequests == 1 {
                        try enqueue(.object(["type": .string("response"), "id": .string(id), "ok": .bool(false),
                            "error": .object(["code": .string("conflict"), "message": .string("Model choice refused; try again."), "retryable": .bool(false)])]))
                        return
                    }
                    snapshot.model = ModelRef(provider: provider, id: modelID)
                    snapshot.revision += 1
                    let receiptRevision = snapshot.revision
                    snapshot.eventSequence += 1
                    snapshot.thinkingLevel = "off"
                    snapshot.availableThinkingLevels = snapshot.model?.id == "alternative" ? ["off"] : ["off", "high"]
                    if scenario == "-model-ack-superseded" {
                        snapshot.model = ModelRef(provider: "fixture", id: "model")
                        snapshot.revision += 1
                    }
                    let response: JSONValue = .object(["type": .string("response"), "id": .string(id), "ok": .bool(true),
                        "result": fixtureSettingsChangeResult(key: "model.ref[role=chat]", revision: receiptRevision)])
                    let projection: JSONValue = .object(["type": .string("event"), "topic": .string("session.snapshot"),
                        "sessionId": .string(snapshot.sessionId), "payload": try JSONValue.wire(snapshot.encode())])
                    try enqueue(scenario == "-model-ack-receipt-first" ? response : projection)
                    try await Task.sleep(for: .seconds(1))
                    try enqueue(scenario == "-model-ack-receipt-first" ? projection : response)
                }
                return
            }
            if change?["op"]?.stringValue == "unset" {
                guard params["target"]?.objectValue?["sessionId"]?.stringValue == snapshot.sessionId,
                      change?["key"]?.stringValue == "model.thinking[role=chat]", change?["layer"]?.stringValue == "session",
                      params["fence"]?.objectValue?["runtimeGeneration"]?.stringValue == snapshot.runtimeGeneration,
                      params["fence"]?.objectValue?["model"] == (try snapshot.model.map { try JSONValue.wire($0.encode()) } ?? .null) else {
                    throw GatewayFailure(code: "invalid_request", message: "Expected a fenced Chat reset", retryable: false, details: nil)
                }
                if params["dryRun"]?.boolValue == true {
                    result = .object(["tier": .string("quiet"), "changes": .array([.object([:])])])
                } else {
                    snapshot.thinkingLevel = "high"
                    snapshot.revision += 1
                    snapshot.eventSequence += 1
                    decisions.append("reset:chat:\(snapshot.sessionId)")
                    try enqueue(.object(["type": .string("event"), "topic": .string("session.snapshot"),
                        "sessionId": .string(snapshot.sessionId), "payload": try JSONValue.wire(snapshot.encode())]))
                    result = fixtureSettingsChangeResult(key: "model.thinking[role=chat]", revision: snapshot.revision)
                }
                break
            }
            guard change?["key"]?.stringValue == "model.thinking[role=chat]", change?["value"]?.stringValue == "high" else {
                throw GatewayFailure(code: "invalid_request", message: "Expected a real changed Thinking selection", retryable: false, details: nil)
            }
            snapshot.revision += 1
            pendingThinking = (id, snapshot.revision)
            return
        case "session.processHistory.list" where HostedLaunch.arguments.contains("-history-long"):
            try await Task.sleep(for: .milliseconds(750))
            result = .object(["historyRevision": .string("fixture-history"),
                            "activities": .array(try HostedSubagentParityFixture.historyProcesses(sequence: 1, stage: 6, resumed: false).map { try JSONValue.wire($0.encode()) }),
                            "nextCursor": .null])
        case "session.processTranscript.open" where HostedSubagentTranscript.enabled:
            let viewer = params["viewerId"]?.stringValue ?? ""
            guard subagentLeases.count + subagentOpening.count < 2 else {
                try enqueue(.object(["type": .string("response"), "id": .string(id), "ok": .bool(false),
                    "error": .object(["code": .string("busy"), "message": .string("Read-only subagent viewer capacity is full"), "retryable": .bool(true)])]))
                return
            }
            subagentOpening.insert(viewer)
            if holdsSubagentOpens { heldSubagentOpens.append((id, viewer)) } else { try completeSubagentOpen(id: id, viewer: viewer) }
            return
        case "session.processTranscript.close" where HostedSubagentTranscript.enabled:
            let lease = params["leaseId"]?.stringValue ?? ""
            result = .object(["closed": .bool(subagentLeases.remove(lease) != nil || subagentOpening.remove(lease) != nil)])
        case "session.history.list" where HostedLargeHistory.enabled:
            result = try HostedLargeHistory.page(params, runtime: snapshot.runtimeGeneration)
        case "session.history.entry" where HostedLargeHistory.enabled:
            result = try HostedLargeHistory.entry(params, runtime: snapshot.runtimeGeneration)
        case "session.processHistory.list":
            result = .object(["historyRevision": .string("fixture-history"), "activities": .array([]), "nextCursor": .null])
        case "session.history.entry":
            let text = "Nested history prompt"
            result = try JSONValue.encode(SessionHistoryEntryPage(
                runtimeGeneration: snapshot.runtimeGeneration, entryId: "fixture-prompt", text: text, offset: 0, nextOffset: nil,
                previousOffset: nil, totalCharacters: text.utf16.count,
                metadata: .object(["role": .string("user"), "timestamp": .string("2026-01-01T00:00:00Z"), "type": .string("message")])))
        case "session.history.list" where HostedLaunch.arguments.contains("-history-empty"):
            result = try JSONValue.encode(SessionHistoryPage(runtimeGeneration: snapshot.runtimeGeneration,
                nodes: [], older: nil, newer: nil, totalEntries: 0))
        case "session.history.list":
            result = try JSONValue.encode(SessionHistoryPage(runtimeGeneration: snapshot.runtimeGeneration,
                nodes: [SessionTreeNode(id: "fixture-prompt", parentId: .null, timestamp: "2026-01-01T00:00:00Z",
                    kind: .message, label: bookmarkLabel, preview: "Nested history prompt", role: .user,
                    depth: 0, childCount: 0, isCurrentPath: true)], older: nil, newer: nil, totalEntries: 1))
        case "mcp.list":
            let needsAuth = HostedLaunch.arguments.contains("-mcp-needs-auth")
            result = .object(["servers": .array([.object(["name": .string("fixture-mcp"), "scope": .string("global"), "enabled": .bool(true),
                "exposure": .string("direct"), "transport": .string("https://mcp.example.test"),
                "state": .string(needsAuth ? "needs-auth" : "connected"), "tools": .array([])])]), "errors": .number(0)])
        case "mcp.auth.start": result = .object(["operationId": .string("fixture-mcp-auth")])
        case "model.list": result = try JSONValue.wire(ModelPage(models: Self.models).encode())
        case "provider.list": result = .object(["providers": .array([])])
        case "session.workspace.inspect": result = .object(["cwd": .string("/workspace"), "exists": .bool(true), "isGitRepository": .bool(false)])
        case "tasks.list" where params["owner"]?.stringValue == "session:\(snapshot.sessionId)":
            result = .object(["items": .array([]), "counts": .object(["active": .number(0), "finished": .number(0)])])
        case "tasks.spend" where params["owner"]?.stringValue == "session:\(snapshot.sessionId)":
            result = .object(["tasks": .number(0), "inputTokens": .number(0), "cacheReadTokens": .number(0), "cacheWriteTokens": .number(0), "outputTokens": .number(0)])
        default: result = .object([:])
        }
        try enqueue(.object(["type": .string("response"), "id": .string(id), "ok": .bool(true), "result": result]))
    }
    private func awaitModelReceiptRelease() async {
        if releasedModelReceipts > 0 { releasedModelReceipts -= 1; return }
        precondition(modelReceiptGate == nil, "One scripted model receipt is held at a time")
        await withCheckedContinuation { modelReceiptGate = $0 }
    }
    func releaseModelReceipt() {
        if let gate = modelReceiptGate { modelReceiptGate = nil; gate.resume() } else { releasedModelReceipts += 1 }
    }
    func releaseSettlement() throws {
        snapshot.configurationBlocker = .null
        snapshot.eventSequence += 1
        try enqueue(.object(["type": .string("event"), "topic": .string("session.configuration"),
            "sessionId": .string(snapshot.sessionId), "payload": .object([
                "runtimeGeneration": .string(snapshot.runtimeGeneration), "revision": .number(Double(snapshot.revision)),
                "eventSequence": .number(Double(snapshot.eventSequence)), "data": .object(["configurationBlocker": .null])])]))
    }
    func completeSupersededThinking() throws -> Bool {
        guard let pendingThinking else { return false }
        self.pendingThinking = nil
        snapshot.revision += 1
        snapshot.eventSequence += 1
        snapshot.thinkingLevel = "off"
        try enqueue(.object(["type": .string("event"), "topic": .string("session.snapshot"),
            "sessionId": .string(snapshot.sessionId), "payload": try JSONValue.wire(snapshot.encode())]))
        try enqueue(.object(["type": .string("response"), "id": .string(pendingThinking.id), "ok": .bool(true),
            "result": fixtureSettingsChangeResult(key: "model.thinking[role=chat]", revision: pendingThinking.revision)]))
        return true
    }
    func streamRunningRebaselines() async {
        for step in 1...40 {
            guard !closed else { return }
            snapshot.eventSequence += 1
            snapshot.revision += 1
            snapshot.stats = SessionStats(userMessages: 1, assistantMessages: step, toolCalls: step, toolResults: step,
                totalMessages: 1 + 2 * step, tokens: .init(input: step * 1_000, output: step * 100, cacheRead: 0, cacheWrite: 0,
                total: step * 1_100), latestCacheHitRate: nil, cost: 0)
            try? enqueue(.object(["type": .string("event"), "topic": .string("session.snapshot"),
                "sessionId": .string(snapshot.sessionId), "payload": (try? JSONValue.wire(snapshot.encode())) ?? .null]))
            try? await Task.sleep(for: .milliseconds(250))
        }
    }

    private func enqueue(_ frame: JSONValue) throws {
        let data = try JSONEncoder.gateway.encode(frame)
        if let receiver { self.receiver = nil; receiver.resume(returning: data) }
        else { pending.append(data) }
    }
    func receive() async throws -> Data {
        guard !closed else { throw CancellationError() }
        if hello {
            hello = false
            let transcript = HostedSubagentTranscript.enabled ? ",\"\(SessionProcessAdmissionPolicy.transcriptCapability)\"" : ""
            return Data(#"{"type":"hello","gatewayVersion":"fixture","piVersion":"fixture","protocolVersion":\#(TronGatewayProtocolContract.protocolVersion),"minProtocolVersion":\#(TronGatewayProtocolContract.minimumProtocolVersion),"machineId":"fixture-machine","machineName":"Fixture","gatewayChannel":"stable","capabilities":["sessions.v1","session-history-pages.v1"\#(transcript)],"limits":\#(HostedGatewayLimits.json)}"#.utf8)
        }
        if !pending.isEmpty { return pending.removeFirst() }
        return try await withCheckedThrowingContinuation { receiver = $0 }
    }
    func leave() async { await close() }
    func close() async {
        closed = true
        releasedModelReceipts = 0
        modelDelivery?.cancel()
        _ = await modelDelivery?.result
        modelDelivery = nil
        modelRequestContinuation.finish()
        receiver?.resume(throwing: CancellationError())
        receiver = nil
    }
}

private struct HostedReceiptGateWindowInstaller: UIViewRepresentable {
    let release: () -> Void
    final class Coordinator { var window: UIWindow? }
    final class AnchorView: UIView {
        var install: ((UIWindowScene) -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let scene = window?.windowScene { install?(scene) }
        }
    }
    private final class PassthroughWindow: UIWindow {
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            let hit = super.hitTest(point, with: event)
            return hit === rootViewController?.view ? nil : hit
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> AnchorView {
        let anchor = AnchorView()
        let coordinator = context.coordinator
        let release = release
        anchor.install = { scene in
            guard coordinator.window == nil else { return }
            let window = PassthroughWindow(windowScene: scene)
            window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.normal.rawValue + 3)
            window.backgroundColor = .clear
            let host = UIViewController()
            host.view.backgroundColor = .clear
            let button = UIButton(type: .system, primaryAction: UIAction(title: "Deliver model receipt") { _ in release() })
            button.titleLabel?.font = .preferredFont(forTextStyle: .caption1)
            button.translatesAutoresizingMaskIntoConstraints = false
            host.view.addSubview(button)
            NSLayoutConstraint.activate([
                button.leadingAnchor.constraint(equalTo: host.view.safeAreaLayoutGuide.leadingAnchor, constant: 6),
                button.bottomAnchor.constraint(equalTo: host.view.bottomAnchor, constant: -40),
            ])
            window.rootViewController = host
            window.isHidden = false
            coordinator.window = window
        }
        return anchor
    }
    func updateUIView(_ uiView: AnchorView, context: Context) {}
    static func dismantleUIView(_ uiView: AnchorView, coordinator: Coordinator) {
        coordinator.window?.isHidden = true
        coordinator.window = nil
    }
}

func fixtureSettingsChangeResult(key: String, revision: Int? = nil) -> JSONValue {
    var change: [String: JSONValue] = ["changeId": .string("fixture-change"), "key": .string(key), "status": .string("applied"), "tier": .string("quiet")]
    if let revision { change["revision"] = .number(Double(revision)) }
    return .object(["status": .string("applied"), "changes": .array([.object(change)])])
}
#endif
