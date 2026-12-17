import SwiftUI
import TronMobileCore

extension HomeSheet {
    static func statusAccent(_ status: HomeStatus) -> Color {
        switch status.phase {
        case .ready, .active: .tronEmerald
        case .paused, .disabled, .undesignated: .tronSlate
        case .rolloverPending, .missingSession, .unavailable: .tronError
        }
    }

    func manageSheet(_ read: HomeManageDTO?) -> some View {
        TronSettingsSections(alignment: .leading, spacing: 18) {
            if case .controls = destination {
                controlsContent(read)
            } else {
                HomeContextSummaryCard(snapshot: sessionID.flatMap { model.sessionContextPresentation(for: $0) }, read: read)
                manageRows(read)
                TronGlassCard {
                    VStack(spacing: 0) {
                        navigationRow(icon: "slider.horizontal.3", subtitle: "Model, pause, disable and delegation",
                                      destination: .controls, id: "home-manage-controls")
                        divider()
                        row(icon: SettingsView.rowIcon, title: SettingsView.rowTitle, subtitle: SettingsView.rowSubtitle,
                            id: "home-manage-settings") { showsSettings = true }
                    }
                }
            }
        }
        .animation(.smooth(duration: 0.3), value: read)
    }

    func manageRows(_ read: HomeManageDTO?) -> some View {
        let status = read?.status
        return TronGlassCard {
            VStack(spacing: 0) {
                if sessionID != nil {
                    row(icon: "doc.text.magnifyingglass", title: AgentInstructionsSheet.title, subtitle: "What Home's model reads on each request",
                        id: "home-manage-instructions") { showsInstructions = true }
                    divider()
                }
                if read == nil || status?.chapter != nil {
                    navigationRow(icon: "clock.arrow.circlepath",
                                  subtitle: read.map { HomeHistoryPresentation.row($0.history) },
                                  loading: read == nil, destination: .history, id: "home-manage-history")
                    divider()
                }
                navigationRow(icon: "checklist",
                              subtitle: read.map { HomeManageRowPresentation.tasks($0.tasks, admitted: $0.status.admitsTaskReads) },
                              loading: read == nil, destination: .tasks, id: "home-manage-tasks")
                divider()
                navigationRow(icon: "person.text.rectangle",
                              subtitle: read.map { HomeManageRowPresentation.profile($0.profile) },
                              loading: read == nil, destination: .profile, id: "home-manage-profile")
                divider()
                row(icon: "doc.richtext", title: "Artifacts", subtitle: "Tools and reports", id: "home-manage-artifacts") {
                    showsArtifacts = true
                }
                divider()
                row(icon: "clock.badge.checkmark", title: "Automations", subtitle: "Scheduled prompts and notifications",
                    id: "home-manage-automations") { automationSelection = nil; showsAutomations = true }
            }
        }
    }

    @ViewBuilder private func controlsContent(_ read: HomeManageDTO?) -> some View {
        if let controlFailure {
            TronPlaceholderState(title: "Home change", detail: controlFailure, icon: "exclamationmark.triangle")
        }
        if let sessionID { ManageModelConfigurationCard(sessionID: sessionID, home: true) }
        VStack(alignment: .leading, spacing: 0) {
            TronGlassCard {
                VStack(spacing: 0) { controlRows(read?.status) }
            }
            if read?.status.admitsTaskReads == true { HomeTaskPermissionsView(profileID: profileID) }
        }
    }

    @ViewBuilder private func controlRows(_ status: HomeStatus?) -> some View {
        let disabled = status == nil || model.homeMutations.isRunning(profileID: profileID)
        if model.homeMutations.ownsUnresolvedCommand(profileID: profileID) {
            row(icon: "arrow.clockwise", title: "Check completion", subtitle: "Do not repeat the change",
                id: "home-manage-check-completion") { checkControlCompletion() }
                .disabled(disabled)
        } else {
            let control: HomeManagePendingControl.Kind = status?.paused == true ? .resume : .pause
            row(icon: control.icon, title: control.confirmTitle, subtitle: control.subtitle, loading: status == nil,
                id: "home-manage-\(control.rawValue)") { confirmControl(control) }
                .disabled(disabled)
            divider()
            let disable = HomeManagePendingControl.Kind.disable
            row(icon: disable.icon, title: disable.confirmTitle, subtitle: disable.subtitle, destructive: true,
                id: "home-manage-disable") { confirmControl(.disable) }
                .disabled(disabled)
        }
    }

    func controlConfirmation(_ pending: HomeManagePendingControl) -> some View {
        TronConfirmationSheet(
            title: pending.kind.title,
            message: pending.kind.message,
            confirmTitle: pending.kind.confirmTitle,
            destructiveGlyph: pending.kind == .disable ? "trash" : nil,
            icon: pending.kind.icon,
            onConfirm: { runControl(pending.kind.command, pending.admission) }
        )
    }

    private func controlAdmission() -> HomeControlAdmission? {
        guard let identity, let coordinator, active,
              let authority = try? model.homeMutations.authority(profileID: profileID) else { return nil }
        return HomeControlAdmission(identity: identity, coordinator: coordinator, authority: authority)
    }

    private func controlPublishes(_ admission: HomeControlAdmission) -> Bool {
        identity == admission.identity && admission.coordinator.activity(for: admission.identity.surfaceToken).allowsDataPublication
    }

    private func confirmControl(_ kind: HomeManagePendingControl.Kind) {
        guard let admission = controlAdmission() else { return }
        pendingControl = HomeManagePendingControl(kind: kind, admission: admission)
    }

    #if HOSTED_TEST
    func performControl(_ command: HomeMutationCoordinator.Command) {
        guard let admission = controlAdmission() else { return }
        runControl(command, admission)
    }
    #endif

    private func runControl(_ command: HomeMutationCoordinator.Command, _ admission: HomeControlAdmission) {
        settleControl(admission) { try await model.performHomeControl(command, authority: admission.authority) }
    }

    private func checkControlCompletion() {
        guard let admission = controlAdmission() else { return }
        settleControl(admission) { try await model.checkHomeControlCompletion(authority: admission.authority) }
    }

    private func settleControl(_ admission: HomeControlAdmission, _ operation: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            do {
                try await operation()
                guard controlPublishes(admission) else { return }
                controlFailure = nil
                reload()
            } catch {
                guard controlPublishes(admission), !(error is CancellationError) else { return }
                controlFailure = error.localizedDescription
            }
        }
    }

    static func hostPressureAccent(_ level: HomeStatusHostPressureLevel) -> Color {
        switch level {
        case .normal: .tronEmerald
        case .elevated: .tronAmber
        case .critical: .tronError
        }
    }

    func navigationRow(icon: String, subtitle: String?, loading: Bool = false,
                       destination: HomeSheetDestination, id: String) -> some View {
        row(icon: icon, title: destination.title, subtitle: subtitle, loading: loading, id: id) { present(destination) }
    }

    func row(icon: String, title: String, subtitle: String?, loading: Bool = false, destructive: Bool = false,
             id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            if destructive {
                TronSettingsRow(icon: icon, title: title, subtitle: subtitle, accent: .tronError, titleColor: .tronError,
                                subtitleColor: .tronError) { EmptyView() }
                    .tronSettingsVisualTheme(accent: .tronError)
            } else {
                TronSettingsRow(icon: icon, title: title, subtitle: loading ? "Loading Home details" : subtitle,
                                accent: accent, subtitleIsLoading: loading) { EmptyView() }
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
        .tronListMarkers(id)
    }

    func divider() -> some View {
        TronSettingsDivider(accent: accent)
    }
}

extension View {
    @ViewBuilder func homeManageSheets(_ sheet: HomeSheet, presents: Bool) -> some View {
        if presents { homeManageSheets(sheet) } else { self }
    }

    private func homeManageSheets(_ sheet: HomeSheet) -> some View {
        macTerminalSheet(isPresented: sheet.$showsMacTerminal, identity: "home.\(sheet.profileID).mac-terminal")
            .tronManagedSheet(isPresented: sheet.$showsSettings, identity: "home.\(sheet.profileID).settings") {
                SettingsView(onImported: { route in
                    sheet.showsSettings = false
                    sheet.onOpenSession?(route.sessionID)
                })
            }
            .tronManagedSheet(isPresented: sheet.$showsArtifacts, identity: "home.\(sheet.profileID).artifacts") {
                ArtifactsSheet()
            }
            .tronManagedSheet(isPresented: sheet.$showsInstructions, identity: "home.\(sheet.profileID).instructions") {
                if let sessionID = sheet.sessionID { AgentInstructionsSheet(sessionID: sessionID) }
            }
            .automationsSheet(isPresented: sheet.$showsAutomations, selection: sheet.$automationSelection, identity: "home.\(sheet.profileID).automations",
                              opensSessions: { $0 == sheet.profileID && sheet.onOpenSession != nil },
                              onOpenSession: { _, sessionID in sheet.onOpenSession?(sessionID) })
    }
}

struct HomeManagePendingControl: Identifiable {
    enum Kind: String {
        case pause, resume, disable

        var command: HomeMutationCoordinator.Command {
            switch self {
            case .pause: .pauseMemory
            case .resume: .resumeMemory
            case .disable: .disable
            }
        }

        var icon: String {
            switch self {
            case .pause: "pause"
            case .resume: "play"
            case .disable: "house.slash"
            }
        }

        var confirmTitle: String {
            switch self {
            case .pause: "Pause Home"
            case .resume: "Resume Home"
            case .disable: "Disable Home"
            }
        }

        var title: String { "\(confirmTitle)?" }

        var subtitle: String {
            switch self {
            case .pause: "Block new responses"
            case .resume: "Allow new responses"
            case .disable: "Stop activations; keep history"
            }
        }

        var message: String {
            switch self {
            case .pause: "New responses are blocked while paused."
            case .resume: ""
            case .disable: "Activations stop. Home's history is preserved."
            }
        }
    }

    let kind: Kind
    let admission: HomeControlAdmission
    var id: String { kind.rawValue }
}
