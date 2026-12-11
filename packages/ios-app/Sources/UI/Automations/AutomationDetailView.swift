import SwiftUI
import TronMobileCore

enum AutomationMutationReadinessPolicy {
    static func admits(
        targetProfileID: String,
        selectedProfileID: String?,
        isConnected: Bool,
        isReconcilingForeground: Bool,
        endpointAvailable: Bool,
        hasAutomationCapability: Bool,
        recordLoaded: Bool,
        isBusy: Bool
    ) -> Bool {
        targetProfileID == selectedProfileID
            && isConnected
            && !isReconcilingForeground
            && endpointAvailable
            && hasAutomationCapability
            && recordLoaded
            && !isBusy
    }
}

struct AutomationDetailView: View {
    let selection: AutomationSummarySelection
    let onOpenSession: (@MainActor (String, String) -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @Environment(\.scenePhase) private var scenePhase
    @PresentationState private var record: GatewayAutomationRecord?
    @PresentationState private var runs: [GatewayAutomationRunSummary] = []
    @PresentationState private var selectedRun: GatewayAutomationRun?
    @PresentationState private var isLoading = true
    @PresentationState private var errorMessage: String?
    @PresentationState private var formPresented = false
    @PresentationState private var isExecutingAction = false
    @PresentationState private var confirmation: AutomationDetailConfirmation?
    @PresentationState private var loadRevision = 0
    @PresentationState private var archivedTargetTitle: String?
    @PresentationState private var runLoadGeneration = 0
    @PresentationState private var presentationReadGeneration = 0
    @PresentationState private var runLoadTask: Task<Void, Never>?
    @PresentationState private var showingTechnicalDetails = false

    init(selection: AutomationSummarySelection, onOpenSession: (@MainActor (String, String) -> Void)? = nil) {
        self.selection = selection
        self.onOpenSession = onOpenSession
    }

    private var client: AutomationRPCClient? { model.automationCatalog.endpoint(for: selection.profileID)?.client }
    private var gatewayProfile: GatewayProfile? { model.profiles.profiles.first { $0.id == selection.profileID } }
    private var ownsMutationGateway: Bool {
        model.profiles.selected?.id == selection.profileID && model.connectionState == .connected
    }
    private var canPerformAction: Bool {
        guard let endpoint = model.automationCatalog.endpoint(for: selection.profileID) else { return false }
        return AutomationMutationReadinessPolicy.admits(
            targetProfileID: selection.profileID,
            selectedProfileID: model.profiles.selected?.id,
            isConnected: model.connectionState == .connected,
            isReconcilingForeground: model.isReconcilingForeground,
            endpointAvailable: client != nil,
            hasAutomationCapability: endpoint.profile.capabilities.contains(AutomationAdmissionPolicy.capability),
            recordLoaded: record != nil,
            isBusy: isExecutingAction
        )
    }
    private var currentRevisionTag: String {
        guard let summary = model.automationCatalog.summaries.first(where: {
            $0.profile.id == selection.profileID && $0.summary.id == selection.summary.id
        })?.summary else { return "missing" }
        return "\(summary.revision):\(summary.stateRevision)"
    }
    var body: some View {
        NavigationStack {
            ScrollView {
                TronSettingsSections(alignment: .leading, spacing: 18, lazy: true) {
                    if isLoading { TronSheetLoadingState(label: "Loading Automation…", accent: .tronAccent) }
                    else if let errorMessage { errorState(errorMessage) }
                    else if let record { detail(record) }
                }
                .tronSheetContentInsets()
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Automation", accent: .tronAccent)
            .toolbar {
                if record != nil {
                    ToolbarItem(placement: .topBarLeading) {
                        TronSheetInfoButton(accessibilityLabel: "Technical details", accent: .tronAccent) {
                            showingTechnicalDetails = true
                        }
                        .accessibilityIdentifier("automation-technical-details")
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: .tronAccent)
                    }
                    .accessibilityLabel("Done")
                }
            }
        }
        .foregroundStyle(Color.tronPrimary)
        .tronSettingsLayout()
        .tronSettingsVisualTheme(accent: .tronAccent)
        .tronTopBlur(.sheet)
        .task(id: PresentationActivityTaskID(
            source: "\(selection.id):\(currentRevisionTag):\(loadRevision):\(presentationReadGeneration):\(model.profileRevision):\(model.foregroundReconciliationGeneration):\(scenePhase == .active)",
            presentationActive: presentationActivity.allowsPresentationPublication
        )) {
            guard presentationActivity.allowsPresentationPublication,
                  scenePhase == .active else { return }
            await load()
        }
        .onChange(of: presentationActivity.allowsPresentationPublication) { _, active in
            presentationReadGeneration &+= 1
            if !active { cancelRunRead() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { cancelRunRead() }
        }
        .onDisappear { cancelRunRead() }
        .onChange(of: model.profileRevision) { _, _ in
            if !model.profiles.profiles.contains(where: { $0.id == selection.profileID }) { dismiss() }
        }
        .tronManagedSheet(isPresented: $formPresented, identity: "automation.edit.\(selection.id)") {
            AutomationFormView(selection: selection) { formPresented = false; loadRevision &+= 1 }
        }
        .tronManagedSheet(isPresented: $showingTechnicalDetails, identity: "automation.technical.\(selection.id)") {
            if let record {
                TronDocumentSheet(title: "Technical details") {
                    ScrollView {
                        TronTechnicalMetadataSection(title: "Automation", items: AutomationFactSection.technical(record: record),
                                                     accent: .tronAccent)
                            .tronSheetContentInsets()
                    }
                    .tronScrollEdgeChrome()
                }
                .tronSettingsVisualTheme(accent: .tronAccent)
            }
        }
        .tronManagedSheet(item: $selectedRun, identity: { "automation.run.\($0.runId)" }) { run in
            AutomationRunDetailView(
                automation: selection,
                run: run,
                automationRevision: record?.revision ?? selection.summary.revision,
                onOpenSession: onOpenSession == nil ? nil : { sessionID in openExecutionSession(sessionID) },
                onResolved: { loadRevision &+= 1 }
            )
        }
        .tronConfirmation(confirmation?.title ?? "Confirm", isPresented: Binding(
            get: { confirmation != nil },
            set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { action in
            Button(action.confirmTitle, role: action.destructive ? .destructive : nil) {
                Task { await execute(action) }
            }
        } message: { action in
            Text(action.message)
        }
    }

    @ViewBuilder private func detail(_ record: GatewayAutomationRecord) -> some View {
        let server = gatewayProfile?.label ?? "Unavailable server"
        let summary = AutomationSummaryPresentation(record: record, server: server)
        AutomationHeaderCard(
            title: summary.name, status: summary.status, statusColor: summary.statusColor,
            detail: [record.description, "\(summary.actionKind?.label ?? "Action") · \(targetLabel(record.target))"]
                .compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: "\n"),
            note: summary.blockedReason
        )
        .accessibilityIdentifier("automation-detail-summary")
        let sections = AutomationFactSection.detail(record: record, server: server, targetLabel: targetLabel(record.target))
        ForEach(sections.prefix(2)) { AutomationFactsGroup($0) }
        controls(record)
        recentRuns
        ForEach(sections.dropFirst(2)) { AutomationFactsGroup($0) }
    }

    private func controls(_ record: GatewayAutomationRecord) -> some View {
        let outcomeUnknown = record.blockedReason == "outcome-unknown"
        return TronSettingsGroup(
            "Controls",
            detail: outcomeUnknown ? "Resolve the uncertain run in Recent Runs before enabling this Automation." : nil
        ) {
            VStack(spacing: 0) {
                if !ownsMutationGateway {
                    AutomationActionRow(icon: "arrow.triangle.2.circlepath", title: "Use \(gatewayProfile?.label ?? "this Gateway")",
                                        subtitle: "Select this Gateway before making changes") {
                        guard let gatewayProfile else { return }
                        Task { await model.switchGateway(gatewayProfile) }
                    }
                    TronSettingsDivider()
                }
                ViewThatFits(in: .horizontal) {
                    controlButtons(record, outcomeUnknown: outcomeUnknown, titled: true)
                    controlButtons(record, outcomeUnknown: outcomeUnknown, titled: false)
                }
                .padding(.horizontal, TronSettingsLayoutPolicy.rowHorizontalPadding)
                .padding(.vertical, TronSpacing.xs)
                .disabled(!canPerformAction)
            }
        }
    }

    private func controlButtons(_ record: GatewayAutomationRecord, outcomeUnknown: Bool, titled: Bool) -> some View {
        HStack(spacing: TronSpacing.md) {
            if let run = record.currentRun {
                controlButton("Cancel run", icon: "stop.circle", titled: titled, destructive: true) { confirmation = .cancel(record, run) }
            }
            controlButton("Run Now", icon: "play.fill", titled: titled) { confirmation = .run(record) }
                .disabled(record.activation == .expired)
            controlButton("Edit", icon: "pencil", titled: titled) { formPresented = true }
            controlButton(record.activation == .enabled ? "Pause" : "Enable",
                          icon: record.activation == .enabled ? "pause.fill" : "play.circle", titled: titled) {
                confirmation = .activation(record)
            }
            .disabled(outcomeUnknown || record.activation == .expired)
            Spacer(minLength: 0)
            controlButton("Delete", icon: "trash", titled: titled, destructive: true) { confirmation = .delete(record) }
        }
        .fixedSize(horizontal: true, vertical: false)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func controlButton(_ title: String, icon: String, titled: Bool, destructive: Bool = false,
                               action: @escaping () -> Void) -> some View {
        Button(action: action) {
            TronInlineActionLabel(titled ? title : "", icon: icon, alignment: .leading, usesSemanticAccent: destructive)
        }
        .tronSettingsVisualTheme(accent: destructive ? .tronError : .tronAccent)
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }

    private var recentRuns: some View {
        let sessions = Dictionary(model.visibleSessions.filter { $0.gatewayProfileID == nil || $0.gatewayProfileID == selection.profileID }
            .map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return TronSettingsGroup("Recent Runs") {
            VStack(spacing: 0) {
                if runs.isEmpty {
                    TronSettingsRow(icon: "clock.arrow.circlepath", title: "No runs yet",
                                    subtitle: "Scheduled and manual runs will appear here.")
                }
                ForEach(Array(runs.enumerated()), id: \.element.id) { index, run in
                    if index > 0 { TronSettingsDivider() }
                    let session = run.executionSessionId.flatMap { sessions[$0] }
                    let date = GatewayTimestamp.parse(run.scheduledFor)
                    Button { openRun(run) } label: {
                        TronSettingsRow(icon: AutomationStatusPresentation.icon(run.state),
                                        title: date.map { "\(TronDateSections.day($0)) · \($0.formatted(date: .omitted, time: .shortened))" } ?? "",
                                        titleFont: TronTypography.sans(size: TronTypography.sizeBody, weight: .regular)) {
                            Text(run.state.label)
                                .font(TronTypography.subheadline)
                                .foregroundStyle(Color.tronTextMuted)
                                .lineLimit(1)
                            if session?.background == false {
                                Image(systemName: "bubble.left.and.bubble.right")
                                    .font(TronTypography.subheadline)
                                    .foregroundStyle(Color.tronTextMuted)
                                    .accessibilityLabel("continued in chat")
                            }
                        }
                        .tronSettingsVisualTheme(accent: AutomationStatusPresentation.color(.enabled, run: run.state))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func openRun(_ run: GatewayAutomationRunSummary) {
        if let sessionID = run.executionSessionId, onOpenSession != nil, run.state != .outcomeUnknown {
            openExecutionSession(sessionID)
        } else {
            selectRun(run)
        }
    }

    private func errorState(_ message: String) -> some View {
        TronPlaceholderState(title: "Automation unavailable", detail: message, icon: "exclamationmark.triangle",
                             actionTitle: "Retry") { loadRevision &+= 1 }
    }

    private func cancelRunRead() {
        runLoadGeneration &+= 1
        runLoadTask?.cancel()
        runLoadTask = nil
    }

    private func selectRun(_ summary: GatewayAutomationRunSummary) {
        cancelRunRead()
        runLoadTask = Task { await loadRun(summary) }
    }

    private func loadRun(_ summary: GatewayAutomationRunSummary) async {
        guard presentationActivity.allowsPresentationPublication,
              scenePhase == .active,
              let client else { return }
        runLoadGeneration &+= 1
        let generation = runLoadGeneration
        let presentationGeneration = presentationReadGeneration
        defer { if generation == runLoadGeneration { runLoadTask = nil } }
        do {
            let run = try await client.run(id: selection.summary.id, runId: summary.runId)
            guard !Task.isCancelled,
                  generation == runLoadGeneration,
                  presentationGeneration == presentationReadGeneration,
                  presentationActivity.allowsPresentationPublication,
                  scenePhase == .active else { return }
            selectedRun = run
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled,
                  generation == runLoadGeneration,
                  presentationGeneration == presentationReadGeneration,
                  presentationActivity.allowsPresentationPublication,
                  scenePhase == .active else { return }
            errorMessage = (error as? GatewayFailure)?.message ?? "Unable to load run."
        }
    }
    private func load() async {
        guard presentationActivity.allowsPresentationPublication,
              scenePhase == .active else { return }
        guard let client else {
            errorMessage = "This Gateway is unavailable."
            isLoading = false
            return
        }
        let generation = loadRevision
        let presentationGeneration = presentationReadGeneration
        isLoading = record == nil
        errorMessage = nil
        defer {
            if !Task.isCancelled, generation == loadRevision,
               presentationGeneration == presentationReadGeneration,
               presentationActivity.allowsPresentationPublication, scenePhase == .active {
                isLoading = false
            }
        }
        do {
            let loadedRecord = try await client.get(id: selection.summary.id)
            guard !Task.isCancelled,
                  generation == loadRevision,
                  presentationGeneration == presentationReadGeneration,
                  presentationActivity.allowsPresentationPublication,
                  scenePhase == .active else { return }
            let loadedRuns = try await client.runs(id: selection.summary.id).runs
            guard !Task.isCancelled,
                  generation == loadRevision,
                  presentationGeneration == presentationReadGeneration,
                  presentationActivity.allowsPresentationPublication,
                  scenePhase == .active else { return }
            record = loadedRecord
            runs = loadedRuns
            if case let .existingSession(sessionID) = loadedRecord.target {
                await resolveArchivedTargetTitle(
                    sessionID: sessionID,
                    generation: generation,
                    presentationGeneration: presentationGeneration
                )
            } else {
                archivedTargetTitle = nil
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled,
                  generation == loadRevision,
                  presentationGeneration == presentationReadGeneration,
                  presentationActivity.allowsPresentationPublication,
                  scenePhase == .active else { return }
            errorMessage = (error as? GatewayFailure)?.message ?? "Unable to load automation."
        }
    }
    private func execute(_ action: AutomationDetailConfirmation) async {
        guard let client, canPerformAction else { return }
        isExecutingAction = true
        defer { isExecutingAction = false }
        do {
            switch action.kind {
            case .run:
                _ = try await client.runNow(id: selection.summary.id, revision: action.revision, target: record?.target ?? selection.summary.target)
            case .cancel:
                if let runID = action.runID { _ = try await client.cancel(id: selection.summary.id, runId: runID) }
            case .activation:
                _ = try await client.setActivation(id: selection.summary.id, revision: action.revision, enabled: action.enable)
            case .delete:
                try await client.delete(id: selection.summary.id, revision: action.revision)
                model.automationCatalog.invalidate(profileID: selection.profileID)
                dismiss()
                return
            }
            model.automationCatalog.invalidate(profileID: selection.profileID)
            loadRevision &+= 1
        } catch {
            errorMessage = (error as? GatewayFailure)?.message ?? "Automation action failed."
        }
    }

    private func targetLabel(_ target: GatewayAutomationTarget) -> String {
        switch target {
        case .home: return "Home · attributed message"
        case let .existingSession(sessionID):
            return projectedTargetTitle(sessionID: sessionID) ?? archivedTargetTitle ?? "Session \(sessionID)"
        case let .workspace(cwd, _):
            let name = URL(fileURLWithPath: cwd).lastPathComponent
            return "New session per run · \(name.isEmpty ? "Workspace" : name)"
        }
    }

    private func projectedTargetTitle(sessionID: String) -> String? {
        model.visibleSessions.first(where: {
            $0.id == sessionID
                && ($0.gatewayProfileID == selection.profileID
                    || ($0.gatewayProfileID == nil && selection.profileID == model.profiles.selected?.id))
        })?.title
    }

    private func resolveArchivedTargetTitle(
        sessionID: String,
        generation: Int,
        presentationGeneration: Int
    ) async {
        guard projectedTargetTitle(sessionID: sessionID) == nil,
              model.supportsSessionArchive(profileID: selection.profileID) else {
            archivedTargetTitle = nil
            return
        }
        let summary = try? await model.archivedSessionSummary(
            profileID: selection.profileID,
            sessionID: sessionID,
            presentationActive: { presentationActivity.allowsPresentationPublication && scenePhase == .active }
        )
        guard !Task.isCancelled,
              generation == loadRevision,
              presentationGeneration == presentationReadGeneration,
              presentationActivity.allowsPresentationPublication,
              scenePhase == .active else { return }
        archivedTargetTitle = summary?.title
    }

    private func openExecutionSession(_ sessionID: String) {
        onOpenSession?(selection.profileID, sessionID)
    }

}

private struct AutomationDetailConfirmation: Identifiable {
    enum Kind { case run, cancel, activation, delete }
    let kind: Kind; let revision: Int; let runID: String?; let enable: Bool
    var id: String { title }
    var title: String { switch kind { case .run: "Run automation now?"; case .cancel: "Cancel this run?"; case .activation: enable ? "Enable automation?" : "Pause automation?"; case .delete: "Delete automation?" } }
    var message: String { switch kind { case .run: "This will run the exact saved action. Workspace targets create a new ordinary session."; case .cancel: "Accepted work may take a moment to settle. Nothing will be replayed automatically."; case .activation: enable ? "A missed occurrence may become due immediately." : "Pausing stops future triggers but does not cancel active work."; case .delete: "This permanently deletes the definition and its retained run history." } }
    var confirmTitle: String { switch kind { case .run: "Run"; case .cancel: "Cancel"; case .activation: enable ? "Enable" : "Pause"; case .delete: "Delete" } }
    var destructive: Bool { kind == .cancel || kind == .delete }
    static func run(_ record: GatewayAutomationRecord) -> Self { .init(kind: .run, revision: record.revision, runID: nil, enable: false) }
    static func cancel(_ record: GatewayAutomationRecord, _ run: GatewayAutomationRun) -> Self { .init(kind: .cancel, revision: record.revision, runID: run.runId, enable: false) }
    static func activation(_ record: GatewayAutomationRecord) -> Self { .init(kind: .activation, revision: record.revision, runID: nil, enable: record.activation != .enabled) }
    static func delete(_ record: GatewayAutomationRecord) -> Self { .init(kind: .delete, revision: record.revision, runID: nil, enable: false) }
}
