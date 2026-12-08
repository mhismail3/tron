import Foundation
import Observation
import TronMobileCore

@MainActor
@Observable
final class SessionPresentationStore {
    private static let presentationLeaseRenewalInterval: Duration = .seconds(15)
    private static let busyOpenRetryBaseDelay: Duration = .milliseconds(250)

    private let client: GatewayClient
    private let performanceSignposts: any PerformanceSignposting
    private let clock: MonotonicClock
    weak var delegate: (any SessionPresentationStoreDelegate)?

    private func noticeScope(for target: SessionPresentationIdentity?) -> InAppNoticeScope? {
        target.map { .session(id: $0.sessionID, generation: $0.generation) }
    }

    private var noticeScope: InAppNoticeScope? {
        noticeScope(for: pendingTarget ?? target)
    }

    private func retireNoticeScopes(_ targets: [SessionPresentationIdentity?]) {
        var scopes = Set<InAppNoticeScope>()
        for target in targets {
            if let scope = noticeScope(for: target) { scopes.insert(scope) }
        }
        for scope in scopes { delegate?.sessionPresentationStoreRetireNoticeScope(scope) }
    }

    private func mount(_ requested: SessionPresentationIdentity) {
        let previousTarget = target
        let previousPendingTarget = pendingTarget
        target = requested
        pendingTarget = nil
        if revokedTarget == requested { revokedTarget = nil }
        retireNoticeScopes([
            previousTarget,
            previousPendingTarget == requested ? nil : previousPendingTarget
        ])
    }

    private(set) var target: SessionPresentationIdentity?
    private var pendingTarget: SessionPresentationIdentity?
    private(set) var snapshot: SessionSnapshot? {
        didSet {
            toolDurationAnchors = Self.stampingToolDurationAnchors(
                toolDurationAnchors, from: oldValue, to: snapshot, uptime: ProcessInfo.processInfo.systemUptime
            )
            let next = snapshot.map(SessionContextPresentation.init)
            if sessionContextPresentation != next { sessionContextPresentation = next }
            let history = snapshot.map(SessionHistoryPresentation.init)
            if historyPresentation != history { historyPresentation = history }
            let processes = snapshot.map { SessionProcessPresentation($0, previous: processPresentation) }
            if processPresentation != processes { processPresentation = processes }
            let queue = snapshot.map(SessionQueuePresentation.init)
            if queuePresentation != queue { queuePresentation = queue }
            let tools = snapshot.map { SessionToolDetailSource($0, durationAnchors: toolDurationAnchors) }
            if toolDetailSource != tools { toolDetailSource = tools }
        }
    }
    private(set) var toolDurationAnchors: [String: ToolDurationSampleAnchor] = [:]
    private(set) var sessionContextPresentation: SessionContextPresentation?
    private var historyPresentation: SessionHistoryPresentation?
    private var processPresentation: SessionProcessPresentation?
    private var queuePresentation: SessionQueuePresentation?
    private var toolDetailSource: SessionToolDetailSource?
    private(set) var chatCanonicalGeneration = 0
    private(set) var chatTimelineGeneration = 0
    private(set) var isAuthoritative = false
    @ObservationIgnored private var mountedTranscriptWindow: MountedTranscriptWindow?
    private struct VisibleTranscriptProjection {
        let timelineGeneration: Int
        let items: [TranscriptItem]
        let coverage: MountedTranscriptCoverage?
        let start: Int
        let end: Int?
        let total: Int
    }
    @ObservationIgnored private var visibleTranscriptProjectionCache: VisibleTranscriptProjection?
    #if HOSTED_TEST
    @ObservationIgnored private(set) var hostedVisibleTranscriptProjectionBuildCount = 0
    #endif
    private(set) var loadingEarlierTranscript = false
    private(set) var transcriptLoadState: SessionTranscriptLoadState = .idle
    @ObservationIgnored private var transcriptLoadTarget: SessionPresentationIdentity?
    private var revokedTarget: SessionPresentationIdentity?
    private var forkTransitionTarget: SessionPresentationIdentity?
    private var nextPresentationGeneration = 0
    private var connectionGeneration = 0
    private struct SubscriptionCloseLease: Hashable {
        let sessionID: String
        let subscriptionToken: String
        let connectionGeneration: Int
    }
    @ObservationIgnored private var subscriptionCloseTasks: [SubscriptionCloseLease: Task<Bool, Never>] = [:]
    private var subscribedSessionID: String?
    private var subscriptionToken: String?
    private var subscriptionTarget: SessionPresentationIdentity?
    private struct PendingAttentionRead {
        let sessionID: String
        let throughCompletionRevision: Int
        let target: SessionPresentationIdentity
        let subscriptionToken: String
        let connectionGeneration: Int
    }
    private var pendingAttentionRead: PendingAttentionRead?
    @ObservationIgnored private var attentionReadTask: Task<Void, Never>?
    private var attentionReadHighWaterRevision = 0
    private var attentionReadAcknowledgedRevision = 0
    private var attentionReadRequiresVisibility = false
    private struct ObservedAttentionSummary {
        let sessionID: String
        let completionRevision: Int
        let attentionRevision: Int
        let isUnread: Bool
    }
    private var observedAttentionSummary: ObservedAttentionSummary?
    private var visiblePresentationTarget: SessionPresentationIdentity?
    private var requestedVisibleTarget: SessionPresentationIdentity?
    private var presentationVisibilityRevision = 0
    private var presentationVisibilityTaskGeneration = 0
    @ObservationIgnored private var presentationVisibilityTask: Task<Void, Never>?
    private var pendingSubscriptionTokens: [String: String] = [:]
    private var pendingRebaselines: [String: PreparedSessionRebaseline] = [:]
    private let synchronization = SessionSynchronizationCoordinator()
    private var deferredEffectsByTarget: [SessionPresentationIdentity: [ReducerEffect]] = [:]
    private var terminalSynchronizationFailures: [SessionPresentationIdentity: GatewayFailure] = [:]
    private var openingFailureGatewayCodes: [String: String] = [:]
    private struct AutomaticSynchronization {
        let lease: SessionSynchronizationCoordinator.Lease
        let target: SessionPresentationIdentity
        let connectionGeneration: Int
        var failed = false
    }
    private var automaticSynchronization: AutomaticSynchronization?
    private var pendingSynchronizationSessionIDs = Set<String>()
    private var pendingSynchronizationLeases: [String: SessionSynchronizationCoordinator.Lease] = [:]
    @ObservationIgnored private var eventProcessingTask: Task<Void, Never>?
    private var eventProcessingGeneration = 0
    @ObservationIgnored private var mountedRestorationTreatmentTask: Task<Void, Never>?
    private var mountedRestorationOwner = 0
    private var mountedRestorationTarget: SessionPresentationIdentity?
    private var mountedRestorationShowsCatchUpTreatment = false
    private static let mountedRestorationTreatmentGrace: Duration = .seconds(2)

    private(set) var context: JSONValue?
    private(set) var sessionTree: [SessionTreeNode] = []
    private(set) var commands: [CommandInfo] = []
    private(set) var commandCatalogTarget: SessionPresentationIdentity?
    private var structureRevision = 0
    private var contextRevision = 0
    private var resourceRevision = 0
    private var contextLoadGeneration = 0
    private var treeLoadGeneration = 0
    private var commandLoadGeneration = 0

    init(
        client: GatewayClient,
        performanceSignposts: any PerformanceSignposting,
        clock: MonotonicClock = .continuous
    ) {
        self.client = client
        self.performanceSignposts = performanceSignposts
        self.clock = clock
    }
}

extension SessionPresentationStore {
    var mountedTarget: SessionPresentationIdentity? {
        guard let target, owns(target) else { return nil }
        return target
    }

    var selectedSessionID: String? { target?.sessionID ?? pendingTarget?.sessionID }

    func authoritativeSnapshot(for sessionID: String) -> SessionSnapshot? {
        guard isAuthoritative, ownsSession(sessionID), snapshot?.sessionId == sessionID else { return nil }
        return snapshot
    }

    func contextPresentation(for sessionID: String) -> SessionContextPresentation? {
        guard isAuthoritative,
              let presentation = sessionContextPresentation,
              presentation.sessionID == sessionID else { return nil }
        return presentation
    }

    func historyPresentation(for sessionID: String) -> SessionHistoryPresentation? {
        guard isAuthoritative, historyPresentation?.sessionID == sessionID else { return nil }
        return historyPresentation
    }

    func processPresentation(for sessionID: String) -> SessionProcessPresentation? {
        guard isAuthoritative, processPresentation?.sessionID == sessionID else { return nil }
        return processPresentation
    }

    func queuePresentation(for sessionID: String) -> SessionQueuePresentation? {
        guard isAuthoritative, queuePresentation?.sessionID == sessionID else { return nil }
        return queuePresentation
    }

    func toolDetailSource(for sessionID: String) -> SessionToolDetailSource? {
        guard isAuthoritative, toolDetailSource?.sessionID == sessionID else { return nil }
        return toolDetailSource
    }

    var mountedTranscriptCoverage: MountedTranscriptCoverage? {
        guard let snapshot else { return nil }
        return visibleTranscriptProjection(for: snapshot).coverage
    }

    var visibleTranscript: [TranscriptItem] {
        guard let snapshot else { return [] }
        return visibleTranscriptProjection(for: snapshot).items
    }

    var visibleTranscriptStart: Int? {
        snapshot.map { visibleTranscriptProjection(for: $0).start } ?? nil
    }
    var visibleTranscriptEnd: Int? {
        snapshot.map { visibleTranscriptProjection(for: $0).end } ?? nil
    }
    var visibleTranscriptTotal: Int? {
        snapshot.map { visibleTranscriptProjection(for: $0).total } ?? nil
    }

    func transcriptSnapshot(for sessionID: String) -> SessionSnapshot? {
        guard ownsSession(sessionID), let snapshot, snapshot.sessionId == sessionID else { return nil }
        let visible = visibleTranscriptProjection(for: snapshot)
        var projection = snapshot
        projection.transcript = visible.items
        projection.transcriptStart = visible.start
        projection.transcriptTotal = visible.total
        return projection
    }

    func presentationGeneration(for sessionID: String) -> Int? {
        guard target?.sessionID == sessionID else { return nil }
        return target?.generation
    }

    func openingFailureGatewayCode(sessionID: String) -> String? {
        openingFailureGatewayCodes[sessionID]
    }

    func presentationTarget(for sessionID: String) -> SessionPresentationIdentity? {
        guard target?.sessionID == sessionID else { return nil }
        return target
    }

    func owns(_ requested: SessionPresentationIdentity) -> Bool {
        target == requested && revokedTarget != requested
    }

    func isPresentationVisible(_ requested: SessionPresentationIdentity) -> Bool {
        owns(requested) && visiblePresentationTarget == requested && isAuthoritative
    }

    var viewedSessionID: String? { requestedVisibleTarget.flatMap { owns($0) ? $0.sessionID : nil } }

    func setPresentationVisible(_ requested: SessionPresentationIdentity, visible: Bool) {
        if visible {
            if owns(requested) { requestedVisibleTarget = requested }
            guard owns(requested),
                  isAuthoritative,
                  subscribedSessionID == requested.sessionID,
                  subscriptionTarget == requested,
                  let token = subscriptionToken else { return }
            let becameVisible = visiblePresentationTarget != requested
            visiblePresentationTarget = requested
            if becameVisible { delegate?.sessionPresentationStoreDidBecomeVisible(requested, at: Date()) }
            startPresentationVisibilityLease(
                target: requested,
                subscriptionToken: token,
                connectionGeneration: connectionGeneration
            )
            scheduleObservedAttentionReadIfNeeded()
            return
        }

        if requestedVisibleTarget == requested { requestedVisibleTarget = nil }
        guard visiblePresentationTarget == requested else { return }
        visiblePresentationTarget = nil
        if attentionReadRequiresVisibility {
            attentionReadTask?.cancel()
            attentionReadTask = nil
            attentionReadRequiresVisibility = false
            attentionReadHighWaterRevision = attentionReadAcknowledgedRevision
        }
        presentationVisibilityTaskGeneration &+= 1
        presentationVisibilityTask?.cancel()
        presentationVisibilityTask = nil
        guard subscribedSessionID == requested.sessionID,
              subscriptionTarget == requested,
              let token = subscriptionToken else { return }
        let revision = nextPresentationVisibilityRevision()
        let expectedConnectionGeneration = connectionGeneration
        presentationVisibilityTask = Task { [weak self] in
            await self?.sendPresentationVisibility(
                sessionID: requested.sessionID,
                subscriptionToken: token,
                revision: revision,
                visible: false,
                expectedConnectionGeneration: expectedConnectionGeneration
            )
        }
    }

    func observeAttentionSummary(_ update: SessionSummaryUpdate) {
        guard update.sessionId == subscribedSessionID,
              subscriptionTarget?.sessionID == update.sessionId else { return }
        if let current = observedAttentionSummary {
            guard update.attentionRevision > current.attentionRevision
                || update.attentionRevision == current.attentionRevision
                    && update.completionRevision > current.completionRevision else { return }
        }
        observedAttentionSummary = ObservedAttentionSummary(
            sessionID: update.sessionId,
            completionRevision: update.completionRevision,
            attentionRevision: update.attentionRevision,
            isUnread: update.isUnread
        )
        scheduleObservedAttentionReadIfNeeded()
    }

    @discardableResult
    func beginForkTransition(_ requested: SessionPresentationIdentity) -> Bool {
        guard owns(requested), forkTransitionTarget == nil else { return false }
        forkTransitionTarget = requested
        clearSecondaryProjection()
        return true
    }

    func cancelForkTransition(_ requested: SessionPresentationIdentity) {
        guard forkTransitionTarget == requested else { return }
        forkTransitionTarget = nil
    }

    func commitForkTransition(_ requested: SessionPresentationIdentity) {
        guard forkTransitionTarget == requested else { return }
        forkTransitionTarget = nil
        revokeIntake(requested)
    }

    func revokeIntake(_ requested: SessionPresentationIdentity) {
        guard target == requested else { return }
        if forkTransitionTarget == requested { forkTransitionTarget = nil }
        revokedTarget = requested
        clearSecondaryProjection()
    }

    func hasFailedSynchronization(for sessionID: String) -> Bool {
        guard let target = mountedTarget,
              target.sessionID == sessionID,
              let recovery = automaticSynchronization else { return false }
        return recovery.failed && recovery.target == target
            && recovery.connectionGeneration == connectionGeneration
    }

    func hasInstalledSubscription(for sessionID: String) -> Bool {
        guard let target = mountedTarget else { return false }
        if let recovery = automaticSynchronization,
           recovery.target == target, recovery.connectionGeneration == connectionGeneration { return false }
        return isAuthoritative
            && target.sessionID == sessionID
            && subscribedSessionID == sessionID
            && subscriptionTarget == target
            && subscriptionToken != nil
    }

    func installedSubscriptionToken(for sessionID: String) -> String? {
        guard hasInstalledSubscription(for: sessionID) else { return nil }
        return subscriptionToken
    }

    private func secondaryReadSubscriptionToken(for sessionID: String) -> String? {
        guard subscriptionTarget != forkTransitionTarget else { return nil }
        return installedSubscriptionToken(for: sessionID)
    }

    func ownsInstalledSubscription(sessionID: String, token: String) -> Bool {
        ownsSubscription(sessionID: sessionID, requestedToken: token)
    }

    func structureRevision(for sessionID: String) -> Int {
        ownsSession(sessionID) ? structureRevision : 0
    }

    func contextRevision(for sessionID: String) -> Int {
        ownsSession(sessionID) ? contextRevision : 0
    }

    func resourceRevision(for sessionID: String) -> Int {
        ownsSession(sessionID) ? resourceRevision : 0
    }

    func open(_ sessionID: String) async throws -> Int {
        delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope)
        let interval = performanceSignposts.begin(.sessionOpen)
        var result = PerformanceResult.failure
        defer {
            if Task.isCancelled { result = .cancelled }
            performanceSignposts.end(interval, result: result, metrics: .none)
        }

        nextPresentationGeneration &+= 1
        let requested = SessionPresentationIdentity(
            sessionID: sessionID,
            generation: nextPresentationGeneration
        )
        pendingTarget = requested
        terminalSynchronizationFailures[requested] = nil
        openingFailureGatewayCodes[sessionID] = nil
        transcriptLoadTarget = nil
        loadingEarlierTranscript = false
        transcriptLoadState = .idle
        let retainsMountedChat = isAuthoritative
            && target?.sessionID == sessionID
            && snapshot?.sessionId == sessionID
        if !retainsMountedChat { isAuthoritative = false }
        var didOpen = false
        defer {
            if !didOpen {
                deferredEffectsByTarget[requested] = nil
                retireNoticeScopes([requested])
                if pendingTarget == requested { pendingTarget = nil }
            }
        }
        clearSecondaryProjection()
        if subscribedSessionID != sessionID {
            retireCurrentSubscriptionLocally()
        }
        guard pendingTarget == requested else { throw CancellationError() }
        let synchronized = await synchronize(
            sessionID,
            replacingVisibleTranscript: true,
            presentationGeneration: requested.generation
        )
        if !synchronized, Task.isCancelled || pendingTarget != requested {
            throw CancellationError()
        }
        if !synchronized,
           let failure = terminalSynchronizationFailures.removeValue(forKey: requested) {
            throw failure
        }
        guard synchronized,
              owns(requested),
              subscribedSessionID == sessionID,
              subscriptionTarget == requested else {
            throw GatewayFailure(code: "sync_failed", message: "Tron could not synchronize this session.", retryable: true, details: nil)
        }
        await backfillRecentTailForOpening(ifNeededFor: requested)
        guard !Task.isCancelled, owns(requested), isAuthoritative else {
            throw CancellationError()
        }
        didOpen = true
        result = .success
        return requested.generation
    }

    func close(_ requested: SessionPresentationIdentity) async {
        guard target == requested,
              pendingTarget == nil || pendingTarget == requested else { return }
        let oldTarget = target
        let oldPendingTarget = pendingTarget
        setPresentationVisible(requested, visible: false)
        if revokedTarget == requested { revokedTarget = nil }
        if forkTransitionTarget == requested { forkTransitionTarget = nil }
        deferredEffectsByTarget[requested] = nil
        retireNoticeScopes([oldTarget, oldPendingTarget])
        target = nil
        if pendingTarget == requested { pendingTarget = nil }
        isAuthoritative = false
        transcriptLoadTarget = nil
        loadingEarlierTranscript = false
        transcriptLoadState = .idle
        snapshot = nil
        mountedTranscriptWindow = nil
        advanceChatProjection(canonical: true)
        clearSecondaryProjection()
        await closeSubscription(requested.sessionID, expectedTarget: requested)
    }

    private func authorityTranscriptEnd(_ snapshot: SessionSnapshot?) -> Int? {
        guard let snapshot, snapshot.transcriptStart >= 0 else { return nil }
        let start = snapshot.transcriptStart
        let (end, overflow) = start.addingReportingOverflow(snapshot.transcript.count)
        return overflow ? nil : end
    }

    private func mountedWindow(for authority: SessionSnapshot) -> MountedTranscriptWindow? {
        guard let window = mountedTranscriptWindow,
              window.coverage.sessionID == authority.sessionId,
              window.coverage.runtimeGeneration == authority.runtimeGeneration,
              window.coverage.leafEntryID == authority.leafEntryId,
              window.coverage.structureRevision == structureRevision,
              case let authorityTotal = authority.transcriptTotal,
              window.coverage.total == authorityTotal,
              case let tailStart = authority.transcriptStart,
              tailStart >= window.coverage.start,
              window.prefixItems.count == tailStart - window.coverage.start,
              window.coverage.end == authorityTranscriptEnd(authority),
              Set(window.prefixItems.map(\.id)).count == window.prefixItems.count,
              Set(authority.transcript.map(\.id)).count == authority.transcript.count,
              Set(window.prefixItems.map(\.id)).isDisjoint(with: authority.transcript.map(\.id)) else {
            return nil
        }
        return window
    }

    private func visibleTranscriptProjection(
        for authority: SessionSnapshot
    ) -> VisibleTranscriptProjection {
        if let cached = visibleTranscriptProjectionCache,
           cached.timelineGeneration == chatTimelineGeneration {
            return cached
        }
        let window = mountedWindow(for: authority)
        #if HOSTED_TEST
        hostedVisibleTranscriptProjectionBuildCount &+= 1
        #endif
        let projection = VisibleTranscriptProjection(
            timelineGeneration: chatTimelineGeneration,
            items: window.map { $0.prefixItems + authority.transcript } ?? authority.transcript,
            coverage: window?.coverage,
            start: window?.coverage.start ?? authority.transcriptStart,
            end: window?.coverage.end ?? authorityTranscriptEnd(authority),
            total: window?.coverage.total ?? authority.transcriptTotal
        )
        visibleTranscriptProjectionCache = projection
        return projection
    }

    private func visibleTranscriptItems(for authority: SessionSnapshot) -> [TranscriptItem] {
        visibleTranscriptProjection(for: authority).items
    }

    private func coverage(for authority: SessionSnapshot, prefix: [TranscriptItem], start: Int? = nil) -> MountedTranscriptCoverage? {
        let tailStart = authority.transcriptStart
        let total = authority.transcriptTotal
        guard let tailEnd = authorityTranscriptEnd(authority) else { return nil }
        let resolvedStart = start ?? (prefix.isEmpty ? tailStart : tailStart - prefix.count)
        guard resolvedStart >= 0, resolvedStart <= tailStart,
              prefix.count == tailStart - resolvedStart,
              total >= tailEnd,
              Set(prefix.map(\.id)).count == prefix.count,
              Set(prefix.map(\.id)).isDisjoint(with: authority.transcript.map(\.id)) else { return nil }
        return MountedTranscriptCoverage(
            sessionID: authority.sessionId,
            runtimeGeneration: authority.runtimeGeneration,
            leafEntryID: authority.leafEntryId,
            total: total,
            start: resolvedStart,
            end: tailEnd,
            structureRevision: structureRevision
        )
    }

    private func replacementCoversMountedWindow(
        _ window: MountedTranscriptWindow?,
        from oldAuthority: SessionSnapshot?,
        into authority: SessionSnapshot
    ) -> Bool {
        guard let window, let oldAuthority,
              window.coverage.start >= 0,
              window.coverage.end >= window.coverage.start,
              case let newStart = authority.transcriptStart,
              let newEnd = authorityTranscriptEnd(authority),
              newStart >= 0,
              newEnd >= newStart,
              oldAuthority.sessionId == authority.sessionId,
              oldAuthority.runtimeGeneration == authority.runtimeGeneration,
              window.coverage.sessionID == oldAuthority.sessionId,
              window.coverage.runtimeGeneration == oldAuthority.runtimeGeneration,
              window.coverage.leafEntryID == oldAuthority.leafEntryId,
              window.coverage.structureRevision == structureRevision,
              window.coverage.end == authorityTranscriptEnd(oldAuthority) else {
            return false
        }
        let oldStart = window.coverage.start
        let oldEnd = window.coverage.end
        guard newStart <= oldStart, newEnd >= oldEnd else { return false }
        let oldVisible = window.prefixItems + oldAuthority.transcript
        let oldVisibleStart = oldStart
        guard oldVisible.count == oldEnd - oldVisibleStart,
              Set(oldVisible.map(\.id)).count == oldVisible.count else { return false }
        let overlapStart = max(oldStart, newStart)
        let overlapEnd = min(oldEnd, newEnd)
        guard overlapStart < overlapEnd else { return oldVisible.isEmpty }
        for index in overlapStart..<overlapEnd {
            guard oldVisible[index - oldVisibleStart].id
                == authority.transcript[index - newStart].id else { return false }
        }
        return true
    }

    private func reconcilePrefix(
        _ window: MountedTranscriptWindow?,
        from oldAuthority: SessionSnapshot?,
        into authority: SessionSnapshot
    ) -> MountedTranscriptWindow? {
        guard let window, let oldAuthority,
              case let oldTailStart = oldAuthority.transcriptStart,
              let oldTailEnd = authorityTranscriptEnd(oldAuthority),
              case let newTailStart = authority.transcriptStart,
              let newTailEnd = authorityTranscriptEnd(authority),
              case let oldTotal = oldAuthority.transcriptTotal,
              case let newTotal = authority.transcriptTotal,
              oldTailStart >= 0,
              newTailStart >= 0,
              oldTailEnd >= oldTailStart,
              newTailEnd >= newTailStart,
              window.coverage.sessionID == oldAuthority.sessionId,
              oldAuthority.sessionId == authority.sessionId,
              window.coverage.runtimeGeneration == oldAuthority.runtimeGeneration,
              oldAuthority.runtimeGeneration == authority.runtimeGeneration,
              window.coverage.leafEntryID == oldAuthority.leafEntryId,
              window.coverage.structureRevision == structureRevision,
              window.coverage.total == oldTotal,
              window.coverage.start >= 0,
              window.coverage.end == oldTailEnd,
              window.coverage.start <= oldTailStart,
              window.prefixItems.count == oldTailStart - window.coverage.start,
              oldTotal >= oldTailEnd,
              newTotal >= oldTotal,
              newTotal >= newTailEnd else { return nil }

        let oldVisible = window.prefixItems + oldAuthority.transcript
        let oldVisibleStart = window.coverage.start
        let oldVisibleEnd = window.coverage.end
        guard oldVisible.count == oldVisibleEnd - oldVisibleStart,
              Set(oldVisible.map(\.id)).count == oldVisible.count else { return nil }

        let bothEmpty = oldVisible.isEmpty && authority.transcript.isEmpty
        let adjacentAppend = newTailStart == oldVisibleEnd
        guard bothEmpty || adjacentAppend || (
            newTailStart < oldVisibleEnd
                && newTailEnd > oldVisibleStart
        ), newTailStart <= oldVisibleEnd else { return nil }

        let overlapStart = max(oldVisibleStart, newTailStart)
        let overlapEnd = min(oldVisibleEnd, newTailEnd)
        if overlapStart < overlapEnd {
            for index in overlapStart..<overlapEnd {
                let oldOffset = index - oldVisibleStart
                let newOffset = index - newTailStart
                guard oldVisible[oldOffset].id == authority.transcript[newOffset].id else {
                    return nil
                }
            }
        }

        let prefixCount = max(0, newTailStart - oldVisibleStart)
        guard prefixCount <= oldVisible.count else { return nil }
        guard prefixCount > 0 else { return nil }
        let retainedPrefix = Array(oldVisible.prefix(prefixCount))
        guard let coverage = coverage(
            for: authority,
            prefix: retainedPrefix,
            start: oldVisibleStart
        ), coverage.end == newTailEnd else { return nil }
        return MountedTranscriptWindow(coverage: coverage, prefixItems: retainedPrefix)
    }

    func loadEarlier(sessionID: String, presentationGeneration: Int) async -> SessionTranscriptLoadResult {
        await loadEarlier(
            sessionID: sessionID,
            presentationGeneration: presentationGeneration,
            maximumVisibleCount: nil,
            optional: false
        )
    }

    private func loadEarlier(
        sessionID: String,
        presentationGeneration: Int,
        maximumVisibleCount: Int?,
        optional: Bool
    ) async -> SessionTranscriptLoadResult {
        guard !loadingEarlierTranscript else { return .unavailable }
        guard let loadTarget = mountedTarget,
              loadTarget.sessionID == sessionID,
              loadTarget.generation == presentationGeneration,
              owns(loadTarget),
              isAuthoritative else {
            transcriptLoadState = .failed("Earlier messages are not available on this presentation.")
            return .unavailable
        }
        transcriptLoadTarget = loadTarget
        loadingEarlierTranscript = true
        transcriptLoadState = .loading
        defer {
            if transcriptLoadTarget == loadTarget {
                transcriptLoadTarget = nil
                loadingEarlierTranscript = false
                if optional, case .failed = transcriptLoadState {
                    transcriptLoadState = .idle
                }
            }
        }

        struct Params: Codable {
            let sessionId: String
            let before: Int
            let expectedNextEntryId: String?
            let expectedRuntimeGeneration: String
            let expectedLeafEntryId: String?
        }
        struct Response: Decodable {
            let items: [TranscriptItem]
            let start: Int
            let end: Int?
            let total: Int
            let nextEntryId: String?
            let runtimeGeneration: String?
            let leafEntryId: String?
            let forkBoundary: TranscriptForkBoundary?
            let leafEntryIdPresent: Bool

            private enum CodingKeys: String, CodingKey {
                case items, start, end, total, nextEntryId, runtimeGeneration, leafEntryId, forkBoundary
            }

            init(from decoder: Decoder) throws {
                let values = try decoder.container(keyedBy: CodingKeys.self)
                items = try values.decode([JSONValue].self, forKey: .items).map { try $0.decodeWire(TranscriptItem.decode) }
                start = try values.decode(Int.self, forKey: .start)
                end = try values.decodeIfPresent(Int.self, forKey: .end)
                total = try values.decode(Int.self, forKey: .total)
                nextEntryId = try values.decodeIfPresent(String.self, forKey: .nextEntryId)
                runtimeGeneration = try values.decodeIfPresent(String.self, forKey: .runtimeGeneration)
                leafEntryId = try values.decodeIfPresent(String.self, forKey: .leafEntryId)
                forkBoundary = try values.decodeIfPresent(JSONValue.self, forKey: .forkBoundary)
                    .map { try $0.decodeWire(TranscriptForkBoundary.decode) }
                leafEntryIdPresent = values.contains(.leafEntryId)
                guard items.allSatisfy(\.admitted), forkBoundary?.admitted ?? true else {
                    throw DecodingError.dataCorruptedError(forKey: .items, in: values, debugDescription: "Invalid transcript page")
                }
            }
        }
        let maximumAttempt = optional ? 0 : 2
        for attempt in 0...maximumAttempt {
            guard let target,
                  target == loadTarget,
                  owns(target),
                  isAuthoritative,
                  let subscriptionToken = installedSubscriptionToken(for: sessionID),
                  let current = snapshot,
                  let before = visibleTranscriptStart,
                  before > 0 else {
                updateTranscriptLoadState(
                    .failed("Earlier messages are not available on this presentation."),
                    for: loadTarget
                )
                return .unavailable
            }
            guard let expectedTotal = visibleTranscriptTotal,
                  let visibleEnd = visibleTranscriptEnd,
                  visibleEnd == expectedTotal else {
                updateTranscriptLoadState(.failed("History bounds are invalid."), for: loadTarget)
                return .failed
            }
            let leasedTarget = target
            let leasedStructureRevision = structureRevision
            let leasedRuntimeGeneration = current.runtimeGeneration
            let leasedLeafEntryID = current.leafEntryId
            let leasedCoverage = mountedTranscriptCoverage
            let request = ChatTranscriptPageRequest(
                sessionID: sessionID,
                presentationGeneration: presentationGeneration,
                runtimeGeneration: leasedRuntimeGeneration,
                before: before,
                expectedTotal: expectedTotal,
                expectedNextEntryID: visibleTranscript.first?.id
            )
            do {
                let response: Response = try await client.request(
                    "session.transcript",
                    Params(
                        sessionId: sessionID,
                        before: before,
                        expectedNextEntryId: visibleTranscript.first?.id,
                        expectedRuntimeGeneration: current.runtimeGeneration,
                        expectedLeafEntryId: current.leafEntryId
                    ),
                    timeout: optional ? ChatTranscriptPageRequest.optionalOpeningPageDeadline : .seconds(30)
                )
                guard !Task.isCancelled,
                      let currentTarget = self.mountedTarget,
                      currentTarget == leasedTarget,
                      self.isAuthoritative,
                      self.installedSubscriptionToken(for: sessionID) == subscriptionToken,
                      let installed = self.snapshot else {
                    updateTranscriptLoadState(.idle, for: loadTarget)
                    return .unavailable
                }
                guard self.structureRevision == leasedStructureRevision,
                      installed.runtimeGeneration == leasedRuntimeGeneration,
                      installed.leafEntryId == leasedLeafEntryID,
                      self.mountedTranscriptCoverage == leasedCoverage else {
                    updateTranscriptLoadState(
                        .failed("History changed while loading. Tap to retry."),
                        for: loadTarget
                    )
                    return .stale
                }
                guard request.canInstall(
                    sessionID: currentTarget.sessionID,
                    presentationGeneration: currentTarget.generation,
                    runtimeGeneration: installed.runtimeGeneration,
                    transcriptStart: self.visibleTranscriptStart,
                    transcriptTotal: self.visibleTranscriptTotal,
                    firstTranscriptID: self.visibleTranscript.first?.id
                ) else {
                    if attempt < maximumAttempt { continue }
                    updateTranscriptLoadState(
                        .failed("History changed while loading. Tap to retry."),
                        for: loadTarget
                    )
                    return .stale
                }
                let requiresMountedEchoes = before > 0
                guard !requiresMountedEchoes || (
                    response.runtimeGeneration == leasedRuntimeGeneration
                        && response.leafEntryIdPresent
                        && response.leafEntryId == leasedLeafEntryID
                        && Self.admitsTranscriptPageAnchor(
                            expectedNextEntryID: request.expectedNextEntryID,
                            echoedNextEntryID: response.nextEntryId
                        )
                ),
                      request.canInstallPage(
                    start: response.start,
                    end: response.end ?? before,
                    total: response.total,
                    itemCount: response.items.count,
                    visibleItemCount: self.visibleTranscript.count
                ), SessionSnapshotTranscriptAdmissionPolicy.admitsPage(response.items) else {
                    updateTranscriptLoadState(
                        .failed("The history page did not match this conversation. Tap to retry."),
                        for: loadTarget
                    )
                    return .stale
                }
                let existingIDs = Set(self.visibleTranscript.map(\.id))
                guard response.items.allSatisfy({ !existingIDs.contains($0.id) }) else {
                    updateTranscriptLoadState(
                        .failed("The history branch changed. Tap to retry."),
                        for: loadTarget
                    )
                    return .stale
                }
                let retainedPrefix = self.mountedTranscriptWindow?.prefixItems ?? []
                var nextPrefix = response.items + retainedPrefix
                var nextStart = response.start
                if let maximumVisibleCount {
                    let allowedPrefixCount = max(0, maximumVisibleCount - installed.transcript.count)
                    if nextPrefix.count > allowedPrefixCount {
                        let dropCount = nextPrefix.count - allowedPrefixCount
                        nextPrefix.removeFirst(dropCount)
                        let (trimmedStart, overflow) = nextStart.addingReportingOverflow(dropCount)
                        guard !overflow else {
                            updateTranscriptLoadState(.failed("History bounds are invalid."), for: loadTarget)
                            return .stale
                        }
                        nextStart = trimmedStart
                    }
                }
                guard let coverage = self.coverage(
                    for: installed,
                    prefix: nextPrefix,
                    start: nextStart
                ), coverage.end == (installed.transcriptStart ?? 0) + installed.transcript.count else {
                    updateTranscriptLoadState(.failed("History bounds are invalid."), for: loadTarget)
                    return .stale
                }
                self.mountedTranscriptWindow = MountedTranscriptWindow(
                    coverage: coverage,
                    prefixItems: nextPrefix
                )
                self.snapshot?.forkBoundary = response.forkBoundary
                advanceChatProjection(canonical: true)
                updateTranscriptLoadState(.idle, for: loadTarget)
                return .installed
            } catch is CancellationError {
                updateTranscriptLoadState(.idle, for: loadTarget)
                return .unavailable
            } catch let error as GatewayFailure where error.code == "conflict"
                    && attempt < maximumAttempt {
                continue
            } catch {
                updateTranscriptLoadState(
                    optional ? .idle : .failed(error.localizedDescription),
                    for: loadTarget
                )
                if !optional { delegate?.sessionPresentationStoreSurface(error) }
                return .failed
            }
        }
        updateTranscriptLoadState(
            .failed("History changed while loading. Tap to retry."),
            for: loadTarget
        )
        return .stale
    }

    private func backfillRecentTailForOpening(
        ifNeededFor target: SessionPresentationIdentity
    ) async {
        guard owns(target), isAuthoritative,
              snapshot?.sessionId == target.sessionID,
              let start = visibleTranscriptStart, start > 0,
              let total = visibleTranscriptTotal,
              visibleTranscriptEnd == total,
              visibleTranscript.count < ChatTranscriptPageRequest.maximumItemCount else { return }
        _ = await loadEarlier(
            sessionID: target.sessionID,
            presentationGeneration: target.generation,
            maximumVisibleCount: ChatTranscriptPageRequest.maximumItemCount,
            optional: true
        )
    }

    private func updateTranscriptLoadState(
        _ state: SessionTranscriptLoadState,
        for target: SessionPresentationIdentity
    ) {
        guard transcriptLoadTarget == target else { return }
        transcriptLoadState = state
    }

    static func admitsTranscriptPageAnchor(
        expectedNextEntryID: String?,
        echoedNextEntryID: String?
    ) -> Bool {
        guard let expectedNextEntryID else { return true }
        guard let echoedNextEntryID else { return false }
        return echoedNextEntryID == expectedNextEntryID
    }

    func retireConnection() {
        automaticSynchronization = nil
        eventProcessingGeneration &+= 1
        eventProcessingTask?.cancel()
        eventProcessingTask = nil
        pendingSynchronizationSessionIDs.removeAll()
        pendingSynchronizationLeases.removeAll()
        attentionReadTask?.cancel()
        attentionReadTask = nil
        pendingAttentionRead = nil
        attentionReadHighWaterRevision = 0
        attentionReadAcknowledgedRevision = 0
        attentionReadRequiresVisibility = false
        observedAttentionSummary = nil
        retirePresentationVisibilityLocally()
        connectionGeneration &+= 1
        transcriptLoadTarget = nil
        loadingEarlierTranscript = false
        transcriptLoadState = .idle
        deferredEffectsByTarget.removeAll()
        pendingRebaselines.removeAll()
        pendingSubscriptionTokens.removeAll()
        subscribedSessionID = nil
        subscriptionToken = nil
        subscriptionTarget = nil
        commandLoadGeneration &+= 1
        commandCatalogTarget = nil
        synchronization.reset()
        if mountedTarget != nil, snapshot != nil {
            advanceChatProjection(canonical: false)
        }
        delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope)
    }

    func clearProfile() {
        requestedVisibleTarget = nil
        nextPresentationGeneration &+= 1
        attentionReadHighWaterRevision = 0
        attentionReadAcknowledgedRevision = 0
        attentionReadRequiresVisibility = false
        observedAttentionSummary = nil
        retirePresentationVisibilityLocally()
        let oldTarget = target
        let oldPendingTarget = pendingTarget
        retireNoticeScopes([oldTarget, oldPendingTarget])
        target = nil
        pendingTarget = nil
        snapshot = nil
        mountedTranscriptWindow = nil
        advanceChatProjection(canonical: true)
        isAuthoritative = false
        revokedTarget = nil
        forkTransitionTarget = nil
        retireConnection()
        clearSecondaryProjection()
    }

    func closeSubscriptionIfInstalled(sessionID: String) async {
        guard subscribedSessionID == sessionID else { return }
        _ = await closeCurrentSubscription()
    }

    func remove(sessionID: String) {
        guard selectedSessionID == sessionID else { return }
        let oldTarget = target
        let oldPendingTarget = pendingTarget
        retireNoticeScopes([oldTarget, oldPendingTarget])
        target = nil
        pendingTarget = nil
        snapshot = nil
        mountedTranscriptWindow = nil
        advanceChatProjection(canonical: true)
        isAuthoritative = false
        if revokedTarget?.sessionID == sessionID { revokedTarget = nil }
        if forkTransitionTarget?.sessionID == sessionID { forkTransitionTarget = nil }
        deferredEffectsByTarget = deferredEffectsByTarget.filter { $0.key.sessionID != sessionID }
        retireConnection()
        clearSecondaryProjection()
    }

    func admitSynchronously(_ event: GatewayEvent) {
        if event.topic == "session.rebaseline" {
            processAdmittedEvent(event)
            return
        }
        switch synchronization.admit(event) {
        case .deliver(let admitted):
            processAdmittedEvent(admitted)
        case .buffered:
            break
        case .overflow(let sessionID):
            scheduleResynchronization(sessionID: sessionID)
        }
    }

    func admit(_ event: GatewayEvent) async {
        admitSynchronously(event)
        await Task.yield()
    }

    private func startEventProcessingIfNeeded() {
        guard eventProcessingTask == nil else { return }
        eventProcessingGeneration &+= 1
        let generation = eventProcessingGeneration
        eventProcessingTask = Task { @MainActor [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                guard let sessionID = self.pendingSynchronizationSessionIDs.popFirst() else {
                    guard self.eventProcessingGeneration == generation else { return }
                    self.eventProcessingTask = nil
                    return
                }
                guard let lease = self.pendingSynchronizationLeases.removeValue(forKey: sessionID) else { continue }
                _ = await self.performClaimedSynchronization(sessionID: sessionID, lease: lease)
            }
            guard self.eventProcessingGeneration == generation else { return }
            self.eventProcessingTask = nil
        }
    }

    private func processAdmittedEvent(_ event: GatewayEvent) {
        if event.topic == "session.rebaseline" {
            guard case .sessionRebaseline(let rebaseline) = event.preparation else {
                if let sessionID = event.sessionId,
                   mountedTarget?.sessionID == sessionID,
                   hasInstalledSubscription(for: sessionID) {
                    scheduleResynchronization(sessionID: sessionID)
                }
                return
            }
            guard event.sessionId == rebaseline.snapshot.sessionId,
                  ownsExactRebaselineOwner(
                    sessionID: rebaseline.snapshot.sessionId,
                    subscriptionToken: rebaseline.subscriptionToken
                  ) else { return }
            let authoritative = rebaseline.snapshot
            switch SessionRebaselineAdmission.evaluate(current: snapshot, incoming: authoritative) {
            case .ignore: return
            case .resynchronize:
                if hasInstalledSubscription(for: authoritative.sessionId) {
                    scheduleResynchronization(sessionID: authoritative.sessionId)
                }
                return
            case .install: break
            }
            if !hasInstalledSubscription(for: authoritative.sessionId) {
                if let pending = pendingRebaselines[authoritative.sessionId],
                   !isNewer(authoritative, than: pending.snapshot) { return }
                pendingRebaselines[authoritative.sessionId] = rebaseline
                return
            }
            let reconciledPrefix = reconcilePrefix(mountedTranscriptWindow, from: snapshot, into: authoritative)
            guard mountedTranscriptWindow == nil
                || reconciledPrefix != nil
                || replacementCoversMountedWindow(mountedTranscriptWindow, from: snapshot, into: authoritative) else {
                if hasInstalledSubscription(for: authoritative.sessionId) {
                    scheduleResynchronization(sessionID: authoritative.sessionId)
                }
                return
            }
            let replacedRuntime = prepareSecondaryProjectionForRuntimeInstallation(authoritative)
            mountedTranscriptWindow = reconciledPrefix
            snapshot = authoritative
            if replacedRuntime {
                Task { [weak self] in await self?.loadCommands(sessionID: authoritative.sessionId) }
            }
            advanceChatProjection(canonical: true)
            isAuthoritative = mountedTarget?.sessionID == authoritative.sessionId
            delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope)
            return
        }
        guard admitsSequencedEvent(event) else { return }
        let previousResourceRevision = resourceRevision
        if let sessionID = reduce(event) {
            scheduleResynchronization(sessionID: sessionID)
        } else if resourceRevision != previousResourceRevision,
                  let sessionID = event.sessionId {
            Task { [weak self] in await self?.loadCommands(sessionID: sessionID) }
        }
    }

    func scheduleResynchronization(sessionID: String?) {
        guard let sessionID = sessionID ?? subscribedSessionID,
              let target = mountedTarget,
              target.sessionID == sessionID else { return }
        if let recovery = automaticSynchronization, recovery.failed,
           recovery.target == target, recovery.connectionGeneration == connectionGeneration { return }
        let lease = synchronization.acquire(
            sessionID: sessionID,
            intent: .reconnect(presentationGeneration: target.generation)
        )
        if lease.role == .leader {
            automaticSynchronization = AutomaticSynchronization(lease: lease, target: target, connectionGeneration: connectionGeneration)
        }
        if pendingSynchronizationLeases[sessionID] == nil, lease.role != .leader {
            _ = synchronization.markRetryRequired(sessionID: sessionID)
        }
        if pendingSynchronizationLeases[sessionID] == nil || lease.role == .leader {
            pendingSynchronizationLeases[sessionID] = lease
        }
        pendingSynchronizationSessionIDs.insert(sessionID)
        startEventProcessingIfNeeded()
    }

    func retryMountedSynchronization(target: SessionPresentationIdentity) async -> Bool {
        guard mountedTarget == target else { return false }
        automaticSynchronization = nil
        scheduleResynchronization(sessionID: target.sessionID)
        await eventProcessingTask?.value
        return mountedTarget == target && hasInstalledSubscription(for: target.sessionID)
    }

    @discardableResult
    func reconnectMountedPresentation() async -> Bool {
        guard let target = mountedTarget else { return true }
        if let recovery = automaticSynchronization, recovery.failed,
           recovery.target == target, recovery.connectionGeneration == connectionGeneration { return false }
        let owner = beginMountedRestoration(target: target)
        let restored = await synchronize(
            target.sessionID,
            presentationGeneration: target.generation
        )
        finishMountedRestoration(owner: owner, restored: restored)
        return restored
    }

    private func beginMountedRestoration(target: SessionPresentationIdentity) -> Int {
        mountedRestorationOwner &+= 1
        let owner = mountedRestorationOwner
        mountedRestorationTarget = target
        mountedRestorationTreatmentTask?.cancel()
        let clock = self.clock
        mountedRestorationTreatmentTask = Task { @MainActor [weak self] in
            do { try await clock.sleep(Self.mountedRestorationTreatmentGrace) } catch { return }
            guard let self, self.mountedRestorationOwner == owner,
                  self.mountedTarget == target, self.pendingTarget == nil else { return }
            self.mountedRestorationShowsCatchUpTreatment = true
            self.delegate?.sessionPresentationStorePostNotice(
                Self.sessionCatchUpNotice,
                replacing: .sessionCatchUp,
                role: .info,
                scope: self.noticeScope(for: target)
            )
        }
        return owner
    }

    private func finishMountedRestoration(owner: Int, restored: Bool) {
        guard mountedRestorationOwner == owner else { return }
        let target = mountedRestorationTarget
        mountedRestorationTarget = nil
        mountedRestorationTreatmentTask?.cancel()
        mountedRestorationTreatmentTask = nil
        guard mountedRestorationShowsCatchUpTreatment else { return }
        mountedRestorationShowsCatchUpTreatment = false
        guard !restored else { return }
        if let recovery = automaticSynchronization, recovery.failed, recovery.target == target { return }
        delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope(for: target))
    }

    func loadContext(sessionID: String) async {
        guard let token = secondaryReadSubscriptionToken(for: sessionID) else { return }
        contextLoadGeneration &+= 1
        let generation = contextLoadGeneration
        struct Params: Codable { let sessionId: String }
        do {
            let loaded = try await client.requestValue("session.context", Params(sessionId: sessionID), timeout: GatewayRequestTimeout.sessionContext)
            guard generation == contextLoadGeneration,
                  ownsSubscription(sessionID: sessionID, requestedToken: token) else { return }
            context = loaded
        } catch {
            guard !(error is CancellationError),
                  generation == contextLoadGeneration,
                  ownsSubscription(sessionID: sessionID, requestedToken: token) else { return }
            delegate?.sessionPresentationStoreSurface(error)
        }
    }

    func loadTree(sessionID: String) async {
        guard let token = secondaryReadSubscriptionToken(for: sessionID) else { return }
        treeLoadGeneration &+= 1
        let generation = treeLoadGeneration
        struct Params: Codable { let sessionId: String }
        do {
            let tree = try await client.requestValue("session.tree", Params(sessionId: sessionID))
            struct Nodes: Decodable { let nodes: [JSONValue] }
            let loaded = try GatewayResponseDecoding.decode(.object(["nodes": tree]), as: Nodes.self, method: "session.tree")
                .nodes.map { try GatewayResponseDecoding.decode($0, method: "session.tree", SessionTreeNode.decode) }
            guard generation == treeLoadGeneration,
                  ownsSubscription(sessionID: sessionID, requestedToken: token) else { return }
            let admitted = try SessionTreePolicy.admit(loaded)
            sessionTree = admitted
        } catch {
            guard !(error is CancellationError),
                  generation == treeLoadGeneration,
                  ownsSubscription(sessionID: sessionID, requestedToken: token) else { return }
            delegate?.sessionPresentationStoreSurface(error)
        }
    }

    func loadCommands(sessionID: String) async {
        guard let token = secondaryReadSubscriptionToken(for: sessionID),
              let requestedTarget = subscriptionTarget,
              requestedTarget.sessionID == sessionID else { return }
        commandLoadGeneration &+= 1
        let generation = commandLoadGeneration
        commandCatalogTarget = nil
        struct Params: Codable { let sessionId: String }
        do {
            let response = try GatewayResponseDecoding.decode(
                try await client.requestValue("session.commands", Params(sessionId: sessionID)),
                method: "session.commands", SessionCommands.decode)
            guard generation == commandLoadGeneration,
                  ownsSubscription(sessionID: sessionID, requestedToken: token),
                  subscriptionTarget == requestedTarget else { return }
            let admitted = try CommandCatalogPolicy.admit(response.commands)
            commands = admitted
            commandCatalogTarget = requestedTarget
        } catch {
            guard !(error is CancellationError),
                  generation == commandLoadGeneration,
                  ownsSubscription(sessionID: sessionID, requestedToken: token),
                  subscriptionTarget == requestedTarget else { return }
            delegate?.sessionPresentationStoreSurface(error)
        }
    }

    private func ownsExactRebaselineOwner(sessionID: String, subscriptionToken: String) -> Bool {
        if hasInstalledSubscription(for: sessionID) {
            return self.subscriptionToken == subscriptionToken
        }
        return pendingSubscriptionTokens[sessionID] == subscriptionToken
    }

    private func isNewer(_ incoming: SessionSnapshot, than current: SessionSnapshot) -> Bool {
        incoming.runtimeGeneration != current.runtimeGeneration
            || incoming.eventSequence > current.eventSequence
    }

    private func admitsSequencedEvent(_ event: GatewayEvent) -> Bool {
        guard let sessionID = event.sessionId,
              let target = mountedTarget,
              isAuthoritative,
              target.sessionID == sessionID,
              snapshot?.sessionId == sessionID,
              subscriptionTarget == target,
              subscribedSessionID == sessionID,
              subscriptionToken != nil else { return false }
        return true
    }

    private func ownsSession(_ sessionID: String) -> Bool {
        target?.sessionID == sessionID
            || pendingTarget?.sessionID == sessionID
            || snapshot?.sessionId == sessionID
    }

    private func ownsSubscription(sessionID: String, requestedToken: String) -> Bool {
        guard let target = mountedTarget else { return false }
        return isAuthoritative
            && target.sessionID == sessionID
            && subscribedSessionID == sessionID
            && subscriptionTarget == target
            && subscriptionToken == requestedToken
    }

    @discardableResult
    func prepareSecondaryProjectionForRuntimeInstallation(_ installed: SessionSnapshot) -> Bool {
        guard snapshot?.sessionId == installed.sessionId,
              snapshot?.runtimeGeneration != installed.runtimeGeneration else { return false }
        clearSecondaryProjection()
        mountedTranscriptWindow = nil
        structureRevision &+= 1
        contextRevision &+= 1
        resourceRevision &+= 1
        return true
    }

    private func retirePresentationVisibilityLocally() {
        presentationVisibilityTaskGeneration &+= 1
        presentationVisibilityTask?.cancel()
        presentationVisibilityTask = nil
        visiblePresentationTarget = nil
    }

    private func clearSecondaryProjection() {
        contextLoadGeneration &+= 1
        treeLoadGeneration &+= 1
        commandLoadGeneration &+= 1
        context = nil
        sessionTree = []
        commands = []
        commandCatalogTarget = nil
    }

    private func closeCurrentSubscription() async -> Bool {
        guard let sessionID = subscribedSessionID else { return true }
        return await closeSubscription(sessionID, expectedTarget: nil)
    }

    private func retireCurrentSubscriptionLocally() {
        attentionReadTask?.cancel()
        attentionReadTask = nil
        pendingAttentionRead = nil
        attentionReadHighWaterRevision = 0
        attentionReadAcknowledgedRevision = 0
        attentionReadRequiresVisibility = false
        observedAttentionSummary = nil
        retirePresentationVisibilityLocally()
        subscriptionToken = nil
        subscribedSessionID = nil
        subscriptionTarget = nil
    }

    @discardableResult
    private func closeSubscription(_ sessionID: String, expectedTarget: SessionPresentationIdentity?) async -> Bool {
        if let expectedTarget, subscriptionTarget != expectedTarget { return false }
        guard subscribedSessionID == sessionID, let token = subscriptionToken else { return true }
        let lease = SubscriptionCloseLease(
            sessionID: sessionID,
            subscriptionToken: token,
            connectionGeneration: connectionGeneration
        )
        if let existing = subscriptionCloseTasks[lease] { return await existing.value }
        let task = Task<Bool, Never> { @MainActor [weak self] in
            guard let self else { return false }
            return await self.performCloseSubscription(lease)
        }
        subscriptionCloseTasks[lease] = task
        let result = await task.value
        subscriptionCloseTasks[lease] = nil
        return result
    }

    private func performCloseSubscription(_ lease: SubscriptionCloseLease) async -> Bool {
        guard connectionGeneration == lease.connectionGeneration,
              subscribedSessionID == lease.sessionID,
              subscriptionToken == lease.subscriptionToken else { return false }
        attentionReadTask?.cancel()
        attentionReadTask = nil
        pendingAttentionRead = nil
        attentionReadHighWaterRevision = 0
        attentionReadAcknowledgedRevision = 0
        attentionReadRequiresVisibility = false
        observedAttentionSummary = nil
        retirePresentationVisibilityLocally()
        let expectedSubscriptionTarget = subscriptionTarget
        struct Params: Codable { let sessionId, subscriptionToken: String }
        struct Response: Decodable { let closed: Bool }
        let response: Response? = try? await client.request(
            "session.close",
            Params(sessionId: lease.sessionID, subscriptionToken: lease.subscriptionToken)
        )
        guard connectionGeneration == lease.connectionGeneration,
              subscribedSessionID == lease.sessionID,
              subscriptionToken == lease.subscriptionToken,
              subscriptionTarget == expectedSubscriptionTarget else { return false }
        guard response != nil else { return false }
        subscriptionToken = nil
        subscribedSessionID = nil
        subscriptionTarget = nil
        return true
    }

    private func closeProvisionalSubscription(
        _ sessionID: String,
        token: String,
        expectedConnectionGeneration: Int
    ) async {
        guard connectionGeneration == expectedConnectionGeneration else { return }
        if pendingSubscriptionTokens[sessionID] == token { pendingSubscriptionTokens[sessionID] = nil }
        struct Params: Codable { let sessionId, subscriptionToken: String }
        struct Response: Decodable { let closed: Bool }
        let _: Response? = try? await client.request(
            "session.close",
            Params(sessionId: sessionID, subscriptionToken: token)
        )
    }

    private func performClaimedSynchronization(
        sessionID: String,
        lease: SessionSynchronizationCoordinator.Lease
    ) async -> Bool {
        switch lease.role {
        case .leader:
            synchronization.prepareLeaderAttempt(lease)
            pendingRebaselines[sessionID] = nil
            return await performSynchronization(sessionID: sessionID, lease: lease, operation: .sessionResync)
        case .join:
            return await lease.sharedValue()
        case .retryAfterCurrent:
            let shared = await lease.sharedValue()
            if !shared { scheduleResynchronization(sessionID: sessionID) }
            return shared
        }
    }

    @discardableResult
    private func synchronize(
        _ sessionID: String,
        replacingVisibleTranscript: Bool = false,
        presentationGeneration: Int? = nil,
        operation: PerformanceOperation = .sessionSync
    ) async -> Bool {
        let measuredAt = clock.now()
        defer { delegate?.sessionPresentationStoreMeasuredEventWork(.synchronizationReadWait, duration: measuredAt.duration(to: clock.now())) }
        let intent: SessionSynchronizationCoordinator.Intent
        let initialConnectionGeneration = connectionGeneration
        if replacingVisibleTranscript {
            guard let presentationGeneration else { return false }
            intent = .presentation(generation: presentationGeneration)
        } else {
            guard let mountedGeneration = presentationGeneration ?? target?.generation,
                  target?.sessionID == sessionID else { return false }
            intent = .reconnect(presentationGeneration: mountedGeneration)
        }

        while !Task.isCancelled {
            if replacingVisibleTranscript {
                guard let presentationGeneration,
                      pendingTarget == SessionPresentationIdentity(sessionID: sessionID, generation: presentationGeneration) else {
                    return false
                }
            }
            let lease = synchronization.acquire(sessionID: sessionID, intent: intent)
            switch lease.role {
            case .join:
                return await lease.sharedValue()
            case .retryAfterCurrent:
                let shared = await lease.sharedValue()
                guard !Task.isCancelled else { return false }
                if replacingVisibleTranscript {
                    guard let presentationGeneration,
                          pendingTarget == SessionPresentationIdentity(sessionID: sessionID, generation: presentationGeneration) else { return false }
                    continue
                }
                if shared || connectionGeneration == initialConnectionGeneration { return shared }
            case .leader:
                synchronization.prepareLeaderAttempt(lease)
                pendingRebaselines[sessionID] = nil
                if case .reconnect = intent, let target = mountedTarget {
                    automaticSynchronization = AutomaticSynchronization(lease: lease, target: target, connectionGeneration: connectionGeneration)
                }
                return await performSynchronization(sessionID: sessionID, lease: lease, operation: operation)
            }
        }
        return false
    }

    private enum AttemptOutcome {
        case success
        case retry(Duration?)
        case failed(showCatchUpNotice: Bool)
    }

    private enum ReducerEffect {
        case catalogRefresh
        case editor(action: SessionEditorAction, text: String, fullText: String, revision: Int, operationID: String?)
        case notice(String, type: String)
        case failure(GatewayFailure, operationID: String?)
    }

    private func performSynchronization(
        sessionID: String,
        lease: SessionSynchronizationCoordinator.Lease,
        operation: PerformanceOperation
    ) async -> Bool {
        var nextOperation = operation
        let synchronizationConnectionGeneration = connectionGeneration
        for attempt in 0..<3 {
            guard !Task.isCancelled,
                  synchronization.owns(lease),
                  ownsSynchronizationIntent(lease.intent, sessionID: sessionID) else {
                synchronization.complete(lease, outcome: false)
                return false
            }
            switch await performSynchronizationAttempt(
                sessionID: sessionID,
                lease: lease,
                operation: nextOperation,
                retriesInvalidResponse: attempt < 2
            ) {
            case .success:
                if let recovery = automaticSynchronization,
                   recovery.lease.sameOwner(as: lease), recovery.target == mountedTarget,
                   recovery.connectionGeneration == connectionGeneration {
                    automaticSynchronization = nil
                }
                delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope)
                return true
            case .retry(let delay):
                if let delay {
                    do { try await clock.sleep(delay * (attempt + 1)) }
                    catch { synchronization.complete(lease, outcome: false); return false }
                }
                if subscriptionToken != nil,
                   !(await closeSubscription(sessionID, expectedTarget: nil)) {
                    let ownsNotice = ownsSynchronizationAttempt(
                        lease,
                        sessionID: sessionID,
                        connectionGeneration: synchronizationConnectionGeneration
                    )
                    synchronization.complete(lease, outcome: false)
                    if ownsNotice {
                        if case .reconnect = lease.intent { recordMountedSynchronizationFailure(lease) }
                        else { delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope) }
                    }
                    return false
                }
                synchronization.restartBuffer(for: lease)
                nextOperation = .sessionResync
            case .failed(let showCatchUpNotice):
                let ownsNotice = ownsSynchronizationAttempt(
                    lease,
                    sessionID: sessionID,
                    connectionGeneration: synchronizationConnectionGeneration
                ) && synchronizationTarget(for: lease.intent, sessionID: sessionID) != nil
                synchronization.complete(lease, outcome: false)
                guard ownsNotice else { return false }
                switch lease.intent {
                case .reconnect:
                    recordMountedSynchronizationFailure(lease)
                case .presentation:
                    if showCatchUpNotice {
                        delegate?.sessionPresentationStorePostNotice(
                            Self.sessionCatchUpNotice,
                            replacing: .sessionCatchUp,
                            role: .info,
                            scope: noticeScope
                        )
                    } else {
                        delegate?.sessionPresentationStoreRemoveNotice(.sessionCatchUp, scope: noticeScope)
                    }
                }
                return false
            }
        }
        if subscriptionToken != nil { await closeSubscription(sessionID, expectedTarget: nil) }
        let ownsNotice = ownsSynchronizationAttempt(
            lease,
            sessionID: sessionID,
            connectionGeneration: synchronizationConnectionGeneration
        ) && synchronizationTarget(for: lease.intent, sessionID: sessionID) != nil
        synchronization.complete(lease, outcome: false)
        if ownsNotice {
            switch lease.intent {
            case .reconnect:
                recordMountedSynchronizationFailure(lease)
            case .presentation:
                delegate?.sessionPresentationStorePostNotice(
                    Self.sessionCatchUpNotice,
                    replacing: .sessionCatchUp,
                    role: .info,
                    scope: noticeScope
                )
            }
        }
        return false
    }

    private func recordMountedSynchronizationFailure(_ lease: SessionSynchronizationCoordinator.Lease) {
        guard let target = mountedTarget else { return }
        automaticSynchronization = AutomaticSynchronization(lease: lease, target: target, connectionGeneration: connectionGeneration, failed: true)
        if snapshot != nil { advanceChatProjection(canonical: false) }
        delegate?.sessionPresentationStorePostNotice(
            "The conversation could not catch up. Your last complete transcript and draft are retained.",
            replacing: .sessionCatchUp, role: .warning, scope: noticeScope
        )
    }

    private func performSynchronizationAttempt(
        sessionID: String,
        lease: SessionSynchronizationCoordinator.Lease,
        operation: PerformanceOperation,
        retriesInvalidResponse: Bool
    ) async -> AttemptOutcome {
        let interval = performanceSignposts.begin(operation)
        var result = PerformanceResult.failure
        var metrics = PerformanceMetrics.none
        defer { performanceSignposts.end(interval, result: result, metrics: metrics) }
        if case .presentation = lease.intent {
            openingFailureGatewayCodes[sessionID] = nil
        }
        let attemptConnectionGeneration = connectionGeneration
        var provisionalToken: String?
        do {
            try Task.checkCancellation()
            struct Params: Codable { let sessionId: String }
            let responseValue = try await client.requestValue(
                "session.open",
                Params(sessionId: sessionID)
            )
            if let token = responseValue.objectValue?["subscriptionToken"]?.stringValue,
               GatewayTokenAdmissionPolicy.admit(token) {
                provisionalToken = token
                pendingSubscriptionTokens[sessionID] = token
            }
            let response = try GatewayResponseDecoding.decode(
                responseValue,
                method: "session.open",
                GatewaySessionOpenResponse.decode
            )
            guard response.session.sessionId == sessionID else {
                throw GatewayFailure(
                    code: "invalid_response",
                    message: "The Gateway returned a different session while opening this conversation.",
                    retryable: false,
                    details: nil
                )
            }
            guard SessionSnapshotTranscriptAdmissionPolicy.admit(response.session),
                  SessionSnapshotQueueAdmissionPolicy.admit(response.session) else {
                throw GatewayFailure(
                    code: "invalid_response",
                    message: "The Gateway returned an invalid session projection.",
                    retryable: false,
                    details: nil
                )
            }
            provisionalToken = response.subscriptionToken
            pendingSubscriptionTokens[sessionID] = response.subscriptionToken
            guard ownsSynchronizationAttempt(
                lease,
                sessionID: sessionID,
                connectionGeneration: attemptConnectionGeneration
            ) else {
                await closeProvisionalSubscription(
                    sessionID,
                    token: response.subscriptionToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
                result = .discarded
                return .failed(showCatchUpNotice: false)
            }

            try await acknowledgeSync(sessionID: sessionID, syncToken: response.syncToken)
            try Task.checkCancellation()
            guard ownsSynchronizationAttempt(
                lease,
                sessionID: sessionID,
                connectionGeneration: attemptConnectionGeneration
            ) else {
                await closeProvisionalSubscription(
                    sessionID,
                    token: response.subscriptionToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
                result = .discarded
                return .failed(showCatchUpNotice: false)
            }

            let pendingRebaseline = pendingRebaselines.removeValue(forKey: sessionID)
            var authoritativeResponse: SessionSnapshot
            if let pendingRebaseline,
               isNewer(pendingRebaseline.snapshot, than: response.session) {
                authoritativeResponse = pendingRebaseline.snapshot
            } else {
                authoritativeResponse = response.session
            }
            guard SessionSnapshotTranscriptAdmissionPolicy.admit(authoritativeResponse),
                  SessionSnapshotQueueAdmissionPolicy.admit(authoritativeResponse) else {
                throw GatewayFailure(
                    code: "invalid_response",
                    message: "The Gateway returned an invalid session projection.",
                    retryable: false,
                    details: nil
                )
            }
            let mode: SessionSnapshotInstallationMode
            switch lease.intent {
            case .presentation:
                mode = .freshPresentation
            case .reconnect:
                mode = synchronization.consumeFreshInstallRequirement(sessionID: sessionID)
                    ? .freshPresentation : .reconnect
            }
            let previousAuthority = snapshot
            var installed = Self.installingSnapshot(
                current: previousAuthority,
                authoritative: authoritativeResponse,
                mode: mode
            )
            var replayEffects: [ReducerEffect] = []
            let cursor = SessionSynchronizationCoordinator.Cursor(
                runtimeGeneration: installed.runtimeGeneration,
                eventSequence: installed.eventSequence
            )
            guard ownsSynchronizationAttempt(
                      lease,
                      sessionID: sessionID,
                      connectionGeneration: attemptConnectionGeneration
                  ),
                  let replay = synchronization.drainBufferedEvents(for: lease, baseline: cursor),
                  SessionSynchronizationCoordinator.isContiguous(replay, after: cursor) else {
                if case .freshPresentation = mode { synchronization.requireFreshInstall(sessionID: sessionID) }
                await closeProvisionalSubscription(
                    sessionID,
                    token: response.subscriptionToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
                result = .discarded
                return .retry(nil)
            }

            var replayChangedChatTimeline = false
            var replayChangedCanonicalChat = false
            var replayRequiresResynchronization = false
            for event in replay {
                if reduce(
                    event,
                    snapshot: &installed,
                    effects: &replayEffects,
                    chatTimelineChanged: &replayChangedChatTimeline,
                    chatCanonicalChanged: &replayChangedCanonicalChat
                ) != nil { replayRequiresResynchronization = true }
            }
            let replayTailSequence = replay.last?.sessionCursor?.eventSequence ?? cursor.eventSequence
            guard !replayRequiresResynchronization,
                  SessionSnapshotTranscriptAdmissionPolicy.admit(installed),
                  SessionSnapshotQueueAdmissionPolicy.admit(installed),
                  installed.eventSequence == replayTailSequence else {
                if case .freshPresentation = mode { synchronization.requireFreshInstall(sessionID: sessionID) }
                await closeProvisionalSubscription(
                    sessionID,
                    token: response.subscriptionToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
                result = .discarded
                return .retry(nil)
            }
            if synchronization.consumeRetryRequirement(for: lease) {
                if case .freshPresentation = mode { synchronization.requireFreshInstall(sessionID: sessionID) }
                await closeProvisionalSubscription(
                    sessionID,
                    token: response.subscriptionToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
                result = .discarded
                return .retry(nil)
            }
            guard let synchronizationTarget = synchronizationTarget(
                for: lease.intent,
                sessionID: sessionID
            ), ownsSynchronizationAttempt(
                lease,
                sessionID: sessionID,
                connectionGeneration: attemptConnectionGeneration
            ) else {
                await closeProvisionalSubscription(
                    sessionID,
                    token: response.subscriptionToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
                result = .discarded
                return .failed(showCatchUpNotice: false)
            }
            let handoffTarget: SessionPresentationIdentity? = if case .reconnect = lease.intent,
                                                                 let pendingTarget,
                                                                 pendingTarget.sessionID == sessionID,
                                                                 owns(pendingTarget) {
                pendingTarget
            } else {
                nil
            }
            let installedTarget = handoffTarget ?? synchronizationTarget
            _ = prepareSecondaryProjectionForRuntimeInstallation(installed)
            mountedTranscriptWindow = if case .freshPresentation = mode {
                nil
            } else {
                reconcilePrefix(mountedTranscriptWindow, from: previousAuthority, into: installed)
            }
            subscribedSessionID = sessionID
            subscriptionToken = response.subscriptionToken
            pendingSubscriptionTokens[sessionID] = nil
            subscriptionTarget = installedTarget
            attentionReadHighWaterRevision = 0
            attentionReadAcknowledgedRevision = 0
            attentionReadRequiresVisibility = false
            observedAttentionSummary = nil
            snapshot = installed
            if commandCatalogTarget != installedTarget {
                Task { [weak self] in await self?.loadCommands(sessionID: sessionID) }
            }
            advanceChatProjection(canonical: true)
            pendingAttentionRead = PendingAttentionRead(
                sessionID: sessionID,
                throughCompletionRevision: response.completionRevision,
                target: installedTarget,
                subscriptionToken: response.subscriptionToken,
                connectionGeneration: attemptConnectionGeneration
            )
            switch lease.intent {
            case .presentation:
                mount(installedTarget)
                isAuthoritative = true
                schedulePendingAttentionRead(targetOverride: installedTarget)
                delegate?.sessionPresentationStoreDidOpen(installedTarget)
                delegate?.sessionPresentationStoreDidPublishSnapshot(installed, target: installedTarget)
                publish(replayEffects, target: installedTarget)
            case .reconnect:
                if handoffTarget != nil {
                    mount(installedTarget)
                    isAuthoritative = true
                    schedulePendingAttentionRead(targetOverride: installedTarget)
                    delegate?.sessionPresentationStoreDidOpen(installedTarget)
                    delegate?.sessionPresentationStoreDidPublishSnapshot(installed, target: installedTarget)
                    publish(replayEffects, target: installedTarget)
                } else {
                    publish(replayEffects, target: installedTarget)
                    if pendingTarget?.sessionID != sessionID { schedulePendingAttentionRead() }
                }
            }
            synchronization.complete(lease, outcome: true)
            if let requestedVisibleTarget, requestedVisibleTarget == installedTarget {
                setPresentationVisible(requestedVisibleTarget, visible: true)
            }
            provisionalToken = nil
            result = .success
            metrics = PerformanceMetrics(itemCount: replay.count)
            return .success
        } catch {
            if Task.isCancelled || error is CancellationError { result = .cancelled }
            if let provisionalToken {
                await closeProvisionalSubscription(
                    sessionID,
                    token: provisionalToken,
                    expectedConnectionGeneration: attemptConnectionGeneration
                )
            }
            guard ownsSynchronizationAttempt(
                lease,
                sessionID: sessionID,
                connectionGeneration: attemptConnectionGeneration
            ), let failureTarget = synchronizationTarget(
                for: lease.intent,
                sessionID: sessionID
            ) else {
                return .failed(showCatchUpNotice: false)
            }
            if case .presentation = lease.intent,
               let failure = error as? GatewayFailure,
               failure.answeredByGateway == true {
                openingFailureGatewayCodes[sessionID] = failure.code
            }
            if let failure = error as? GatewayFailure,
               failure.code == "busy",
               retriesInvalidResponse,
               case .presentation = lease.intent {
                return .retry(Self.busyOpenRetryBaseDelay)
            }
            if let failure = error as? GatewayFailure,
               failure.code == "history_changed",
               retriesInvalidResponse {
                return .retry(nil)
            }
            if let failure = error as? GatewayFailure,
               failure.code == "invalid_response",
               retriesInvalidResponse {
                return .retry(nil)
            }
            if let failure = error as? GatewayFailure,
               failure.code == "invalid_response",
               case .presentation = lease.intent {
                terminalSynchronizationFailures[failureTarget] = failure
            }
            let showCatchUpNotice: Bool
            if let failure = error as? GatewayFailure,
               failure.retryable || failure.code == "response_too_large" {
                showCatchUpNotice = true
            } else {
                showCatchUpNotice = false
                delegate?.sessionPresentationStoreSurface(error)
            }
            return .failed(showCatchUpNotice: showCatchUpNotice)
        }
    }

    private func synchronizationTarget(
        for intent: SessionSynchronizationCoordinator.Intent,
        sessionID: String
    ) -> SessionPresentationIdentity? {
        switch intent {
        case .presentation(let generation):
            let requested = SessionPresentationIdentity(sessionID: sessionID, generation: generation)
            return pendingTarget == requested ? requested : nil
        case .reconnect(let generation):
            let requested = SessionPresentationIdentity(sessionID: sessionID, generation: generation)
            return owns(requested) ? requested : nil
        }
    }

    private func ownsSynchronizationAttempt(
        _ lease: SessionSynchronizationCoordinator.Lease,
        sessionID: String,
        connectionGeneration: Int
    ) -> Bool {
        self.connectionGeneration == connectionGeneration
            && synchronization.owns(lease)
            && ownsSynchronizationIntent(lease.intent, sessionID: sessionID)
    }

    private func ownsSynchronizationIntent(
        _ intent: SessionSynchronizationCoordinator.Intent,
        sessionID: String
    ) -> Bool {
        switch intent {
        case .presentation(let generation):
            return pendingTarget == SessionPresentationIdentity(sessionID: sessionID, generation: generation)
        case .reconnect(let generation):
            return owns(SessionPresentationIdentity(sessionID: sessionID, generation: generation))
        }
    }

    private func nextPresentationVisibilityRevision() -> Int {
        presentationVisibilityRevision += 1
        return presentationVisibilityRevision
    }

    private func startPresentationVisibilityLease(
        target: SessionPresentationIdentity,
        subscriptionToken: String,
        connectionGeneration expectedConnectionGeneration: Int
    ) {
        presentationVisibilityTaskGeneration &+= 1
        let taskGeneration = presentationVisibilityTaskGeneration
        presentationVisibilityTask?.cancel()
        presentationVisibilityTask = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                guard self.presentationVisibilityTaskGeneration == taskGeneration,
                      self.visiblePresentationTarget == target,
                      self.owns(target),
                      self.connectionGeneration == expectedConnectionGeneration,
                      self.subscribedSessionID == target.sessionID,
                      self.subscriptionTarget == target,
                      self.subscriptionToken == subscriptionToken else { return }
                let revision = self.nextPresentationVisibilityRevision()
                await self.sendPresentationVisibility(
                    sessionID: target.sessionID,
                    subscriptionToken: subscriptionToken,
                    revision: revision,
                    visible: true,
                    expectedConnectionGeneration: expectedConnectionGeneration
                )
                self.scheduleObservedAttentionReadIfNeeded()
                do {
                    try await self.clock.sleep(Self.presentationLeaseRenewalDelay(clock: self.clock))
                } catch {
                    return
                }
            }
        }
    }

    private static func presentationLeaseRenewalDelay(clock: MonotonicClock) -> Duration {
        let now = clock.now()
        let grid = GatewayConnectionPolicy.clientPingInterval
        let tick = clock.gridTick(after: now + (presentationLeaseRenewalInterval - grid), every: grid)
        return now.duration(to: tick)
    }

    private func sendPresentationVisibility(
        sessionID: String,
        subscriptionToken: String,
        revision: Int,
        visible: Bool,
        expectedConnectionGeneration: Int
    ) async {
        struct Params: Codable {
            let sessionId: String
            let subscriptionToken: String
            let revision: Int
            let visible: Bool
        }
        struct Response: Decodable {
            let visible: Bool
            let revision: Int
        }
        guard connectionGeneration == expectedConnectionGeneration else { return }
        let _: Response? = try? await client.request(
            "session.presentation.set",
            Params(
                sessionId: sessionID,
                subscriptionToken: subscriptionToken,
                revision: revision,
                visible: visible
            )
        )
    }

    private func scheduleObservedAttentionReadIfNeeded() {
        guard let observedAttentionSummary,
              observedAttentionSummary.isUnread,
              observedAttentionSummary.completionRevision > 0,
              let visiblePresentationTarget,
              visiblePresentationTarget.sessionID == observedAttentionSummary.sessionID,
              owns(visiblePresentationTarget),
              subscribedSessionID == visiblePresentationTarget.sessionID,
              subscriptionTarget == visiblePresentationTarget,
              let subscriptionToken else { return }
        scheduleAttentionRead(
            sessionID: visiblePresentationTarget.sessionID,
            throughCompletionRevision: observedAttentionSummary.completionRevision,
            target: visiblePresentationTarget,
            subscriptionToken: subscriptionToken,
            connectionGeneration: connectionGeneration,
            requiresVisibility: true
        )
    }

    private func schedulePendingAttentionRead(targetOverride: SessionPresentationIdentity? = nil) {
        guard let pending = pendingAttentionRead else { return }
        pendingAttentionRead = nil
        scheduleAttentionRead(
            sessionID: pending.sessionID,
            throughCompletionRevision: pending.throughCompletionRevision,
            target: targetOverride ?? pending.target,
            subscriptionToken: pending.subscriptionToken,
            connectionGeneration: pending.connectionGeneration
        )
    }

    private func scheduleAttentionRead(
        sessionID: String,
        throughCompletionRevision: Int,
        target: SessionPresentationIdentity,
        subscriptionToken: String,
        connectionGeneration: Int,
        requiresVisibility: Bool = false
    ) {
        guard throughCompletionRevision > attentionReadHighWaterRevision else { return }
        attentionReadHighWaterRevision = throughCompletionRevision
        attentionReadRequiresVisibility = requiresVisibility
        attentionReadTask?.cancel()
        attentionReadTask = Task { [weak self] in
            guard let self else { return }
            do {
                let acknowledged = try await self.acknowledgeAttentionRead(
                    sessionID: sessionID,
                    throughCompletionRevision: throughCompletionRevision,
                    target: target,
                    subscriptionToken: subscriptionToken,
                    connectionGeneration: connectionGeneration
                )
                if acknowledged {
                    self.attentionReadAcknowledgedRevision = max(
                        self.attentionReadAcknowledgedRevision,
                        throughCompletionRevision
                    )
                } else if self.attentionReadHighWaterRevision == throughCompletionRevision {
                    self.attentionReadHighWaterRevision = self.attentionReadAcknowledgedRevision
                    self.attentionReadRequiresVisibility = false
                }
            } catch is CancellationError {
                return
            } catch {
                return
            }
        }
    }

    private func acknowledgeAttentionRead(
        sessionID: String,
        throughCompletionRevision: Int,
        target: SessionPresentationIdentity,
        subscriptionToken expectedToken: String,
        connectionGeneration expectedConnectionGeneration: Int
    ) async throws -> Bool {
        struct Params: Codable {
            let sessionId: String
            let throughCompletionRevision: Int
        }
        let params = Params(
            sessionId: sessionID,
            throughCompletionRevision: throughCompletionRevision
        )
        for attempt in 0..<3 {
            try Task.checkCancellation()
            guard connectionGeneration == expectedConnectionGeneration,
                  subscribedSessionID == sessionID,
                  subscriptionTarget == target,
                  subscriptionToken == expectedToken else {
                throw CancellationError()
            }
            do {
                let _: JSONValue = try await client.requestValue(
                    "session.attention.read",
                    params
                )
                guard connectionGeneration == expectedConnectionGeneration,
                      subscribedSessionID == sessionID,
                      subscriptionTarget == target,
                      subscriptionToken == expectedToken else {
                    throw CancellationError()
                }
                return true
            } catch is CancellationError {
                throw CancellationError()
            } catch let failure as GatewayFailure {
                if failure.retryable && attempt < 2 { continue }
                return false
            } catch {
                if attempt < 2 { continue }
                return false
            }
        }
        return false
    }

    private func acknowledgeSync(sessionID: String, syncToken: String) async throws {
        struct Params: Codable { let sessionId, syncToken: String }
        struct Response: Decodable { let synchronized: Bool }
        let response: Response = try await client.request(
            "session.sync",
            Params(sessionId: sessionID, syncToken: syncToken)
        )
        guard response.synchronized else {
            throw GatewayFailure(code: "sync_failed", message: "Tron did not confirm session synchronization.", retryable: true, details: nil)
        }
    }

    private static func installingExtensionActivities(
        _ snapshot: SessionSnapshot,
        preserving previous: [ExtensionRunActivity],
        previousLiveRevision: Int?,
        previousActivityAsOf: String?
    ) -> SessionSnapshot {
        var result = snapshot
        var admitted = ExtensionActivityAdmissionPolicy.admitted(snapshot.extensionActivities ?? [])
        let staleLiveProjection = previousLiveRevision.map { previous in
            snapshot.liveActivityRevision < previous
        } ?? false
        for prior in previous {
            guard let index = admitted.firstIndex(where: { $0.activityId == prior.activityId }) else {
                if staleLiveProjection { admitted.append(prior) }
                continue
            }
            let candidate = admitted[index]
            let priorSequence = prior.lifecycle?.sequence
            let candidateSequence = candidate.lifecycle?.sequence
            if staleLiveProjection && (candidateSequence ?? -1) < (priorSequence ?? -1) {
                admitted[index] = prior
                continue
            }
            guard let lifecycle = prior.lifecycle, lifecycle.isTerminal else { continue }
            if candidate.lifecycle?.isTerminal != true || candidate.lifecycle?.state != lifecycle.state {
                admitted[index] = prior
            } else if let sequence = candidate.lifecycle?.sequence, sequence < lifecycle.sequence {
                admitted[index] = prior
            }
        }
        admitted = ExtensionActivityAdmissionPolicy.admitted(
            admitted,
            preserving: Set(admitted.filter(\.isLive).map(\.activityId))
        )
        if staleLiveProjection, let previousLiveRevision, let previousActivityAsOf {
            result.liveActivityRevision = previousLiveRevision
            result.extensionActivityAsOf = previousActivityAsOf
        }
        result.extensionActivities = snapshot.extensionActivities == nil && admitted.isEmpty
            ? nil : admitted
        return result
    }

    private static func installingProcessActivities(
        _ snapshot: SessionSnapshot,
        preserving previous: [SessionProcessActivity],
        previousOverview: SessionProcessOverview?
    ) -> SessionSnapshot {
        var result = snapshot
        var admitted = SessionProcessAdmissionPolicy.admitted(snapshot.processActivities ?? [])
        let stale = previousOverview.map { previous in
            snapshot.processOverview.map { $0.revision < previous.revision } ?? true
        } ?? false
        if stale {
            admitted = previous
            result.processOverview = previousOverview
        } else {
            for prior in previous where prior.lifecycle.state.isTerminal {
                guard let index = admitted.firstIndex(where: { $0.processId == prior.processId }) else { continue }
                let candidate = admitted[index]
                if !candidate.lifecycle.state.isTerminal
                    || candidate.lifecycle.state != prior.lifecycle.state
                    || candidate.lifecycle.sequence < prior.lifecycle.sequence {
                    admitted[index] = prior
                }
            }
        }
        result.processActivities = snapshot.processActivities == nil && admitted.isEmpty
            ? nil : SessionProcessAdmissionPolicy.admitted(admitted)
        return result
    }

    private static func upsertingProcessActivity(
        _ activity: SessionProcessActivity,
        into activities: [SessionProcessActivity]
    ) -> ([SessionProcessActivity], Bool) {
        var result = activities
        guard let index = result.firstIndex(where: { $0.processId == activity.processId }) else {
            result.append(activity)
            return (SessionProcessAdmissionPolicy.admitted(result), true)
        }
        let previous = result[index]
        if previous.lifecycle.state.isTerminal {
            guard activity.lifecycle.state.isTerminal,
                  activity.lifecycle.state == previous.lifecycle.state else { return (activities, false) }
        }
        guard activity.lifecycle.sequence > previous.lifecycle.sequence else { return (activities, false) }
        result[index] = activity
        return (SessionProcessAdmissionPolicy.admitted(result), true)
    }

    private static func upsertingExtensionActivity(
        _ activity: ExtensionRunActivity,
        into activities: [ExtensionRunActivity]
    ) -> ([ExtensionRunActivity], Bool) {
        let key = activity.activityId
        var result = activities
        guard let index = result.firstIndex(where: { $0.activityId == key }) else {
            result.append(activity)
            let prioritized = [activity] + result.filter { $0.activityId != key }
            return (ExtensionActivityAdmissionPolicy.admitted(
                prioritized,
                preserving: Set(prioritized.filter { $0.isLive || $0.activityId == key }.map(\.activityId))
            ), true)
        }
        let previous = result[index]
        let previousLifecycle = previous.lifecycle
        let nextLifecycle = activity.lifecycle
        if let previousLifecycle, previousLifecycle.isTerminal {
            if nextLifecycle?.isTerminal != true || nextLifecycle?.state != previousLifecycle.state { return (activities, false) }
        }
        if let old = previousLifecycle?.sequence, let next = nextLifecycle?.sequence, next <= old { return (activities, false) }
        result[index] = activity
        let prioritized = [activity] + result.filter { $0.activityId != key }
        return (ExtensionActivityAdmissionPolicy.admitted(
            prioritized,
            preserving: Set(prioritized.filter { $0.isLive || $0.activityId == key }.map(\.activityId))
        ), true)
    }

    private func reduce(_ event: GatewayEvent) -> String? {
        let measuredAt = clock.now()
        defer { delegate?.sessionPresentationStoreMeasuredEventWork(.reduction, duration: measuredAt.duration(to: clock.now())) }
        if event.topic == "session.snapshot",
           case .sessionSnapshot(let incoming) = event.preparation {
            return reduceSnapshotEvent(event, incoming: incoming)
        }
        if event.topic == "session.transcriptDelta",
           let current = snapshot,
           case .transcriptDelta(let delta)? = event.preparedSessionEvent?.data,
           let incoming = delta.applied(to: current) {
            return reduceSnapshotEvent(event, incoming: incoming)
        }
        guard var current = snapshot else {
            if event.topic == "session.listChanged" { delegate?.sessionPresentationStoreDidRequestCatalogRefresh() }
            return nil
        }
        var effects: [ReducerEffect] = []
        var chatTimelineChanged = false
        var chatCanonicalChanged = false
        let resync = reduce(
            event,
            snapshot: &current,
            effects: &effects,
            chatTimelineChanged: &chatTimelineChanged,
            chatCanonicalChanged: &chatCanonicalChanged
        )
        snapshot = current
        if chatTimelineChanged { advanceChatProjection(canonical: chatCanonicalChanged) }
        publish(effects, target: mountedTarget)
        return resync
    }

    private enum ExtensionPresentationAdmission { case applied, duplicate, resynchronize }

    private func applyExtensionPresentation(
        _ mutation: ExtensionPresentationMutation,
        snapshot: inout SessionSnapshot,
        effects: inout [ReducerEffect],
        chatTimelineChanged: inout Bool
    ) -> ExtensionPresentationAdmission {
        guard mutation.hostEpoch == snapshot.extensionPresentation.hostEpoch else { return .resynchronize }
        if mutation.revision == snapshot.extensionPresentation.revision { return .duplicate }
        guard mutation.revision == snapshot.extensionPresentation.revision + 1 else { return .resynchronize }
        var next = snapshot.extensionPresentation
        let previousSemantic = next.semanticState
        if let patch = mutation.semantic {
            if let statuses = patch.statuses { next.semanticState.statuses = statuses }
            if let statusOwners = patch.statusOwners { next.semanticState.statusOwners = statusOwners }
            if let working = patch.working { next.semanticState.working = working }
            if let value = patch.hiddenThinkingLabel {
                next.semanticState.hiddenThinkingLabel = value.value
            }
            if let widgets = patch.widgets { next.semanticState.widgets = widgets }
            if let value = patch.title {
                next.semanticState.title = value.value
            }
            if let expanded = patch.toolsExpanded { next.semanticState.toolsExpanded = expanded }
            let hasEditorDirective = patch.editorAction != nil || patch.editorDelta != nil || patch.editorOperationId != nil
            if patch.editorRevision != nil || patch.editorText != nil || hasEditorDirective {
                guard let revision = patch.editorRevision, let text = patch.editorText,
                      revision == next.semanticState.editorRevision + 1 else { return .resynchronize }
                let action = SessionEditorAction(rawValue: patch.editorAction?.rawValue ?? "set")
                guard let action else { return .resynchronize }
                let delta: String
                switch action {
                case .paste:
                    guard let supplied = patch.editorDelta,
                          next.semanticState.editorText + supplied == text,
                          patch.editorOperationId == nil else { return .resynchronize }
                    delta = supplied
                case .set:
                    guard (patch.editorDelta ?? text) == text,
                          patch.editorOperationId == nil else { return .resynchronize }
                    delta = text
                case .native:
                    guard (patch.editorDelta ?? text) == text,
                          patch.editorOperationId?.isEmpty == false else { return .resynchronize }
                    delta = text
                }
                next.semanticState.editorRevision = revision
                next.semanticState.editorText = text
                effects.append(.editor(
                    action: action, text: delta, fullText: text,
                    revision: revision, operationID: patch.editorOperationId
                ))
            }
        }
        if let interactions = mutation.interactionList { next.pendingInteractions = interactions }
        if let upserts = mutation.surfaceUpserts {
            for surface in upserts {
                if let index = next.surfaces.firstIndex(where: { $0.id == surface.id }) {
                    guard surface.revision == next.surfaces[index].revision + 1 else { return .resynchronize }
                    next.surfaces[index] = surface
                } else {
                    let omittedRevision = next.projection?.omittedSurfaces?.first(where: { $0.id == surface.id })?.revision
                    guard surface.revision == (omittedRevision.map { $0 + 1 } ?? 1) else { return .resynchronize }
                    next.surfaces.append(surface)
                }
                next.projection?.omittedSurfaces?.removeAll { $0.id == surface.id }
            }
        }
        if let removals = mutation.surfaceRemovals {
            let identities = Set(removals)
            next.surfaces.removeAll { identities.contains($0.id) }
            next.projection?.omittedSurfaces?.removeAll { identities.contains($0.id) }
        }
        if let lease = mutation.inputLease { next.inputLease = lease.value }
        if let capabilities = mutation.capabilities { next.capabilities = capabilities }
        if let diagnostics = mutation.diagnostics { next.diagnostics = diagnostics }
        next.revision = mutation.revision
        if next.projection?.omitted == ["surfaces"], next.projection?.omittedSurfaces?.isEmpty == true {
            next.projection = nil
        }
        guard ExtensionPresentationPolicy.admit(next) else { return .resynchronize }
        if previousSemantic.hiddenThinkingLabel != next.semanticState.hiddenThinkingLabel {
            chatTimelineChanged = true
        }
        snapshot.extensionPresentation = next
        return .applied
    }

    private func reduce(
        _ event: GatewayEvent,
        snapshot: inout SessionSnapshot,
        effects: inout [ReducerEffect],
        chatTimelineChanged: inout Bool,
        chatCanonicalChanged: inout Bool,
        updatesSecondaryRevisions: Bool = true
    ) -> String? {
        switch event.topic {
        case "session.summary":
            break
        case "session.listChanged":
            effects.append(.catalogRefresh)
        case "session.snapshot", "session.transcriptDelta":
            let incoming: SessionSnapshot
            if case .sessionSnapshot(let full) = event.preparation {
                incoming = full
            } else if admitEnvelope(event, snapshot: snapshot) != nil,
                      case .transcriptDelta(let delta)? = event.preparedSessionEvent?.data,
                      let applied = delta.applied(to: snapshot) {
                incoming = applied
            } else {
                return resyncIfNeeded(event, snapshot: snapshot)
            }
            switch SessionSnapshotEventAdmission.evaluate(
                eventSessionID: event.sessionId,
                hasLiveAuthority: true,
                current: snapshot,
                incoming: incoming
            ) {
            case .install:
                let extensionAdmitted = Self.installingExtensionActivities(
                    incoming,
                    preserving: snapshot.extensionActivities ?? [],
                    previousLiveRevision: snapshot.liveActivityRevision,
                    previousActivityAsOf: snapshot.extensionActivityAsOf
                )
                snapshot = Self.installingProcessActivities(
                    extensionAdmitted,
                    preserving: snapshot.processActivities ?? [],
                    previousOverview: snapshot.processOverview
                )
            case .ignore:
                break
            case .resynchronize(let sessionID):
                if !synchronization.markRetryRequired(sessionID: sessionID) { return sessionID }
            }
        case "session.configuration":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .configuration(let blocker)? = event.preparedSessionEvent?.data else { return resyncIfNeeded(event, snapshot: snapshot) }
            snapshot.configurationBlocker = blocker.map(Nullable.nonNull) ?? .null
            advance(&snapshot, envelope)
        case "session.progress":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .progress(let item)? = event.preparedSessionEvent?.data else { return resyncIfNeeded(event, snapshot: snapshot) }
            if snapshot.streaming != item {
                snapshot.streaming = item
                chatTimelineChanged = true
            }
            advance(&snapshot, envelope)
        case "session.compaction":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .compaction(let item)? = event.preparedSessionEvent?.data,
                  item.kind == .compaction,
                  case let start = snapshot.transcriptStart,
                  case let total = snapshot.transcriptTotal,
                  start >= 0, total >= start,
                  total - start == snapshot.transcript.count,
                  case let (nextTotal, totalOverflow) = total.addingReportingOverflow(1),
                  !totalOverflow,
                  snapshot.leafEntryId == item.parentId,
                  !visibleTranscriptItems(for: snapshot).contains(where: { $0.id == item.id }) else {
                return resyncIfNeeded(event, snapshot: snapshot)
            }
            let previous = snapshot
            let hadMountedPrefix = mountedWindow(for: previous) != nil
            var next = previous
            next.transcript.append(item)
            next.transcriptTotal = nextTotal
            next.leafEntryId = item.id
            let overflow = max(0, next.transcript.count - SessionSnapshot.maximumTranscriptItems)
            if overflow > 0 {
                next.transcript.removeFirst(overflow)
                next.transcriptStart = start + overflow
            }
            let reconciledPrefix = reconcilePrefix(
                mountedTranscriptWindow,
                from: previous,
                into: next
            )
            guard !hadMountedPrefix || reconciledPrefix != nil else { return snapshot.sessionId }
            next.streaming = nil
            advance(&next, envelope)
            snapshot = next
            mountedTranscriptWindow = reconciledPrefix
            chatTimelineChanged = true
            chatCanonicalChanged = true
        case "session.toolProgress":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .toolProgress(let tool)? = event.preparedSessionEvent?.data else { return resyncIfNeeded(event, snapshot: snapshot) }
            if let incomingRevision = tool.liveActivityRevision {
                if incomingRevision < snapshot.liveActivityRevision {
                    advance(&snapshot, envelope)
                    return nil
                }
                if incomingRevision > snapshot.liveActivityRevision, let asOf = tool.extensionActivityAsOf {
                    snapshot.liveActivityRevision = incomingRevision
                    snapshot.extensionActivityAsOf = asOf
                }
            }
            var installedTool = tool
            if let index = snapshot.toolExecutions.firstIndex(where: { $0.toolCallId == tool.toolCallId }) {
                let currentTool = snapshot.toolExecutions[index]
                if ToolExecutionStatePolicy.shouldReplace(currentTool, with: tool) {
                    installedTool = ToolExecutionStatePolicy.mergingLiveEvidence(
                        from: currentTool,
                        currentAnchor: toolDurationAnchors[tool.toolCallId],
                        into: tool,
                        candidateUptime: ProcessInfo.processInfo.systemUptime
                    )
                    snapshot.toolExecutions[index] = installedTool
                    chatTimelineChanged = true
                } else {
                    installedTool = currentTool
                }
            } else {
                snapshot.toolExecutions.append(tool)
                chatTimelineChanged = true
            }
            if let activity = installedTool.extensionActivity,
               ExtensionActivityAdmissionPolicy.admits(activity) {
                let (next, changed) = Self.upsertingExtensionActivity(activity, into: snapshot.extensionActivities ?? [])
                if changed { snapshot.extensionActivities = next; chatTimelineChanged = true }
            }
            if chatTimelineChanged { snapshot.toolExecutions.sort(by: ToolExecutionStatePolicy.orderedBefore) }
            advance(&snapshot, envelope)
        case "session.extensionActivity":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .extensionActivity(let delta)? = event.preparedSessionEvent?.data else {
                return resyncIfNeeded(event, snapshot: snapshot)
            }
            if delta.liveActivityRevision < snapshot.liveActivityRevision {
                advance(&snapshot, envelope)
                return nil
            }
            snapshot.liveActivityRevision = delta.liveActivityRevision
            snapshot.extensionActivityAsOf = delta.extensionActivityAsOf
            let (next, changed) = Self.upsertingExtensionActivity(
                delta.activity,
                into: snapshot.extensionActivities ?? []
            )
            if changed { snapshot.extensionActivities = next }
            advance(&snapshot, envelope)
        case "session.processActivity":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .processActivity(let delta)? = event.preparedSessionEvent?.data else {
                return resyncIfNeeded(event, snapshot: snapshot)
            }
            let previousRevision = snapshot.processOverview?.revision
            if let previousRevision, delta.processRevision < previousRevision {
                advance(&snapshot, envelope)
                return nil
            }
            guard SessionProcessAdmissionPolicy.admits(delta) else { return snapshot.sessionId }

            let removals = Set(delta.removedProcessIds ?? [])
            var next = (snapshot.processActivities ?? []).filter { !removals.contains($0.processId) }
            if let activity = delta.activity {
                let result = Self.upsertingProcessActivity(activity, into: next)
                guard result.1 else { return snapshot.sessionId }
                next = result.0
            }
            snapshot.processOverview = delta.overview
            snapshot.processActivities = next
            advance(&snapshot, envelope)
        case "session.extensionPresentation":
            guard let envelope = admitEnvelope(event, snapshot: snapshot),
                  case .extensionPresentation(let mutation)? = event.preparedSessionEvent?.data else {
                return resyncIfNeeded(event, snapshot: snapshot)
            }
            switch applyExtensionPresentation(
                mutation, snapshot: &snapshot, effects: &effects,
                chatTimelineChanged: &chatTimelineChanged
            ) {
            case .applied, .duplicate:
                advance(&snapshot, envelope)
            case .resynchronize:
                return snapshot.sessionId
            }
        case "session.closed":
            guard let envelope = admitEnvelope(event, snapshot: snapshot) else { return resyncIfNeeded(event, snapshot: snapshot) }
            snapshot.phase = .interrupted
            snapshot.operation = nil
            effects.append(.notice("An extension closed this session runtime.", type: "info"))
            advance(&snapshot, envelope)
        case "session.operationFailed", "session.extensionError":
            guard let envelope = admitEnvelope(event, snapshot: snapshot) else { return resyncIfNeeded(event, snapshot: snapshot) }
            if let message = envelope.data.objectValue?["message"]?.stringValue {
                effects.append(.failure(
                    GatewayFailure(
                        code: "session_operation_failed",
                        message: message,
                        retryable: false,
                        details: nil
                    ),
                    operationID: envelope.data.objectValue?["operationId"]?.stringValue
                ))
            }
            advance(&snapshot, envelope)
        case "session.structureChanged":
            guard let envelope = admitEnvelope(event, snapshot: snapshot) else { return resyncIfNeeded(event, snapshot: snapshot) }
            if updatesSecondaryRevisions {
                let branchChanged = envelope.data.objectValue?["branchChanged"]?.boolValue == true
                structureRevision &+= 1
                contextRevision &+= 1
                if branchChanged {
                    mountedTranscriptWindow = nil
                    synchronization.requireFreshInstall(sessionID: snapshot.sessionId)
                } else if let window = mountedTranscriptWindow {
                    let old = window.coverage
                    mountedTranscriptWindow = MountedTranscriptWindow(
                        coverage: MountedTranscriptCoverage(
                            sessionID: old.sessionID,
                            runtimeGeneration: old.runtimeGeneration,
                            leafEntryID: old.leafEntryID,
                            total: old.total,
                            start: old.start,
                            end: old.end,
                            structureRevision: structureRevision
                        ),
                        prefixItems: window.prefixItems
                    )
                }
            }
            advance(&snapshot, envelope)
        case "session.contextChanged":
            guard let envelope = admitEnvelope(event, snapshot: snapshot) else { return resyncIfNeeded(event, snapshot: snapshot) }
            advance(&snapshot, envelope)
            if updatesSecondaryRevisions { contextRevision &+= 1 }
        case "session.resourcesChanged":
            guard let envelope = admitEnvelope(event, snapshot: snapshot) else { return resyncIfNeeded(event, snapshot: snapshot) }
            advance(&snapshot, envelope)
            if updatesSecondaryRevisions {
                resourceRevision &+= 1
                contextRevision &+= 1
                commandLoadGeneration &+= 1
                commandCatalogTarget = nil
            }
        default:
            if let envelope = admitEnvelope(event, snapshot: snapshot) { advance(&snapshot, envelope) }
            else { return resyncIfNeeded(event, snapshot: snapshot) }
        }
        return nil
    }

    private func publish(
        _ effects: [ReducerEffect],
        target: SessionPresentationIdentity?
    ) {
        for effect in effects {
            switch effect {
            case .catalogRefresh:
                delegate?.sessionPresentationStoreDidRequestCatalogRefresh()
            case .editor(let action, let text, let fullText, let revision, let operationID):
                guard let target else { continue }
                delegate?.sessionPresentationStoreDidPublishEditorRequest(
                    target: target,
                    action: action,
                    text: text,
                    fullText: fullText,
                    revision: revision,
                    operationID: operationID
                )
            case .notice(let message, let type):
                let role: InAppNoticeCenter.Role = switch type {
                case "warning": .warning
                case "error": .error
                default: .info
                }
                delegate?.sessionPresentationStorePostNotice(
                    message,
                    replacing: nil,
                    role: role,
                    scope: noticeScope
                )
            case .failure(let failure, let operationID):
                if let operationID, let target {
                    delegate?.sessionPresentationStoreDidFailOperation(
                        operationID: operationID,
                        target: target
                    )
                }
                delegate?.sessionPresentationStoreSurface(failure)
            }
        }
    }

    private func reduceSnapshotEvent(_ event: GatewayEvent, incoming: SessionSnapshot) -> String? {
        let hasAuthority = ownsLiveSnapshotEvent(sessionID: event.sessionId ?? "")
        switch SessionSnapshotEventAdmission.evaluate(
            eventSessionID: event.sessionId,
            hasLiveAuthority: hasAuthority,
            current: snapshot,
            incoming: incoming
        ) {
        case .install:
            let extensionAdmitted = Self.installingExtensionActivities(
                incoming,
                preserving: snapshot?.extensionActivities ?? [],
                previousLiveRevision: snapshot?.liveActivityRevision,
                previousActivityAsOf: snapshot?.extensionActivityAsOf
            )
            let admitted = Self.installingProcessActivities(
                extensionAdmitted,
                preserving: snapshot?.processActivities ?? [],
                previousOverview: snapshot?.processOverview
            )
            let reconciledPrefix = reconcilePrefix(
                mountedTranscriptWindow,
                from: snapshot,
                into: admitted
            )
            guard mountedTranscriptWindow == nil
                || reconciledPrefix != nil
                || replacementCoversMountedWindow(
                    mountedTranscriptWindow,
                    from: snapshot,
                    into: admitted
                ) else {
                return event.sessionId
            }
            mountedTranscriptWindow = reconciledPrefix
            snapshot = admitted
            advanceChatProjection(canonical: true)
        case .ignore:
            break
        case .resynchronize(let sessionID):
            if !synchronization.markRetryRequired(sessionID: sessionID) { return sessionID }
        }
        return nil
    }

    private func ownsLiveSnapshotEvent(sessionID: String) -> Bool {
        guard hasInstalledSubscription(for: sessionID) else { return false }
        let mounted = mountedTarget?.sessionID == sessionID && isAuthoritative
        let synchronizing = synchronization.intent(sessionID: sessionID).map {
            ownsSynchronizationIntent($0, sessionID: sessionID)
        } ?? false
        return mounted || synchronizing
    }

    private func admitEnvelope(_ event: GatewayEvent, snapshot: SessionSnapshot) -> SessionEventEnvelope? {
        guard event.sessionId == snapshot.sessionId,
              let envelope = event.preparedSessionEvent?.envelope,
              envelope.runtimeGeneration == snapshot.runtimeGeneration,
              envelope.eventSequence == snapshot.eventSequence + 1 else { return nil }
        return envelope
    }

    private func resyncIfNeeded(_ event: GatewayEvent, snapshot: SessionSnapshot) -> String? {
        guard event.sessionId == snapshot.sessionId else { return nil }
        guard let envelope = event.preparedSessionEvent?.envelope else {
            return hasInstalledSubscription(for: snapshot.sessionId) ? snapshot.sessionId : nil
        }
        if envelope.runtimeGeneration != snapshot.runtimeGeneration
            || envelope.eventSequence >= snapshot.eventSequence + 1 {
            if !synchronization.markRetryRequired(sessionID: snapshot.sessionId) { return snapshot.sessionId }
        }
        return nil
    }

    private func advance(_ snapshot: inout SessionSnapshot, _ envelope: SessionEventEnvelope) {
        snapshot.eventSequence = envelope.eventSequence
        snapshot.revision = max(snapshot.revision, envelope.revision)
    }

    private func advanceChatProjection(canonical: Bool) {
        if canonical { chatCanonicalGeneration &+= 1 }
        chatTimelineGeneration &+= 1
        if pendingTarget == nil,
           isAuthoritative,
           let target,
           let snapshot {
            delegate?.sessionPresentationStoreDidPublishSnapshot(snapshot, target: target)
        }
    }

    static func stampingToolDurationAnchors(
        _ anchors: [String: ToolDurationSampleAnchor],
        from previous: SessionSnapshot?,
        to next: SessionSnapshot?,
        uptime: TimeInterval
    ) -> [String: ToolDurationSampleAnchor] {
        guard let next else { return [:] }
        let prior = previous?.sessionId == next.sessionId
            ? Dictionary(previous!.toolExecutions.map { ($0.toolCallId, $0) }, uniquingKeysWith: { _, latest in latest })
            : [:]
        var stamped: [String: ToolDurationSampleAnchor] = [:]
        for tool in next.toolExecutions {
            stamped[tool.toolCallId] = prior[tool.toolCallId] == tool
                ? anchors[tool.toolCallId] ?? ToolDurationSampleAnchor(uptime: uptime)
                : ToolDurationSampleAnchor(uptime: uptime)
        }
        return stamped
    }

    static func installingSnapshot(
        current: SessionSnapshot?,
        authoritative: SessionSnapshot,
        mode: SessionSnapshotInstallationMode
    ) -> SessionSnapshot {
        switch mode {
        case .freshPresentation:
            return authoritative
        case .reconnect:
            guard let current,
                  current.sessionId == authoritative.sessionId,
                  current.runtimeGeneration == authoritative.runtimeGeneration else { return authoritative }
            guard authoritative.eventSequence >= current.eventSequence else { return current }
            let extensionAdmitted = installingExtensionActivities(
                authoritative,
                preserving: current.extensionActivities ?? [],
                previousLiveRevision: current.liveActivityRevision,
                previousActivityAsOf: current.extensionActivityAsOf
            )
            return installingProcessActivities(
                extensionAdmitted,
                preserving: current.processActivities ?? [],
                previousOverview: current.processOverview
            )
        }
    }

    static let sessionCatchUpNotice = "Live session view is catching up; the run continues on your Mac."

    #if HOSTED_TEST

    func installHostedSecondaryProjection(
        context: JSONValue?,
        tree: [SessionTreeNode],
        commands: [CommandInfo]
    ) {
        self.context = context
        sessionTree = tree
        self.commands = commands
    }

    func installHostedSnapshotWithoutPresentation(_ snapshot: SessionSnapshot) {
        target = nil
        pendingTarget = nil
        self.snapshot = snapshot
        mountedTranscriptWindow = nil
        advanceChatProjection(canonical: true)
        isAuthoritative = false
    }

    func installHostedSubscription(
        snapshot: SessionSnapshot,
        token: String
    ) {
        installHostedAuthoritativeSnapshot(snapshot)
        subscribedSessionID = snapshot.sessionId
        subscriptionToken = token
        subscriptionTarget = target
    }

    func invalidateHostedPendingPresentation() {
        nextPresentationGeneration &+= 1
        pendingTarget = nil
    }

    func installHostedAuthoritativeSnapshot(_ snapshot: SessionSnapshot) {
        nextPresentationGeneration &+= 1
        let target = SessionPresentationIdentity(sessionID: snapshot.sessionId, generation: nextPresentationGeneration)
        self.target = target
        pendingTarget = nil
        transcriptLoadTarget = nil
        loadingEarlierTranscript = false
        transcriptLoadState = .idle
        self.snapshot = snapshot
        mountedTranscriptWindow = nil
        advanceChatProjection(canonical: true)
        isAuthoritative = true
        if revokedTarget == target { revokedTarget = nil }
    }
    #endif
}
