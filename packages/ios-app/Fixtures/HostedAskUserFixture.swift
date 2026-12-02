#if HOSTED_TEST
import Foundation
import PhotosUI
import SwiftUI
import TronMobileCore

@MainActor
struct HostedAskUserFixtureView: View {
    private let sessionID = "hosted-ask-user-session"
    private let fixture: HostedAskUserFixture
    @State private var model: AppModel
    @ObservedObject private var receipt: HostedAskUserFixtureReceipt
    @State private var interaction: ExtensionInteraction?
    @State private var completed: AskUserToolPresentation?
    @State private var showContext = false
    @State private var showSettings = false
    @State private var queuedMessageEditor: QueuedMessageEditorRoute?
    @State private var cameraPresented = false
    @State private var photosPresented = false
    @State private var photos: [PhotosPickerItem] = []
    @State private var activityPresented = false
    @State private var filesPresented = false
    @State private var editorRequest: ComposerEditorRequest?
    @State private var displaySheet: DisplayRoute?
    @State private var homeSheet: HomeSheetRoute?
    @State private var presentationActivity = PresentationActivityCoordinator()
    @State private var bootstrapError: String?
    private let queuedMessage = HostedLaunch.arguments.contains("-tron-ask-user-queued-message")

    init() {
        let fixture = HostedAskUserFixture()
        self.fixture = fixture
        _model = State(initialValue: fixture.model)
        _receipt = ObservedObject(wrappedValue: fixture.receipt)
    }

    var body: some View {
        TronPresentationSurface(id: "hosted-ask-user-fixture") {
            NavigationStack {
                if let completed {
                    VStack(spacing: 0) {
                        Text(completed.form.title)
                            .font(TronTypography.sans(size: TronTypography.sizeTitle, weight: .semibold))
                            .accessibilityAddTraits(.isHeader)
                        Text("Mutation count: \(receipt.count)")
                            .accessibilityIdentifier("ask-user-mutation-count")
                        Text(receipt.summary)
                            .accessibilityIdentifier("ask-user-receipt")
                        AskUserCompletedFormView(presentation: completed)
                    }
                    .accessibilityIdentifier("ask-user-completed-route")
                } else if let bootstrapError {
                    Text(bootstrapError)
                        .accessibilityIdentifier("ask-user-bootstrap-error")
                } else {
                    VStack(spacing: 16) {
                        Text("Ask User fixture")
                            .font(TronTypography.sans(size: TronTypography.sizeTitle, weight: .semibold))
                        Text("Mutation count: \(receipt.count)")
                            .accessibilityIdentifier("ask-user-mutation-count")
                        Text(receipt.summary)
                            .accessibilityIdentifier("ask-user-receipt")
                        if HostedLaunch.arguments.contains("-tron-ask-user-tool-row") {
                            ToolCard(data: fixture.pendingFormTool)
                                .environment(\.canonicalResourceSessionID, sessionID)
                                .environment(\.pendingExtensionInteractionPresenter, { value in interaction = value })
                                .accessibilityIdentifier("ask-user-pending-tool")
                        } else {
                            Button("Reopen Ask User") { interaction = fixture.interaction }
                                .accessibilityIdentifier("ask-user-reopen")
                        }
                        if interaction == nil {
                            Text("Form closed")
                        }
                    }
                }
            }
            .modifier(ChatRoutes(
                sessionID: sessionID,
                initialHistoryEntryID: nil,
                onForkCreated: { _ in },
                showContext: $showContext,
                showSettings: $showSettings,
                queuedMessageEditor: $queuedMessageEditor,
                queueCommit: queuedMessage ? QueuedMessageManagementCommit(expectedRevision: 1, items: [
                    .init(id: "fixture-queued", behavior: .steer, text: "Ask me for any decisions you need", attachmentCount: 0),
                ]) : nil,
                mutatingQueuedMessageIDs: [],
                onUpdateQueuedMessage: { _, _, _, _ in },
                onRemoveQueuedMessage: { _, _ in },
                cameraPresented: $cameraPresented,
                photosPresented: $photosPresented,
                photos: $photos,
                onCameraImage: { _ in },
                activityPresented: $activityPresented,
                extensionContent: ExtensionRetainedContent(entries: []),
                omittedExtensionContentCount: 0,
                processActivities: [],
                processDurationAnchors: [:],
                interaction: $interaction,
                onInteractionClosed: { value in
                    interaction = nil
                    if receipt.count > 0 && value.method != .change {
                        completed = AskUserToolPresentation(
                            form: value.form ?? fixture.form,
                            answer: receipt.lastCancelled ? nil : fixture.answer,
                            cancelled: receipt.lastCancelled
                        )
                    }
                },
                filesPresented: $filesPresented,
                onFileImport: { _ in },
                editorRequest: $editorRequest,
                displaySheet: $displaySheet,
                onUseEditorRequest: { _ in },
                onKeepEditorRequest: { _ in },
                homeSheet: $homeSheet
            ))
        }
        .environment(model)
        .environment(\.tronPresentationActivityCoordinator, presentationActivity)
        .tronPresentation()
        .preferredColorScheme(AppearanceSettings.shared.mode.colorScheme)
        .task {
            do {
                try await model.connectHostedGateway(profile: fixture.profile, token: fixture.token)
                model.installHostedSubscribedSnapshot(fixture.snapshot)
                if queuedMessage {
                    queuedMessageEditor = QueuedMessageEditorRoute(id: "fixture-queued")
                } else {
                    interaction = fixture.interaction
                }
            } catch {
                bootstrapError = "Ask User fixture bootstrap failed: \(error.localizedDescription)"
            }
        }
    }
}

@MainActor
private final class HostedAskUserFixtureReceipt: ObservableObject {
    @Published private(set) var count = 0
    @Published private(set) var summary = "No mutation"
    private(set) var lastCancelled = false

    func record(
        cancelled: Bool,
        value: JSONValue?,
        interactionID: String,
        hostEpoch: String,
        presentationRevision: Int
    ) {
        count += 1
        lastCancelled = cancelled
        let scope = "scope=\(interactionID)/\(hostEpoch)/\(presentationRevision)"
        if let digest = value?.objectValue?["digest"]?.stringValue, let approved = value?.objectValue?["approved"]?.boolValue {
            let secret = value?.objectValue?["secret"]?.stringValue.map { " secret=\($0.count) characters" } ?? ""
            summary = "native change approved=\(approved) digest=\(digest)\(secret) \(scope)"
        } else if cancelled {
            summary = "extension.respond cancelled=true \(scope)"
        } else {
            let answer = value?.objectValue?["answers"]?.arrayValue?.first?.objectValue
            let selected = answer?["optionIds"]?.arrayValue?.compactMap { $0.stringValue }.joined(separator: ",") ?? ""
            let other = answer?["other"]?.stringValue ?? ""
            summary = "extension.respond cancelled=false selected=\(selected) other=\(other)"
        }
    }
}

private struct HostedAskUserFixture {
    let profile: GatewayProfile
    let token = "hosted-ask-user-token"
    let interaction: ExtensionInteraction
    let form: ExtensionFormDescriptor
    let answer: ExtensionFormAnswer
    let snapshot: SessionSnapshot
    let receipt: HostedAskUserFixtureReceipt
    let model: AppModel

    @MainActor
    private static func storeDraftsBesideBadRecords(
        form: ExtensionFormDescriptor, interaction: ExtensionInteraction, in defaults: UserDefaults
    ) {
        let key = ExtensionInteractionDraftStore.documentKey
        func storedEntries(_ save: (ExtensionInteractionDraftStore) -> Void) -> [Any] {
            defaults.removeObject(forKey: key)
            save(ExtensionInteractionDraftStore(defaults: defaults))
            let document = try! JSONSerialization.jsonObject(with: defaults.data(forKey: key)!) as! [String: Any]
            return document["entries"] as! [Any]
        }
        let empty = StoredExtensionFormDraft(draft: ExtensionFormDraft(form: form), activeOtherQuestionIDs: [], currentQuestionIndex: 0)
        let others = storedEntries { store in
            for index in 0..<32 { store.saveForm(empty, sessionID: "other-session-\(index)", interaction: interaction) }
        }
        let duplicate = storedEntries { store in
            store.saveForm(empty, sessionID: "hosted-ask-user-session", interaction: interaction)
        }
        var chosen = ExtensionFormDraft(form: form)
        chosen.toggle(optionID: "environment-a", for: form.questions[0])
        let newest = storedEntries { store in
            store.saveForm(
                StoredExtensionFormDraft(draft: chosen, activeOtherQuestionIDs: [], currentQuestionIndex: 0),
                sessionID: "hosted-ask-user-session", interaction: interaction
            )
        }
        let unreadable: [String: Any] = ["scope": ["sessionID": "hosted-ask-user-session"], "updatedAt": "not a time"]
        let document: [String: Any] = ["version": 1, "entries": newest + [unreadable] + duplicate + others]
        defaults.set(try! JSONSerialization.data(withJSONObject: document), forKey: key)
    }

    var pendingFormTool: ChatToolPresentation {
        ChatToolPresentation(id: "hosted-form-call", title: "Ask User",
            toolName: "ask_user", subtitle: "Running",
            request: nil, response: nil, content: "", fallbackContent: nil, error: false,
            startedAt: nil, completedAt: nil, durationMs: nil, lastProgressAt: nil, progressSequence: nil,
            extensionOrigin: ExtensionToolOrigin(source: AskUserToolPresentation.tronSource, owner: interaction.owner),
            toolSegmentId: "tool-segment:\"hosted-ask-user-operation\"")
    }

    @MainActor
    init() {
        let receipt = HostedAskUserFixtureReceipt()
        self.receipt = receipt
        let allowCancel = !HostedLaunch.arguments.contains("-tron-ask-user-no-cancel")
        let styled = HostedLaunch.arguments.contains("-tron-ask-user-styled")
        let copyable = HostedLaunch.arguments.contains("-tron-ask-user-copyable")
        let long = HostedLaunch.arguments.contains("-tron-ask-user-long")
        let optionA = ExtensionFormOption(id: "environment-a", label: "Staging", description: styled ? "A pre-release environment for validation." : nil)
        let optionB = ExtensionFormOption(id: "environment-b", label: "Production", description: styled ? "The live environment used by customers." : nil)
        let form = ExtensionFormDescriptor(
            version: .v1,
            title: "Choose deployment target",
            questions: [ExtensionFormQuestion(
                id: "environment",
                header: "Environment",
                question: copyable
                    ? "Which environment should get the build from https://build.example.ts.net:8443/ (commit `1955237`)?"
                    : "Which environments should receive the change?",
                context: copyable
                    ? "After choosing, publish it with:\n\n```sh\nscripts/tron-ios-device share --commit 1955237\n```"
                    : long ? (1...24).map { "Paragraph \($0): the agent explains the tradeoff for this environment in enough detail to need scrolling." }.joined(separator: "\n\n")
                    : styled ? "Choose the environment for this change. Your answers are kept if you close and reopen this form." : nil,
                options: [optionA, optionB],
                multiSelect: !styled,
                allowOther: true
            )] + (HostedLaunch.arguments.contains("-tron-ask-user-four-pages") ? [
                ExtensionFormQuestion(
                    id: "timing", question: "When should the change happen?",
                    options: [ExtensionFormOption(id: "now", label: "Now", description: nil),
                              ExtensionFormOption(id: "later", label: "Later", description: nil)],
                    multiSelect: false, allowOther: false
                ),
                ExtensionFormQuestion(
                    id: "command", header: "Command", question: "Which command should publish it?",
                    context: "Either command works:\n\n```sh\nscripts/tron-ios-device share --ref feat/ios-sheets-fluid\nscripts/tron-ios-device install\n```",
                    options: [ExtensionFormOption(id: "share", label: "Share", description: "Publish to the tailnet build page."),
                              ExtensionFormOption(id: "install", label: "Install", description: "Install on the connected phone.")],
                    multiSelect: false, allowOther: true
                ),
                ExtensionFormQuestion(
                    id: "review", header: "Review", question: "Who reviews the build?",
                    options: [ExtensionFormOption(id: "opus", label: "Opus", description: "An independent model reviewer reads the exact diff."),
                              ExtensionFormOption(id: "mohsin", label: "Mohsin", description: "The maintainer judges the feel on his phone."),
                              ExtensionFormOption(id: "both", label: "Both", description: "Model review first, then the phone check."),
                              ExtensionFormOption(id: "none", label: "Nobody", description: nil)],
                    multiSelect: true, allowOther: true
                ),
            ] : []) + (HostedLaunch.arguments.contains("-tron-ask-user-multiple") ? [
                ExtensionFormQuestion(
                    id: "timing", question: "When should the change happen?",
                    options: [ExtensionFormOption(id: "now", label: "Now", description: nil),
                              ExtensionFormOption(id: "later", label: "Later", description: nil)],
                    multiSelect: false, allowOther: true
                )
            ] : []),
            allowCancel: allowCancel
        )
        self.form = form
        let providerKey = HostedLaunch.arguments.contains("-tron-provider-key-fixture")
        let nativeChange = providerKey || HostedLaunch.arguments.contains("-tron-native-change-fixture")
        let review: ChangeReview? = providerKey ? try! JSONValue.object([
            "digest": .string(String(repeating: "a", count: 64)),
            "title": .string("Custom model provider"),
            "requiresTap": .bool(true),
            "reason": .string("Add the Acme endpoint with its API key."),
            "intent": .string("provider-api-key"),
            "items": .array([.object([
                "label": .string("Custom model provider"),
                "before": .string("(not set)"),
                "after": .string("Acme, https://models.acme.example/v1, openai-completions, 1 model, Keychain API key"),
                "detail": .string("Global stored value\nglobal\nAdding a provider or changing its address or API sends your conversations to that address."),
            ])]),
        ]).decodeWire(ChangeReview.decode) : nativeChange ? try! JSONValue.object([
            "digest": .string(String(repeating: "a", count: 64)),
            "title": .string("Allow shell command"),
            "requiresTap": .bool(true),
            "reason": .string("Run the exact reviewed command."),
            "items": .array([.object([
                "label": .string("Shell authority"),
                "before": .string("Disabled"),
                "after": .string("printf 'native witness'"),
                "detail": .string("This simulator fixture does not execute a command."),
                "exact": .string("{\"shell\":\"printf 'native witness'\"}"),
            ])]),
        ]).decodeWire(ChangeReview.decode) : nil
        let owner = ExtensionOwner(id: "tron-ask-user", title: "Ask User", source: AskUserToolPresentation.tronSource)
        let interaction: ExtensionInteraction = if nativeChange, let review {
            .change(id: "ask-user-interaction", hostEpoch: "hosted-ask-user-epoch", presentationRevision: 1,
                    title: review.title, message: nil, expiresAt: nil, owner: owner,
                    invocationId: "hosted-ask-user-invocation", operationId: "hosted-ask-user-operation", review: review)
        } else {
            .form(id: "ask-user-interaction", hostEpoch: "hosted-ask-user-epoch", presentationRevision: 1,
                  title: form.title, expiresAt: nil, owner: owner,
                  invocationId: "hosted-ask-user-invocation", operationId: "hosted-ask-user-operation", form: form)
        }
        self.interaction = interaction
        let answer = ExtensionFormAnswer(version: .v1, answers: [
            ExtensionFormQuestionAnswer(
                questionId: "environment",
                optionIds: ["environment-a", "environment-b"],
                other: "A canary region"
            )
        ])
        self.answer = answer
        self.profile = GatewayProfile(
            id: "hosted-ask-user-profile",
            label: "Ask User fixture",
            host: "fixture.test",
            port: 9847,
            machineId: "hosted-ask-user-machine",
            deviceId: "hosted-ask-user-device"
        )
        let socket = HostedAskUserSocket(receipt: receipt)
        let client = GatewayClient(socketFactory: GatewaySocketFactory { _ in socket })
        let metadata = HostedAskUserMetadataStore(profile: profile)
        let tokens = HostedAskUserTokenStore(token: token)
        let profiles = GatewayProfileStore(metadata: metadata, tokens: tokens)
        let root = FileManager.default.temporaryDirectory.appending(path: "tron-hosted-ask-user-\(UUID().uuidString)")
        let draftDefaults = UserDefaults(suiteName: UUID().uuidString)!
        if HostedLaunch.arguments.contains("-tron-ask-user-stored-drafts") {
            Self.storeDraftsBesideBadRecords(form: form, interaction: interaction, in: draftDefaults)
        }
        self.model = AppModel(
            client: client,
            profiles: profiles,
            cache: SnapshotCache(root: root),
            extensionInteractionDrafts: ExtensionInteractionDraftStore(defaults: draftDefaults)
        )
        self.snapshot = SessionSnapshot(
            sessionId: "hosted-ask-user-session",
            runtimeGeneration: "hosted-ask-user-runtime",
            revision: 1,
            eventSequence: 1,
            phase: .idle,
            acceptsQueuedPrompts: true,
            configurationBlocker: .null,
            name: "Ask User fixture",
            cwd: "/workspace",
            parentSessionId: nil,
            model: ModelRef(provider: "fixture", id: "fixture"),
            thinkingLevel: "medium",
            availableThinkingLevels: [],
            contextUsage: nil,
            stats: SessionStats(userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: .init(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0), latestCacheHitRate: nil, cost: 0),
            queueRevision: 0,
            queuedItems: [],
            automaticCompactionEnabled: true,
            transcript: [],
            transcriptStart: 0,
            transcriptTotal: 0,
            streaming: nil,
            leafEntryId: nil,
            operation: nil,
            retry: nil,
            toolExecutions: [], liveActivityRevision: 0, extensionActivityAsOf: "2026-01-01T00:00:00.000Z",
            extensionPresentation: ExtensionPresentationState(
                version: .v3,
                hostEpoch: interaction.hostEpoch,
                revision: interaction.presentationRevision,
                capabilities: [],
                diagnostics: [],
                semanticState: .init(statuses: WireMap([]), statusOwners: WireMap([]), working: .init(visible: false, indicator: .init(kind: .default_, frames: [])), hiddenThinkingLabel: nil, widgets: [], title: nil, toolsExpanded: false, editorRevision: 0, editorText: ""),
                surfaces: [],
                pendingInteractions: [interaction]
            ),
            diagnostics: []
        )
    }
}

private final class HostedAskUserMetadataStore: GatewayProfileMetadataStoring {
    private let document: GatewayProfileDocument
    init(profile: GatewayProfile) { document = GatewayProfileDocument(profiles: [profile], selectedProfileID: profile.id) }
    func load() throws -> GatewayProfileDocument? { document }
    func save(_ document: GatewayProfileDocument) throws { }
}

private final class HostedAskUserTokenStore: GatewayTokenStoring {
    let token: String
    init(token: String) { self.token = token }
    func save(_ token: String, profileID: String) throws { }
    func read(profileID: String) throws -> String? { token }
    func delete(profileID: String) throws { }
}

private actor HostedAskUserSocket: GatewaySocketConnection {
    private let receipt: HostedAskUserFixtureReceipt
    private var inbound: [Data] = [Data(#"{"type":"hello","gatewayVersion":"fixture","piVersion":"fixture","protocolVersion":\#(TronGatewayProtocolContract.protocolVersion),"minProtocolVersion":\#(TronGatewayProtocolContract.minimumProtocolVersion),"machineId":"hosted-ask-user-machine","machineName":"Fixture","gatewayChannel":"stable","capabilities":["sessions.v1"],"limits":\#(HostedGatewayLimits.json)}"#.utf8)]
    private var receivers: [CheckedContinuation<Data, Error>] = []
    private var closed = false

    init(receipt: HostedAskUserFixtureReceipt) { self.receipt = receipt }

    func send(_ data: Data) async throws {
        guard !closed else { throw CancellationError() }
        guard let frame = try? JSONDecoder.gateway.decode(JSONValue.self, from: data),
              let object = frame.objectValue,
              object["type"]?.stringValue == "request",
              let requestID = object["id"]?.stringValue,
              let method = object["method"]?.stringValue else { return }
        let params = object["params"]
        if method == "extension.respond" {
            let cancelled = params?.objectValue?["cancelled"]?.boolValue ?? false
            let value = params?.objectValue?["value"]
            let interactionID = params?.objectValue?["interactionId"]?.stringValue ?? ""
            let hostEpoch = params?.objectValue?["hostEpoch"]?.stringValue ?? ""
            let presentationRevision = params?.objectValue?["presentationRevision"]?.intValue ?? 0
            await receipt.record(
                cancelled: cancelled,
                value: value,
                interactionID: interactionID,
                hostEpoch: hostEpoch,
                presentationRevision: presentationRevision
            )
        }
        let result: JSONValue = method == "extension.respond"
            ? .object(["answered": .bool(true)])
            : .object([:])
        let response = try JSONEncoder.gateway.encode(JSONValue.object([
            "type": .string("response"), "id": .string(requestID), "ok": .bool(true), "result": result
        ]))
        enqueue(response)
    }

    func ping() async throws {
        guard !closed else { throw CancellationError() }
    }

    func receive() async throws -> Data {
        guard !closed else { throw CancellationError() }
        if !inbound.isEmpty { return inbound.removeFirst() }
        return try await withCheckedThrowingContinuation { receivers.append($0) }
    }

    func close() async {
        closed = true
        let pending = receivers
        receivers.removeAll()
        pending.forEach { $0.resume(throwing: CancellationError()) }
    }

    private func enqueue(_ data: Data) {
        if let receiver = receivers.first {
            receivers.removeFirst()
            receiver.resume(returning: data)
        } else {
            inbound.append(data)
        }
    }
}
#endif
