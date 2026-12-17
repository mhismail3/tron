import Foundation
import UIKit
import XCTest

final class RealGatewayPairAndChatUITests: XCTestCase {
    private let prompt = "Fixture journey: verify the real Gateway round trip\n"
        + (1...18).map { "Continuity anchor line \($0): keep this conversation visible." }.joined(separator: "\n")
    private let replyPrefix = "Streaming response starts now"
    private let replyCompletion = "Detached response complete"

    override func tearDown() {
        MainActor.assumeIsolated(RealGatewayUIHost.resetHostedAppState)
        super.tearDown()
    }

    @MainActor
    func testHomeStatusShowsHostPressureAndWorkers() throws {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let app = launchApp()
        defer { app.terminate() }
        open(fixture.invitationLink())
        completeFirstRunSetup(app, inWorkspace: fixture.workspace)
        let home = app.buttons["dashboard.menu"]
        XCTAssertTrue(waitForHittable(home, timeout: 90), app.debugDescription)
        home.tap()
        let manage = app.buttons["session-context-button"]
        XCTAssertTrue(waitForEnabled(manage, timeout: 60), app.debugDescription)
        manage.tap()
        let workers = app.descendants(matching: .any)["home-manage-workers"]
        XCTAssertTrue(workers.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertEqual(workers.label, "0 workers")
        XCTAssertTrue(["normal", "elevated", "critical"].contains { (workers.value as? String) == "Host pressure \($0)" }, String(describing: workers.value))
        keepScreenshot(app, name: "931-real-gateway-home-host-status")
    }

    @MainActor
    func testInvitationLinkPairsCompletesSetupStreamsAndReconnectsAfterBackground() throws {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let app = launchApp()
        defer { app.terminate() }
        open(fixture.invitationLink())
        completeFirstRunSetup(app, inWorkspace: fixture.workspace)
        XCTAssertTrue(
            waitForHittable(app.buttons["dashboard.menu"], timeout: 90),
            "the invitation link and setup did not reach the dashboard: \(app.debugDescription)"
        )
        createSession(app, inWorkspace: fixture.workspace)

        let composer = app.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 60), app.debugDescription)
        composer.tap()
        composer.typeText(prompt)
        let send = app.buttons["Send message"]
        XCTAssertTrue(send.waitForExistence(timeout: 60), "the send control never appeared: \(app.debugDescription)")
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "the composer never accepted the prompt: \(app.debugDescription)")
        send.tap()

        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", prompt)).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 60), "the sent prompt is not in the transcript: \(app.debugDescription)")

        var observations: [String] = []
        let deadline = Date().addingTimeInterval(180)
        while Date() < deadline {
            let completed = assistantReply(app, containing: replyPrefix)
            let element = completed.exists ? completed
                : app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", replyPrefix)).firstMatch
            if element.exists, !element.label.isEmpty, element.label != observations.last {
                observations.append(element.label)
            }
            if observations.last?.contains(replyCompletion) == true { break }
            Thread.sleep(forTimeInterval: 0.25)
        }
        let trace = XCTAttachment(string: observations.joined(separator: "\n---\n"))
        trace.name = "424-real-ui-streamed-reply-observations"
        trace.lifetime = .keepAlways
        add(trace)
        XCTAssertTrue(
            observations.last?.contains(replyCompletion) == true,
            "the fixture's streamed reply never completed; observed: \(observations)"
        )
        keepScreenshot(app, name: "424-real-ui-pair-prompt-streamed-reply")

        let sameRouteReply = assistantReply(app, containing: replyCompletion)
        composer.tap()
        var unsentDraft = "Unsent recovery draft: keep every word and the keyboard."
        composer.typeText(unsentDraft)
        XCTAssertEqual(composer.value as? String, unsentDraft,
                       "the retained route must expose the complete unsent draft")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10),
                      "the composer keyboard must be present before transport retirement")
        let replyFrameBeforeLoss = sameRouteReply.frame
        let composerFrameBeforeLoss = composer.frame
        try setProxyMode(fixture, mode: "blackhole")
        defer { try? setProxyMode(fixture, mode: "pass") }
        XCTAssertTrue(app.staticTexts["Gateway connection unavailable"].waitForExistence(timeout: 60),
                      "the real transport did not retire: \(app.debugDescription)")
        XCTAssertTrue(sameRouteReply.exists, "connection retirement removed the mounted transcript")
        XCTAssertEqual(composer.value as? String, unsentDraft,
                       "transport retirement must preserve the entire unsent draft")
        XCTAssertTrue(app.keyboards.firstMatch.exists,
                      "transport retirement must not dismiss the active composer keyboard")
        keepScreenshot(app, name: "393-simulator-same-route-transport-retired")
        let transientNotice = app.descendants(matching: .any).matching(identifier: "in-app-notice-card").firstMatch
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: transientNotice
        )], timeout: 20), .completed)
        keepScreenshot(app, name: "393-simulator-retained-after-transient-notice")
        let waitingStatus = recoveryStatus(app, "Waiting for connection")
        XCTAssertTrue(waitingStatus.isHittable,
                      "the mounted chat must keep its visible lifecycle reason after the transient notice expires")
        assertRecoveryInChrome(app, status: waitingStatus)
        XCTAssertTrue(sameRouteReply.isHittable, "recovery must not cover the retained reply")
        try setProxyMode(fixture, mode: "pass")
        try setProxyMode(fixture, mode: "hold-open")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(waitForBackground(app, timeout: 60))
        app.activate()
        XCTAssertTrue(waitForForeground(app, timeout: 90))
        try setProxyMode(fixture, mode: "await-intercepted")
        keepScreenshot(app, name: "393-simulator-same-route-reopen-held")
        XCTAssertTrue(sameRouteReply.exists,
                      "subscription replacement discarded the same-session transcript")
        XCTAssertFalse(app.otherElements["Opening conversation"].exists,
                       "a retained conversation must not be hidden by the full opening surface")
        XCTAssertEqual(sameRouteReply.frame.minY, replyFrameBeforeLoss.minY, accuracy: 3,
                       "the pinned transcript moved while its replacement open was held")
        XCTAssertEqual(composer.value as? String, unsentDraft,
                       "the replacement open must preserve the full draft")
        XCTAssertTrue(app.keyboards.firstMatch.exists,
                      "the held replacement open must preserve the active composer keyboard")
        XCTAssertEqual(composer.frame.minY, composerFrameBeforeLoss.minY, accuracy: 3)
        XCTAssertEqual(composer.frame.height, composerFrameBeforeLoss.height, accuracy: 3)
        app.typeText(" Still editing.")
        unsentDraft += " Still editing."
        XCTAssertEqual(composer.value as? String, unsentDraft)
        try setProxyMode(fixture, mode: "pass")
        XCTAssertTrue(sameRouteReply.waitForExistence(timeout: 60))
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "replacement authority did not become ready")
        XCTAssertFalse(waitingStatus.exists, "the replacement connection left its recovery status behind")

        XCUIDevice.shared.press(.home)
        XCTAssertTrue(waitForBackground(app, timeout: 60))
        app.activate()
        XCTAssertTrue(waitForForeground(app, timeout: 90))
        let quietForegroundUntil = Date().addingTimeInterval(4)
        while Date() < quietForegroundUntil {
            if waitingStatus.exists {
                keepScreenshot(app, name: "878-simulator-fast-foreground-flashed-recovery")
                XCTFail("an ordinary foreground reconnect showed connection recovery")
                break
            }
            Thread.sleep(forTimeInterval: 0.1)
        }
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "the ordinary foreground did not reconnect")
        keepScreenshot(app, name: "878-simulator-fast-foreground-quiet")
        XCTAssertTrue(sameRouteReply.isHittable)
        XCTAssertEqual(composer.value as? String, unsentDraft)
        XCTAssertTrue(app.keyboards.firstMatch.exists,
                      "an ordinary foreground must preserve the active composer keyboard")

        let replyFrameBeforeForeground = sameRouteReply.frame
        try setProxyMode(fixture, mode: "hold-hello")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(waitForBackground(app, timeout: 60))
        let activationRequestedAt = Date()
        app.activate()
        XCTAssertTrue(waitForForeground(app, timeout: 90))
        let insideGrace = Date().timeIntervalSince(activationRequestedAt)
        let shownInsideGrace = waitingStatus.exists
        keepScreenshot(app, name: "878-simulator-foreground-handshake-held")
        let graceWindow = XCTAttachment(string: "checkedAfter=\(insideGrace)s shown=\(shownInsideGrace)")
        graceWindow.name = "878-foreground-grace-window"
        graceWindow.lifetime = .keepAlways
        add(graceWindow)
        if insideGrace < 1.8 {
            XCTAssertFalse(shownInsideGrace,
                           "recovery appeared \(insideGrace)s into an ordinary foreground reconnect")
        }
        try setProxyMode(fixture, mode: "await-intercepted")
        XCTAssertTrue(waitingStatus.waitForExistence(timeout: 30),
                      "a held foreground reconnect never named the delay: \(app.debugDescription)")
        let statusAppearedAfter = Date().timeIntervalSince(activationRequestedAt)
        XCTAssertGreaterThanOrEqual(statusAppearedAfter, 2,
                                    "recovery appeared before the reconnect outlived the recovery grace")
        XCTAssertFalse(app.staticTexts["Gateway connection unavailable"].exists,
                       "a slow foreground reconnect that has not failed showed the unavailable notice (#2796)")
        keepScreenshot(app, name: "878-simulator-delayed-foreground-status")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: transientNotice
        )], timeout: 20), .completed)
        keepScreenshot(app, name: "878-simulator-delayed-foreground-status-persistent")
        assertRecoveryInChrome(app, status: waitingStatus)
        XCTAssertTrue(sameRouteReply.isHittable, "delayed-connection status covered the retained reply")
        XCTAssertEqual(sameRouteReply.frame.minY, replyFrameBeforeForeground.minY, accuracy: 3,
                       "delayed-connection status moved the pinned transcript")
        XCTAssertEqual(composer.value as? String, unsentDraft)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        try setProxyMode(fixture, mode: "pass")
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "the delayed reconnect did not finish without Retry")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: waitingStatus
        )], timeout: 30), .completed, "a finished reconnect left its recovery status behind")
        XCTAssertEqual(composer.value as? String, unsentDraft)

        try setProxyMode(fixture, mode: "reject-open")
        try setProxyMode(fixture, mode: "close", code: 1012)
        try setProxyMode(fixture, mode: "await-intercepted")
        let unavailableStatus = recoveryStatus(app, "Conversation unavailable")
        XCTAssertTrue(unavailableStatus.waitForExistence(timeout: 30),
                      "a Gateway rejection must leave a persistent failure beside retained rows")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: transientNotice
        )], timeout: 30), .completed,
                       "the transient catch-up notice must retire before qualifying persistent failure")
        keepScreenshot(app, name: "393-simulator-persistent-gateway-failure")
        XCTAssertTrue(unavailableStatus.isHittable)
        assertRecoveryInChrome(app, status: unavailableStatus)
        XCTAssertTrue(sameRouteReply.isHittable, "Gateway failure covered the retained transcript")
        XCTAssertEqual(composer.value as? String, unsentDraft)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        XCTAssertFalse(app.otherElements["Opening conversation"].exists)
        try setProxyMode(fixture, mode: "pass")
        XCTAssertTrue(waitForHittable(unavailableStatus, timeout: 10))
        unavailableStatus.tap()
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "explicit retry did not restore command authority")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: unavailableStatus
        )], timeout: 30), .completed, "a successful Retry left its failure status behind")

        let transcriptScroll = app.scrollViews.containing(
            NSPredicate(format: "label CONTAINS %@", "real Gateway round trip")
        ).firstMatch
        XCTAssertTrue(transcriptScroll.exists)
        let readerStart = transcriptScroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let readerEnd = transcriptScroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.48))
        readerStart.press(forDuration: 0.1, thenDragTo: readerEnd)
        readerStart.press(forDuration: 0.1, thenDragTo: readerEnd)
        keepScreenshot(app, name: "393-simulator-reader-detaches")
        XCTAssertTrue(app.buttons["Catch up"].waitForExistence(timeout: 10),
                      "the reader did not leave the pinned tail: \(app.debugDescription)")
        XCTAssertTrue(sent.isHittable)
        let anchorFrame = sent.frame
        let rowsBeforeLoss = transcriptRows(app)
        try setProxyMode(fixture, mode: "blackhole")
        XCTAssertTrue(waitingStatus.waitForExistence(timeout: 60))
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: transientNotice
        )], timeout: 20), .completed)
        keepScreenshot(app, name: "878-simulator-anchored-reader-persistent-recovery")
        let movedRows = changedPixelFraction(rowsBeforeLoss, transcriptRows(app))
        XCTAssertLessThan(movedRows, 0.01,
                          "transport retirement moved the anchored reader (\(movedRows) of its rows changed)")
        try setProxyMode(fixture, mode: "pass")
        try setProxyMode(fixture, mode: "hold-open")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(waitForBackground(app, timeout: 60))
        app.activate()
        XCTAssertTrue(waitForForeground(app, timeout: 90))
        try setProxyMode(fixture, mode: "await-intercepted")
        keepScreenshot(app, name: "393-simulator-anchored-replacement-held")
        XCTAssertTrue(sent.isHittable)
        XCTAssertEqual(sent.frame.minY, anchorFrame.minY, accuracy: 3,
                       "replacement open repinned the anchored reader")
        XCTAssertEqual(composer.value as? String, unsentDraft)
        XCTAssertFalse(app.otherElements["Opening conversation"].exists)
        try setProxyMode(fixture, mode: "replace-held-open")
        try setProxyMode(fixture, mode: "await-intercepted")
        keepScreenshot(app, name: "393-simulator-replacement-transport-open-held")
        XCTAssertTrue(sent.isHittable)
        XCTAssertEqual(sent.frame.minY, anchorFrame.minY, accuracy: 3)
        XCTAssertFalse(unavailableStatus.exists)
        XCTAssertFalse(app.otherElements["Opening conversation"].exists)
        try setProxyMode(fixture, mode: "pass")
        XCTAssertTrue(waitForEnabled(send, timeout: 60))
        XCTAssertEqual(sent.frame.minY, anchorFrame.minY, accuracy: 3)
        XCTAssertEqual(composer.value as? String, unsentDraft)
        XCTAssertFalse(app.staticTexts["Conversation unavailable"].exists)
        XCTAssertTrue(app.buttons["Catch up"].exists)
        app.buttons["Catch up"].tap()
        XCTAssertTrue(waitForHittable(sameRouteReply, timeout: 30))

        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitForBackground(app, timeout: 60),
            "the app never reached a background session: \(app.state.rawValue)"
        )
        app.activate()
        XCTAssertTrue(
            waitForForeground(app, timeout: 90),
            "the app never returned to the foreground: \(app.state.rawValue)"
        )
        XCTAssertTrue(
            sent.waitForExistence(timeout: 90),
            "the prompt left the transcript across background/foreground: \(app.debugDescription)"
        )
        XCTAssertTrue(
            assistantReply(app, containing: replyCompletion)
                .waitForExistence(timeout: 90),
            "the reply left the transcript across background/foreground: \(app.debugDescription)"
        )
        keepScreenshot(app, name: "424-real-ui-conversation-after-background")

        app.buttons["Back"].tap()
        let sessionRow = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "session-row-")
        ).firstMatch
        XCTAssertTrue(waitForHittable(sessionRow, timeout: 60), app.debugDescription)
        try setProxyMode(fixture, mode: "blackhole")
        defer { try? setProxyMode(fixture, mode: "pass") }
        sessionRow.tap()
        let opening = app.otherElements["Opening conversation"]
        XCTAssertTrue(opening.waitForExistence(timeout: 15),
                      "the session row did not mount a fresh opening: \(app.debugDescription)")
        XCTAssertTrue(
            app.staticTexts["Gateway connection unavailable"].waitForExistence(timeout: 60),
            "the real connection loss was not surfaced: \(app.debugDescription)"
        )
        let retry = app.buttons["Retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 60),
                      "the interrupted open did not expose recovery: \(app.debugDescription)")
        keepScreenshot(app, name: "393-simulator-interrupted-open-before-retry")
        let bridgesBeforeRetry = try proxyCount(fixture, "bridgesOpened")
        retry.tap()
        XCTAssertTrue(try waitForProxyCount(fixture, "bridgesOpened", above: bridgesBeforeRetry, timeout: 90),
                      "Retry while disconnected never attempted a replacement connection")
        keepScreenshot(app, name: "393-simulator-disconnected-retry")
        XCTAssertFalse(opening.exists,
                       "Retry while disconnected must not replace recovery with an opening spinner")
        XCTAssertTrue(app.staticTexts["Waiting for connection"].exists)
        try setProxyMode(fixture, mode: "pass")
        let retainedReply = assistantReply(app, containing: replyCompletion)
        XCTAssertTrue(retainedReply.waitForExistence(timeout: 60),
                      "the waiting route did not resume without another tap: \(app.debugDescription)")
        XCTAssertFalse(app.staticTexts["Waiting for connection"].exists)
        keepScreenshot(app, name: "393-simulator-reconnected-without-retry")

        app.terminate()
        let largeText = XCUIApplication()
        largeText.launchArguments = [
            "-ApplePersistenceIgnoreState", "YES",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
        ]
        largeText.launch()
        defer { largeText.terminate() }
        let largeRow = largeText.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "session-row-")
        ).firstMatch
        XCTAssertTrue(waitForHittable(largeRow, timeout: 90), largeText.debugDescription)
        largeRow.tap()
        let largeReply = assistantReply(largeText, containing: replyCompletion)
        XCTAssertTrue(largeReply.waitForExistence(timeout: 60), largeText.debugDescription)
        try setProxyMode(fixture, mode: "blackhole")
        let largeStatus = recoveryStatus(largeText, "Waiting for connection")
        XCTAssertTrue(largeStatus.waitForExistence(timeout: 90),
                      "transport loss at accessibility text size showed no recovery: \(largeText.debugDescription)")
        let largeNotice = largeText.descendants(matching: .any).matching(identifier: "in-app-notice-card").firstMatch
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: largeNotice
        )], timeout: 20), .completed)
        keepScreenshot(largeText, name: "878-simulator-accessibility-xxxl-recovery")
        assertRecoveryInChrome(largeText, status: largeStatus)
        XCTAssertEqual(largeStatus.value as? String, "This conversation will resume when the Mac reconnects.",
                       "VoiceOver must receive the full recovery explanation")
        try setProxyMode(fixture, mode: "pass")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: largeStatus
        )], timeout: 90), .completed, "the large-text route did not reconnect on its own")
    }

    @MainActor
    func testAnsweringAskUserInReopenedRunningSessionKeepsTranscriptMounted() throws {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let firstRun = launchApp()
        open(fixture.invitationLink())
        completeFirstRunSetup(firstRun, inWorkspace: fixture.workspace)
        XCTAssertTrue(
            waitForHittable(firstRun.buttons["dashboard.menu"], timeout: 90),
            "the invitation link and setup did not reach the dashboard: \(firstRun.debugDescription)"
        )
        createSession(firstRun, inWorkspace: fixture.workspace)

        let composer = firstRun.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 60), firstRun.debugDescription)
        composer.tap()
        composer.typeText("Start the conversation.")
        let send = firstRun.buttons["Send message"]
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "the composer never accepted the prompt: \(firstRun.debugDescription)")
        send.tap()
        XCTAssertTrue(
            assistantReply(firstRun, containing: replyCompletion)
                .waitForExistence(timeout: 120),
            "the first turn never completed: \(firstRun.debugDescription)"
        )

        composer.tap()
        composer.typeText("Fixture ask journey: ask me where to deploy.")
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "the composer never accepted the ask prompt: \(firstRun.debugDescription)")
        send.tap()
        XCTAssertTrue(firstRun.buttons["Submit all answers"].waitForExistence(timeout: 90),
                      "the running agent's ask_user form never appeared: \(firstRun.debugDescription)")

        firstRun.terminate()
        let app = launchApp(resettingState: false, additionalArguments: ["--tron-hosted-hold-opening-tail"])
        defer { app.terminate() }
        let sessionRow = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "session-row-")
        ).firstMatch
        XCTAssertTrue(waitForHittable(sessionRow, timeout: 90), app.debugDescription)
        sessionRow.tap()
        let submit = app.buttons["Submit all answers"]
        XCTAssertTrue(waitForHittable(submit, timeout: 90),
                      "the reopened running session did not present its pending form: \(app.debugDescription)")

        let lifecycle = app.descendants(matching: .any)["chat.hosted.presentation-lifecycle"]
        XCTAssertTrue(lifecycle.waitForExistence(timeout: 30), app.debugDescription)
        let openedLifecycle = lifecycle.value as? String
        XCTAssertEqual(openedLifecycle, "attempts=1 ready-exits=0",
                       "the reopened route must reach ready in one opening before the form covers it")
        let prompt = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Fixture ask journey")).firstMatch
        XCTAssertTrue(prompt.exists, "the reopened transcript does not show the prompt: \(app.debugDescription)")
        keepScreenshot(app, name: "935-reopened-running-session-ask-user-form")

        app.buttons["Staging"].tap()
        XCTAssertTrue(waitForEnabled(submit, timeout: 30), "the form never admitted the answer: \(app.debugDescription)")
        submit.tap()
        XCTAssertTrue(waitForAbsence(submit, timeout: 60), "the answered form did not dismiss: \(app.debugDescription)")
        let reply = assistantReply(app, containing: "Ask journey answered")
        XCTAssertTrue(reply.waitForExistence(timeout: 90),
                      "the agent's reply to the answer never reached the transcript: \(app.debugDescription)")
        XCTAssertTrue(waitForHittable(reply, timeout: 30),
                      "the transcript left the tail after the answer: \(app.debugDescription)")
        keepScreenshot(app, name: "935-answered-ask-user-transcript-mounted")
        XCTAssertEqual(lifecycle.value as? String, openedLifecycle,
                       "answering the form reopened or re-revealed the mounted transcript")
        XCTAssertTrue(prompt.exists, "answering the form dropped the earlier transcript rows")
        XCTAssertFalse(app.otherElements["Opening conversation"].exists)
    }

    @MainActor
    func testMacReplacementRowAndProgressFollowTheJournal() throws {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let store = fixture.tronHome.deletingLastPathComponent().appending(path: ".tron-maintenance/replace")
        let operation = UUID().uuidString.lowercased()
        func writeJournal(state: String, current: String?, done: Int, failed: String? = nil) throws {
            let names = ["preflight", "build", "verify-signature", "drain-workers", "stop-gateway", "swap-app", "start", "verify", "finish"]
            let titles = ["Preflight", "Build signed app", "Verify signature", "Stop running workers", "Stop Gateway", "Swap app",
                          "Start new app", "Verify Gateway", "Finish"]
            let steps: [[String: Any]] = names.enumerated().map { index, name in
                let stepState = index < done ? "done" : name == current ? "running" : "pending"
                var step: [String: Any] = ["name": name, "title": titles[index], "state": stepState]
                if stepState == "done" { step["durationSeconds"] = 2.5; step["detail"] = "\(titles[index]) complete" }
                return step
            }
            let journal: [String: Any] = [
                "schema": 1, "kind": "tron-mac-replace", "id": operation, "path": "full",
                "reason": "Full signed build: the Gateway dependency lock changed", "state": state, "attempt": 1,
                "currentStep": current ?? NSNull(), "steps": steps, "workers": [], "error": NSNull(), "rollback": NSNull(),
                "logPath": store.appending(path: "\(operation)/journal.log").path,
            ]
            let directory = store.appending(path: operation)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try JSONSerialization.data(withJSONObject: journal).write(to: directory.appending(path: "journal.json"), options: .atomic)
            try JSONSerialization.data(withJSONObject: ["id": operation]).write(to: store.appending(path: "current.json"), options: .atomic)
        }
        try writeJournal(state: "running", current: "build", done: 1)
        defer { try? FileManager.default.removeItem(at: store) }

        let app = launchApp()
        defer { app.terminate() }
        open(fixture.invitationLink())
        completeFirstRunSetup(app, inWorkspace: fixture.workspace)
        XCTAssertTrue(waitForHittable(app.buttons["dashboard.menu"], timeout: 90), app.debugDescription)
        createSession(app, inWorkspace: fixture.workspace)
        openSettingsFromChat(app)
        let link = app.buttons["settings-link-Connections"]
        for _ in 0..<20 where !link.isHittable { app.swipeDown() }
        link.tap()

        let progress = app.buttons["Show Mac app replacement progress"]
        for _ in 0..<8 where !progress.isHittable { app.swipeUp() }
        XCTAssertTrue(progress.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Replace Mac App"].exists)
        XCTAssertTrue(app.staticTexts["Step 2 of 9 · Build signed app"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(app.staticTexts["Replace Mac App"].frame.minX, app.staticTexts["Rebuild iPhone App"].frame.minX, accuracy: 1,
                       "the replacement row aligns with the shared rebuild rows")
        keepScreenshot(app, name: "984-connections-row-running")

        progress.tap()
        XCTAssertTrue(app.staticTexts["Step 2 of 9"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Full signed build"].exists)
        keepScreenshot(app, name: "984-progress-running")

        try writeJournal(state: "running", current: "swap-app", done: 5)
        XCTAssertTrue(app.staticTexts["Step 6 of 9"].waitForExistence(timeout: 15), app.debugDescription)
        try writeJournal(state: "succeeded", current: nil, done: 9)
        XCTAssertTrue(app.staticTexts["Replaced"].waitForExistence(timeout: 15), app.debugDescription)
        keepScreenshot(app, name: "984-progress-succeeded")
        dismissTopSheet(app)

        let replace = app.buttons["Replace Mac app"]
        XCTAssertTrue(replace.waitForExistence(timeout: 15), app.debugDescription)
        keepScreenshot(app, name: "984-connections-row-settled")
    }

    @MainActor
    func testImageOnlySteerLeavesTheQueueOnceDelivered() throws {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let firstRun = launchApp()
        open(fixture.invitationLink())
        completeFirstRunSetup(firstRun, inWorkspace: fixture.workspace)
        XCTAssertTrue(waitForHittable(firstRun.buttons["dashboard.menu"], timeout: 90), firstRun.debugDescription)
        createSession(firstRun, inWorkspace: fixture.workspace)

        let composer = firstRun.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 60), firstRun.debugDescription)
        composer.tap()
        composer.typeText("Start the conversation.")
        let send = firstRun.buttons["Send message"]
        XCTAssertTrue(waitForEnabled(send, timeout: 60), firstRun.debugDescription)
        send.tap()
        XCTAssertTrue(
            assistantReply(firstRun, containing: replyCompletion)
                .waitForExistence(timeout: 120),
            "the first turn never completed: \(firstRun.debugDescription)"
        )

        composer.tap()
        composer.typeText("Fixture steer journey: wait for my photo.")
        XCTAssertTrue(waitForEnabled(send, timeout: 60), firstRun.debugDescription)
        send.tap()
        XCTAssertTrue(firstRun.buttons["Stop Tron"].waitForExistence(timeout: 60),
                      "the held turn never started: \(firstRun.debugDescription)")

        UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
        composer.tap()
        let paste = firstRun.menuItems["Paste"]
        for _ in 0..<3 where !paste.exists {
            composer.press(forDuration: 1.0)
        }
        XCTAssertTrue(paste.exists, "the composer edit menu offers Paste: \(firstRun.debugDescription)")
        paste.tap()
        XCTAssertTrue(waitForEnabled(send, timeout: 60), "the pasted photo never became sendable: \(firstRun.debugDescription)")
        send.tap()

        let queuedSteer = firstRun.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", "After the current turn")
        ).firstMatch
        XCTAssertTrue(queuedSteer.waitForExistence(timeout: 30),
                      "the photo was not queued as a steer: \(firstRun.debugDescription)")
        keepScreenshot(firstRun, name: "974-image-only-steer-queued")
        let delivered = assistantReply(firstRun, containing: "Steer journey saw the photo")
        XCTAssertTrue(delivered.waitForExistence(timeout: 120),
                      "the model never received the steered photo: \(firstRun.debugDescription)")
        XCTAssertTrue(waitForAbsence(queuedSteer, timeout: 30),
                      "the delivered photo is still shown as a queued steer: \(firstRun.debugDescription)")
        keepScreenshot(firstRun, name: "974-image-only-steer-delivered")

        firstRun.terminate()
        let app = launchApp(resettingState: false)
        defer { app.terminate() }
        let sessionRow = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "session-row-")).firstMatch
        XCTAssertTrue(waitForHittable(sessionRow, timeout: 90), app.debugDescription)
        sessionRow.tap()
        let reopenedReply = assistantReply(app, containing: "Steer journey saw the photo")
        XCTAssertTrue(reopenedReply.waitForExistence(timeout: 90),
                      "the reopened session does not show the delivered reply: \(app.debugDescription)")
        XCTAssertFalse(
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "After the current turn")).firstMatch
                .waitForExistence(timeout: 5),
            "the reopened session shows the delivered photo as a queued steer: \(app.debugDescription)"
        )
        keepScreenshot(app, name: "974-image-only-steer-reopened")
    }

    @MainActor
    func testWrongPairingCodeLinkIsRefusedAndThenTheFixtureLinkPairs() throws {
        continueAfterFailure = false
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let wrongCode = String(repeating: "0", count: fixture.code.count)
        let app = launchApp()
        defer { app.terminate() }
        open(fixture.invitationLink(code: wrongCode))
        let refusal = firstNoticeLabel(app, timeout: 60)
        XCTAssertEqual(
            refusal, "Pairing code is invalid",
            "the rejected invitation must report the Gateway's own failure"
        )
        keepScreenshot(app, name: "424-real-ui-wrong-pairing-code")

        open(fixture.invitationLink())
        XCTAssertTrue(
            app.buttons["Choose workspace"].waitForExistence(timeout: 90),
            "the fixture's own code must pair through the same link: \(app.debugDescription)"
        )
        keepScreenshot(app, name: "424-real-ui-accepted-code-pairs")
    }

    @MainActor
    func testForegroundAndReconnectKeepSheetsAndTheirContent() throws {
        continueAfterFailure = true
        let fixture = try RealGatewayUIFixture.fromEnvironment()
        let app = launchApp()
        defer { app.terminate() }
        open(fixture.invitationLink())
        completeFirstRunSetup(app, inWorkspace: fixture.workspace)
        XCTAssertTrue(waitForHittable(app.buttons["dashboard.menu"], timeout: 90), app.debugDescription)
        createSession(app, inWorkspace: fixture.workspace)

        let composer = app.textViews["Message input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 60), app.debugDescription)
        composer.tap()
        let draft = "Unsent draft 1073 survives every sheet round trip"
        composer.typeText(draft)
        XCTAssertEqual(composer.value as? String, draft)

        openSettingsFromChat(app)
        XCTAssertTrue(app.buttons["settings-done"].waitForExistence(timeout: 30), app.debugDescription)
        guard let macTerminal = hittableElement(app, identifier: "settings-mac-terminal", timeout: 30) else {
            return XCTFail("no Mac Terminal row: \(app.debugDescription)")
        }
        macTerminal.tap()
        let terminalTitle = app.descendants(matching: .any)["terminal-sheet-title"].firstMatch
        XCTAssertTrue(terminalTitle.waitForExistence(timeout: 30), app.debugDescription)
        let checking = app.staticTexts["Checking your Mac…"]
        XCTAssertTrue(waitForAbsence(checking, timeout: 60), app.debugDescription)
        let placeholder = app.descendants(matching: .any)["mac-terminal-placeholder"].firstMatch
        XCTAssertTrue(placeholder.waitForExistence(timeout: 30), app.debugDescription)
        let macTerminalText = visibleText(placeholder)
        keepScreenshot(app, name: "1073-mac-terminal-before")
        returnFromAnotherApp(app)
        assertStays(app, presented: terminalTitle, never: checking, "Mac Terminal after returning to the app")
        XCTAssertEqual(visibleText(placeholder), macTerminalText, "Mac Terminal reloaded after returning to the app")
        keepScreenshot(app, name: "1073-mac-terminal-after-return")
        dismissTopSheet(app)
        XCTAssertTrue(app.buttons["settings-done"].waitForExistence(timeout: 10), "closing Mac Terminal lost Settings: \(app.debugDescription)")

        guard let mcp = hittableElement(app, identifier: "settings-link-MCP Servers", timeout: 30) else {
            return XCTFail("no MCP Servers row: \(app.debugDescription)")
        }
        mcp.tap()
        let addServer = app.buttons["Add Server"]
        XCTAssertTrue(waitForEnabled(addServer, timeout: 60), app.debugDescription)
        addServer.tap()
        let name = app.textFields.matching(NSPredicate(format: "placeholderValue == %@", "For example, calendar")).firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 30), app.debugDescription)
        name.tap()
        name.typeText("draft-1073")
        returnFromAnotherApp(app)
        assertStays(app, presented: name, never: nil, "Add Server after returning to the app")
        XCTAssertEqual(name.value as? String, "draft-1073", "Add Server lost its draft after returning to the app")
        keepScreenshot(app, name: "1073-mcp-add-after-return")
        try forceReconnect(fixture)
        assertStays(app, presented: name, never: nil, "Add Server after reconnecting")
        XCTAssertEqual(name.value as? String, "draft-1073", "Add Server lost its draft after reconnecting")
        keepScreenshot(app, name: "1073-mcp-add-after-reconnect")
        name.typeText("\n")
        XCTAssertTrue(waitForAbsence(app.keyboards.firstMatch, timeout: 10),
                      "the keyboard's Done key did not end text entry: \(app.debugDescription)")
        XCTAssertEqual(name.value as? String, "draft-1073", "ending text entry lost the Add Server draft")
        let sheetTitle = app.staticTexts["Add MCP Server"]
        XCTAssertTrue(sheetTitle.waitForExistence(timeout: 10), app.debugDescription)
        let grabber = sheetTitle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        grabber.press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        XCTAssertTrue(waitForAbsence(name, timeout: 10), "Add Server did not close: \(app.debugDescription)")
        dismissTopSheet(app)
        dismissTopSheet(app)
        dismissTopSheet(app)

        XCTAssertTrue(composer.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertEqual(composer.value as? String, draft, "the unsent composer draft was lost")
    }

    @MainActor
    func returnFromAnotherApp(_ app: XCUIApplication) {
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        safari.activate()
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 20), "Safari did not become foreground")
        XCTAssertTrue(waitForBackground(app, timeout: 30), "Tron never reached the background")
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20), "Tron did not return to the foreground")
        safari.terminate()
    }

    @MainActor
    func forceReconnect(_ fixture: RealGatewayUIFixture) throws {
        let opened = try proxyCount(fixture, "bridgesOpened")
        try setProxyMode(fixture, mode: "blackhole")
        XCTAssertTrue(try waitForProxyCount(fixture, "bridgesOpened", above: opened, timeout: 90),
                      "the app never retired its blackholed connection")
        let hellos = try proxyCount(fixture, "forwardedHellos")
        try setProxyMode(fixture, mode: "pass")
        XCTAssertTrue(try waitForProxyCount(fixture, "forwardedHellos", above: hellos, timeout: 90),
                      "the app never completed a replacement connection")
    }

    @MainActor
    func proxyCount(_ fixture: RealGatewayUIFixture, _ key: String, timeout: TimeInterval = 15) throws -> Int {
        let token = try XCTUnwrap(ProcessInfo.processInfo.environment["TRON_E2E_PROXY_TOKEN"])
        var request = URLRequest(url: try XCTUnwrap(URL(string: "http://\(fixture.host):\(fixture.port)/_fixture/control")))
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-tron-fixture-token")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["mode": "link-stats"])
        let received = ProxyResponse()
        let completed = expectation(description: "fixture proxy link-stats")
        URLSession.shared.dataTask(with: request) { data, _, _ in
            received.data = data
            completed.fulfill()
        }.resume()
        wait(for: [completed], timeout: timeout)
        let stats = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(received.data)) as? [String: Any])
        return try XCTUnwrap(stats[key] as? Int, "link-stats has no \(key)")
    }

    @MainActor
    func waitForProxyCount(_ fixture: RealGatewayUIFixture, _ key: String, above baseline: Int,
                           timeout: TimeInterval) throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if try proxyCount(fixture, key) > baseline { return true }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline
        return false
    }

    @MainActor
    private func assertStays(_ app: XCUIApplication, presented: XCUIElement, never reload: XCUIElement?,
                             _ what: String, seconds: TimeInterval = 6, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(seconds)
        var gaps = 0, reloads = 0
        while Date() < deadline {
            if !presented.exists { gaps += 1 }
            if reload?.exists == true { reloads += 1 }
            Thread.sleep(forTimeInterval: 0.05)
        }
        XCTAssertEqual(gaps, 0, "\(what) closed or re-presented (\(gaps) samples without it)", file: file, line: line)
        XCTAssertEqual(reloads, 0, "\(what) reloaded (\(reloads) samples showed its loading state)", file: file, line: line)
    }

    @MainActor
    private func visibleText(_ element: XCUIElement) -> String {
        element.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: "|")
    }

    @MainActor
    func revealBelowNavigationBar(_ app: XCUIApplication, _ element: XCUIElement) {
        for _ in 0..<40 {
            let bar = app.navigationBars.allElementsBoundByIndex.last
            if element.isHittable, element.frame.minY >= (bar?.frame.maxY ?? 0) { return }
            if element.exists && element.frame.minY < (bar?.frame.maxY ?? 0) {
                app.swipeDown()
            } else {
                app.swipeUp()
            }
        }
    }

    @MainActor
    func revealedElement(_ app: XCUIApplication, where predicate: NSPredicate, timeout: TimeInterval = 20) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        var swipes = 0
        repeat {
            let candidates = app.descendants(matching: .any).matching(predicate)
            for index in 0..<min(candidates.count, 16) where candidates.element(boundBy: index).isHittable {
                return candidates.element(boundBy: index)
            }
            if swipes < 30 {
                app.swipeUp()
                swipes += 1
            }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline
        return nil
    }

    @MainActor
    private func hittableElement(_ app: XCUIApplication, identifier: String, timeout: TimeInterval = 20) -> XCUIElement? {
        revealedElement(app, where: NSPredicate(format: "identifier == %@", identifier), timeout: timeout)
    }

    @MainActor
    func openSettingsFromChat(_ app: XCUIApplication) {
        let ring = app.otherElements["chat.top-bar"].buttons["session-context-button"]
        XCTAssertTrue(waitForEnabled(ring, timeout: 60), app.debugDescription)
        ring.tap()
        guard let settings = hittableElement(app, identifier: "manage-session-settings", timeout: 30) else {
            return XCTFail("no All Settings row in Manage Session: \(app.debugDescription)")
        }
        settings.tap()
    }

    @MainActor
    func dismissTopSheet(_ app: XCUIApplication) {
        guard let done = revealedElement(app, where: NSPredicate(format: "label == %@", "Done"), timeout: 10) else {
            XCTFail("no hittable Done control to dismiss the presented sheet: \(app.debugDescription)")
            return
        }
        done.tap()
    }

    @MainActor
    func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if condition() { return true }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline
        return condition()
    }

    @MainActor
    func launchApp(resettingState: Bool = true, additionalArguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = (resettingState ? ["--tron-reset-ui-test-state"] : []) + [
            "-ApplePersistenceIgnoreState",
            "YES",
        ] + additionalArguments
        app.launch()
        return app
    }

    @MainActor
    func completeFirstRunSetup(_ app: XCUIApplication, inWorkspace workspace: String) {
        let choose = app.buttons["Choose workspace"]
        XCTAssertTrue(
            choose.waitForExistence(timeout: 90),
            "the setup sheet never reached its workspace step: \(app.debugDescription)"
        )
        choose.tap()
        let folderName = workspace.split(separator: "/").last.map(String.init) ?? workspace
        let folder = app.buttons.matching(NSPredicate(format: "label == %@", folderName)).firstMatch
        XCTAssertTrue(
            folder.waitForExistence(timeout: 60),
            "the folder browser never listed \(workspace): \(app.debugDescription)"
        )
        folder.tap()
        let useCurrentFolder = app.buttons["Use current folder"]
        XCTAssertTrue(
            waitForEnabled(useCurrentFolder, timeout: 60),
            "the folder browser never admitted \(workspace): \(app.debugDescription)"
        )
        useCurrentFolder.tap()
        XCTAssertTrue(
            app.buttons["Change workspace"].waitForExistence(timeout: 30),
            "the setup sheet did not take the chosen workspace: \(app.debugDescription)"
        )
        if app.buttons["Open Without Resources"].waitForExistence(timeout: 10) {
            app.buttons["Open Without Resources"].tap()
        }
        advanceSetup(app)
        let finish = app.buttons["Finish setup"]
        XCTAssertTrue(finish.waitForExistence(timeout: 60), "setup never reached its model step: \(app.debugDescription)")
        XCTAssertTrue(waitForEnabled(finish, timeout: 90), "the model step never selected a model: \(app.debugDescription)")
        finish.tap()
    }

    @MainActor
    func advanceSetup(_ app: XCUIApplication) {
        for step in 0..<4 {
            let next = app.buttons["Next"]
            XCTAssertTrue(
                waitForEnabled(next, timeout: 60),
                "setup page \(step + 1) after the workspace never became complete: \(app.debugDescription)"
            )
            next.tap()
        }
    }

    @MainActor
    func open(_ link: String) {
        XCUIDevice.shared.system.open(URL(string: link)!)
    }

    @MainActor
    func createSession(_ app: XCUIApplication, inWorkspace workspace: String,
                               beforeCreate: (() -> Void)? = nil) {
        let menu = app.buttons["dashboard.menu"]
        XCTAssertTrue(waitForEnabled(menu, timeout: 90), "the dashboard menu never became usable: \(app.debugDescription)")
        menu.press(forDuration: 0.4)
        let newSession = app.buttons["New Session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 30), app.debugDescription)
        newSession.tap()
        let card = app.buttons["new-session-card.Workspace"]
        XCTAssertTrue(card.waitForExistence(timeout: 60), app.debugDescription)
        let expected = workspace.split(separator: "/").suffix(2).joined(separator: "/")
        let showsWorkspace = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@", expected), object: card
        )
        XCTAssertEqual(
            XCTWaiter().wait(for: [showsWorkspace], timeout: 90), .completed,
            "the new session must start in the workspace setup chose (\(workspace)): \(card.label)"
        )
        let create = app.buttons["Create"]
        XCTAssertTrue(create.waitForExistence(timeout: 60), app.debugDescription)
        XCTAssertTrue(waitForEnabled(create, timeout: 90), "session creation never became ready: \(app.debugDescription)")
        beforeCreate?()
        create.tap()
    }

    @MainActor
    private func firstNoticeLabel(_ app: XCUIApplication, timeout: TimeInterval) -> String? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let card = app.descendants(matching: .any).matching(identifier: "in-app-notice-card").firstMatch
            if card.exists, !card.label.isEmpty { return card.label }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return nil
    }

    @MainActor
    private func waitForBackground(_ app: XCUIApplication, timeout: TimeInterval) -> Bool {
        let background = XCTNSPredicateExpectation(
            predicate: NSPredicate(
                format: "state == %d OR state == %d",
                XCUIApplication.State.runningBackground.rawValue,
                XCUIApplication.State.runningBackgroundSuspended.rawValue
            ),
            object: app
        )
        return XCTWaiter().wait(for: [background], timeout: timeout) == .completed
    }

    @MainActor
    private func waitForForeground(_ app: XCUIApplication, timeout: TimeInterval) -> Bool {
        let foreground = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "state == %d", XCUIApplication.State.runningForeground.rawValue),
            object: app
        )
        return XCTWaiter().wait(for: [foreground], timeout: timeout) == .completed
    }

    private func waitForAbsence(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let absent = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter().wait(for: [absent], timeout: timeout) == .completed
    }

    func waitForEnabled(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: element)
        return XCTWaiter().wait(for: [enabled], timeout: timeout) == .completed
    }

    @MainActor
    func waitForHittable(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let hittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: element)
        return XCTWaiter().wait(for: [hittable], timeout: timeout) == .completed
    }

    @MainActor
    func setProxyMode(_ fixture: RealGatewayUIFixture, mode: String, code: Int? = nil, timeout: TimeInterval = 15) throws {
        let token = try XCTUnwrap(ProcessInfo.processInfo.environment["TRON_E2E_PROXY_TOKEN"])
        var request = URLRequest(url: try XCTUnwrap(URL(string: "http://\(fixture.host):\(fixture.port)/_fixture/control")))
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-tron-fixture-token")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var control: [String: Any] = ["mode": mode]
        if let code { control["code"] = code }
        request.httpBody = try JSONSerialization.data(withJSONObject: control)
        let completed = expectation(description: "fixture proxy \(mode)")
        URLSession.shared.dataTask(with: request) { _, response, error in
            XCTAssertNil(error)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            completed.fulfill()
        }.resume()
        wait(for: [completed], timeout: timeout)
    }

    @MainActor
    private func recoveryStatus(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    @MainActor
    private func assertRecoveryInChrome(_ app: XCUIApplication, status: XCUIElement,
                                        file: StaticString = #filePath, line: UInt = #line) {
        let bar = app.otherElements["chat.top-bar"]
        XCTAssertTrue(bar.exists, "the chat route has no top bar", file: file, line: line)
        XCTAssertEqual(status.elementType, .button, "persistent recovery offers no Retry",
                       file: file, line: line)
        XCTAssertTrue(status.isHittable, "persistent recovery Retry is not reachable", file: file, line: line)
        XCTAssertTrue(bar.frame.contains(status.frame),
                      "recovery \(status.frame) left the navigation chrome \(bar.frame)",
                      file: file, line: line)
    }

    @MainActor
    private func transcriptRows(_ app: XCUIApplication) -> CGImage? {
        let screenshot = app.screenshot().image
        let scale = screenshot.scale
        return screenshot.cgImage?.cropping(to: CGRect(x: 30 * scale, y: 150 * scale,
                                                       width: 330 * scale, height: 260 * scale))
    }

    private func changedPixelFraction(_ before: CGImage?, _ after: CGImage?) -> Double {
        guard let before, let after, before.width == after.width, before.height == after.height else { return 1 }
        func pixels(_ image: CGImage) -> [UInt8] {
            var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
            let context = CGContext(data: &bytes, width: image.width, height: image.height, bitsPerComponent: 8,
                                    bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            context?.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            return bytes
        }
        let a = pixels(before), b = pixels(after)
        var changed = 0
        for index in stride(from: 0, to: a.count, by: 4)
        where (0..<3).contains(where: { abs(Int(a[index + $0]) - Int(b[index + $0])) > 8 }) {
            changed += 1
        }
        return Double(changed) / Double(a.count / 4)
    }

    @MainActor
    func keepScreenshot(_ app: XCUIApplication, name: String) {
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = name
        capture.lifetime = .keepAlways
        add(capture)
    }
}

@MainActor
private enum RealGatewayUIHost {
    static func resetHostedAppState() {
        let app = XCUIApplication()
        app.launchArguments = ["--tron-reset-ui-test-state", "-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        app.terminate()
    }
}

struct RealGatewayUIFixture {
    let host = "127.0.0.1"
    let port: Int
    let code: String
    let workspace: String
    let tronHome: URL
    var agentDirectory: String? = nil

    static func fromEnvironment() throws -> RealGatewayUIFixture {
        let environment = ProcessInfo.processInfo.environment
        guard let tronHome = environment["TRON_E2E_TRON_HOME"], !tronHome.isEmpty else {
            throw NSError(domain: "RealGatewayUIFixture", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "TRON_E2E_TRON_HOME is required from the canonical Gateway fixture."])
        }
        guard let portText = environment["TRON_E2E_PORT"], let port = Int(portText),
              let code = environment["TRON_E2E_CODE"],
              let workspace = environment["TRON_E2E_WORKSPACE"] else {
            throw XCTSkip("Run through scripts/ios-gateway-e2e-test run-ui to provide the real Gateway fixture.")
        }
        return RealGatewayUIFixture(port: port, code: code, workspace: workspace,
                                    tronHome: URL(fileURLWithPath: tronHome), agentDirectory: environment["TRON_E2E_AGENT_DIR"])
    }

    func invitationLink(code: String? = nil) -> String {
        "tron://pair?host=\(host)&port=\(port)&code=\(code ?? self.code)"
    }
}

private final class ProxyResponse: @unchecked Sendable {
    var data: Data?
}
