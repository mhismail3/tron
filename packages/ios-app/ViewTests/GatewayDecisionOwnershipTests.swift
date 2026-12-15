import XCTest
@testable import TronMobileCore
@testable import TronMobile

final class GatewayDecisionOwnershipTests: XCTestCase {
    private let observed = "2026-11-24T00:00:00.000Z"

    private func extensionActivity(_ id: String, updatedAt: String, lifecycle: ExtensionRunLifecycle,
                                   status: ExtensionRunStatus = .completed, title: String? = nil,
                                   children: [ExtensionRunChild] = []) -> ExtensionRunActivity {
        ExtensionRunActivity(activityId: id, toolCallId: id, source: ExtensionToolOrigin(source: "project"), title: title ?? id,
                             status: status, startedAt: observed, updatedAt: updatedAt, children: children, lifecycle: lifecycle)
    }

    func testTheAppInstallsTheGatewaysDecidedExtensionLifecycleRecencyAndOrder() {
        let decided = ExtensionRunLifecycle(version: .v1, state: .completed, attention: .none, sequence: 2, observedAt: observed, terminalAt: observed,
                                                 recentUntil: "2026-11-23T23:59:00.000Z", visibility: .unknown)
        let unknownChild = ExtensionRunChild(id: "child", label: "child", lifecycle: .unknown)
        let sent = extensionActivity("decided", updatedAt: observed, lifecycle: decided, status: .running, children: [unknownChild])
        XCTAssertEqual(ExtensionActivityAdmissionPolicy.admitted([sent]), [sent], "The app installs the Gateway's lifecycle, recency and child state as sent")
        XCTAssertFalse(ExtensionActivityAdmissionPolicy.admits(extensionActivity("oversized", updatedAt: observed, lifecycle: decided,
                                                                                 title: String(repeating: "x", count: 513))),
                       "Bounds admission of untrusted input stays")

        let gatewayOrder = (0..<33).map { index in
            extensionActivity("activity-\(index)", updatedAt: String(format: "2026-11-24T00:00:%02d.000Z", 59 - index),
                              lifecycle: ExtensionRunLifecycle(version: .v1, state: .completed, attention: .none, sequence: 1, observedAt: observed,
                                                                    terminalAt: observed, recentUntil: index.isMultiple(of: 2) ? "2026-11-24T00:15:00.000Z" : nil,
                                                                    visibility: index.isMultiple(of: 2) ? .recent : .historical,
                                                                    remainingMs: index.isMultiple(of: 2) ? 60_000 : nil))
        }
        XCTAssertEqual(ExtensionActivityAdmissionPolicy.admitted(gatewayOrder).map(\.id), gatewayOrder.prefix(32).map(\.id),
                       "Past the cap the app keeps the Gateway's order")
    }

    func testLiveOutputRendersAsTheGatewaySentIt() {
        let tool = { (output: String, truncated: Bool?) in
            ToolExecutionState(toolCallId: "call", toolName: "bash", order: 0, status: .running, arguments: .object(WireMap([])),
                               output: output, outputTruncated: truncated, isError: false, startedAt: self.observed, updatedAt: self.observed,
                               lastProgressAt: self.observed, progressSequence: 1)
        }
        let sent = "… earlier live output truncated by gateway …\n" + String(repeating: "x", count: 120 * 1_024)
        let merged = ToolExecutionStatePolicy.mergingLiveEvidence(from: tool("before", nil), currentAnchor: nil, into: tool(sent, true), candidateUptime: nil)
        XCTAssertEqual(merged.output, sent)
        XCTAssertEqual(merged.outputTruncated, true)
    }

    func testTheModelCatalogShowsTheGatewaysContextWindowLimits() throws {
        let limits = ContextWindowLimits(minimum: 4_096, maximum: 200_000_000, default: 1_000_000, longContextThreshold: 200_000)
        let model = ModelSummary(provider: "fixture", providerName: "Fixture", id: "large", name: "Large", latest: false, virtual: false, reasoning: false, input: ["text"],
                                 contextWindow: 1_000_000, contextWindowLimits: limits, maxTokens: 64_000, available: true)
        var snapshot = SnapshotCacheFixtureGateway.snapshot()
        snapshot.model = ModelRef(provider: "fixture", id: "large")
        snapshot.contextWindowPolicy = ContextWindowPolicy(model: ModelRef(provider: "fixture", id: "large"), minimum: 4_096,
                                                           maximum: 200_000_000, default: 1_000_000, effective: 150_000_000,
                                                           override: .null, source: .model)
        XCTAssertTrue(SessionSnapshotTranscriptAdmissionPolicy.admit(snapshot), "A session snapshot shows the Gateway's limits as sent")
        var catalog = ModelCatalogAccumulator(limits: GatewayCatalogLimits(maximumItems: 1, maximumBytes: 1_024, maximumPageItems: 1))
        try catalog.append([model], hasNextPage: false)
        XCTAssertEqual(catalog.models.first?.contextWindowLimits, limits)
    }

    func testTheAppReadsTheGatewaysLimitsFromHelloAndRefusesAHelloWithoutThem() throws {
        let base = #"{"type":"hello","gatewayVersion":"g","piVersion":"p","protocolVersion":22,"minProtocolVersion":21,"machineId":"m","machineName":"M","gatewayChannel":"stable","capabilities":[]"#
        let limits = #"{"maxUploadBytes":7,"automations":{"minimumIntervalSeconds":120,"minimumWorkspaceIntervalSeconds":3600,"maximumIntervalSeconds":7200,"minimumDeadlineSeconds":60,"maximumDeadlineSeconds":600,"defaultDeadlineSeconds":300,"maximumPromptBytes":10,"maximumNotificationBytes":5,"maximumHistory":64,"maximumPreviewOccurrences":20},"automationCatalog":{"maximumItems":3,"maximumBytes":100,"maximumPageItems":2},"providerCatalog":{"maximumItems":2,"maximumBytes":50,"maximumPageItems":2},"modelCatalog":{"maximumItems":2,"maximumBytes":50,"maximumPageItems":1},"recentModels":4}"#
        XCTAssertThrowsError(try JSONDecoder.gateway.decode(GatewayHello.self, from: Data((base + "}").utf8)), "A Gateway that does not advertise its limits is refused")
        let info = try JSONDecoder.gateway.decode(GatewayHello.self, from: Data((base + #","limits":"# + limits + "}").utf8)).info
        XCTAssertEqual(info.limits.maxUploadBytes, 7)
        XCTAssertEqual(info.limits.recentModels, 4)
        let automation = info.limits.automations
        let interval = { (seconds: Int) in GatewayAutomationTrigger(kind: "interval", everySeconds: seconds, anchorAt: "2026-12-02T00:00:00Z") }
        XCTAssertTrue(AutomationAdmissionPolicy.admits(interval(7_200), automation), "The Gateway's interval bound is admitted as sent")
        XCTAssertFalse(AutomationAdmissionPolicy.admits(interval(60), automation), "Below the Gateway's floor is refused")
        XCTAssertTrue(AutomationAdmissionPolicy.admitsNewSessionInterval(interval(3_600), automation), "The Gateway's workspace floor, not a copied 24 h")
        XCTAssertFalse(AutomationAdmissionPolicy.admits(GatewayAutomationAction(kind: "notification", message: "123456"), automation))
        XCTAssertTrue(AutomationAdmissionPolicy.admits(GatewayAutomationAction(kind: "notification", message: "12345"), automation))
        let model = ModelSummary(provider: "f", providerName: "F", id: "a", name: "A", latest: false, virtual: false, reasoning: false, input: ["text"],
                                 contextWindow: 1, maxTokens: 1, available: true)
        var catalog = ModelCatalogAccumulator(limits: info.limits.modelCatalog)
        XCTAssertThrowsError(try catalog.append([model, model], hasNextPage: false), "A page above the Gateway's page bound is refused")
    }

    func testSnapshotEventsInstallInOrderAndResynchronizeOnGapsAndRuntimeChanges() {
        var current = SnapshotCacheFixtureGateway.snapshot()
        current.revision = 4
        current.eventSequence = 10
        let next = { (sequence: Int, revision: Int, generation: String) -> SessionSnapshot in
            var value = current
            value.eventSequence = sequence
            value.revision = revision
            value.runtimeGeneration = generation
            return value
        }
        let id = current.sessionId
        let evaluate = { (authority: Bool, sessionID: String?, incoming: SessionSnapshot) in
            SessionSnapshotEventAdmission.evaluate(eventSessionID: sessionID, hasLiveAuthority: authority, current: current, incoming: incoming)
        }
        XCTAssertEqual(evaluate(true, id, next(11, 5, current.runtimeGeneration)), .install)
        XCTAssertEqual(evaluate(true, id, next(10, 5, current.runtimeGeneration)), .ignore)
        XCTAssertEqual(evaluate(true, id, next(13, 5, current.runtimeGeneration)), .resynchronize(id))
        XCTAssertEqual(evaluate(true, id, next(11, 3, current.runtimeGeneration)), .resynchronize(id))
        XCTAssertEqual(evaluate(true, id, next(11, 5, "restarted")), .resynchronize(id))
        XCTAssertEqual(evaluate(true, "other", next(11, 5, current.runtimeGeneration)), .resynchronize("other"))
        XCTAssertEqual(evaluate(false, id, next(11, 5, current.runtimeGeneration)), .ignore)

        XCTAssertEqual(SessionRebaselineAdmission.evaluate(current: current, incoming: next(10, 4, current.runtimeGeneration)), .ignore)
        XCTAssertEqual(SessionRebaselineAdmission.evaluate(current: current, incoming: next(15, 6, current.runtimeGeneration)), .install)
        XCTAssertEqual(SessionRebaselineAdmission.evaluate(current: current, incoming: next(15, 3, current.runtimeGeneration)), .resynchronize)
        XCTAssertEqual(SessionRebaselineAdmission.evaluate(current: current, incoming: next(1, 1, "restarted")), .install)
    }

    private func transcriptItem(_ id: String, _ text: String) throws -> TranscriptItem {
        try JSONValue.wire(String(decoding: JSONSerialization.data(withJSONObject: [
            "id": id, "presentationId": id, "timestamp": observed, "kind": "message", "role": "assistant",
            "content": [["id": "\(id)-text", "ordinal": 0, "type": "text", "text": text]]] as [String: Any]), as: UTF8.self))
            .decodeWire(TranscriptItem.decode)
    }

    private func transcriptDeltaFrame(base: SessionSnapshot, next: SessionSnapshot, replaced: [(Int, TranscriptItem)] = [],
                                      extra: [String: JSONValue] = [:]) throws -> Data {
        var data = try SnapshotCacheFixtureGateway.transcriptDelta(base: base, next: next, replaced: replaced).objectValue ?? [:]
        data.merge(extra) { $1 }
        return try JSONEncoder.gateway.encode(JSONValue.object([
            "type": .string("event"), "topic": .string("session.transcriptDelta"), "sessionId": .string(next.sessionId),
            "payload": .object(["runtimeGeneration": .string(next.runtimeGeneration), "eventSequence": .number(Double(next.eventSequence)),
                                "revision": .number(Double(next.revision)), "data": .object(data)])]))
    }

    private func advanced(_ base: SessionSnapshot, appending items: [TranscriptItem], replacing replaced: [(Int, TranscriptItem)] = []) -> SessionSnapshot {
        var next = base
        for (index, item) in replaced { next.transcript[index - base.transcriptStart] = item }
        next.transcript += items
        next.transcriptTotal = base.transcriptTotal + items.count
        next.leafEntryId = items.last?.id ?? base.leafEntryId
        next.eventSequence += 1
        next.revision += 1
        return next
    }

    func testProgressRowsThatBreakTranscriptInvariantsAreRefused() throws {
        func event(_ edit: (inout [String: Any]) -> Void) throws -> PreparedSessionEventData? {
            var message: [String: Any] = ["id": "row", "presentationId": "row", "timestamp": observed, "kind": "message", "role": "assistant",
                                          "content": [["id": "text", "ordinal": 0, "type": "text", "text": "hi"]]]
            edit(&message)
            let frame: [String: Any] = ["type": "event", "topic": "session.progress", "sessionId": "s", "payload": [
                "runtimeGeneration": "g", "eventSequence": 1, "revision": 1, "data": ["message": message]]]
            return try JSONDecoder.gateway.decode(GatewayEvent.self, from: JSONSerialization.data(withJSONObject: frame)).preparedSessionEvent?.data
        }
        guard case .progress? = try event({ _ in }) else { return XCTFail("A well-formed row is admitted") }
        let semantic: [String: Any] = ["version": 2, "direction": "agentOutput", "contextEffect": "none", "delivery": "stored",
                                       "visibility": "visible", "kind": "message", "origin": ["kind": "assistant", "confidence": "boundary"], "sequence": 0]
        let malformed: [(String, (inout [String: Any]) -> Void)] = [
            ("empty presentation identity", { $0["presentationId"] = "" }),
            ("duplicate content ordinals", { $0["content"] = [["id": "a", "ordinal": 0, "type": "text", "text": "a"],
                                                              ["id": "b", "ordinal": 0, "type": "text", "text": "b"]] }),
            ("thinking without a run ordinal", { $0["content"] = [["id": "t", "ordinal": 0, "type": "thinking", "text": "t"]] }),
            ("segment identity on an assistant row", { $0["toolSegmentId"] = "segment" }),
            ("unsupported semantic version", { $0["semantic"] = semantic }),
        ]
        for (name, edit) in malformed {
            guard case .invalid? = try event(edit) else { return XCTFail("\(name) is refused") }
        }
    }

    func testTranscriptDeltasDecodeStrictlyAndApplyOnlyToTheirExactBase() throws {
        let base = SnapshotCacheFixtureGateway.snapshot()
        let next = advanced(base, appending: [try transcriptItem("delta-1", "First appended row")])
        let event = try JSONDecoder.gateway.decode(GatewayEvent.self, from: transcriptDeltaFrame(base: base, next: next))
        guard case .transcriptDelta(let delta)? = event.preparedSessionEvent?.data else { return XCTFail("A well-formed delta prepares") }
        XCTAssertEqual(delta.applied(to: base), next, "The delta rebuilds the Gateway's complete snapshot from the base")
        XCTAssertNil(delta.applied(to: next), "A client already past the base refuses rather than guessing")
        var otherLeaf = base
        otherLeaf.leafEntryId = "elsewhere"
        XCTAssertNil(delta.applied(to: otherLeaf), "A different leaf is a different base")
        let unknown = try JSONDecoder.gateway.decode(GatewayEvent.self, from: transcriptDeltaFrame(base: base, next: next, extra: ["surplus": .bool(true)]))
        guard case .invalid? = unknown.preparedSessionEvent?.data else { return XCTFail("An unknown delta field is refused") }
        let foreign = try JSONDecoder.gateway.decode(GatewayEvent.self, from: transcriptDeltaFrame(
            base: base, next: next, replaced: [(0, try transcriptItem("not-the-base-row", "Wrong identity"))]))
        guard case .transcriptDelta(let mismatched)? = foreign.preparedSessionEvent?.data else { return XCTFail("The replacement decodes") }
        XCTAssertNil(mismatched.applied(to: base), "A replacement must keep the retained row's identity")
        var badFacts = next
        badFacts.liveActivityRevision = -1
        let refusedFacts = try JSONDecoder.gateway.decode(GatewayEvent.self, from: transcriptDeltaFrame(base: base, next: badFacts))
        guard case .invalid? = refusedFacts.preparedSessionEvent?.data else {
            return XCTFail("A delta is admitted by the same snapshot checks as a full snapshot")
        }
    }

    @MainActor
    func testReplaceMacAppConfirmSendsTheDisplayedPlanAsExpected() async throws {
        let gateway = SnapshotCacheFixtureGateway(offline: false, capabilities: ["sessions.v1", "mac-replace.v1"])
        let root = FileManager.default.temporaryDirectory.appending(path: "mac-replace-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = AutomationFixtureProfileStore()
        let profiles = GatewayProfileStore(metadata: store, tokens: store)
        let profile = GatewayProfile(id: "replace-fixture", label: "Replace", host: "replace.example.test", port: 9847,
                                     machineId: "cache-fixture-machine", deviceId: "fixture-device")
        try profiles.save(profile, token: "fixture-only-token")
        let model = AppModel(client: GatewayClient(socketFactory: GatewaySocketFactory { _ in SnapshotCacheFixtureSocket(gateway: gateway) }),
                             profiles: profiles, cache: SnapshotCache(root: root.appending(path: "snapshots")),
                             composerDraftStore: ComposerDraftStore(root: root.appending(path: "drafts")))
        await model.start()
        try await until("the Gateway connects") { model.connectionState == .connected && model.gatewayInfo != nil }
        guard case .success(let plan)? = await model.loadMacReplacementPlan(for: profile) else { return XCTFail("The displayed plan loads") }
        XCTAssertEqual(MacReplacementRowState.resolve(supported: true, plan: .success(plan), operation: nil, requested: false), .ready("Full signed build"))
        let acknowledgement = await model.startMacReplacement(for: profile, plan: plan)
        XCTAssertEqual(acknowledgement?.outcome, "started")
        let sent = await gateway.params["mac.replace.start"]?.objectValue
        XCTAssertEqual(sent?["expected"], .object(["revision": .string(String(repeating: "a", count: 40)), "migrations": .array([.string("budget-task")])]),
                       "Confirm binds the start to the revision and migrations the row displayed")
    }

    @MainActor
    private func until(_ what: String, _ condition: @MainActor () -> Bool) async throws {
        for _ in 0..<500 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), what)
    }

    @MainActor
    func testTheMountedChatAppliesDeltasInOrderAndResynchronizesFromOneFullSnapshotWhenOffBase() async throws {
        let gateway = SnapshotCacheFixtureGateway(offline: false)
        let root = FileManager.default.temporaryDirectory.appending(path: "transcript-delta-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = AutomationFixtureProfileStore()
        let profiles = GatewayProfileStore(metadata: store, tokens: store)
        try profiles.save(GatewayProfile(id: "delta-fixture", label: "Delta", host: "delta.example.test", port: 9847,
                                         machineId: "cache-fixture-machine", deviceId: "fixture-device"), token: "fixture-only-token")
        let model = AppModel(client: GatewayClient(socketFactory: GatewaySocketFactory { _ in SnapshotCacheFixtureSocket(gateway: gateway) }),
                             profiles: profiles, cache: SnapshotCache(root: root.appending(path: "snapshots")),
                             composerDraftStore: ComposerDraftStore(root: root.appending(path: "drafts")))
        await model.start()
        _ = await model.refreshSessions()
        _ = try await model.openSessionPresentation("cache-live")
        let base = SnapshotCacheFixtureGateway.snapshot()
        try await until("the full snapshot mounts") { model.selectedSnapshot?.eventSequence == base.eventSequence }

        let first = advanced(base, appending: [try transcriptItem("delta-1", "First appended row")])
        await gateway.deliver(try transcriptDeltaFrame(base: base, next: first))
        try await until("an appended row mounts") { model.selectedSnapshot == first }

        let settled = try transcriptItem("cache-message", "Re-projected in place")
        let second = advanced(first, appending: [try transcriptItem("delta-2", "Second appended row")], replacing: [(0, settled)])
        let secondFrame = try transcriptDeltaFrame(base: first, next: second, replaced: [(0, settled)])
        await gateway.deliver(secondFrame)
        try await until("an in-place replacement and an append mount together") { model.selectedSnapshot == second }
        await gateway.deliver(secondFrame)
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(model.selectedSnapshot, second, "A duplicate delta is a no-op")
        let opensBeforeGap = await gateway.opens

        var authoritative = advanced(second, appending: [try transcriptItem("delta-3", "Missed row"), try transcriptItem("delta-4", "Latest row")])
        authoritative.eventSequence += 5
        await gateway.serveOpen(authoritative)
        var stale = second
        stale.transcriptTotal = 7
        stale.transcriptStart = 7
        stale.transcript = []
        await gateway.deliver(try transcriptDeltaFrame(base: stale, next: advanced(stale, appending: [try transcriptItem("delta-9", "Off base")])))
        try await until("an off-base delta resynchronizes from one full snapshot") { model.selectedSnapshot == authoritative }
        let opensAfterGap = await gateway.opens
        XCTAssertEqual(opensAfterGap, opensBeforeGap + 1, "Recovery opens exactly once")
    }

    @MainActor
    func testReopenAndReconnectOfferTheLastTranscriptKeyAndInstallExactlyTheFullPage() async throws {
        let gateway = SnapshotCacheFixtureGateway(offline: false)
        let root = FileManager.default.temporaryDirectory.appending(path: "open-delta-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = AutomationFixtureProfileStore()
        let profiles = GatewayProfileStore(metadata: store, tokens: store)
        try profiles.save(GatewayProfile(id: "open-delta-fixture", label: "Open delta", host: "open-delta.example.test", port: 9847,
                                         machineId: "cache-fixture-machine", deviceId: "fixture-device"), token: "fixture-only-token")
        let model = AppModel(client: GatewayClient(socketFactory: GatewaySocketFactory { _ in SnapshotCacheFixtureSocket(gateway: gateway) }),
                             profiles: profiles, cache: SnapshotCache(root: root.appending(path: "snapshots")),
                             composerDraftStore: ComposerDraftStore(root: root.appending(path: "drafts")))
        await model.start()
        _ = await model.refreshSessions()
        func offeredKey() async -> String? { await gateway.params["session.open"]?.objectValue?["transcriptKey"]?.stringValue }

        var base = SnapshotCacheFixtureGateway.snapshot()
        base.transcriptKey = "key-base"
        await gateway.serveOpen(base)
        var generation = try await model.openSessionPresentation("cache-live")
        try await until("the first full page mounts") { model.selectedSnapshot == base }
        let firstOffer = await offeredKey()
        XCTAssertNil(firstOffer, "A first open has no transcript to offer")

        var unchanged = base
        unchanged.eventSequence += 3
        unchanged.revision += 1
        await gateway.serveOpen(unchanged, deltaFrom: base)
        try await model.resynchronizeSessionPresentation("cache-live", generation: generation)
        let reconnectOffer = await offeredKey()
        XCTAssertEqual(reconnectOffer, "key-base", "A reconnect offers the mounted transcript")
        XCTAssertEqual(model.selectedSnapshot, unchanged, "An unchanged reconnect installs exactly the full page")

        await model.closeSessionPresentation("cache-live", generation: generation)
        var grown = advanced(unchanged, appending: [try transcriptItem("open-1", "First new row"), try transcriptItem("open-2", "Second new row")])
        grown.transcriptKey = "key-grown"
        await gateway.serveOpen(grown, deltaFrom: unchanged)
        generation = try await model.openSessionPresentation("cache-live")
        let reopenOffer = await offeredKey()
        XCTAssertEqual(reopenOffer, "key-base", "A reopen offers the transcript it closed")
        XCTAssertEqual(model.selectedSnapshot, grown, "A reopen with new rows installs exactly the full page")
        XCTAssertEqual(model.transcriptSnapshot(for: "cache-live")?.transcript.map(\.id), ["cache-message", "open-1", "open-2"])

        await model.closeSessionPresentation("cache-live", generation: generation)
        var replaced = grown
        replaced.runtimeGeneration = "fixture-reloaded"
        replaced.transcriptKey = "key-reloaded"
        await gateway.serveOpen(replaced)
        _ = try await model.openSessionPresentation("cache-live")
        let fallbackOffer = await offeredKey()
        XCTAssertEqual(fallbackOffer, "key-grown")
        XCTAssertEqual(model.selectedSnapshot, replaced, "A Gateway that cannot extend the offered transcript sends the full page, installed as before")
    }

    func testDisplayURLsAdmitTheGatewaysCanonicalHostsAndRefuseRawFormsItWouldBlock() {
        for url in ["https://tron-mac.example-tailnet.ts.net:8443/", "https://one.two.example.com/", "https://a.b.c.d/",
                    "https://8.8.8.8/", "https://1.2.0.3/", "https://[2606:4700::1111]/", "https://example.com./"] {
            XCTAssertTrue(DisplayRemoteURLPolicy.admits(url), url)
        }
        for url in ["https://127.1/", "https://012.0.0.1/", "https://0x7f.0.0.1/", "https://08.8.8.8/", "https://1.2.3/",
                    "https://4294967295/", "https://example.123/", "https://a.b.c.1/", "https://1.2.3.4.5/",
                    "https://10.0.0.1/", "https://127.0.0.1/", "https://192.168.1.1/", "https://100.64.0.1/", "https://203.0.113.1/",
                    "https://[2001:0db8::1]/", "https://[2001:db8::1]/", "https://[::1]/", "https://[::ffff:8.8.8.8]/", "https://[fe80::1]/", "https://[+2001::1]/",
                    "https://[2400:cb00::1%25x]/", "https://[2001:::1]/", "https://[2001::1::2]/",
                    "https://[2001:1:2:3:4:5:6:7::]/", "https://[2001:2:3:4:5:6:7::8]/", "https://[2001:1:2:3:4:5:6::7]/",
                    "https://[2001:1:2:3:4::5:6:7:8]/", "https://[2001:1:2:3:4:5:6:7:8::]/",
                    "https://@example.com/", "https://user@example.com/", "https://example.com/?q", "https://localhost/"] {
            XCTAssertFalse(DisplayRemoteURLPolicy.admits(url), url)
        }
    }

    func testExtensionLifecycleIntegerProjectionFailsAsAnInvalidResponse() throws {
        let method = "fixture.extensionLifecycle"
        let valid: [String: JSONValue] = ["version": .number(1), "state": .string("running"), "attention": .string("none"),
                                          "sequence": .number(1), "observedAt": .string(observed), "remainingMs": .number(5)]
        let decoded = try GatewayResponseDecoding.decode(.object(valid), method: method, ExtensionRunLifecycle.decode)
        XCTAssertEqual(decoded.sequence, 1)
        XCTAssertEqual(decoded.remainingMs, 5)
        for field in ["sequence", "remainingMs"] {
            for invalid in [0.5, 1e30] {
                var malformed = valid
                malformed[field] = .number(invalid)
                XCTAssertThrowsError(try GatewayResponseDecoding.decode(.object(malformed), method: method, ExtensionRunLifecycle.decode)) { error in
                    let failure = error as? GatewayFailure
                    XCTAssertEqual(failure?.code, "invalid_response", "\(field)=\(invalid) escaped as \(error)")
                    XCTAssertEqual(failure?.details?.objectValue?["method"]?.stringValue, method)
                    XCTAssertEqual(failure?.details?.objectValue?["category"]?.stringValue, "invalid_data")
                }
            }
        }
    }
}
