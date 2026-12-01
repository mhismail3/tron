import Foundation
import TronMobileCore

struct SessionPresentationIdentity: Hashable, Sendable {
    let sessionID: String
    let generation: Int
}

enum SessionSnapshotInstallationMode { case freshPresentation, reconnect }
enum SessionEditorAction: String, Hashable, Sendable { case set, paste, native }

enum SessionTranscriptLoadState: Equatable, Sendable {
    case idle
    case loading
    case failed(String)
}

enum SessionTranscriptLoadResult: Equatable, Sendable {
    case installed
    case unavailable
    case stale
    case failed
}

struct MountedTranscriptCoverage: Equatable, Sendable {
    let sessionID: String
    let runtimeGeneration: String
    let leafEntryID: String?
    let total: Int
    let start: Int
    let end: Int
    let structureRevision: Int
}

struct MountedTranscriptWindow: Equatable, Sendable {
    let coverage: MountedTranscriptCoverage
    let prefixItems: [TranscriptItem]
}

@MainActor
protocol SessionPresentationStoreDelegate: AnyObject {
    func sessionPresentationStoreDidRequestCatalogRefresh()
    func sessionPresentationStoreDidPublishEditorRequest(
        target: SessionPresentationIdentity,
        action: SessionEditorAction,
        text: String,
        fullText: String,
        revision: Int,
        operationID: String?
    )
    func sessionPresentationStoreDidOpen(_ target: SessionPresentationIdentity)
    func sessionPresentationStoreDidBecomeVisible(_ target: SessionPresentationIdentity, at date: Date)
    func sessionPresentationStoreDidPublishSnapshot(
        _ snapshot: SessionSnapshot,
        target: SessionPresentationIdentity
    )
    func sessionPresentationStoreDidFailOperation(
        operationID: String,
        target: SessionPresentationIdentity
    )
    func sessionPresentationStorePostNotice(
        _ message: String,
        replacing key: InAppNoticeKey?,
        role: InAppNoticeCenter.Role,
        scope: InAppNoticeScope?
    )
    func sessionPresentationStoreRemoveNotice(_ key: InAppNoticeKey, scope: InAppNoticeScope?)
    func sessionPresentationStoreRetireNoticeScope(_ scope: InAppNoticeScope)
    func sessionPresentationStoreSurface(_ error: Error)
    func sessionPresentationStoreMeasuredEventWork(_ phase: GatewayEventConsumerPhase, duration: Duration)
}

extension SessionPresentationStoreDelegate {
    func sessionPresentationStoreDidFailOperation(
        operationID: String,
        target: SessionPresentationIdentity
    ) {}
}
