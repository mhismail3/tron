import SwiftUI
import TronMobileCore

struct ArchivedSessionsSection: View {
    let query: String?
    let onOpen: (CatalogSession) -> Void
    let onUnarchive: (CatalogSession) -> Void
    let onDelete: (CatalogSession) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var activity
    @State private var container = ArchivedSessionsContainerState()
    @State private var isExpanded = false
    @State private var loadTask: Task<Void, Never>?
    @State private var loadPass = 0

    private var presentationActive: Bool { activity.allowsPresentationPublication }
    private var searching: Bool { !(query ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var shown: Bool { query == nil ? isExpanded : searching }
    private var rows: [CatalogSession] {
        guard let query else { return container.rows }
        return SessionTitleSearch.filter(container.rows, query: query) { $0.title }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: TronSpacing.md) {
            if let count = model.archivedSessionCount, count > 0, query == nil || !rows.isEmpty || container.isLoading {
                header(count: query == nil ? count : rows.count)
                if shown { rowsContent }
            }
        }
        .onChange(of: model.archivedSessionCount) { _, value in
            if container.reconcileCount(value) { endLoad(); isExpanded = false }
        }
        .onChange(of: model.archiveProjectionRevision) { _, _ in reload() }
        .onChange(of: model.profiles.selected?.id) { _, _ in reload() }
        .onChange(of: presentationActive) { _, active in active ? reload() : endLoad() }
        .onChange(of: searching, initial: true) { _, now in if query != nil, now, container.rows.isEmpty { startLoad(more: false) } }
        .onDisappear { endLoad() }
    }

    private func header(count: Int) -> some View {
        Button(action: toggle) {
            HStack(spacing: SessionDashboardLayout.iconTextSpacing) {
                Group {
                    if container.isLoading && container.rows.isEmpty {
                        ProgressView().controlSize(.small).tint(Color.tronPrimary)
                    } else {
                        Image(systemName: shown ? "archivebox.fill" : "archivebox")
                            .font(TronTypography.sans(size: SessionDashboardLayout.headerIconSize, weight: .semibold))
                            .contentTransition(.symbolEffect(.replace))
                    }
                }
                .frame(width: SessionDashboardLayout.iconColumnWidth, height: SessionDashboardLayout.iconColumnWidth)
                Text("Archived (\(count))")
                    .font(TronTypography.code(size: TronTypography.sizeBodyLG, weight: .bold))
                    .lineLimit(1)
                Spacer(minLength: SessionDashboardLayout.iconTextSpacing)
                if query == nil {
                    TronDisclosureChevron(isExpanded: isExpanded, size: SessionDashboardLayout.headerChevronSize)
                }
            }
            .foregroundStyle(Color.tronPrimary)
            .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
            .padding(.top, SessionDashboardLayout.headerTopPadding)
            .padding(.bottom, SessionDashboardLayout.headerBottomPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .animation(TronDisclosureLayout.expansionAnimation, value: isExpanded)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("archived-sessions-container")
        .accessibilityLabel("Archived")
        .accessibilityValue("\(count)")
        .accessibilityHint(query != nil ? "" : isExpanded ? "Double tap to hide archived sessions" : "Double tap to show archived sessions")
    }

    @ViewBuilder private var rowsContent: some View {
        ForEach(rows, id: \.dashboardID) { session in
            Button { onOpen(session) } label: {
                HistoricalSessionRow(session: session, activity: .idle, showsContext: true)
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button("Unarchive", systemImage: "arrow.uturn.backward") { onUnarchive(session) }
                    .accessibilityIdentifier("session-unarchive-action-\(session.dashboardID)")
                if !session.isHomeWorker {
                    Button("Delete", systemImage: "trash", role: .destructive) { onDelete(session) }
                        .accessibilityIdentifier("session-delete-action-\(session.dashboardID)")
                }
            }
            .accessibilityIdentifier("archived-session-row-\(session.dashboardID)")
            .accessibilityActions {
                Button("Unarchive") { onUnarchive(session) }
                if !session.isHomeWorker { Button("Delete") { onDelete(session) } }
            }
            .transition(.opacity)
        }
        ForEach(unavailableServerNames, id: \.self) { name in
            Label("Archived sessions unavailable on \(name)", systemImage: "exclamationmark.circle")
                .font(TronTypography.settingsRowSubtext)
                .lineLimit(1)
                .foregroundStyle(Color.tronAmber)
                .padding(.horizontal, SessionDashboardLayout.rowContentHorizontalPadding)
        }
        if container.hasMore {
            SessionListExpansionControls(workspaceName: "Archived", canShowLess: false, canShowMore: true,
                                         isEnabled: !container.isLoading, onShowLess: {}, onShowMore: { startLoad(more: true) })
        }
    }

    private var sources: [ArchivedSessionsProfileSource] {
        model.dashboardServerSources
            .filter { model.supportsSessionArchive(profileID: $0.profileID) }
            .map { ArchivedSessionsProfileSource(profileID: $0.profileID, label: $0.label, isConnected: $0.state == .connected) }
    }

    private var unavailableServerNames: [String] {
        sources.filter { container.unavailableProfileIDs.contains($0.profileID) }.map(\.label).sorted()
    }

    private func toggle() {
        guard query == nil else { return }
        withAnimation(TronDisclosureLayout.expansionAnimation) { isExpanded.toggle() }
        if isExpanded { startLoad(more: false) } else { endLoad(); container.reset() }
    }

    private func reload() {
        guard shown, presentationActive else { return }
        endLoad()
        container.retirePages()
        startLoad(more: false)
    }

    private func endLoad() {
        loadTask?.cancel()
        loadTask = nil
    }

    private func startLoad(more: Bool) {
        guard presentationActive, loadTask == nil else { return }
        container.reconcile(sources)
        let requests = container.pageRequests(for: sources, more: more)
        guard !requests.isEmpty else { container.finishLoading(); return }
        let generation = container.currentGeneration
        container.beginLoading()
        loadPass &+= 1
        let pass = loadPass
        loadTask = Task { @MainActor in
            defer {
                if loadPass == pass {
                    loadTask = nil
                    if container.isCurrent(generation) { container.finishLoading() }
                }
            }
            var pending = requests
            while let request = pending.first {
                pending.removeFirst()
                guard container.isCurrent(generation) else { return }
                do {
                    let result = try await model.loadArchivedSessions(profileID: request.profileID, cursor: request.cursor,
                                                                      purpose: .container, presentationActive: { presentationActive })
                    container.apply(result, profileID: request.profileID, generation: generation, requestedCursor: request.cursor)
                } catch is CancellationError {
                    return
                } catch {
                    guard container.isCurrent(generation) else { return }
                    if request.cursor != nil, (error as? GatewayFailure)?.code == "invalid_request" {
                        if container.discardCursor(request.profileID) { pending.append((profileID: request.profileID, cursor: nil)) }
                        continue
                    }
                    container.markUnavailable(request.profileID)
                }
            }
        }
    }
}
