import Foundation

public struct LeasePolicy: Sendable {
    public var armMs: Int64 = 5_000
    public var idleMs: Int64 = 15_000
    public var busyMs: Int64 = 130_000
    public var capMs: Int64 = 600_000
    public var yieldMs: Int64 = 60_000
    public var relockRetryMs: Int64 = 250
    public var quietMs: Int64 = 10_000
    public var ownEventsMs: Int64 = 1_000
    public var failureBackoffMs: Int64 = 60_000
    public init() {}
}

public enum Effect: Equatable, Sendable {
    case cover
    case wake
    case answerPlugin(Bool)
    case reply(Int, String)
    case close(Int)
    case relock
    case uncover
    case audit(String)
}

public enum Console: Sendable {
    case locked, revealing, asleep, unlocked

    public init(screenLocked: Bool, displayAsleep: Bool, windows: [[String: Any]]) {
        let lockScreen = windows.contains {
            $0["kCGWindowOwnerName"] as? String == "loginwindow" && ($0["kCGWindowLayer"] as? Int ?? 0) >= 1000
                && ($0["kCGWindowAlpha"] as? Double ?? 0) > 0
        }
        self = screenLocked ? .locked : lockScreen ? .revealing : displayAsleep ? .asleep : .unlocked
    }
}

public enum Invocation: Equatable, Sendable {
    case broker, watchdog

    public init?(arguments: [String], launchdJob: String?) {
        switch Array(arguments.dropFirst()) {
        case [] where launchdJob == "com.tron.locked-use": self = .broker
        case ["watchdog"]: self = .watchdog
        default: return nil
        }
    }
}

public final class LeaseMachine {
    struct Lease {
        let id: Int
        let connection: Int
        var turns: [String]
        var allowed = false
        var busy = false
        var activity: Int64
        let started: Int64
    }

    enum State { case idle, unlocking(Lease), active(Lease), relocking(Lease, String, since: Int64) }

    public var unavailable: String?
    private var ledger: GrantLedger
    private let policy: LeasePolicy
    private var state = State.idle
    private var nextID = 1
    private var lastPhysical = Int64.min / 2
    private var lastRelocked = Int64.min / 2
    private var failedUntil = Int64.min / 2

    public init(epochMs: Int64, policy: LeasePolicy = LeasePolicy()) {
        ledger = GrantLedger(epochMs: epochMs)
        self.policy = policy
    }

    public var phase: String {
        switch state {
        case .idle: "idle"
        case .unlocking: "unlocking"
        case .active: "active"
        case .relocking: "relocking"
        }
    }

    public var covered: Bool { if case .idle = state { false } else { true } }

    public var awaitingPlugin: Bool { if case let .unlocking(lease) = state { !lease.allowed } else { false } }

    public func request(connection: Int, grant text: String, console: Console, hidIdleMs: Int64 = .max, nowMs: Int64) -> [Effect] {
        let settled = console == .locked ? settleLocked(nowMs: nowMs) : []
        if settled.contains(.close(connection)) { return settled }
        return settled + admit(connection: connection, grant: text, console: console, hidIdleMs: hidIdleMs, nowMs: nowMs)
    }

    private func settleLocked(nowMs: Int64) -> [Effect] {
        let ending = observed(.locked, nowMs: nowMs)
        return ending + (phase == "relocking" ? observed(.locked, nowMs: nowMs) : [])
    }

    private func admit(connection: Int, grant text: String, console: Console, hidIdleMs: Int64, nowMs: Int64) -> [Effect] {
        let joining: Bool
        if case let .active(lease) = state, lease.connection == connection { joining = true } else { joining = false }
        func refuse(_ reason: String) -> [Effect] {
            [.audit("refuse connection=\(connection) reason=\(reason)"), .reply(connection, "DENY \(reason)")] + (joining ? [] : [.close(connection)])
        }
        if let unavailable { return refuse(unavailable) }
        let grant: Grant
        switch ledger.admit(text, nowMs: nowMs) {
        case let .failure(refusal): return refuse(refusal.rawValue)
        case let .success(admitted): grant = admitted
        }
        if case var .active(lease) = state, joining {
            lease.turns.append(grant.turn)
            lease.busy = true
            lease.activity = nowMs
            state = .active(lease)
            return [.audit("join id=\(lease.id) turn=\(grant.turn) nonce=\(grant.nonce.prefix(8))"), .reply(connection, "JOINED")]
        }
        guard case .idle = state else { return refuse("busy") }
        if nowMs - lastPhysical < policy.yieldMs { return refuse("user-present") }
        if hidIdleMs < policy.quietMs, nowMs - hidIdleMs > lastRelocked + policy.ownEventsMs { return refuse("user-present") }
        if console == .unlocked || console == .revealing { return refuse("not-locked") }
        if nowMs < failedUntil { return refuse("unlock-failing") }
        let lease = Lease(id: nextID, connection: connection, turns: [grant.turn], activity: nowMs, started: nowMs)
        nextID += 1
        state = .unlocking(lease)
        return [.audit("grant id=\(lease.id) turn=\(grant.turn) nonce=\(grant.nonce.prefix(8))"), .cover, .wake]
    }

    public func pluginAsked(nowMs: Int64) -> [Effect] {
        guard case var .unlocking(lease) = state, !lease.allowed, nowMs - lease.started < policy.armMs else {
            return [.audit("plugin DENY phase=\(phase)"), .answerPlugin(false)]
        }
        lease.allowed = true
        state = .unlocking(lease)
        return [.audit("plugin ALLOW id=\(lease.id)"), .answerPlugin(true)]
    }

    public func observed(_ console: Console, nowMs: Int64) -> [Effect] {
        switch state {
        case var .unlocking(lease) where console == .unlocked:
            lease.busy = true
            lease.activity = nowMs
            state = .active(lease)
            return [.audit("unlocked id=\(lease.id) ms=\(nowMs - lease.started)"), .reply(lease.connection, "UNLOCKED")]
        case let .unlocking(lease) where nowMs - lease.started >= policy.armMs:
            return end(lease, "unlock-timeout", nowMs)
        case let .active(lease) where console == .locked || console == .asleep:
            return end(lease, "locked-externally", nowMs)
        case let .relocking(lease, reason, since) where console == .locked:
            state = .idle
            lastRelocked = nowMs
            if reason == "unlock-timeout" { failedUntil = nowMs + policy.failureBackoffMs }
            return [.uncover, .audit("relocked id=\(lease.id) reason=\(reason) ms=\(nowMs - since)"),
                    .reply(lease.connection, "ENDED \(reason)"), .close(lease.connection)]
        case let .relocking(lease, reason, since) where nowMs - since >= policy.relockRetryMs:
            state = .relocking(lease, reason, since: nowMs)
            return [.audit("relock retry id=\(lease.id)"), .relock]
        default:
            return []
        }
    }

    public func activity(connection: Int, busy: Bool, nowMs: Int64) {
        guard case var .active(lease) = state, lease.connection == connection else { return }
        lease.busy = busy
        lease.activity = nowMs
        state = .active(lease)
    }

    public func tick(nowMs: Int64) -> [Effect] {
        guard case let .active(lease) = state else { return [] }
        if nowMs - lease.started >= policy.capMs { return end(lease, "cap", nowMs) }
        if nowMs - lease.activity >= (lease.busy ? policy.busyMs : policy.idleMs) { return end(lease, "idle", nowMs) }
        return []
    }

    public func ended(connection: Int, reason: String, nowMs: Int64) -> [Effect] {
        switch state {
        case let .unlocking(lease) where lease.connection == connection: end(lease, reason, nowMs)
        case let .active(lease) where lease.connection == connection: end(lease, reason, nowMs)
        default: []
        }
    }

    public func recoveredLease(nowMs: Int64) { lastRelocked = nowMs }

    public func physicalInput(nowMs: Int64, kind: String) -> [Effect] {
        lastPhysical = nowMs
        return stop("physical-input \(kind)", nowMs: nowMs)
    }

    public func stop(_ reason: String, nowMs: Int64) -> [Effect] {
        switch state {
        case let .unlocking(lease), let .active(lease): end(lease, reason, nowMs)
        default: []
        }
    }

    private func end(_ lease: Lease, _ reason: String, _ nowMs: Int64) -> [Effect] {
        state = .relocking(lease, reason, since: nowMs)
        return [.audit("relock id=\(lease.id) reason=\(reason)"), .relock]
    }
}
