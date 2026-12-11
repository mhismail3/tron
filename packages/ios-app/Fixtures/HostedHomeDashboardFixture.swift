#if HOSTED_TEST
import SwiftUI
import TronMobileCore

@MainActor
final class HostedHomeFixtureRelease {
    static let newWorker = HostedHomeFixtureRelease(notification: "com.tron.mobile.fixture.home.release-worker")
    private var permits = 0
    private var waiters: [CheckedContinuation<Void, Never>] = []

    private init(notification: String) {
        DarwinTrigger.observe(notification) { [weak self] in
            guard let self else { return }
            if self.waiters.isEmpty { self.permits += 1 } else { self.waiters.removeFirst().resume() }
        }
    }

    func wait() async {
        if permits > 0 { permits -= 1; return }
        await withCheckedContinuation { waiters.append($0) }
    }
}

@MainActor
final class HostedHomeActionProbe {
    var pause: (() -> Void)?
}

extension EnvironmentValues {
    @Entry var hostedHomeActionProbe: HostedHomeActionProbe? = nil
}

@MainActor
struct HostedHomeDashboardFixture: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var model: AppModel
    @State private var ready = false
    @State private var error: String?
    @Environment(\.scenePhase) private var scenePhase
    @State private var homeStatusCount = 0
    @State private var taskListReads = 0
    @State private var taskStatusReads = 0
    @State private var homeReads = ""
    @State private var reconnectRequested = false
    @State private var configuredModel = "none"
    @State private var controlCount = 0
    @State private var abortCount = 0
    @State private var staleActionFinished = false
    @State private var promptRoute = "none"
    @State private var openedSession = "none"
    @State private var newWorkerAdded = false
    @State private var dashboardChanged = false
    @State private var dashboardReads = "none"
    @State private var firstRevealAt: Date?
    @State private var deliveredNotifications = HostedDeliveredNotificationFixture()
    private let actionProbe = HostedHomeActionProbe()
    private let arguments = HostedLaunch.arguments
    private let profile = GatewayProfile(id: "home-shell-fixture", label: "Home fixture", host: "localhost", port: 9847, machineId: "home-shell-fixture")
    private let gateway: HostedHomeShellGateway
    private let homeActivity = PresentationActivityCoordinator()

    init() {
        let arguments = HostedLaunch.arguments
        let initialState = arguments.first(where: { $0.hasPrefix("-home-shell-") })?.replacingOccurrences(of: "-home-shell-", with: "") ?? "undesignated"
        let gateway = HostedHomeShellGateway(initialState: initialState,
            phase: arguments.first(where: { $0.hasPrefix("-home-phase-") })?.replacingOccurrences(of: "-home-phase-", with: ""),
            delayed: arguments.contains("-home-control-delayed"),
            emptyContext: arguments.contains("-home-context-empty"),
            sheetState: arguments.first(where: { $0.hasPrefix("-home-sheet-") })?.replacingOccurrences(of: "-home-sheet-", with: ""))
        self.gateway = gateway
        if arguments.contains("-home-dashboard-held-worker") { _ = HostedHomeFixtureRelease.newWorker }
        let store = AutomationFixtureProfileStore()
        let profiles = GatewayProfileStore(metadata: store, tokens: store)
        try! profiles.save(GatewayProfile(id: "home-shell-fixture", label: "Home fixture", host: "localhost", port: 9847, machineId: "home-shell-fixture"), token: "fixture-token")
        try! profiles.save(GatewayProfile(id: "competing-profile", label: "Other Mac", host: "other.example.test", port: 9847, machineId: "other-machine"), token: "other-fixture-token", selecting: false)
        let client = GatewayClient(socketFactory: GatewaySocketFactory { request in
            let secondary = arguments.contains("-home-dashboard-secondary") && request.url?.host == "other.example.test"
            return HostedHomeShellSocket(gateway: gateway, machineID: secondary ? "other-machine" : "home-shell-fixture")
        })
        let cacheRoot = FileManager.default.temporaryDirectory.appending(path: "home-shell-fixture")
        try? FileManager.default.removeItem(at: cacheRoot)
        _model = State(initialValue: AppModel(client: client, profiles: profiles,
            cache: SnapshotCache(root: cacheRoot.appending(path: "cache")),
            composerDraftStore: ComposerDraftStore(root: cacheRoot.appending(path: "drafts"))))
    }

    var body: some View {
        Group {
            if ready {
                SessionShellView()
                    .environment(model)
                    .environment(\.hostedHomeActionProbe, actionProbe)
                    .environment(\.tronPresentationActivityCoordinator, homeActivity)
                    .background {
                        InAppNoticeWindowInstaller(model: model, colorScheme: .light, presentationActivity: homeActivity)
                            .frame(width: 0, height: 0).allowsHitTesting(false)
                        ForegroundSheetProbeOverlay(model: model)
                    }
                    .tronPresentation()
                    .tronSettingsLayout().modifier(HostedHomePushTap(model: model, machineID: profile.machineId))
                    .overlay(alignment: .top) {
                        VStack {
                            if staleActionFinished {
                                Text("Stale action finished").accessibilityIdentifier("fixture.stale-action-finished")
                            }
                            Text("control-count:\(controlCount)").accessibilityIdentifier("fixture.home-control-count")
                            Text("prompt-route:\(promptRoute)").accessibilityIdentifier("fixture.home-prompt-route")
                            Text("opened-session:\(openedSession)").accessibilityIdentifier("fixture.home-opened-session")
                            Text(configuredModel).accessibilityIdentifier("fixture.home-configured-model")
                            Text("family=\(FontSettings.shared.selectedFamily.rawValue); dynamicType=\(dynamicTypeSize)")
                                .accessibilityIdentifier("fixture.home-typography")
                            Text("abort-count:\(abortCount)").accessibilityIdentifier("fixture.home-abort-count")
                            Text("home-status-count:\(homeStatusCount)")
                                .accessibilityIdentifier("fixture.home-status-count")
                            Text("task-list-reads:\(taskListReads)")
                                .accessibilityIdentifier("fixture.home-task-list-reads")
                            Text("home-reads:\(homeReads)").accessibilityIdentifier("fixture.home-read-counts")
                            Text("home-session-revision:\(model.selectedSnapshot?.revision ?? 0)")
                                .accessibilityIdentifier("fixture.home-session-revision")
                            Text(TronDashboardRevealProbe.shared.summary).accessibilityIdentifier("fixture.dashboard-reveals")
                            Text("menu-feedback:\(TronHapticsProbe.shared.count(.menuOpened))").accessibilityIdentifier("fixture.menu-feedback")
                            Text("sheet-feedback:\(TronHapticsProbe.shared.count(.sheetPresented))").accessibilityIdentifier("fixture.sheet-feedback")
                            Text(dashboardReads).accessibilityIdentifier("fixture.dashboard-catalog-reads")
                            Text(HomeUsageLayoutProbe.shared.summary).accessibilityIdentifier("fixture.home-usage-layout")
                            Text("home-diagnostics connected=\(model.connectionState) home-capable=\(model.homeStatus.isAvailable) capabilities=\(String(describing: model.gatewayInfo?.capabilities)) home-phase=\(String(describing: model.homeStatus.status?.phase)) selected-profile=\(String(describing: model.profiles.selected?.id))")
                                .accessibilityIdentifier("fixture.home-diagnostics")
                        }
                        .font(.system(size: 1)).opacity(0.01)
                    }
                    .overlay(alignment: .top) {
                        if arguments.contains("-delivered-notifications") {
                            HostedDeliveredNotificationControls(fixture: deliveredNotifications,
                                home: arguments.contains("-delivered-home")).padding(.top, 40)
                        }
                    }
                    .overlay(alignment: .center) {
                        if arguments.contains("-home-stale-route") {
                            Button("Invoke stale Home action") {
                                let callback = actionProbe.pause
                                Task { @MainActor in
                                    do {
                                        let other = GatewayProfile(id: "competing-profile", label: "Other Mac", host: "other.example.test", port: 9847, machineId: profile.machineId)
                                        try model.profiles.save(other, token: "other-fixture-token")
                                        try await model.connectHostedGateway(profile: other, token: "other-fixture-token")
                                        callback?()
                                        try await Task.sleep(for: .seconds(1))
                                        staleActionFinished = true
                                    } catch { self.error = error.localizedDescription }
                                }
                            }
                            .accessibilityIdentifier("fixture.invoke-stale-home-action")
                        }
                    }
            } else if let error {
                Text(error)
            } else {
                ProgressView()
            }
        }
        .preferredColorScheme(arguments.contains("-home-dark") ? .dark : .light)
        .dynamicTypeSize(arguments.contains("-home-profile-hierarchy") ? HostedProfileHierarchyFixture.typeSize
                         : arguments.contains("-home-accessibility-type") ? .accessibility3 : .large)
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .inactive: model.becameInactive()
            case .background: model.enteredBackground()
            case .active: model.becameActive()
            @unknown default: break
            }
        }
        .task {
            do {
                if arguments.contains("-home-mount-before-connect") { ready = true }
                try await model.connectHostedGateway(profile: profile, token: "fixture-token")
                if arguments.contains("-home-dashboard-behavior") {
                    await model.refreshSessions()
                } else {
                model.sessions = [CatalogSession(SessionSummary(id: "ordinary-session", name: "Ordinary session", cwd: "/workspace",
                    parentSessionId: nil, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z",
                    messageCount: 0, firstMessage: "Ordinary session", phase: .idle, summaryRevision: 1),
                    gatewayProfileID: profile.id, gatewayProfileLabel: profile.label)]
                    + (arguments.contains("-home-sheet-dashboard-workers")
                        ? HostedHomeDashboardWorkers.sessions.map { $0.withGatewaySource(id: profile.id, label: profile.label) } : [])
                }
                if arguments.contains("-delivered-notifications") { try await deliveredNotifications.prepare() }
                if arguments.contains("-home-dashboard-secondary") {
                    model.dashboardPoolDidUpdate(profileID: "competing-profile",
                        sessions: HostedHomeDashboardWorkers.sessions.filter { $0.id == "chat-recent-unread" }
                            .map { $0.withGatewaySource(id: "competing-profile", label: "Other Mac") },
                        state: .connected, stopReason: nil)
                }
                ready = true
            } catch { self.error = error.localizedDescription }
        }
        .task(id: ready) {
            guard ready, arguments.contains("-home-dashboard-held-worker") else { return }
            await HostedHomeFixtureRelease.newWorker.wait()
            guard !Task.isCancelled, !newWorkerAdded else { return }
            newWorkerAdded = true
            model.sessions.append(HostedHomeDashboardWorkers.newWorker.withGatewaySource(id: profile.id, label: profile.label))
        }
        .task(id: ready) {
            guard ready else { return }
            await gateway.observeHomeReads { summary in homeReads = summary }
            while !Task.isCancelled {
                homeStatusCount = await gateway.statusCount()
                taskListReads = await gateway.taskListReadCount()
                taskStatusReads = await gateway.taskStatusReadCount()
                (controlCount, abortCount) = await gateway.controlCounts()
                configuredModel = await gateway.configuredModelIdentity()
                promptRoute = await gateway.lastPromptRoute()
                openedSession = await gateway.lastOpenedSession()
                dashboardReads = await gateway.dashboardReadSummary()
                if arguments.contains("-home-dashboard-live-change"), !dashboardChanged,
                   firstRevealAt.map({ Date().timeIntervalSince($0) > 15 }) == true {
                    dashboardChanged = true
                    await gateway.changeDashboard()
                    await model.refreshSessions()
                }
                if firstRevealAt == nil, !TronDashboardRevealProbe.shared.reveals.isEmpty { firstRevealAt = Date() }
                if arguments.contains("-home-dashboard-new-worker"), !newWorkerAdded,
                   model.sessions.contains(where: \.isHomeWorker) {
                    newWorkerAdded = true
                    model.sessions = model.sessions + [HostedHomeDashboardWorkers.newWorker.withGatewaySource(id: profile.id, label: profile.label)]
                }
                if !reconnectRequested {
                    if arguments.contains("-home-switch-profile-after-task-open"), taskStatusReads >= 1 {
                        reconnectRequested = true
                        let other = GatewayProfile(id: "competing-profile", label: "Other Mac", host: "other.example.test", port: 9847, machineId: profile.machineId)
                        do {
                            try model.profiles.save(other, token: "other-fixture-token", selecting: false)
                            await model.switchGateway(other)
                        } catch { self.error = error.localizedDescription }
                    } else if arguments.contains("-home-reconnect-after-task-list"), taskListReads >= 2 {
                        reconnectRequested = true
                        do { try await model.connectHostedGateway(profile: profile, token: "fixture-token") }
                        catch { self.error = error.localizedDescription }
                    }
                }
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            }
        }
    }
}

private actor HostedHomeShellGateway {
    private let initialState: String
    private var designated: Bool
    private var homeStatusCount = 0
    private var controlCount = 0
    private var abortCount = 0
    private var phase: String
    private var paused = false
    private let delayed: Bool
    private let emptyContext: Bool
    private let sheetState: String?
    private var refusedTaskPage = false
    private var taskListReads = 0
    private var taskStatusReads = 0
    private var configuredModels: [String] = HostedSettingsReviewSchema.scopeReview
        ? ["anthropic/claude-haiku-5-5", "openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"] : []
    private var foreground = HostedForegroundSheetScenario()
    private var taskRedelivered = false
    private var scopeRevoked = false
    private var grantRevoked = false
    private var materialized = false
    private var promptRoutes: [String] = []
    private var openedSessions: [String] = []
    private var dashboardCursors: [String] = []
    private var dashboardAttentionReads: [String] = []
    private var dashboardRevision = 1
    private var dashboardReadSessions = Set<String>()

    func dashboardReadSummary() -> String {
        "pages:\(Set(dashboardCursors).count) reads:\(dashboardAttentionReads.joined(separator: ",")) revision:\(dashboardRevision)"
    }

    func changeDashboard() { dashboardRevision += 1 }

    private func dashboardPage(_ params: [String: JSONValue]) -> JSONValue {
        let arguments = HostedLaunch.arguments
        let cursor = params["cursor"]?.stringValue ?? "0"
        dashboardCursors.append(cursor)
        let offset = Int(cursor) ?? 0
        let empty = arguments.contains("-home-dashboard-empty")
            || (dashboardRevision > 1 && arguments.contains("-home-dashboard-live-empty"))
        let rows = HostedHomeDashboardWorkers.sessions.filter { !empty || $0.isHomeWorker }.map { row -> JSONValue in
            var value = try! JSONValue.wire(row.summary.encode()).objectValue!
            if dashboardRevision > 1 && row.id == "chat-read" { value["name"] = .string("Renamed ordinary chat") }
            if dashboardReadSessions.contains(row.id) {
                value["isUnread"] = .bool(false)
                value["attentionRevision"] = .number(2)
            }
            return .object(value)
        }
        let end = min(offset + 3, rows.count)
        return .object(["sessions": .array(Array(rows[offset..<end])),
            "nextCursor": end < rows.count ? .string(String(end)) : .null,
            "listRevision": .number(Double(dashboardRevision)),
            "projectionToken": .string("dashboard:\(dashboardRevision)"),
            "archivedCount": .number(Double(HostedHomeDashboardWorkers.archived.isEmpty ? 1 : HostedHomeDashboardWorkers.archived.count))])
    }
    private var profileItems: [HostedProfileItem] = HostedHomeToolFixture.profileItems
    private var profileUndo: [String: (before: [HostedProfileItem], after: [HostedProfileItem])] = [:]
    private var profileChangeCount = 0
    init(initialState: String, phase: String? = nil, delayed: Bool = false, emptyContext: Bool = false, sheetState: String? = nil) {
        self.sheetState = sheetState
        self.emptyContext = emptyContext
        self.initialState = initialState
        designated = initialState == "ready" || initialState == "rollover"
        self.phase = phase ?? "ready"
        paused = phase == "paused"
        self.delayed = delayed
    }
    func statusCount() -> Int { homeStatusCount }
    func taskListReadCount() -> Int { taskListReads }
    func taskStatusReadCount() -> Int { taskStatusReads }

    private static let historyScript: [(actor: String, kind: String?, text: String)] = [
        ("you", nil, "Retire the summary memory, but keep a backup I can restore."),
        ("home", nil, "Done: the backup is in files/home-memory-2026-12-07 and the restore command is in the card."),
        ("worker", "task-result", "context-stack-s2 finished: gate green in 40.1 s, merged as 8e1f2a0."),
        ("automation", "trigger", "Morning review: 3 decisions waiting, 2 tasks running, the Mac is quiet."),
        ("you", "decision", "Decision answered: Approve option B — keep the scrubber."),
        ("home", nil, "Merging now and sharing a phone build; I'll post the install link here."),
        ("gateway", "trigger", "Version change: Gateway 0.14.2 → 0.14.3 after Replace."),
        ("worker", "checkin", "tron-history-2840: home.history now reads the index off the event loop; next, measure on a copy."),
        ("subagent", "subagent-notice", "Reviewer ACCEPT at 3c1d9e4: no findings; the removal pass deleted the tab enum."),
        ("you", nil, "Show me what you read on each request."),
        ("home", nil, "Here is the window: 2,140 of 30,000 tokens, newest at the bottom."),
        ("worker", "message", "Simulator lane freed; heavy slot released."),
    ]

    private func historyEvent(_ index: Int, minutesAgo: Double) -> JSONValue {
        let line = Self.historyScript[index % Self.historyScript.count]
        var event: [String: JSONValue] = ["id": .string("e\(index)"), "actor": .string(line.actor),
                                          "at": .string(isoAgo(minutesAgo * 60)), "text": .string(line.text)]
        if let kind = line.kind { event["kind"] = .string(kind) }
        return .object(event)
    }

    private func historyFixture() -> JSONValue {
        let source = { (kind: String, sessions: Int, messages: Int, days: Double) -> JSONValue in
            .object(["kind": .string(kind), "sessions": .number(Double(sessions)), "messages": .number(Double(messages)),
                     "firstAt": .string(self.isoAgo(days * 86_400)), "lastAt": .string(self.isoAgo(120))])
        }
        let count = HostedLaunch.arguments.contains("-history-long") ? 60 : 4
        return .object([
            "window": .object(["budget": .number(30_000), "tokens": .number(2_140), "turns": .number(3),
                "items": .array((0..<count).map { historyEvent($0, minutesAgo: Double(count - $0) * 47) })]),
            "search": .object(["status": .string("ready"), "sources": .array([
                source("home", 48, 55_230, 58), source("worker", 429, 158_746, 25),
                source("subagent", 7_032, 775_366, 117), source("chat", 1_600, 245_225, 118),
            ])]),
        ])
    }

    private func historySearchFixture(_ params: [String: JSONValue]) -> JSONValue {
        let sources = ["home", "worker", "subagent", "chat"]
        let filter = params["source"]?.stringValue
        let hits: [JSONValue] = (0..<8).compactMap { index in
            let line = Self.historyScript[(index * 5) % Self.historyScript.count]
            let source = sources[index % 4]
            guard filter == nil || filter == source else { return nil }
            var hit: [String: JSONValue] = ["id": .string("h\(index)"), "source": .string(source), "actor": .string(line.actor),
                                            "at": .string(isoAgo(Double(index * 9 + 1) * 3_600)), "snippet": .string(line.text)]
            if let kind = line.kind { hit["kind"] = .string(kind) }
            return .object(hit)
        }
        return .object(["total": .number(312), "capped": .bool(false), "hits": .array(hits),
            "bySource": .array(zip(sources, [41, 188, 63, 20]).map { .object(["kind": .string($0), "count": .number(Double($1))]) })])
    }

    private func historyReadFixture(_ params: [String: JSONValue]) -> JSONValue {
        let cited = params["id"]?.stringValue ?? "e1"
        return .object(["cited": .string(cited), "source": .string("home"), "events": .array([
            historyEvent(0, minutesAgo: 140), .object(["id": .string(cited), "actor": .string("home"), "at": .string(isoAgo(130 * 60)),
                "text": .string("Done: the backup is in `files/home-memory-2026-12-07`.\n\nRestore it with:\n\n```\nscripts/tron home memory restore 2026-12-07\n```\n\nNothing else changed.")]),
            historyEvent(2, minutesAgo: 120),
        ])])
    }

    private func chapterEventsFixture() -> JSONValue {
        let total = 1_240
        let events = (0..<120).map { historyEvent($0, minutesAgo: 10 * 86_400 / 60 + Double(120 - $0) * 95) }
        return .object(["ordinal": .number(1), "total": .number(Double(total)), "start": .number(Double(total - 120)),
                        "events": .array(events)])
    }

    private func chapterTranscriptFixture() -> JSONValue {
        let lines: [(String, String)] = [("user", "Retire the summary memory, but keep a backup I can restore."),
            ("assistant", "Backing it up first, then retiring. I'll post the restore command when it's done."),
            ("user", "Also tell me what History will look like afterwards."),
            ("assistant", "History keeps everything searchable: Home reads its recent window word for word, and `history find` reaches the rest.")]
        let items: [JSONValue] = lines.enumerated().map { index, line in
            .object(["id": .string("c\(index)"), "presentationId": .string("c\(index)"), "parentId": index == 0 ? .null : .string("c\(index - 1)"),
                     "timestamp": .string(isoAgo(Double(11 * 86_400 - index * 300))), "kind": .string("message"), "role": .string(line.0),
                     "content": .array([.object(["id": .string("c\(index)-t"), "ordinal": .number(0), "type": .string("text"), "text": .string(line.1)])])])
        }
        return .object(["items": .array(items), "start": .number(0), "end": .number(4), "total": .number(4)])
    }

    private func chapterListFixture() -> JSONValue {
        .object([
            "homeId": .string("home-fixture"), "generation": .number(1), "enabled": .bool(designated),
            "limits": .object(["softBytes": .number(25_165_824), "softEntries": .number(50_000),
                                "hardBytes": .number(209_715_200), "hardEntries": .number(100_000)]),
            "chapters": .array([
                .object(["sessionId": .string("home-chapter-sealed"), "ordinal": .number(1), "state": .string("sealed"),
                         "createdAt": .string(isoAgo(40 * 86_400)), "sealedAt": .string(isoAgo(10 * 86_400)),
                         "activationStarted": .bool(true), "sessionPresent": .bool(true),
                         "bytes": .number(25_165_824), "entries": .number(50_001),
                         "contents": .object(["firstAt": .string(isoAgo(40 * 86_400)), "lastAt": .string(isoAgo(10 * 86_400)),
                             "userMessages": .number(412), "homeReplies": .number(409), "tasksDelegated": .number(7)])]),
                .object(["sessionId": .string("home-session"), "ordinal": .number(2), "state": .string("active"),
                         "createdAt": .string(isoAgo(3 * 86_400)), "activationStarted": .bool(true),
                         "sessionPresent": .bool(true),
                         "bytes": .number(480), "entries": .number(12),
                         "contents": .object(["firstAt": .string(isoAgo(3 * 86_400)), "lastAt": .string(isoAgo(3 * 60)),
                             "userMessages": .number(6), "homeReplies": .number(6), "tasksDelegated": .number(1)])]),
            ]),
        ])
    }
    func controlCounts() -> (Int, Int) { (controlCount, abortCount) }
    func configuredModelIdentity() -> String { configuredModels.isEmpty ? "none" : configuredModels.joined(separator: ",") }
    func lastPromptRoute() -> String { promptRoutes.last ?? "none" }
    func lastOpenedSession() -> String { openedSessions.last ?? "none" }
    func capabilities() -> [String] { foreground.capabilities((sheetState == "dashboard-workers" ? [ProviderUsageCapability.name] : []) + ["sessions.v1", "context-window.v1", "skill-prompt.v1"]
        + (HostedHomeDashboardWorkers.archived.isEmpty ? [] : [SessionArchiveCapability.name])
        + (HostedDecisionFixture.enabled ? ["decisions.v1"] : [])) }
    private var decisions = HostedDecisionFixture()

    private var homeReads: [String: Int] = [:]
    private var onHomeRead: (@MainActor @Sendable (String) -> Void)?
    func observeHomeReads(_ observer: @escaping @MainActor @Sendable (String) -> Void) { onHomeRead = observer }
    func homeReadSummary() -> String {
        ["home.status", "home.context", "home.history", "home.chapterList", "tasks.list", "tasks.status", "home.taskPermissions"]
            .map { "\($0)=\(homeReads[$0, default: 0])" }.joined(separator: ",")
    }

    private func profileChange(_ params: [String: JSONValue]) -> (JSONValue?, JSONValue?) {
        guard params["commandId"]?.stringValue != nil, case .array(let changes)? = params["changes"], !changes.isEmpty else { return taskRefusal() }
        profileChangeCount += 1
        if HostedLaunch.arguments.contains("-home-profile-conflict"), profileChangeCount == 1 {
            return (nil, .object(["code": .string("conflict"), "message": .string("This profile item changed since it was read; review it and try again"),
                "retryable": .bool(false)]))
        }
        let before = profileItems
        var touched: [String] = []
        let now = ISO8601DateFormatter().string(from: Date())
        for change in changes {
            guard let object = change.objectValue, let action = object["action"]?.stringValue, let id = object["id"]?.stringValue,
                  let index = profileItems.firstIndex(where: { $0.id == id && $0.status == "active" }),
                  object["expectedRevision"]?.stringValue == profileItems[index].revisionId else {
                profileItems = before
                return (nil, .object(["code": .string("conflict"), "message": .string("This profile item changed since it was read; review it and try again"), "retryable": .bool(false)]))
            }
            var item = profileItems[index]
            item.revisionId = UUID().uuidString.lowercased(); item.updatedAt = now
            switch action {
            case "confirm": item.confirmed = true
            case "refine":
                item.text = object["text"]?.stringValue ?? item.text; item.kind = object["kind"]?.stringValue ?? item.kind; item.confirmed = true
            case "retire": item.status = "retired"
            case "supersede":
                let next = HostedProfileItem(id: UUID().uuidString.lowercased(), revisionId: UUID().uuidString.lowercased(),
                    kind: object["kind"]?.stringValue ?? item.kind, path: item.path, text: object["text"]?.stringValue ?? item.text,
                    confirmed: true, status: "active", createdAt: now, updatedAt: now)
                item = profileItems[index]; item.status = "superseded"
                profileItems.append(next); touched.append(next.id)
            default: return taskRefusal()
            }
            profileItems[index] = item
            touched.insert(id, at: 0)
        }
        let changeIDs = touched.map { _ in UUID().uuidString.lowercased() }
        for id in changeIDs { profileUndo[id] = (before, profileItems) }
        return (.object(["status": .string("applied"), "tier": .string("quiet"),
            "changes": .array(changeIDs.map { .object(["changeId": .string($0)]) }),
            "items": try! JSONValue.encode(profileItems.filter { touched.contains($0.id) })]), nil)
    }

    private func profileUndo(_ params: [String: JSONValue]) -> (JSONValue?, JSONValue?) {
        guard let changeID = params["changeId"]?.stringValue, let recorded = profileUndo[changeID] else { return taskRefusal() }
        profileItems = recorded.before
        for (key, value) in profileUndo where value.after == recorded.after { profileUndo.removeValue(forKey: key) }
        return (.object(["status": .string("applied"), "tier": .string("quiet"), "changes": .array([])]), nil)
    }

    func handle(_ method: String, _ params: [String: JSONValue]) async throws -> (JSONValue?, JSONValue?) {
        await ForegroundSheetProbe.record("rpc", method, params: params)
        if method.hasPrefix("home.") || method.hasPrefix("tasks.") {
            homeReads[method, default: 0] += 1
            if let onHomeRead { await onHomeRead(homeReadSummary()) }
        }
        switch method {
        case "session.list" where params["archived"]?.stringValue == "only":
            return (.object(["sessions": .array(HostedHomeDashboardWorkers.archived.map { try! JSONValue.wire($0.encode()) }), "nextCursor": .null,
                "listRevision": .number(1), "projectionToken": .string("home-shell-archived:1")]), nil)
        case "session.list" where HostedLaunch.arguments.contains("-home-dashboard-behavior"):
            return (dashboardPage(params), nil)
        case "session.list":
            let row = SessionSummary(id: "ordinary-session", name: "Ordinary session", cwd: "/workspace", parentSessionId: nil,
                createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", messageCount: 0,
                firstMessage: "Ordinary session", phase: .idle, summaryRevision: 1)
            let workers = sheetState == "dashboard-workers" ? HostedHomeDashboardWorkers.sessions : []
            return (.object(["sessions": .array(([row] + workers.map(\.summary)).map { try! JSONValue.wire($0.encode()) }), "nextCursor": .null,
                "listRevision": .number(1), "projectionToken": .string("home-shell-fixture:1"),
                "archivedCount": .number(Double(HostedHomeDashboardWorkers.archived.count))]), nil)
        case "device.list":
            return (foreground.devices, nil)
        case "provider.list" where sheetState == "dashboard-workers":
            return (foreground.providers(HostedHomeDashboardWorkers.providers), nil)
        case "provider.usage":
            if HostedLaunch.arguments.contains("-home-dashboard-usage-delay") {
                try await Task.sleep(for: .seconds(6))
            }
            return (HostedHomeDashboardWorkers.usage, nil)
        case "provider.list":
            return (foreground.providers(.object(["providers": .array([.object(["id": .string("fixture"), "name": .string("Fixture"),
                "configured": .bool(true), "authMethods": .array([]), "modelCount": .number(3)])])])), nil)
        case "model.list":
            return (.object(["models": .array([anthropicModel("claude-opus-5-5", name: "Claude Opus 5.5", window: 1_000_000),
                anthropicModel("claude-haiku-5-5", name: "Claude Haiku 5.5", window: 200_000), model("virtual", name: "Virtual model", virtual: true)]), "nextCursor": .null]), nil)
        case "model.recent": return (.object(["models": .array([])]), nil)
        case "home.profileChange":
            return profileChange(params)
        case "settings.undo":
            return profileUndo(params)
        case "home.taskHistory" where HostedHomeTaskHistoryFixture.enabled:
            return (HostedHomeTaskHistoryFixture.history(params), nil)
        case "tasks.list":
            guard params["owner"]?.stringValue == "home" else { return taskRefusal() }
            taskListReads += 1
            if HostedHomeTaskHistoryFixture.enabled {
                let active = HostedHomeTaskHistoryFixture.row(taskSummary("active"))
                return (.object(["items": .array(params["filter"]?.stringValue == "finished" ? [] : [active]),
                                 "counts": .object(["active": .number(1), "finished": .number(0), "since": .number(1)])]), nil)
            }
            if sheetState == "tasks-error", taskListReads == 2 {
                return (nil, .object(["code": .string("busy"), "message": .string("Task list unavailable"), "retryable": .bool(true)]))
            }
            if sheetState == "paging" {
                let offset = params["cursor"]?.stringValue.flatMap(Int.init) ?? 0
                if offset > 0, !refusedTaskPage {
                    refusedTaskPage = true
                    return (nil, .object(["code": .string("busy"), "message": .string("Older tasks temporarily unavailable"), "retryable": .bool(true)]))
                }
                let limit = params["limit"]?.intValue ?? 20
                let end = min(offset + limit, 45)
                let items = (offset..<end).map { index -> JSONValue in
                    if index == 0 { return taskSummary("active") }
                    var row = taskSummary("terminal").objectValue!
                    row["taskId"] = .string("paged-\(index)")
                    row["title"] = .string("Pagination task \(index)")
                    row["createdAt"] = .number(1_700_000_000_000 - Double(index * 1000))
                    row["updatedAt"] = row["createdAt"]
                    return .object(row)
                }
                var page: [String: JSONValue] = ["items": .array(items), "counts": .object(["active": .number(1), "finished": .number(44), "since": .number(3)])]
                if end < 45 { page["nextCursor"] = .string(String(end)) }
                return (.object(page), nil)
            }
            let empty = sheetState == "tasks-empty"
            return (.object(["items": .array(empty ? [] : [taskSummary("active"), taskSummary("terminal")]),
                             "counts": .object(["active": .number(empty ? 0 : 1), "finished": .number(empty ? 0 : 1), "since": .number(empty ? 0 : 2)])]), nil)
        case "tasks.status":
            taskStatusReads += 1
            guard params["owner"]?.stringValue == "home" else { return taskRefusal() }
            guard let id = params["taskId"]?.stringValue,
                  ["active", "terminal"].contains(id) || (sheetState == "paging" && id.hasPrefix("paged-")) else { return taskRefusal() }
            if HostedHomeTaskHistoryFixture.enabled {
                var record = taskRecord(id).objectValue!
                record["title"] = .string("Restructure #1345 · Phase 3")
                record["checkins"] = .array([HostedHomeTaskHistoryFixture.checkin(22)])
                record["intent"] = .object(["text": .string("Review the retained task and its complete progress history.")])
                return (.object(record), nil)
            }
            return (taskRecord(id), nil)
        case "home.taskPermissions":
            if sheetState == "tasks-empty" {
                try? await Task.sleep(for: .seconds(1))
                return (nil, .object(["code": .string("conflict"), "message": .string("Home task permissions refused"), "retryable": .bool(false),
                                      "details": .object(["reason": .string("not-initialized")])]))
            }
            if !HostedLaunch.arguments.contains("-home-permissions-granted") {
                return (.object(["revision": .number(1), "scopes": .array([]), "needsReconfirmation": .bool(false),
                                 "requests": .array([]), "decisions": .array([]), "grants": .array([])]), nil)
            }
            return (taskPermissions(), nil)
        case "tasks.spend":
            return (.object(["tasks": .number(2), "inputTokens": .number(24), "cacheReadTokens": .number(960), "cacheWriteTokens": .number(0), "outputTokens": .number(6)]), nil)
        case "tasks.report", "tasks.transcript":
            guard params["owner"]?.stringValue == "home", let id = params["taskId"]?.stringValue, ["active", "terminal"].contains(id) else { return taskRefusal() }
            let text = method == "tasks.report"
                ? (id == "terminal" ? "## Garden review email\n\nDrafted the summary of Thursday's review and **sent it for approval**.\n\n- Beds 3 and 4 move to spring\n- Irrigation quote attached" : "")
                : "entry=e1 kind=user\nDraft the email that summarises Thursday's garden review.\n\nentry=e2 kind=assistant\nReading the review notes now.\n\nentry=e3 kind=tool\nread notes/garden-review.md\n\nentry=e4 kind=assistant\nThe draft is ready and sent for approval."
            return (.object(["taskId": .string(id), "settled": .bool(id == "terminal"), "offset": .number(0), "bytes": .number(Double(text.utf8.count)),
                             "text": .string(text), "nextOffset": .null]), nil)
        case "tasks.steer", "tasks.stop", "tasks.resume":
            guard params["commandId"]?.stringValue != nil, params["owner"]?.stringValue == "home", let id = params["taskId"]?.stringValue,
                  params["operationId"]?.stringValue == "task-operation" else { return taskRefusal() }
            controlCount += 1
            return (method == "tasks.resume" ? .object(["taskId": .string("\(id)-resumed"), "sessionId": .string("worker-session"), "operationId": .string("resume-operation")])
                : .object(["accepted": .bool(true)]), nil)
        case "home.redeliverTaskResult":
            guard params["commandId"]?.stringValue != nil, params["taskId"]?.stringValue == "terminal",
                  params["homeId"]?.stringValue == "home-fixture", params["routeGeneration"]?.intValue == 2 else { return taskRefusal() }
            taskRedelivered = true; controlCount += 1; return (.object(["accepted": .bool(true)]), nil)
        case "home.revokeTaskScope", "home.revokeTaskGrant", "home.reconfirmPermissions":
            guard params["commandId"]?.stringValue != nil else { return taskRefusal() }
            if method == "home.revokeTaskScope" {
                guard params["scopeId"]?.stringValue == "scope-one" else { return taskRefusal() }; scopeRevoked = true
            }
            if method == "home.revokeTaskGrant" {
                guard params["grantId"]?.stringValue == "grant-one" else { return taskRefusal() }; grantRevoked = true
            }
            controlCount += 1; return (.object(["accepted": .bool(true)]), nil)
        case "home.profileList" where HostedLaunch.arguments.contains("-home-profile-empty"):
            return (.object(["items": .array([]), "unclassified": .number(0)]), nil)
        case "home.profileList":
            return (.object(["items": try JSONValue.encode(profileItems), "unclassified": .number(0)]), nil)
        case "home.chapterList":
            return (chapterListFixture(), nil)
        case "home.history":
            return (historyFixture(), nil)
        case "home.historySearch":
            return (historySearchFixture(params), nil)
        case "home.historyRead":
            return (historyReadFixture(params), nil)
        case "home.chapterEvents":
            return (chapterEventsFixture(), nil)
        case "home.chapterTranscript":
            return (chapterTranscriptFixture(), nil)
        case "home.context":
            return (contextProjection(), nil)
        case "home.prompt":
            if let resources = params["resourceInvocations"]?.arrayValue, !resources.isEmpty {
                let names = resources.compactMap { $0.objectValue }.map {
                    "\($0["source"]?.stringValue ?? "?"):\($0["name"]?.stringValue ?? "?")"
                        + (($0["arguments"]?.stringValue ?? "").isEmpty ? "" : "=\($0["arguments"]!.stringValue!)")
                }
                promptRoutes.append("home.prompt:\(names.joined(separator: "+")):\(params["text"]?.stringValue ?? "")")
                return (.object(["logicalSessionId": .string("home"), "homeId": .string("home-fixture"), "bindingRevision": .number(1),
                    "sessionId": .string("home-session"), "operationId": .string("resource-operation")]), nil)
            }
            promptRoutes.append("home.prompt")
            guard params["commandId"]?.stringValue != nil, params["text"]?.stringValue == "After rollover" else { return taskRefusal() }
            materialized = true
            return (.object(["logicalSessionId": .string("home"), "homeId": .string("home-fixture"), "bindingRevision": .number(2),
                "sessionId": .string("home-successor"), "operationId": .string("successor-operation")]), nil)
        case "session.prompt":
            promptRoutes.append("session.prompt:\(params["sessionId"]?.stringValue ?? "none")")
            return (nil, .object(["code": .string("conflict"), "message": .string("Sealed chapter refused"), "retryable": .bool(false)]))
        case "home.status":
            homeStatusCount += 1; if HostedLaunch.arguments.contains("-home-status-cycle") { phase = homeStatusCount % 3 == 1 ? "ready" : "active" }
            if sheetState == "navigation-refresh", homeStatusCount > 1 {
                try await Task.sleep(for: .seconds(4))
            }
            if sheetState == "delayed-status", !configuredModels.isEmpty { try? await Task.sleep(for: .seconds(4)) }
            return (homeStatus(), nil)
        case "home.designate":
            if delayed { try? await Task.sleep(for: .seconds(6)) }
            designated = true
            return (.object(["homeId": .string("home-fixture"), "sessionId": .string("home-session"), "generation": .number(1)]), nil)
        case "settings.resolve":
            if sheetState == "delayed-status", !configuredModels.isEmpty { try? await Task.sleep(for: .seconds(4)) }
            return (homeSettingsResolution(), nil)
        case "home.pauseMemory", "home.resumeMemory", "settings.change", "home.disable":
            if method == "settings.change", params["dryRun"]?.boolValue == true {
                return (settingsChangePreview(params), nil)
            }
            controlCount += 1
            let memoryChange = params["changes"]?.arrayValue?.first?.objectValue
            if method == "settings.change", memoryChange?["key"]?.stringValue == "model.ref[role=chat]" {
                guard memoryChange?["layer"]?.stringValue == "session",
                      params["target"]?.objectValue?["kind"]?.stringValue == "home" else { return taskRefusal() }
                settingsModelOverridden = memoryChange?["op"]?.stringValue != "unset"
                return (fixtureSettingsChangeResult(key: "model.ref[role=chat]"), nil)
            }
            if method == "settings.change", memoryChange?["key"]?.stringValue == "tools.active" {
                guard memoryChange?["layer"]?.stringValue == "session",
                      params["target"]?.objectValue?["kind"]?.stringValue == "home" else { return taskRefusal() }
                homeTools = memoryChange?["value"]?.arrayValue?.compactMap(\.stringValue) ?? Self.defaultHomeTools
                return (fixtureSettingsChangeResult(key: "tools.active"), nil)
            }
            if method == "settings.change", memoryChange?["key"]?.stringValue != "model.queue[role=background]" { return (nil, nil) }
            if method == "home.pauseMemory" { paused = true; if phase != "active" { phase = "paused" } }
            if method == "home.resumeMemory" { paused = false; phase = "ready" }
            if method == "settings.change" {
                guard memoryChange?["op"]?.stringValue == "unset" else { return taskRefusal() }
                configuredModels = []
            }
            if method == "home.disable" { designated = false; phase = "disabled" }
            let result = method == "settings.change"
                ? fixtureSettingsChangeResult(key: "model.queue[role=background]")
                : JSONValue.object(["paused": .bool(paused)])
            return (result, nil)
        case "session.abort":
            if params["sessionId"]?.stringValue == "home-session", params["operationId"]?.stringValue == "home-operation",
               params["kind"]?.stringValue == "agent", params["commandId"]?.stringValue != nil {
                abortCount += 1
                phase = paused ? "paused" : "ready"
            }
            return (.object(["aborted": .bool(abortCount > 0)]), nil)
        case "session.open":
            let sessionID = params["sessionId"]?.stringValue ?? "home-session"
            openedSessions.append(sessionID)
            if let latency = HostedHomePushTap.openLatency { try? await Task.sleep(for: latency) }
            var snapshot = SessionSnapshot(sessionId: sessionID, runtimeGeneration: "fixture-runtime", revision: 1, eventSequence: 1,
                phase: foreground.queueEnabled || phase == "active" ? .running : .idle, acceptsQueuedPrompts: true, configurationBlocker: .null,
                name: sessionID.hasPrefix("home-") ? "Home fixture chat" : "Ordinary session chat", cwd: "/workspace",
                thinkingLevel: "medium", availableThinkingLevels: [],
                stats: SessionStats(userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
                    tokens: .init(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0), cost: 0),
                queueRevision: foreground.queueRevision, queuedItems: foreground.queuedItems, automaticCompactionEnabled: true,
                transcript: [], transcriptStart: 0, transcriptTotal: 0,
                operation: phase == "active" ? SessionOperationState(id: "home-operation", kind: .prompt,
                    startedAt: "2026-01-01T00:00:00Z", lifecycle: .running) : nil,
                toolExecutions: [], liveActivityRevision: 0, extensionActivityAsOf: "2026-01-01T00:00:00.000Z",
                extensionPresentation: ExtensionPresentationState(version: .v3, hostEpoch: "fixture", revision: 1, capabilities: [], diagnostics: [],
                    semanticState: .init(statuses: WireMap([]), statusOwners: WireMap([]), working: .init(visible: false, indicator: .init(kind: .default_, frames: [])),
                        widgets: [], toolsExpanded: false, editorRevision: 0, editorText: ""),
                    surfaces: [], pendingInteractions: []), diagnostics: [])
            if sessionID.hasPrefix("home-") { applyHomeChatConfiguration(to: &snapshot) }
            if sessionID == "home-session", HostedInboundEventFixture.enabled {
                snapshot.transcript = HostedInboundEventFixture.transcript
                snapshot.transcriptTotal = snapshot.transcript.count
            }
            if sessionID == "home-session", HostedDecisionFixture.enabled {
                snapshot.transcript = HostedDecisionFixture.inlineTranscript
                snapshot.transcriptTotal = snapshot.transcript.count
            }
            if sessionID == "home-session" { homeSnapshot = snapshot }
            return (.object(["session": try! JSONValue.wire(snapshot.encode()), "syncToken": .string("fixture-sync"),
                "subscriptionToken": .string("fixture-subscription"), "completionRevision": .number(HostedLaunch.arguments.contains("-home-dashboard-behavior") ? 1 : 0)]), nil)
        case "session.sync": return (.object(["synchronized": .bool(true)]), nil)
        case "session.close": return (.object(["closed": .bool(true)]), nil)
        case "session.commands":
            func user(_ name: String, _ source: String, _ description: String, hint: String? = nil, title: String? = nil) -> JSONValue {
                let row: [String: JSONValue?] = ["name": .string(name), "source": .string(source), "description": .string(description),
                    "resourceSource": .string("auto"), "resourceScope": .string("user"), "resourceOrigin": .string("top-level"),
                    "argumentHint": hint.map(JSONValue.string), "title": title.map(JSONValue.string)]
                return .object(row.compactMapValues { $0 })
            }
            return (.object(["commands": .array([
                user("daily-brief", "prompt", "Draft a short daily brief from my notes", hint: "<topic>"),
                user("weekly-review", "prompt", "Review the week's notes and open loops"),
                user("skill:jev", "skill", "Use Tron's explicit typed Jev decision adapter for bounded workflow decisions.", title: "Jev Decisions"),
                user("skill:wordcraft", "skill", "Create, edit, inspect, render and convert word-processor documents."),
            ])]), nil)
        case "session.attention.read":
            let sessionID = params["sessionId"]?.stringValue ?? "missing"
            dashboardAttentionReads.append("\(sessionID):\(params["throughCompletionRevision"]?.intValue ?? -1)")
            dashboardReadSessions.insert(sessionID)
            dashboardRevision += 1
            return (.object(["completionRevision": .number(1), "attentionRevision": .number(2), "isUnread": .bool(false)]), nil)
        case let method where method.hasPrefix("decision.") && HostedDecisionFixture.enabled:
            return decisions.handle(method, params)
        default: return (nil, .object(["code": .string("not_found"), "message": .string("Not part of this fixture: \(method)"), "retryable": .bool(false)]))
        }
    }

    private var settingsModelOverridden = true
    private var homeTools = HostedHomeShellGateway.defaultHomeTools
    private static let defaultHomeTools = ["ask_user", "display", "notify", "delegate", "task", "profile",
                             "web_search", "web_fetch", "history", "knowledge", "read_file", "settings"]
    private func homeSettingsResolution() -> JSONValue {
        let modelValue: JSONValue = .object(["provider": .string("anthropic"), "id": .string(settingsModelOverridden ? "claude-opus-5-5" : "claude-haiku-5-5")])
        let modelKey: JSONValue = .object([
            "key": .string("model.ref[role=chat]"), "group": .string("model"),
            "value": modelValue, "display": .string(settingsModelOverridden ? "Claude Opus 5.5" : "Claude Haiku 5.5"),
            "layer": .string(settingsModelOverridden ? "session" : "global"), "origin": .string("inherited"), "applied": .bool(true),
            "overridden": .bool(HostedSettingsReviewSchema.scopeReview && settingsModelOverridden),
            "layers": .array([.object(["layer": .string("session"), "value": settingsModelOverridden ? modelValue : .null]), .object(["layer": .string("global")])]),
            "badges": .array(settingsModelOverridden ? [
                .object(["kind": .string("layer"), "label": .string("Set in Home profile")]),
                .object(["kind": .string("source"), "label": .string("Home profile")])
            ] : [.object(["kind": .string("layer"), "label": .string("Set on Mac")])]),
        ])
        let memoryName = configuredModels.isEmpty ? "Subagent queue" : "\(configuredModels.count) model\(configuredModels.count == 1 ? "" : "s")"
        let memoryKey: JSONValue = .object([
            "key": .string("model.queue[role=background]"), "qualifiers": .object(["role": .string("background")]),
            "group": .string("workers"), "value": .array(configuredModels.map(JSONValue.string)),
            "display": .string(memoryName), "layer": .string(configuredModels.isEmpty ? "global" : "session"), "applied": .bool(true),
            "overridden": .bool(HostedSettingsReviewSchema.scopeReview && !configuredModels.isEmpty),
            "badges": .array([.object(["kind": .string("source"), "label": .string(configuredModels.isEmpty ? "Tron default" : "Set in Home profile")])]),
            "layers": .array([.object(["layer": .string("session"), "value": configuredModels.isEmpty ? .null : .array(configuredModels.map(JSONValue.string))]), .object(["layer": .string("global")]), .object(["layer": .string("global")])]),
        ])
        let homeKeys = HostedSettingsReviewSchema.additionalKeys.filter {
            !["model.thinking[role=chat]", "tools.active"].contains($0.objectValue?["key"]?.stringValue ?? "")
                && !(HostedSettingsReviewSchema.scopeReview && $0.objectValue?["key"]?.stringValue == "model.queue[role=subagent]")
        }.filter {
            let id = $0.objectValue?["key"]?.stringValue ?? ""
            return !id.hasPrefix("context.compaction") && !id.hasPrefix("context.branchSummary")
                && !id.hasPrefix("tools.codemode") && !id.hasPrefix("tools.shell")
                && !["model.thinking[role=summarizer]", "run.cacheWarming"].contains(id)
        }
        let reviewKeys = HostedSettingsReviewSchema.scopeReview ? [HostedSettingsReviewSchema.key("model.queue[role=subagent]", "workers", .array(["anthropic/claude-haiku-5-5", "openai/gpt-6-luna", "opencode-go/deepseek-v4.1-flash"].map(JSONValue.string)), "3 models", layer: "session")] : []
        let thinkingKey = HostedSettingsReviewSchema.key("model.thinking[role=chat]", "model", .string("high"), "High", layer: "session")
        let contextWindowKey = HostedSettingsReviewSchema.key("model.contextWindow", "model", .number(200_000), "200K tokens", qualifiers: ["model": "anthropic/\(settingsModelOverridden ? "claude-opus-5-5" : "claude-haiku-5-5")"])
        let profileKeys = reviewKeys + (configuredModels.isEmpty ? [] : [memoryKey]) + [modelKey, thinkingKey, contextWindowKey,
            HostedSettingsReviewSchema.key("tools.active", "tools", .array(homeTools.map(JSONValue.string)), "\(homeTools.count) tools", layer: "session")
        ] + homeKeys
        return .object(["keys": .array(profileKeys)])
    }

    private func settingsChangePreview(_ params: [String: JSONValue]) -> JSONValue {
        let change = params["changes"]?.arrayValue?.first?.objectValue ?? [:]
        let value = change["value"] ?? .null
        return .object(["dryRun": .bool(true), "status": .string("applied"), "tier": .string("notify"),
            "changes": .array([.object(["key": change["key"] ?? .string(""), "layer": change["layer"] ?? .string("session"),
                "status": .string("applied"), "tier": .string("notify"), "before": .null, "after": value])])])
    }

    private func taskRefusal() -> (JSONValue?, JSONValue?) {
        (nil, .object(["code": .string("conflict"), "message": .string("Task fixture binding refused"), "retryable": .bool(false)]))
    }
    private func taskSpend() -> JSONValue {
        .object(["sourceDigest": .string(String(repeating: "a", count: 64)), "inputTokens": .number(12),
                 "cacheReadTokens": .number(480), "cacheWriteTokens": .number(0), "outputTokens": .number(3)])
    }
    private func taskSummary(_ id: String) -> JSONValue {
        let terminal = id == "terminal"
        let paddingReview = HostedLaunch.arguments.contains("-home-task-padding-review")
        let now = nowMilliseconds()
        let created = id == "active" ? now - 2 * 3_600_000 : now - 86_400_000
        let updated = id == "active" ? now - 6 * 60_000 : now - 3 * 3_600_000
        return .object(["taskId": .string(id), "createdAt": .number(created), "updatedAt": .number(updated),
            "title": .string(paddingReview ? "Review shared settings navigation and transcript history behavior across every sheet" : id == "active" ? "Settings model: continue epic #758" : "Garden review email draft"), "project": .string("tron"),
            "sessionId": .string("worker-session"), "target": .string("/trusted/project"),
            "lifecycle": .string(terminal ? "terminal" : "active"), "outcome": terminal ? .string(id == "active" ? "interrupted" : "final") : .null,
            "spend": taskSpend(), "pendingGrant": .bool(false),
            "checkins": .array(id == "active" || paddingReview ? [.object([
                "id": .string("checkin-one"), "taskId": .string(id), "sessionId": .string("worker-session"),
                "operationId": .string("task-operation"), "at": .string(isoAgo(360)),
                "step": .string(paddingReview ? "Native visual review capture complete with a long two-line check-in summary" : "Validating settings changes"), "done": .string("Gateway journey passed"),
                "next": .string(paddingReview ? "Review the shared sheet rows with exact evidence and report the remaining scope" : "Review native screenshots"),
            ])] : [])])
    }
    private func taskRecord(_ id: String) -> JSONValue {
        var record = taskSummary(id).objectValue!
        record["version"] = .number(1); record["revision"] = .number(1)
        record["owner"] = .string("home")
        record["intentDigest"] = .string(String(repeating: "a", count: 64)); record["grantRef"] = .null; record["scopeRef"] = .string("scope-one")
        record["sessionId"] = .string("worker-session"); record["stopIntent"] = .null
        record["workerModel"] = .object(["provider": .string("anthropic"), "id": .string("claude-opus-5-5")])
        record["subagents"] = .object(["started": .number(2), "stoppedAtEnd": .number(1)])
        record["subagentRuns"] = .object(["total": .number(id == "active" ? 1 : 0), "runs": .array(id == "active" ? [.object(["runId": .string("run-live"), "agent": .string("researcher"), "state": .string("running"), "startedAt": .string(isoAgo(900)), "lastActivityAt": .string(isoAgo(120))])] : [])])
        record["reportRef"] = id == "terminal" ? .object(["resultId": .string("report-one"), "sessionId": .string("worker-session"),
            "entryId": .string("report-entry"), "digest": .string(String(repeating: "b", count: 64))]) : .null
        record["intent"] = .object(["text": .string(id == "active"
            ? """
              Continue epic #758 (settings model) on its integration branch. Implement the next slice, keep draft PR 798 updated, and **do not merge**.

              Steps:
              - Merge `origin/main` into the integration branch first.
              - Land the *layer badge* slice behind the existing schema.
              - Run `scripts/tron work verify` before every push.
              - Report the PR head and the journeys you ran.

              Keep the settings model doc in step with each slice.
              """
            : "Draft the email that summarises Thursday's garden review and send it for approval.")])
        record["operationId"] = .string("task-operation")
        let terminal = id == "terminal"
        record["terminalEvidence"] = terminal ? .object(["outcome": .string(id == "active" ? "interrupted" : "final"), "reason": .string("explicit-report"), "sessionId": .string("worker-session"), "entryIds": .array([.string("terminal-entry")])]) : .null
        record["wake"] = terminal ? .object(["state": .string(id == "terminal" && !taskRedelivered ? "blocked" : "pending"),
            "routeGeneration": .number(taskRedelivered ? 2 : 1), "delivery": .null,
            "eventId": .string("task-result-" + String(repeating: "b", count: 64)), "createdAt": .string("2026-01-01T00:00:00Z"),
            "push": .string("decided"), "acknowledgedAt": .null, "redeliveries": .array([])]) : .null
        for key in ["outcome", "pendingGrant"] { record.removeValue(forKey: key) }
        return .object(record)
    }
    private func taskBinding() -> JSONValue {
        .object(["intentDigest": .string(String(repeating: "a", count: 64)),
            "target": .string("/trusted/project"), "authorizationScope": .string("full-work"), "restoreEpoch": .string("fixture-epoch")])
    }
    private func taskPermissions() -> JSONValue {
        let ids = ["request-existing", "request-approve", "request-deny"]
        let binding = taskBinding()
        let expiresAt = 1_795_814_640_000.0
        let decisions: [JSONValue] = [.object(["id": .string("existing-decision"), "requestId": .string("request-existing"),
            "decidedAt": .number(1000), "approved": .bool(true), "expiresAt": .number(expiresAt)])]
        var grant = binding.objectValue!
        grant["id"] = .string("grant-one"); grant["decisionId"] = .string("existing-decision")
        grant["expiresAt"] = .number(expiresAt); grant["state"] = .string(grantRevoked ? "revoked" : "available")
        var scope: [String: JSONValue] = ["id": .string("scope-one"), "kind": .string("all-trusted-projects"),
            "active": .bool(!scopeRevoked), "restoreEpoch": .string("fixture-epoch"), "createdAt": .number(1000)]
        if scopeRevoked { scope["revokedAt"] = .number(2000) }
        return .object(["revision": .number(Double(controlCount + 1)), "scopes": .array([.object(scope)]),
            "needsReconfirmation": .bool(HostedLaunch.arguments.contains("-home-permissions-restored") && !scopeRevoked && controlCount == 0),
            "requests": .array(ids.map { .object(["id": .string($0), "request": binding]) }), "decisions": .array(decisions), "grants": .array([.object(grant)])])
    }

    private func model(_ id: String, name: String, virtual: Bool = false) -> JSONValue {
        .object(["provider": .string("fixture"), "providerName": .string("Fixture"), "id": .string(id), "name": .string(name), "latest": .bool(false), "reasoning": .bool(false),
                 "input": .array([.string("text")]), "contextWindow": .number(8192), "maxTokens": .number(1024),
                 "available": .bool(true), "virtual": .bool(virtual)])
    }
    private func anthropicModel(_ id: String, name: String, window: Int) -> JSONValue {
        .object(["provider": .string("anthropic"), "providerName": .string("Anthropic"), "id": .string(id), "name": .string(name), "latest": .bool(false), "reasoning": .bool(true),
                 "input": .array([.string("text")]), "contextWindow": .number(Double(window)), "maxTokens": .number(64_000),
                 "available": .bool(true), "virtual": .bool(false)])
    }
    private func applyHomeChatConfiguration(to snapshot: inout SessionSnapshot) {
        let model = ModelRef(provider: "anthropic", id: "claude-opus-5-5")
        snapshot.model = model
        snapshot.thinkingLevel = "high"
        snapshot.availableThinkingLevels = ["off", "low", "medium", "high"]
        snapshot.contextUsage = SessionSnapshotContextUsage(tokens: .nonNull(30_800), contextWindow: 1_000_000, percent: .nonNull(3.08))
        snapshot.stats = SessionStats(userMessages: 6, assistantMessages: 6, toolCalls: 4, toolResults: 4, totalMessages: 12,
            tokens: .init(input: 412_000, output: 38_000, cacheRead: 1_230_000, cacheWrite: 96_000, total: 1_776_000),
            latestCacheHitRate: 91.4, cost: 9.37)
        snapshot.contextWindowPolicy = ContextWindowPolicy(model: model, minimum: 8_192, maximum: 1_000_000, default: 200_000,
            effective: 1_000_000, override: .null, source: .model)
    }
    private func nowMilliseconds() -> Double {
        (Date.now.timeIntervalSince1970 * 1000).rounded(.down)
    }
    private func isoAgo(_ seconds: TimeInterval) -> String {
        ISO8601DateFormatter().string(from: Date.now.addingTimeInterval(-seconds))
    }
    private var homeSnapshot: SessionSnapshot?
    func advanceLiveHomeSession() -> SessionSnapshot? {
        guard var snapshot = homeSnapshot else { return nil }
        snapshot.revision += 1
        snapshot.eventSequence += 1
        homeSnapshot = snapshot
        return snapshot
    }
    private func contextProjection() -> JSONValue {
        if emptyContext { return .object(["available": .bool(false)]) }
        return .object(["available": .bool(true), "activationStartEntryId": .string("activation-entry"), "activationOpen": .bool(true),
            "viewLines": .number(412), "viewBytes": .number(18_400), "effectiveTokens": .number(30_800), "contextWindow": .number(1_000_000),
            "breakdown": .object([
                "activation": .object(["state": .string("running"), "kind": .string("user"), "startedAt": .string(isoAgo(240))]),
                "contextWindow": .number(1_000_000), "effectiveTokens": .number(30_800),
                "sections": .array([
                    .object(["id": .string("instructions"), "tokens": .number(8_000)]),
                    .object(["id": .string("profile"), "tokens": .number(1_200), "count": .number(3)]),
                    .object(["id": .string("memory"), "tokens": .number(20_000), "count": .number(26)]),
                    .object(["id": .string("chapter"), "tokens": .number(1_500), "count": .number(12)]),
                    .object(["id": .string("results"), "tokens": .number(0), "count": .number(0)]),
                    .object(["id": .string("input"), "tokens": .number(100)]),
                ]),
            ])])
    }

    private var hostPressure: JSONValue {
        let args = HostedLaunch.arguments
        let level = args.contains("-host-critical") ? "critical" : args.contains("-host-elevated") ? "elevated" : "normal"
        return .object(["level": .string(level)])
    }

    private var workers: JSONValue {
        let args = HostedLaunch.arguments
        return .object(["running": .number(args.contains("-host-critical") ? 7 : args.contains("-host-elevated") ? 1 : 0)])
    }

    private func rolloverStatus() -> JSONValue {
        .object(["hostPressure": hostPressure, "workers": workers, "taskRecovery": .object(["available": .bool(true)]), "routeGeneration": .number(2),
            "phase": .string(materialized ? "ready" : "rollover-pending"),
            "activation": .object(["available": .bool(true), "activationOpen": .bool(false), "effectiveTokens": .number(30_800),
                "contextWindow": .number(1_000_000), "viewLines": .number(412), "viewBytes": .number(18_400)]),
            "readiness": .object(["ready": .bool(materialized), "gaps": .array(materialized ? [] : [.string("session-missing")])]),
            "recovery": .object(["action": .string(materialized ? "none" : "designate")]),
            "available": .bool(true), "enabled": .bool(true), "homeId": .string("home-fixture"),
            "sessionId": .string("home-successor"), "openSessionId": .string(materialized ? "home-successor" : "home-session"),
            "generation": .number(1), "live": .bool(false), "sessionPresent": .bool(materialized), "paused": .bool(false)])
    }

    private func homeStatus() -> JSONValue {
        if initialState == "rollover" { return rolloverStatus() }
        let phase = designated ? phase : self.phase == "disabled" || initialState == "disabled" ? "disabled"
            : initialState == "missing-session" ? "missing-session" : "undesignated"
        let sessionPresent = designated || initialState == "disabled" || phase == "disabled"
        let enabled = designated || initialState == "missing-session"
        return .object(["hostPressure": hostPressure, "workers": workers,
            "taskRecovery": .object(["available": .bool(sheetState != "task-fenced"), "reason": .string("unsafe-state")]),
            "routeGeneration": .number(2), "phase": .string(phase),
            "activation": emptyContext ? .object(["available": .bool(false)]) : .object(["available": .bool(true), "activationOpen": .bool(phase == "active"),
                "effectiveTokens": .number(30_800), "contextWindow": .number(1_000_000), "viewLines": .number(12), "viewBytes": .number(480)]),
            "readiness": .object(["ready": .bool(designated && phase == "ready"), "gaps": .array([])]),
            "recovery": .object(["action": .string(designated ? "none" : "designate")]),
            "available": .bool(true), "enabled": .bool(enabled),
            "homeId": designated || initialState == "disabled" || initialState == "missing-session" ? .string("home-fixture") : .null,
            "sessionId": sessionPresent ? .string("home-session") : .null,
            "openSessionId": sessionPresent ? .string("home-session") : .null,
            "generation": .number(1), "live": .bool(false), "sessionPresent": .bool(sessionPresent),
            "waitingForUser": .bool(HostedLaunch.arguments.contains("-home-waiting") || (HostedLaunch.arguments.contains("-home-status-cycle") && homeStatusCount % 3 == 0)),
            "model": designated ? .object(["provider": .string("anthropic"), "id": .string("claude-opus-5-5")]) : .null,
            "chapter": designated ? .object(["count": .number(2), "currentBytes": .number(480),
                "currentEntries": .number(12), "recoveryDecision": .string("none")]) : .null, "paused": .bool(paused)])
    }
}

private actor HostedHomeShellSocket: GatewaySocketConnection {
    private let gateway: HostedHomeShellGateway
    private var inbound: [Data]
    private var receivers: [CheckedContinuation<Data, Error>] = []
    private var closed = false
    init(gateway: HostedHomeShellGateway, machineID: String = "home-shell-fixture") {
        self.gateway = gateway
        inbound = []
        Task {
            let caps = await gateway.capabilities()
            let data = try! JSONEncoder.gateway.encode(JSONValue.object(["type": .string("hello"), "gatewayVersion": .string("fixture"),
                "piVersion": .string("fixture"), "protocolVersion": .number(Double(TronGatewayProtocolContract.protocolVersion)), "minProtocolVersion": .number(Double(TronGatewayProtocolContract.minimumProtocolVersion)),
                "machineId": .string(machineID), "machineName": .string("Home fixture"),
                "gatewayChannel": .string("stable"), "capabilities": .array(caps.map(JSONValue.string)), "limits": HostedGatewayLimits.value]))
            await deliver(data)
            if HostedLaunch.arguments.contains("-home-live-session") { await liveHomeSession() }
        }
    }
    private func liveHomeSession() async {
        for _ in 0..<200 where !closed {
            try? await Task.sleep(for: .milliseconds(300))
            guard !closed, let snapshot = await gateway.advanceLiveHomeSession(),
                  let event = try? JSONEncoder.gateway.encode(JSONValue.object([
                      "type": .string("event"), "topic": .string("session.snapshot"), "sessionId": .string(snapshot.sessionId),
                      "subscriptionToken": .string("fixture-subscription"), "payload": try JSONValue.wire(snapshot.encode())])) else { continue }
            deliver(event)
        }
    }
    func send(_ data: Data) async throws {
        guard !closed else { throw CancellationError() }
        let frame = try JSONDecoder.gateway.decode(JSONValue.self, from: data).objectValue ?? [:]
        guard frame["type"]?.stringValue == "request", let id = frame["id"]?.stringValue,
              let method = frame["method"]?.stringValue else { return }
        let params = frame["params"]?.objectValue ?? [:]
        let result: (JSONValue?, JSONValue?)
        do {
            result = try await gateway.handle(method, frame["params"]?.objectValue ?? [:])
        } catch is CancellationError {
            return
        }
        var response: [String: JSONValue] = ["type": .string("response"), "id": .string(id), "ok": .bool(result.1 == nil)]
        if let body = result.0 { response["result"] = body }
        if let failure = result.1 { response["error"] = failure }
        await deliver(try JSONEncoder.gateway.encode(JSONValue.object(response)))
        if method == "session.attention.read", HostedLaunch.arguments.contains("-home-dashboard-behavior") {
            await deliver(try JSONEncoder.gateway.encode(JSONValue.object([
                "type": .string("event"), "topic": .string("session.listChanged"), "payload": .object([:])
            ])))
        }
    }
    func ping() async throws { if closed { throw CancellationError() } }
    func receive() async throws -> Data {
        guard !closed else { throw CancellationError() }
        if !inbound.isEmpty { return inbound.removeFirst() }
        return try await withCheckedThrowingContinuation { receivers.append($0) }
    }
    func leave() async { await close() }
    func close() async {
        closed = true
        let pending = receivers
        receivers.removeAll()
        pending.forEach { $0.resume(throwing: CancellationError()) }
    }
    private func deliver(_ data: Data) { if receivers.isEmpty { inbound.append(data) } else { receivers.removeFirst().resume(returning: data) } }
}

enum DarwinTrigger {
    private final class Box { let action: () -> Void; init(_ action: @escaping () -> Void) { self.action = action } }

    static func observe(_ name: String, action: @escaping @MainActor () -> Void) {
        let box = Unmanaged.passRetained(Box { DispatchQueue.main.async { MainActor.assumeIsolated(action) } })
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            box.toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                Unmanaged<Box>.fromOpaque(observer).takeUnretainedValue().action()
            },
            name as CFString,
            nil,
            .deliverImmediately
        )
    }
}

enum HostedHomeDashboardWorkers {
    private static func iso(_ secondsAgo: TimeInterval) -> String {
        ISO8601DateFormatter().string(from: Date().addingTimeInterval(-secondsAgo))
    }

    private static func worker(_ id: String, _ name: String, cwd: String, ago: TimeInterval, phase: SessionPhase = .idle,
                               waiting: Bool = false, unread: Bool = false, isWorker: Bool = true) -> CatalogSession {
        CatalogSession(SessionSummary(id: id, name: name, cwd: cwd, parentSessionId: nil,
            homeTaskId: isWorker ? "task-\(id)" : nil, createdAt: iso(ago + 600), updatedAt: iso(ago),
            activeSince: phase.isActive ? iso(ago) : nil, messageCount: 4, firstMessage: name, phase: phase,
            foregroundPhase: phase.isActive ? .running : nil, waitingForUser: waiting, summaryRevision: 1,
            completionRevision: unread ? 1 : 0, isUnread: unread))
    }

    static var sessions: [CatalogSession] { workersAndChats + (HostedLaunch.arguments.contains("-home-dashboard-other-sessions") ? otherSessions : []) }

    private static let workersAndChats: [CatalogSession] = [
        worker("worker-running", "Home dashboard view prototype", cwd: "/work/tron", ago: 120, phase: .running),
        worker("worker-waiting", "Lisbon fare watch", cwd: "/work/travel", ago: 300, phase: .running, waiting: true),
        worker("worker-done-1", "Settings model epic report", cwd: "/work/tron", ago: 1_800),
        worker("worker-done-2", "Garden review email draft", cwd: "/work/home", ago: 3_600),
        worker("worker-done-3", "Kitchen countertop bids", cwd: "/work/home", ago: 7_200),
        worker("worker-done-4", "Quarterly budget summary", cwd: "/work/finance", ago: 14_400),
        worker("worker-done-5", "Push relay certificate check", cwd: "/work/tron", ago: 28_800),
        worker("worker-done-6", "Raindrop triage", cwd: "/work/knowledge", ago: 86_400),
        worker("worker-done-7", "Simulator lane cleanup", cwd: "/work/tron", ago: 172_800),
        worker("worker-unread-1", "Weekly reading digest", cwd: "/work/knowledge", ago: 5_400, unread: true),
        worker("worker-unread-2", "Mac reinstall preflight", cwd: "/work/tron", ago: 604_800, unread: true),
        worker("worker-unread-3", "Photo library dedupe plan", cwd: "/work/home", ago: 1_209_600, unread: true),
        worker("worker-unread-4", "Insurance renewal comparison", cwd: "/work/finance", ago: 1_500_000, unread: true),
        worker("worker-unread-5", "Router firmware notes", cwd: "/work/home", ago: 1_600_000, unread: true),
        worker("chat-unread", "Apple Watch app", cwd: "/work/tron", ago: 1_814_400, unread: true, isWorker: false),
    ]

    private static let otherSessions: [CatalogSession] = [
        worker("chat-active", "Trip planning", cwd: "/work/travel", ago: 60, phase: .running, isWorker: false),
        worker("chat-read", "Home", cwd: "/work/home", ago: 600, isWorker: false),
        worker("chat-recent-unread", "Reading list", cwd: "/work/knowledge", ago: 900, unread: true, isWorker: false),
        worker("chat-worker-title", "Worker notes", cwd: "/work/tron", ago: 1_200, isWorker: false),
        worker("chat-finance", "Monthly budget", cwd: "/work/finance", ago: 2_400, isWorker: false),
        worker("chat-older", "Garden ideas", cwd: "/work/home", ago: 172_800, isWorker: false),
        worker("renamed-task", "Vacation ideas", cwd: "/work/travel", ago: 4_000),
    ]

    static var archived: [SessionSummary] {
        guard HostedLaunch.arguments.contains("-home-dashboard-archived") else { return [] }
        return [("archived-trip", "Old trip budget", "/work/travel"), ("archived-notes", "Archived meeting notes", "/work/tron")]
            .enumerated().map { index, row in
                SessionSummary(id: row.0, name: row.1, cwd: row.2, parentSessionId: nil, createdAt: iso(900_000), updatedAt: iso(800_000 + Double(index) * 1_000),
                               messageCount: 3, firstMessage: row.1, phase: .idle, summaryRevision: 1, archivedAt: iso(700_000 + Double(index) * 1_000))
            }
    }

    static let newWorker = worker("worker-new", "Freshly dispatched worker", cwd: "/work/tron", ago: 5, phase: .running)

    private static var longName: Bool { HostedLaunch.arguments.contains("-home-usage-long-name") }
    private static var scopedWeekly: Bool { HostedLaunch.arguments.contains("-home-usage-scoped-weekly") }
    private static var openCodeGo: Bool { HostedLaunch.arguments.contains("-home-usage-opencode-go") }

    static var providers: JSONValue {
        .object(["providers": .array([
            provider("anthropic", "Anthropic"), provider("openai-codex", "OpenAI Codex"),
            provider("fixture", "Fixture", usage: false),
        ] + (longName ? [provider("cloudflare-ai-gateway", "Cloudflare AI Gateway")] : [])
          + (openCodeGo ? [provider("opencode-go", "OpenCode Go")] : []))])
    }

    private static func provider(_ id: String, _ name: String, usage: Bool = true) -> JSONValue {
        .object(["id": .string(id), "name": .string(name), "configured": .bool(true), "usageSupported": .bool(usage),
                 "authMethods": .array([]), "modelCount": .number(3)])
    }

    static var usage: JSONValue {
        func window(_ id: String, _ label: String, _ percent: Double, _ seconds: Int, resetsIn: TimeInterval? = nil) -> JSONValue {
            var row: [String: JSONValue] = ["id": .string(id), "label": .string(label), "usedPercent": .number(percent),
                                            "windowSeconds": .number(Double(seconds))]
            if let resetsIn { row["resetsAt"] = .string(iso(-resetsIn)) }
            return .object(row)
        }
        func snapshot(_ id: String, _ windows: [JSONValue]) -> JSONValue {
            .object(["providerId": .string(id), "status": .string("available"), "updatedAt": .string(iso(60)),
                     "stale": .bool(false), "windows": .array(windows), "balances": .array([])])
        }
        return .object(["providers": .array([
            snapshot("anthropic", [window("five-hour", "5h", 42, 18_000), window("weekly", "Weekly", 18, 604_800)]),
            snapshot("openai-codex", [window("five-hour", "5h", 7, 18_000), window("weekly", "Weekly", 2, 604_800)]),
        ] + (longName ? [snapshot("cloudflare-ai-gateway", [window("weekly", "Weekly", 48, 604_800)]
                                    + (scopedWeekly ? [window("weekly-claude-opus", "Opus only", 61, 604_800)] : []))] : [])
          + (openCodeGo ? [snapshot("opencode-go", [
              window("rolling", "5h", 0, 18_000, resetsIn: 18_000), window("weekly", "Weekly", 72, 604_800, resetsIn: 172_800),
              window("monthly", "Monthly", 100, 2_592_000, resetsIn: 259_200),
          ])] : []))])
    }
}

#endif
