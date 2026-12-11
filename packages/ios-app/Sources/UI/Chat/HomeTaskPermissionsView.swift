import SwiftUI
import TronMobileCore

struct HomeTaskPermissionsView: View {
    let profileID: String
    @Environment(AppModel.self) var model
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var token
    @Environment(\.tronPresentationActivity) private var activity
    @PresentationState private var owner = HomeSheetReadOwner()
    @PresentationState var requestID = UUID()
    @PresentationState var failure: String?
    @Environment(\.tronSettingsVisualTheme) private var visualTheme
    @PresentationState var revoking: PendingRevocation?

    struct PendingRevocation: Identifiable {
        enum Target {
            case scope(String), grant(String)
        }
        let target: Target
        let admission: HomeControlAdmission
        var id: String {
            switch target {
            case .scope(let id): "scope.\(id)"
            case .grant(let id): "grant.\(id)"
            }
        }
    }

    var identity: HomeSheetReadIdentity? { model.homeSheetReadIdentity(profileID: profileID, surfaceToken: token) }
    private var accent: Color { visualTheme?.accent ?? .tronAccent }
    private var active: Bool { PresentationPublicationPolicy.allows(ambient: activity, coordinator: coordinator, token: token) }
    var canMutate: Bool {
        guard active, !model.homeMutations.isRunning(profileID: profileID),
              !model.homeMutations.ownsUnresolvedCommand(profileID: profileID),
              case .loaded(let read, _) = owner.state else { return false }
        return read.requestID == requestID && read.identity == identity
    }
    private struct TaskID: Hashable { let identity: HomeSheetReadIdentity?; let request: UUID; let active: Bool }

    var body: some View {
        Group(subviews: sections) { subviews in
            TronSettingsSections(alignment: .leading, spacing: 18) { subviews }
                .padding(.top, subviews.isEmpty ? 0 : 18)
        }
        .task(id: TaskID(identity: identity, request: requestID, active: active)) {
            guard active, let identity, let coordinator else { owner.retireLoading(); return }
            let currentID = requestID
            repeat {
                await owner.load(requestID: currentID, identity: identity, coordinator: coordinator,
                                 isCurrent: { self.identity == identity && self.requestID == currentID }) {
                    try await model.readHomeSheet(.permissions, identity: identity, isCurrent: { self.requestID == currentID && self.active })
                }
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            } while active && !Task.isCancelled && self.identity == identity && requestID == currentID
        }
        .tronManagedSheet(item: $revoking, identity: { "home.\(profileID).revoke.\($0.id)" }) { pending in
            TronConfirmationSheet(
                title: pending.target.title, message: pending.target.message, confirmTitle: "Revoke",
                destructiveGlyph: "trash", icon: "lock.slash",
                onConfirm: { run(pending.target.command, pending.admission) }
            )
        }
        .onPresentationRetire { owner.retire() }
    }

    @ViewBuilder private var sections: some View {
        switch owner.state {
        case .loaded(let read, .permissions(let permissions?, _)), .loading(let read, .some(.permissions(let permissions?, _))):
            if read.identity.profileID == profileID && read.identity.surfaceToken == token { permissionList(permissions) }
        default: EmptyView()
        }
        if model.homeMutations.ownsUnresolvedCommand(profileID: profileID) {
            TronPlaceholderState(title: "Home change unresolved", detail: "Check completion; do not repeat the change.", icon: "clock")
            TronGlassCard {
                Button { checkCompletion() } label: {
                    TronSettingsRow(icon: "arrow.clockwise", title: "Check completion", accent: accent)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Check completion")
                .accessibilityIdentifier("home-task-check-completion")
            }
        }
        if let failure { TronPlaceholderState(title: "Home change", detail: failure, icon: "exclamationmark.triangle") }
    }

    func reload() { requestID = UUID() }

    func admitMutation() -> HomeControlAdmission? {
        guard canMutate, let identity, let coordinator,
              let authority = try? model.homeMutations.authority(profileID: profileID) else { return nil }
        return HomeControlAdmission(identity: identity, coordinator: coordinator, authority: authority)
    }

    func mutate(_ command: HomeMutationCoordinator.Command) {
        guard let admission = admitMutation() else { return }
        run(command, admission)
    }

    func run(_ command: HomeMutationCoordinator.Command, _ admission: HomeControlAdmission) {
        let intent = requestID
        Task { @MainActor in
            do {
                try await model.performHomeControl(command, authority: admission.authority)
                guard self.identity == admission.identity, self.requestID == intent,
                      admission.coordinator.activity(for: admission.identity.surfaceToken).allowsPresentationPublication else { return }
                failure = nil; reload()
            } catch {
                guard self.identity == admission.identity, self.requestID == intent,
                      admission.coordinator.activity(for: admission.identity.surfaceToken).allowsPresentationPublication,
                      !(error is CancellationError) else { return }
                failure = error.localizedDescription
            }
        }
    }

    func requestRevocation(_ target: PendingRevocation.Target) {
        guard let admission = admitMutation() else { return }
        revoking = PendingRevocation(target: target, admission: admission)
    }

    func checkCompletion() {
        guard active, let identity, let coordinator,
              let authority = try? model.homeMutations.authority(profileID: profileID) else { return }
        let intent = requestID
        Task { @MainActor in
            do {
                try await model.checkHomeControlCompletion(authority: authority)
                guard self.identity == identity, self.requestID == intent,
                      coordinator.activity(for: identity.surfaceToken).allowsPresentationPublication else { return }
                failure = nil; reload()
            } catch {
                guard self.identity == identity, self.requestID == intent,
                      coordinator.activity(for: identity.surfaceToken).allowsPresentationPublication, !(error is CancellationError) else { return }
                failure = error.localizedDescription
            }
        }
    }
}
