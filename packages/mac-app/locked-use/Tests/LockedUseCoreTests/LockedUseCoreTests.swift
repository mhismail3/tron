import Foundation
import Testing
@testable import LockedUseCore

private let epoch: Int64 = 1_000_000

private func grant(turn: String = "session-1.3", nonce: String = String(repeating: "a", count: 32), issued: Int64 = epoch + 100, lifetime: Int64 = 10_000) -> String {
    "{\"v\":1,\"turn\":\"\(turn)\",\"nonce\":\"\(nonce)\",\"issued\":\(issued),\"expires\":\(issued + lifetime)}"
}

private func nonce(_ n: Int) -> String { String(format: "%032x", n) }

@Suite struct GrantLedgerTests {
    @Test func admitsAFreshGrantOnceAndRefusesItsReplay() {
        var ledger = GrantLedger(epochMs: epoch)
        #expect(throws: Never.self) { try ledger.admit(grant(), nowMs: epoch + 200).get() }
        #expect(ledger.admit(grant(), nowMs: epoch + 300) == .failure(.replayed))
        #expect(ledger.admit(grant(turn: "other.1"), nowMs: epoch + 300) == .failure(.replayed))
    }

    @Test func refusesExpiredFutureLongAndPreStartGrants() {
        var ledger = GrantLedger(epochMs: epoch)
        #expect(ledger.admit(grant(nonce: nonce(1)), nowMs: epoch + 100 + 10_000) == .failure(.expired))
        #expect(ledger.admit(grant(nonce: nonce(2), issued: epoch + 9_000), nowMs: epoch + 100) == .failure(.notYetValid))
        #expect(ledger.admit(grant(nonce: nonce(3), lifetime: 15_001), nowMs: epoch + 200) == .failure(.tooLong))
        #expect(ledger.admit(grant(nonce: nonce(4), lifetime: 0), nowMs: epoch + 200) == .failure(.tooLong))
        #expect(ledger.admit(grant(nonce: nonce(5), issued: epoch - 1), nowMs: epoch + 200) == .failure(.predatesBroker))
    }

    @Test func refusesMalformedGrants() {
        var ledger = GrantLedger(epochMs: epoch)
        let now = epoch + 200
        for text in ["", "{}", "not json", grant(turn: "bad turn"), grant(nonce: "short"), grant(nonce: String(repeating: "A", count: 32)),
                     "{\"v\":2,\"turn\":\"t\",\"nonce\":\"\(nonce(9))\",\"issued\":\(epoch + 100),\"expires\":\(epoch + 5_000)}",
                     "{\"v\":1,\"turn\":\"t\",\"nonce\":\"\(nonce(9))\",\"issued\":\(epoch + 100),\"expires\":\(epoch + 5_000),\"extra\":1}",
                     "{\"v\":true,\"turn\":\"t\",\"nonce\":\"\(nonce(9))\",\"issued\":\(epoch + 100),\"expires\":\(epoch + 5_000)}",
                     "{\"v\":1,\"turn\":\"t\",\"nonce\":\"\(nonce(9))\",\"issued\":1000100.5,\"expires\":\(epoch + 5_000)}",
                     grant(turn: String(repeating: "t", count: 129))] {
            #expect(ledger.admit(text, nowMs: now) == .failure(.malformed), "\(text)")
        }
    }

    @Test func remembersEveryNonceUntilItsGrantExpires() {
        var ledger = GrantLedger(epochMs: epoch)
        for n in 0..<200 { _ = ledger.admit(grant(nonce: nonce(n), issued: epoch + 100 + Int64(n)), nowMs: epoch + 150 + Int64(n)) }
        #expect(ledger.admit(grant(nonce: nonce(0), issued: epoch + 100), nowMs: epoch + 9_000) == .failure(.replayed))
        #expect(ledger.admit(grant(nonce: nonce(0), issued: epoch + 100), nowMs: epoch + 10_100) == .failure(.expired))
    }
}

@Suite struct LeaseMachineTests {
    private func machine() -> LeaseMachine { LeaseMachine(epochMs: epoch) }

    private func unlocked(_ m: LeaseMachine, connection: Int = 7, at now: Int64 = epoch + 200) {
        _ = m.request(connection: connection, grant: grant(nonce: nonce(Int(now))), console: .locked, nowMs: now)
        #expect(m.pluginAsked(nowMs: now + 10) == [.audit("plugin ALLOW id=1"), .answerPlugin(true)])
        #expect(m.observed(.unlocked, nowMs: now + 20).contains(.reply(connection, "UNLOCKED")))
        #expect(m.phase == "active")
    }

    private func relocked(_ m: LeaseMachine, _ effects: [Effect], reason: String, connection: Int = 7, at now: Int64) {
        #expect(effects.contains(.relock), "\(effects)")
        #expect(m.phase == "relocking")
        #expect(m.covered)
        #expect(m.observed(.unlocked, nowMs: now + 1).isEmpty)
        let done = m.observed(.locked, nowMs: now + 2)
        #expect(done.first == .uncover)
        #expect(done.contains(.reply(connection, "ENDED \(reason)")))
        #expect(done.contains(.close(connection)))
        #expect(m.phase == "idle" && !m.covered)
    }

    @Test func coversBeforeWakingAndAllowsThePluginOnlyOncePerGrant() {
        let m = machine()
        let effects = m.request(connection: 1, grant: grant(), console: .locked, nowMs: epoch + 200)
        #expect(effects.suffix(2) == [.cover, .wake])
        #expect(m.awaitingPlugin)
        #expect(m.pluginAsked(nowMs: epoch + 300).last == .answerPlugin(true))
        #expect(!m.awaitingPlugin)
        #expect(m.pluginAsked(nowMs: epoch + 310).last == .answerPlugin(false))
    }

    @Test func deniesThePluginWithoutAGrantOrAfterTheArmWindow() {
        let m = machine()
        #expect(m.pluginAsked(nowMs: epoch + 1).last == .answerPlugin(false))
        _ = m.request(connection: 1, grant: grant(), console: .locked, nowMs: epoch + 200)
        #expect(m.pluginAsked(nowMs: epoch + 200 + 5_000).last == .answerPlugin(false))
    }

    @Test func refusesReplayedExpiredBusyUnlockedAndDisabledRequestsWithoutCovering() {
        let m = machine()
        #expect(m.request(connection: 1, grant: grant(), console: .unlocked, nowMs: epoch + 200).contains(.reply(1, "DENY not-locked")))
        #expect(m.request(connection: 2, grant: grant(), console: .locked, nowMs: epoch + 300).contains(.reply(2, "DENY replayed")))
        #expect(m.request(connection: 3, grant: grant(nonce: nonce(3)), console: .locked, nowMs: epoch + 20_000).contains(.reply(3, "DENY expired")))
        m.unavailable = "disabled"
        #expect(m.request(connection: 4, grant: grant(nonce: nonce(4)), console: .locked, nowMs: epoch + 300) == [.audit("refuse connection=4 reason=disabled"), .reply(4, "DENY disabled"), .close(4)])
        m.unavailable = nil
        _ = m.request(connection: 5, grant: grant(nonce: nonce(5)), console: .locked, nowMs: epoch + 300)
        #expect(m.request(connection: 6, grant: grant(nonce: nonce(6)), console: .locked, nowMs: epoch + 300).contains(.reply(6, "DENY busy")))
        #expect(m.phase == "unlocking")
    }

    @Test func anotherTurnJoinsTheLeaseOnlyWithItsOwnFreshGrantOnTheSameConnection() {
        let m = machine()
        unlocked(m)
        #expect(m.request(connection: 7, grant: grant(turn: "session-2.1", nonce: nonce(77)), console: .unlocked, nowMs: epoch + 400).last == .reply(7, "JOINED"))
        #expect(m.request(connection: 7, grant: grant(turn: "session-2.1", nonce: nonce(77)), console: .unlocked, nowMs: epoch + 500) == [.audit("refuse connection=7 reason=replayed"), .reply(7, "DENY replayed")])
        #expect(m.request(connection: 8, grant: grant(nonce: nonce(88)), console: .unlocked, nowMs: epoch + 500).contains(.reply(8, "DENY busy")))
        #expect(m.phase == "active")
    }

    @Test func relocksWhenTheTurnEndsOrItsConnectionCloses() {
        for reason in ["task-end", "client-closed", "client-exited"] {
            let m = machine()
            unlocked(m)
            relocked(m, m.ended(connection: 7, reason: reason, nowMs: epoch + 1_000), reason: reason, at: epoch + 1_000)
        }
    }

    @Test func relocksOnPhysicalInputAndYieldsToThePersonAtTheMac() {
        let m = machine()
        unlocked(m)
        relocked(m, m.physicalInput(nowMs: epoch + 1_000, kind: "keyDown"), reason: "physical-input keyDown", at: epoch + 1_000)
        #expect(m.request(connection: 9, grant: grant(nonce: nonce(9), issued: epoch + 59_000), console: .locked, nowMs: epoch + 1_000 + 59_000).contains(.reply(9, "DENY user-present")))
        #expect(m.request(connection: 9, grant: grant(nonce: nonce(10), issued: epoch + 61_000), console: .locked, nowMs: epoch + 61_100).contains(.wake))
    }

    @Test func relocksWhenIdleButWaitsOutABusyAction() {
        let m = machine()
        unlocked(m)
        m.activity(connection: 7, busy: true, nowMs: epoch + 300)
        #expect(m.tick(nowMs: epoch + 300 + 60_000).isEmpty)
        m.activity(connection: 7, busy: false, nowMs: epoch + 70_000)
        #expect(m.tick(nowMs: epoch + 70_000 + 14_999).isEmpty)
        relocked(m, m.tick(nowMs: epoch + 70_000 + 15_000), reason: "idle", at: epoch + 85_000)
    }

    @Test func anUnlockedOrJoinedLeaseIsBusyUntilTheGatewaySaysIdle() {
        let m = machine()
        unlocked(m)
        #expect(m.tick(nowMs: epoch + 220 + 60_000).isEmpty)
        m.activity(connection: 7, busy: false, nowMs: epoch + 70_000)
        #expect(m.request(connection: 7, grant: grant(turn: "session-2.1", nonce: nonce(71), issued: epoch + 70_000), console: .unlocked, nowMs: epoch + 70_100).last == .reply(7, "JOINED"))
        #expect(m.tick(nowMs: epoch + 70_100 + 60_000).isEmpty)
    }

    @Test func relocksAHungBusyActionAndEveryLeaseAtTheCap() {
        let m = machine()
        unlocked(m)
        m.activity(connection: 7, busy: true, nowMs: epoch + 300)
        relocked(m, m.tick(nowMs: epoch + 300 + 130_000), reason: "idle", at: epoch + 130_300)
        let capped = machine()
        unlocked(capped)
        for step in stride(from: Int64(10_000), to: 600_000, by: 10_000) {
            capped.activity(connection: 7, busy: false, nowMs: epoch + 200 + step)
            #expect(capped.tick(nowMs: epoch + 200 + step).isEmpty)
        }
        relocked(capped, capped.tick(nowMs: epoch + 200 + 600_000), reason: "cap", at: epoch + 600_200)
    }

    @Test func endsWhenTheMacLocksOrSleepsUnderTheLease() {
        let m = machine()
        unlocked(m)
        relocked(m, m.observed(.asleep, nowMs: epoch + 2_000), reason: "locked-externally", at: epoch + 2_000)
    }

    @Test func anUnlockThatNeverHappensEndsCoveredAndLocked() {
        let m = machine()
        _ = m.request(connection: 3, grant: grant(), console: .locked, nowMs: epoch + 200)
        #expect(m.observed(.locked, nowMs: epoch + 4_000).isEmpty)
        relocked(m, m.observed(.locked, nowMs: epoch + 5_200), reason: "unlock-timeout", connection: 3, at: epoch + 5_200)
    }

    @Test func retriesTheRelockUntilTheConsoleIsLockedAndOnlyThenUncovers() {
        let m = machine()
        unlocked(m)
        _ = m.stop("sigterm", nowMs: epoch + 1_000)
        #expect(m.observed(.unlocked, nowMs: epoch + 1_100).isEmpty)
        #expect(m.observed(.unlocked, nowMs: epoch + 1_250) == [.audit("relock retry id=1"), .relock])
        #expect(m.observed(.asleep, nowMs: epoch + 1_300).isEmpty)
        #expect(m.covered)
        #expect(m.observed(.locked, nowMs: epoch + 1_400).first == .uncover)
    }

    @Test func aNewGrantWhileLockedSettlesTheLeaseTheLockEndedInsteadOfRefusingBusy() {
        let m = machine()
        unlocked(m)
        let effects = m.request(connection: 8, grant: grant(nonce: nonce(8)), console: .locked, nowMs: epoch + 2_000)
        #expect(effects.contains(.reply(7, "ENDED locked-externally")) && effects.contains(.close(7)))
        #expect(effects.suffix(2) == [.cover, .wake])
        #expect(m.phase == "unlocking")
    }

    @Test func refusesWhileSomeoneUsedTheMacSinceTheLastRelockButNotForTronsOwnEvents() {
        let m = machine()
        #expect(m.request(connection: 1, grant: grant(nonce: nonce(1)), console: .locked, hidIdleMs: 2_000, nowMs: epoch + 200).contains(.reply(1, "DENY user-present")))
        #expect(!m.covered)
        unlocked(m, connection: 2, at: epoch + 10_000)
        _ = m.ended(connection: 2, reason: "task-end", nowMs: epoch + 11_000)
        _ = m.observed(.locked, nowMs: epoch + 11_100)
        #expect(m.request(connection: 3, grant: grant(nonce: nonce(3), issued: epoch + 11_500), console: .locked, hidIdleMs: 1_000, nowMs: epoch + 11_600).suffix(2) == [.cover, .wake])
        _ = m.ended(connection: 3, reason: "task-end", nowMs: epoch + 11_700)
        _ = m.observed(.locked, nowMs: epoch + 11_800)
        #expect(m.request(connection: 4, grant: grant(nonce: nonce(4), issued: epoch + 14_000), console: .locked, hidIdleMs: 1_000, nowMs: epoch + 14_100).contains(.reply(4, "DENY user-present")))
    }

    @Test func aBrokerRestartedAfterACrashedLeaseDoesNotMistakeTheDeadBrokersWakeKeysForTheUser() {
        let fresh = machine()
        #expect(fresh.request(connection: 1, grant: grant(nonce: nonce(1)), console: .locked, hidIdleMs: 3_000, nowMs: epoch + 200).contains(.reply(1, "DENY user-present")))
        let recovered = machine()
        recovered.recoveredLease(nowMs: epoch + 150)
        #expect(recovered.request(connection: 1, grant: grant(nonce: nonce(1)), console: .locked, hidIdleMs: 3_000, nowMs: epoch + 200).suffix(2) == [.cover, .wake])
    }

    @Test func anUnlockThatTimesOutBacksOffForAMinuteThenTriesAgain() {
        let m = machine()
        _ = m.request(connection: 3, grant: grant(), console: .locked, nowMs: epoch + 200)
        _ = m.observed(.locked, nowMs: epoch + 5_200)
        _ = m.observed(.locked, nowMs: epoch + 5_300)
        #expect(m.request(connection: 4, grant: grant(nonce: nonce(4), issued: epoch + 5_400), console: .locked, nowMs: epoch + 5_500).contains(.reply(4, "DENY unlock-failing")))
        #expect(m.request(connection: 5, grant: grant(nonce: nonce(5), issued: epoch + 65_300), console: .locked, nowMs: epoch + 65_400).suffix(2) == [.cover, .wake])
    }

    @Test func aGrantOnTheConnectionWhoseLeaseTheLockEndedIsNotAdmittedOnAClosingConnection() {
        let m = machine()
        unlocked(m)
        let effects = m.request(connection: 7, grant: grant(nonce: nonce(70)), console: .locked, nowMs: epoch + 2_000)
        #expect(effects.contains(.reply(7, "ENDED locked-externally")) && effects.contains(.close(7)))
        #expect(!effects.contains(.wake))
        #expect(m.phase == "idle" && !m.covered)
    }

    @Test func reportsUnlockedOnlyOnceTheLockScreenWindowsHaveLeftTheScreen() {
        let m = machine()
        _ = m.request(connection: 7, grant: grant(), console: .locked, nowMs: epoch + 200)
        _ = m.pluginAsked(nowMs: epoch + 210)
        #expect(m.observed(.revealing, nowMs: epoch + 700).isEmpty)
        #expect(m.phase == "unlocking")
        #expect(m.observed(.unlocked, nowMs: epoch + 1_200).contains(.reply(7, "UNLOCKED")))
        let stuck = machine()
        _ = stuck.request(connection: 3, grant: grant(), console: .locked, nowMs: epoch + 200)
        _ = stuck.pluginAsked(nowMs: epoch + 210)
        relocked(stuck, stuck.observed(.revealing, nowMs: epoch + 5_200), reason: "unlock-timeout", connection: 3, at: epoch + 5_200)
    }

    @Test func aRevealingLockScreenNeitherEndsAnActiveLeaseNorCountsAsRelocked() {
        let m = machine()
        unlocked(m)
        #expect(m.observed(.revealing, nowMs: epoch + 1_000).isEmpty)
        #expect(m.phase == "active")
        _ = m.stop("sigterm", nowMs: epoch + 2_000)
        #expect(m.observed(.revealing, nowMs: epoch + 2_100).isEmpty)
        #expect(m.covered)
    }

    @Test func aStaleConnectionCannotEndAnotherLease() {
        let m = machine()
        unlocked(m)
        #expect(m.ended(connection: 99, reason: "client-closed", nowMs: epoch + 500).isEmpty)
        #expect(m.phase == "active")
    }
}

@Suite struct ConsoleTests {
    private let lockScreen: [[String: Any]] = [["kCGWindowOwnerName": "loginwindow", "kCGWindowLayer": NSNumber(value: 2004), "kCGWindowAlpha": NSNumber(value: 1)],
                                               ["kCGWindowOwnerName": "loginwindow", "kCGWindowLayer": NSNumber(value: 2001), "kCGWindowAlpha": NSNumber(value: 0.4)]]

    @Test func theFadingLockScreenIsRevealingNotUnlocked() {
        #expect(Console(screenLocked: true, displayAsleep: false, windows: lockScreen) == .locked)
        #expect(Console(screenLocked: false, displayAsleep: false, windows: lockScreen) == .revealing)
        #expect(Console(screenLocked: false, displayAsleep: true, windows: []) == .asleep)
        let desktop: [[String: Any]] = [["kCGWindowOwnerName": "loginwindow", "kCGWindowLayer": NSNumber(value: 8), "kCGWindowAlpha": NSNumber(value: 1)],
                                        ["kCGWindowOwnerName": "loginwindow", "kCGWindowLayer": NSNumber(value: 2004), "kCGWindowAlpha": NSNumber(value: 0)],
                                        ["kCGWindowOwnerName": "Dock", "kCGWindowLayer": NSNumber(value: 2004), "kCGWindowAlpha": NSNumber(value: 1)]]
        #expect(Console(screenLocked: false, displayAsleep: false, windows: desktop) == .unlocked)
    }
}

@Suite struct InvocationTests {
    @Test func onlyTheLaunchdJobAndTheWatchdogStart() {
        #expect(Invocation(arguments: ["tron-locked-use"], launchdJob: "com.tron.locked-use") == .broker)
        #expect(Invocation(arguments: ["tron-locked-use", "watchdog"], launchdJob: nil) == .watchdog)
        #expect(Invocation(arguments: ["tron-locked-use"], launchdJob: nil) == nil)
        #expect(Invocation(arguments: ["tron-locked-use"], launchdJob: "com.apple.Terminal") == nil)
        for extra in [["--help"], ["-h"], ["status"], ["watchdog", "x"], [""]] {
            #expect(Invocation(arguments: ["tron-locked-use"] + extra, launchdJob: "com.tron.locked-use") == nil, "\(extra)")
        }
    }
}
