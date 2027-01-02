#if HOSTED_TEST
import SwiftUI
import TronMobileCore
import UIKit

@MainActor
struct HostedComputerHandoffFixture: View {
    @State private var model: AppModel
    @State private var ready = false
    @State private var error: String?
    @State private var rpcLog = ""
    private let socket: HostedComputerHandoffSocket
    private let snapshot: SessionSnapshot
    private let profile: GatewayProfile
    private let presentationActivity = PresentationActivityCoordinator()

    init() {
        let profileStore = AutomationFixtureProfileStore()
        let profiles = GatewayProfileStore(metadata: profileStore, tokens: profileStore)
        profile = GatewayProfile(id: "computer-handoff-fixture", label: "Computer fixture", host: "fixture.test", port: 9847,
            machineId: "computer-handoff-machine", deviceId: "computer-handoff-device")
        try! profiles.save(profile, token: "fixture-token")
        snapshot = Self.makeSnapshot()
        let image = UIGraphicsImageRenderer(size: CGSize(width: 160, height: 100)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 160, height: 100))
            UIColor.systemOrange.setFill()
            context.fill(CGRect(x: 46, y: 30, width: 68, height: 40))
        }
        socket = HostedComputerHandoffSocket(frameData: image.jpegData(compressionQuality: 0.8)!, snapshot: try! JSONValue.wire(snapshot.encode()))
        _model = State(initialValue: AppModel(client: GatewayClient(socketFactory: GatewaySocketFactory { [socket] _ in socket }),
            profiles: profiles,
            cache: SnapshotCache(root: FileManager.default.temporaryDirectory.appending(path: "computer-handoff-fixture-\(UUID().uuidString)"))))
    }

    var body: some View {
        Group {
            if ready {
                ChatView(sessionID: snapshot.sessionId)
            } else if let error {
                Text(error)
            } else {
                ProgressView()
            }
        }
        .environment(model)
        .environment(\.tronPresentationActivityCoordinator, presentationActivity)
        .overlay(alignment: .topLeading) {
            Text(rpcLog).font(.caption2).accessibilityIdentifier("fixture.computer-handoff.rpc-log")
                .frame(width: 1, height: 1).clipped()
        }
        .task {
            do {
                try await model.connectHostedGateway(profile: profile, token: "fixture-token")
                model.installHostedSubscribedSnapshot(snapshot)
                ready = true
            } catch { self.error = String(describing: error) }
        }
        .task {
            while !Task.isCancelled {
                rpcLog = await socket.log
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
        .tronPresentation()
    }

    private static func makeSnapshot() -> SessionSnapshot {
        let transcript = try! JSONValue.wire(#"[{"id":"computer-message","parentId":null,"presentationId":"computer-message","timestamp":"2026-12-21T12:00:00Z","kind":"message","role":"assistant","content":[{"id":"computer-tool-part","ordinal":0,"type":"toolCall","toolCallId":"computer-call-41","name":"computer","arguments":{"tool":"handoff","arguments":{"pid":41,"window_id":7}}}]}]"#)
            .arrayValue!.map { try $0.decodeWire(TranscriptItem.decode) }
        let execution = try! JSONValue.wire(#"{"toolCallId":"computer-call-41","toolName":"computer","order":1,"status":"running","arguments":{"tool":"handoff","arguments":{"pid":41,"window_id":7}},\#(HostedLaunch.arguments.contains("-computer-handoff-not-ready") ? "" : #""partialResult":{"content":[],"details":{"handoff":"ready","offer":"fixture-offer","guide":"Review test window\nLeft column: Tap the blue sample\nHand Back when the sample opens.\nTron will check the sample and finish the review."}},"#)"isError":false,"startedAt":"2026-12-21T12:00:00Z","updatedAt":"2026-12-21T12:00:00Z","lastProgressAt":"2026-12-21T12:00:00Z","progressSequence":1}"#)
            .decodeWire(ToolExecutionState.decode)
        return SessionSnapshot(sessionId: "computer-handoff-session", runtimeGeneration: "computer-handoff-runtime", revision: 1, eventSequence: 1,
            phase: .running, acceptsQueuedPrompts: true, configurationBlocker: .nonNull(.running), name: "Computer hand-off fixture", cwd: "/workspace",
            parentSessionId: nil, model: ModelRef(provider: "fixture", id: "model"), thinkingLevel: "off", availableThinkingLevels: [],
            contextUsage: nil, contextWindowPolicy: nil,
            stats: SessionStats(userMessages: 0, assistantMessages: 1, toolCalls: 1, toolResults: 0, totalMessages: 1,
                tokens: .init(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0), latestCacheHitRate: nil, cost: 0),
            queueRevision: 0, queuedItems: [], automaticCompactionEnabled: true, transcript: transcript, transcriptStart: 0, transcriptTotal: 1,
            streaming: nil, leafEntryId: "computer-message", operation: nil, retry: nil, toolExecutions: [execution], liveActivityRevision: 0,
            extensionActivityAsOf: "2026-12-21T12:00:00.000Z",
            extensionPresentation: ExtensionPresentationState(version: .v3, hostEpoch: "computer-handoff-fixture", revision: 1,
                capabilities: [], diagnostics: [], semanticState: .init(statuses: WireMap([]), statusOwners: WireMap([]), working: .init(visible: false,
                    indicator: .init(kind: .default_, frames: [])), hiddenThinkingLabel: nil, widgets: [], toolsExpanded: false, editorRevision: 0, editorText: ""),
                surfaces: [], pendingInteractions: []), diagnostics: [])
    }
}

private actor HostedComputerHandoffSocket: GatewaySocketConnection {
    private var pending: [Data] = []
    private var receiver: CheckedContinuation<Data, Error>?
    private var sentHello = false
    private var closed = false
    private var methods: [String] = []
    private var inputsInFlight = 0
    private var frameCount = 0
    private let frameData: Data
    private let snapshot: JSONValue
    var log: String { methods.filter { $0.hasPrefix("computer.") && !$0.hasPrefix("computer.handoff.view") }.joined(separator: ",") }

    init(frameData: Data, snapshot: JSONValue) { self.frameData = frameData; self.snapshot = snapshot }

    func send(_ data: Data) async throws {
        let frame = try JSONDecoder.gateway.decode(JSONValue.self, from: data)
        guard let object = frame.objectValue, let id = object["id"]?.stringValue, let method = object["method"]?.stringValue else { return }
        let params = object["params"]?.objectValue ?? [:]
        if method == "computer.handoff.frame" { frameCount += 1 }
        let capture = "fixture-capture-\(frameCount)"
        let detail = method == "computer.handoff.input"
            ? "(kind=\(params["input"]?.objectValue?["kind"]?.stringValue ?? ""),capture=\(params["input"]?.objectValue?["capture"]?.stringValue ?? ""))"
            : method == "computer.handoff.end" ? "(reason=\(params["reason"]?.stringValue ?? ""))"
            : method == "computer.handoff.frame" ? "(capture=\(capture))" : ""
        methods.append(method + detail)
        let result: JSONValue
        switch method {
        case "computer.handoff.view":
            result = .object(["capture": .string("view"), "data": .string(frameData.base64EncodedString()), "mimeType": .string("image/jpeg"),
                "width": .number(160), "height": .number(100), "interactive": .bool(false)])
        case "computer.handoff.start":
            if HostedLaunch.arguments.contains("-computer-handoff-slow-start") { try? await Task.sleep(for: .seconds(5)) }
            result = .object(["controlId": .string("fixture-control")])
        case "computer.handoff.frame":
            if HostedLaunch.arguments.contains("-computer-handoff-revoked"), methods.contains(where: { $0.hasPrefix("computer.handoff.input") }) {
                deliver(try JSONEncoder.gateway.encode(JSONValue.object(["type": .string("response"), "id": .string(id), "ok": .bool(false),
                    "error": .object(["code": .string("conflict"), "message": .string("Control was cancelled"), "retryable": .bool(false)])])))
                return
            }
            result = .object(["capture": .string(capture),
                "data": .string(frameData.base64EncodedString()), "mimeType": .string("image/jpeg"),
                "width": .number(160), "height": .number(100), "interactive": .bool(!HostedLaunch.arguments.contains("-computer-handoff-view-only"))])
        case "computer.handoff.input":
            if HostedLaunch.arguments.contains("-computer-handoff-slow-input") {
                inputsInFlight += 1
                try? await Task.sleep(for: .seconds(8))
                inputsInFlight -= 1
            }
            result = .object(["outcome": .string(HostedLaunch.arguments.contains("-computer-handoff-unknown") ? "outcomeUnknown" : "completed")])
        case "computer.handoff.end":
            if inputsInFlight > 0 && params["reason"]?.stringValue == "handBack" {
                deliver(try JSONEncoder.gateway.encode(JSONValue.object(["type": .string("response"), "id": .string(id), "ok": .bool(false),
                    "error": .object(["code": .string("invalid_request"), "message": .string("An input is still in flight; wait for its result, then hand back"), "retryable": .bool(false)])])))
                return
            }
            if HostedLaunch.arguments.contains("-computer-handoff-end-lost") {
                deliver(try JSONEncoder.gateway.encode(JSONValue.object(["type": .string("response"), "id": .string(id), "ok": .bool(false),
                    "error": .object(["code": .string("invalid_request"), "message": .string("This iPhone does not have control of the Mac"), "retryable": .bool(false)])])))
                return
            }
            result = .object(["ended": .bool(true)])
        case "session.open":
            result = .object(["session": snapshot, "syncToken": .string("fixture-sync"), "subscriptionToken": .string("fixture-subscription"), "completionRevision": .number(0)])
        case "session.sync":
            result = .object(["synchronized": .bool(true)])
        case "session.close":
            result = .object(["closed": .bool(true)])
        case "session.commands":
            result = .object(["commands": .array([])])
        case "session.attention.read":
            result = .object(["completionRevision": .number(0), "attentionRevision": .number(0), "isUnread": .bool(false)])
        case "session.list":
            result = .object(["sessions": .array([]), "listRevision": .number(1), "projectionToken": .string("fixture-catalog"), "archivedCount": .number(0)])
        default:
            result = .object([:])
        }
        let response = try JSONEncoder.gateway.encode(JSONValue.object(["type": .string("response"), "id": .string(id), "ok": .bool(true), "result": result]))
        deliver(response)
    }

    func receive() async throws -> Data {
        if !sentHello {
            sentHello = true
            return Data("{\"type\":\"hello\",\"gatewayVersion\":\"fixture\",\"piVersion\":\"fixture\",\"protocolVersion\":\(TronGatewayProtocolContract.protocolVersion),\"minProtocolVersion\":\(TronGatewayProtocolContract.minimumProtocolVersion),\"machineId\":\"computer-handoff-machine\",\"machineName\":\"Computer fixture\",\"gatewayChannel\":\"stable\",\"capabilities\":[\"sessions.v1\",\"computer-handoff.v2\"],\"limits\":\(HostedGatewayLimits.json)}".utf8)
        }
        if !pending.isEmpty { return pending.removeFirst() }
        guard !closed else { throw CancellationError() }
        return try await withCheckedThrowingContinuation { receiver = $0 }
    }

    func ping() async throws { if closed { throw CancellationError() } }
    func leave() async { await close() }
    func close() async {
        closed = true
        receiver?.resume(throwing: CancellationError())
        receiver = nil
    }
    private func deliver(_ data: Data) {
        if let receiver { self.receiver = nil; receiver.resume(returning: data) }
        else { pending.append(data) }
    }
}
#endif
