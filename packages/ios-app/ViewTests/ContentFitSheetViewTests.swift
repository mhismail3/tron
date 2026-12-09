import UIKit
import XCTest
@testable import TronMobile

@MainActor
final class ContentFitSheetViewTests: ShuffledTestCase {
    func testEverySheetSettlesAtItsContentHeightWithItsLastCardOneInsetIn() async throws {
        for surface in ["worker-tools-short", "worker-thinking", "worker-report", "worker-ask-user", "worker-zoom"] {
            try await mounted(["-tron-settings-fixture", "-settings-expanded-review", "-six-ui-surface", surface]) { app in
                if surface == "worker-thinking" { try await assertFitted(app, surface) } else { try await assertEvenInset(app, surface) }
            }
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready"]) { app in
            try await openManageHome(app)
            try await assertEvenInset(app, "manage-home")
            try await app.activate("home-manage-controls")
            try await app.until("the Disable Home row") { app.element("home-manage-disable") != nil && sheetChain(app).count == 2 }
            try await app.activate("home-manage-disable")
            try await app.until("the confirmation over Manage Home") { sheetChain(app).count == 3 }
            try await assertFitted(app, "manage-home-disable-confirmation")
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("Decisions opens") { app.element("decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001") != nil }
            try await assertEvenInset(app, "decisions")
            try await app.activate("decision-center-history")
            try await app.until("History opens") { app.element("decision-history-dc-aaaaaaaa-0000-0000-0000-000000000004") != nil && sheetChain(app).count == 2 }
            try await assertFitted(app, "decision-history")
            try await app.activate("decision-history-dc-aaaaaaaa-0000-0000-0000-000000000004")
            try await app.until("details load") { app.element("decision-details-option-land") != nil && sheetChain(app).count == 3 }
            try await assertFitted(app, "decision-details")
        }
        try await mounted(["-tron-ask-user-fixture", "-tron-ask-user-queued-message"]) { app in
            try await app.until("the queued message editor") { app.element("Queued message") != nil }
            try await assertEvenInset(app, "queued-message", ready: "Save queued message")
        }
        for (row, child) in [("Subagent History", nil), ("Instructions", nil), ("Session History", "history-row-fixture-prompt")] as [(String, String?)] {
            try await mounted(["-tron-session-configuration-fixture", "-manage-session-review"]) { app in
                try await app.activate("Manage running session")
                try await app.activate(row)
                if let child { try await app.activate(child) }
                try await app.until("\(row) presents") { app.element("sheet-loading") == nil && app.button("Done") != nil }
                if child == nil { try await assertFitted(app, row) } else { try await assertEvenInset(app, "history-entry") }
            }
        }
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            try await assertEvenInset(app, "settings")
            for (step, key) in ["settings-link-Connections", "Details for Fixture", "Server info"].enumerated() {
                try await app.waitForTopSheetToSettle()
                _ = try await revealed(app, key)
                try await app.activate(key)
                try await app.until("\(key) opens") { sheetChain(app).count == step + 2 }
                try await assertEvenInset(app, key)
            }
        }
        for delayed in [false, true] {
            try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts"] + (delayed ? ["-artifacts-delay"] : [])) { app in
                try await app.activate("Artifacts")
                try await app.until("the artifact rows") { app.element("artifact-row-usage-dashboard-card-container") != nil }
                try await assertFitted(app, "artifacts\(delayed ? "-delayed" : "")")
            }
        }
        try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts-error"]) { app in
            try await app.activate("Artifacts")
            try await app.until("the artifacts error") { app.element("artifacts-error") != nil }
            try await assertFitted(app, "artifacts-error")
            let sheet = sheetFrame(app)
            let notice = try XCTUnwrap(app.element("artifacts-error")).accessibilityFrame
            XCTAssertGreaterThanOrEqual(sheet.maxY - notice.maxY, notice.minX - sheet.minX - 1,
                "The error card keeps at least its side inset above the sheet's bottom edge: card \(notice) sheet \(sheet)")
        }
        try await mounted(["-tron-ask-user-fixture", "-tron-provider-key-fixture"]) { app in
            try await app.until("the provider-key review") { app.element("change-review-secret") != nil }
            try await app.waitForTopSheetToSettle()
            let field = try XCTUnwrap(MountedFixture.views(UITextField.self, in: app.top).first)
            field.inputView = UIView(frame: .zero)
            XCTAssertTrue(field.becomeFirstResponder())
            defer { field.resignFirstResponder() }
            field.insertText("sk-fixture-typed-key")
            NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil)
            try await app.waitForTopSheetToSettle()
            XCTAssertTrue(field.isFirstResponder, "the key field is still editing")
            try await assertFitted(app, "provider-key-editing")
        }
    }

    func testArtifactsNearTheFitBoundarySettleAndShowTheChipExactlyWhenTheyScroll() async throws {
        for reports in 7...12 {
            try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-reports", "\(reports)"]) { app in
                try await app.activate("Artifacts")
                try await app.until("the listing") { app.element("Done") != nil && sheetChain(app).count == 1 }
                try await settle(app, "artifacts-\(reports)")
                let scroll = try XCTUnwrap(mainScroll(app))
                let needed = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom
                let overflows = needed > scroll.bounds.height + 0.5
                XCTAssertEqual(app.element("feed-position-chip") != nil, overflows, "\(reports) reports: the chip shows exactly when the feed overflows")
                try assertFitDecision(app, "\(reports) reports")
            }
        }
    }

    func testACodemodeNestedDisplayOpensThroughTheGroupedSheetHandoff() async throws {
        var handoffs: [String] = []
        HostedPresentationProbe.record = { kind, value in if kind.hasPrefix("display-") { handoffs.append("\(kind) \(value)") } }
        defer { HostedPresentationProbe.record = nil }
        try await mounted(["-tron-settings-fixture", "-settings-expanded-review", "-six-ui-surface", "worker-codemode-display"]) { app in
            try await app.activate("tool-view-display-d1")
            try await app.until("the display is handed to the grouped sheet") { !handoffs.isEmpty }
            XCTAssertEqual(handoffs, ["display-handoff worker-review-codemode d1"],
                           "A nested display opens once, through the outer sheet's staged handoff, never the direct presenter")
        }
    }

    func testADecisionCardKeepsItsBottomInsetWhileTheKeyboardIsUp() async throws {
        let decision = "dc-aaaaaaaa-0000-0000-0000-000000000001"
        let chat = "dc-11111111-2222-3333-4444-555555555555"
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("the stack") { app.element("decision-card-\(decision)") != nil }
            try await assertCardInsetUnderKeyboard(app, card: "decision-card-\(decision)", note: "decision-note-\(decision)", "decisions")
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions"]) { app in
            try await openHome(app)
            try await app.until("the chat chip") { app.labelled("Decision") != nil }
            guard let chip = app.labelled("Decision") else { return }
            _ = chip.accessibilityActivate()
            try await app.until("the decision sheet") { app.element("decision-card-\(chat)") != nil }
            try await assertCardInsetUnderKeyboard(app, card: "decision-card-\(chat)", note: "decision-note-\(chat)", "decision")
        }
    }

    private func assertCardInsetUnderKeyboard(_ app: MountedFixture, card: String, note: String, _ name: String) async throws {
        try await app.waitForTopSheetToSettle()
        XCTAssertNotNil(app.element(note), "\(name) shows the note field the keyboard serves")
        let field = try XCTUnwrap(MountedFixture.views(UITextView.self, in: app.top).first.map { $0 as UIView } ?? MountedFixture.views(UITextField.self, in: app.top).first)
        XCTAssertTrue(field.becomeFirstResponder(), "\(name): the note field takes focus")
        defer { field.resignFirstResponder() }
        let window = app.window.bounds
        let frame = CGRect(x: 0, y: window.maxY - 336, width: window.width, height: 336)
        for event in [UIResponder.keyboardWillShowNotification, UIResponder.keyboardDidShowNotification] {
            NotificationCenter.default.post(name: event, object: nil, userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: NSValue(cgRect: frame), UIResponder.keyboardIsLocalUserInfoKey: true,
                UIResponder.keyboardAnimationDurationUserInfoKey: 0.0, UIResponder.keyboardAnimationCurveUserInfoKey: 7])
        }
        defer {
            NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil, userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: NSValue(cgRect: frame.offsetBy(dx: 0, dy: 336)), UIResponder.keyboardIsLocalUserInfoKey: true,
                UIResponder.keyboardAnimationDurationUserInfoKey: 0.0, UIResponder.keyboardAnimationCurveUserInfoKey: 7])
        }
        for _ in 0..<60 { await MountedFixture.nextFrame() }
        _ = try await app.still("\(name) under the keyboard") {
            app.element(card).map { [Double($0.accessibilityFrame.maxY), Double(sheetFrame(app).maxY)] }
        }
        let sheet = sheetFrame(app)
        let face = try XCTUnwrap(app.element(card)?.accessibilityFrame, "\(name) card")
        let rect = try XCTUnwrap(MountedFixture.elements(in: app.top).filter {
            (MountedFixture.identifier($0) ?? "").hasPrefix("tron-sheet-surface") && $0.accessibilityFrame.insetBy(dx: -1, dy: -1).contains(CGPoint(x: face.midX, y: face.minY))
        }.map(\.accessibilityFrame).min { $0.height < $1.height }, "\(name) card surface")
        capture(app, "\(name)-keyboard")
        let side = rect.minX - sheet.minX
        XCTAssertEqual(sheet.maxY - rect.maxY, side, accuracy: 1,
                       "\(name): with the keyboard up the card's bottom keeps the side inset to the sheet's bottom; card \(rect) sheet \(sheet)")
    }

    func testAKeyboardThatShortensAFittedSheetUnfitsItAndItScrollsToItsLastCard() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            let stack = KeyboardStack(app: app, test: self, name: "keyboard shortens a fitted sheet")
            defer { stack.keyboard(nil) }
            try await stack.present()
            try await app.waitForTopSheetToSettle()
            XCTAssertEqual(sheetFrame(app).maxY, app.window.bounds.maxY - 8, accuracy: 0.5, "Without a keyboard the fitted sheet docks 8 pt above the bottom edge")
            @MainActor func surfaces() -> [NSObject] {
                MountedFixture.elements(in: app.top).filter {
                    let id = MountedFixture.identifier($0) ?? ""
                    return id.hasPrefix("tron-sheet-surface") || id.hasPrefix("settings-link-")
                }
            }
            let scroll = try XCTUnwrap(mainScroll(app))
            XCTAssertFalse(scroll.clipsToBounds, "Settings fits its content without the keyboard, so its scroll does not clip")
            stack.keyboard(480)
            try await stack.assertLifted(480, "the keyboard lifts Settings")
            let needed = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom
            XCTAssertGreaterThan(needed, scroll.bounds.height + 1, "the keyboard leaves Settings less room than its content")
            XCTAssertTrue(scroll.clipsToBounds, "A sheet the keyboard shortens below its content clips its scroll like any scrolling sheet")
            scroll.setContentOffset(CGPoint(x: 0, y: scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height), animated: false)
            _ = try await app.still("Settings scrolled to its end above the keyboard") {
                surfaces().map(\.accessibilityFrame.maxY).max().map { [Double($0), Double(sheetFrame(app).maxY)] }
            }
            capture(app, "keyboard-shortened-end")
            let sheet = sheetFrame(app)
            let link = try XCTUnwrap(surfaces().map(\.accessibilityFrame).max { $0.maxY < $1.maxY }, "Settings has a card")
            let last = try XCTUnwrap(MountedFixture.views(UIView.self, in: scroll).map { $0.convert($0.bounds, to: nil) }
                .filter { abs($0.minX - link.minX) <= 0.5 && abs($0.width - link.width) <= 0.5 && abs($0.minY - link.minY) <= 0.5 }
                .max { $0.maxY < $1.maxY }, "the last card is drawn")
            XCTAssertEqual(sheet.maxY - last.maxY, last.minX - sheet.minX, accuracy: 1,
                           "Scrolled to its end above the keyboard, the last card's bottom keeps its side inset to the sheet's bottom, never flush or clipped; card \(last) sheet \(sheet)")
            stack.keyboard(nil)
            try await app.waitForTopSheetToSettle()
            _ = try await app.still("Settings settles after the keyboard goes down") { [Double(sheetFrame(app).minY)] }
            XCTAssertEqual(sheetFrame(app).maxY, app.window.bounds.maxY - 8, accuracy: 0.5, "With the keyboard down the sheet docks 8 pt above the bottom edge again")
            XCTAssertFalse(scroll.clipsToBounds, "With the keyboard down Settings fits again")
        }
    }

    func testEveryKeyboardSequenceEndsAtTheNoKeyboardLayout() async throws {
        typealias Step = (MountedFixture, KeyboardStack) async throws -> Void
        let sequences: [(String, Step)] = [
            ("1 keyboard up in chat, then a sheet opens over it", { app, stack in
                stack.keyboard(336)
                try await stack.present()
                try await stack.assertLifted(336, "a sheet opened over the chat keyboard")
                stack.keyboard(nil)
                try await stack.assertBaseline(1, "the chat keyboard went down under the sheet")
                try await stack.dismiss()
                stack.keyboard(336)
                UIView.setAnimationsEnabled(true)
                try await stack.tap("Open Settings")
                for _ in 0..<3 { await MountedFixture.nextFrame() }
                stack.keyboard(nil)
                UIView.setAnimationsEnabled(false)
                try await stack.assertBaseline(1, "the chat keyboard went down while the sheet opened (Edit file)")
            }),
            ("2 keyboard up in a sheet, dismiss, push, pop, re-present", { app, stack in
                try await stack.present()
                stack.keyboard(336)
                try await stack.assertLifted(336, "the keyboard lifts the sheet")
                try await stack.dismiss()
                stack.keyboard(nil)
                try await stack.present()
                try await stack.assertBaseline(1, "re-presented after the keyboard went down behind a closed sheet")
                try await stack.push()
                try await stack.assertBaseline(2, "pushed after the stale keyboard")
                stack.keyboard(336)
                try await stack.assertLifted(336, "the keyboard lifts the pushed sheet")
                try await stack.pop()
                stack.keyboard(nil)
                try await stack.assertBaseline(1, "popped with the keyboard up, then the keyboard went down")
                try await stack.dismiss()
                try await stack.present()
                try await stack.assertBaseline(1, "re-presented")
            }),
            ("3 keyboard dismissed partway through present, push and dismiss", { app, stack in
                for frames in [1, 4, 9] {
                    UIView.setAnimationsEnabled(true)
                    try await stack.tap("Open Settings")
                    for index in 0..<frames + 4 {
                        if index == 0 { stack.keyboard(336) }
                        if index == frames { stack.keyboard(nil) }
                        await MountedFixture.nextFrame()
                    }
                    UIView.setAnimationsEnabled(false)
                    try await stack.assertBaseline(1, "keyboard down \(frames) frames into the present")
                    _ = try await stack.reveal("settings-link-Connections")
                    UIView.setAnimationsEnabled(true)
                    try await stack.tap("settings-link-Connections")
                    for index in 0..<frames + 4 {
                        if index == 0 { stack.keyboard(300) }
                        if index == frames { stack.keyboard(nil) }
                        await MountedFixture.nextFrame()
                    }
                    UIView.setAnimationsEnabled(false)
                    try await stack.assertBaseline(2, "keyboard down \(frames) frames into the push")
                    try await stack.pop()
                    stack.keyboard(336)
                    UIView.setAnimationsEnabled(true)
                    try await stack.tap("Done")
                    for _ in 0..<frames { await MountedFixture.nextFrame() }
                    stack.keyboard(nil)
                    UIView.setAnimationsEnabled(false)
                    try await app.until("the sheet closes") { stack.depth == 0 }
                }
                try await stack.present()
                try await stack.assertBaseline(1, "re-presented after keyboards ended mid-animation")
            }),
            ("4 swipe-dismiss with the keyboard up, cancelled and completed", { app, stack in
                try await stack.present()
                try await stack.push()
                stack.keyboard(336)
                try await stack.assertLifted(336, "the pushed sheet is lifted")
                try await stack.swipe(complete: false)
                try await stack.assertLifted(336, "a cancelled swipe springs back above the keyboard")
                stack.keyboard(nil)
                try await stack.assertBaseline(2, "cancelled swipe, then keyboard down")
                stack.keyboard(336)
                try await stack.swipe(complete: true)
                try await app.until("the swipe closes the pushed sheet") { stack.depth == 1 }
                try await stack.assertLifted(336, "the uncovered sheet rests above the keyboard")
                stack.keyboard(nil)
                try await stack.assertBaseline(1, "completed swipe, then keyboard down")
                stack.keyboard(336)
                try await stack.swipe(complete: true)
                try await app.until("the swipe closes the last sheet") { stack.depth == 0 }
                stack.keyboard(nil)
                try await stack.present()
                try await stack.assertBaseline(1, "re-presented after a swipe with the keyboard up")
            }),
            ("5 keyboard height changes while up", { app, stack in
                try await stack.present()
                stack.keyboard(336)
                stack.keyboard(380, change: true)
                try await stack.assertLifted(380, "QuickType grows the keyboard")
                stack.keyboard(290, change: true)
                try await stack.assertLifted(290, "the emoji or dictation switch shrinks it")
                stack.keyboard(nil)
                try await stack.assertBaseline(1, "keyboard down after height changes")
            }),
            ("6 another app's keyboard", { app, stack in
                try await stack.present()
                stack.keyboard(336, local: false)
                try await stack.assertBaseline(1, "another app's keyboard never moves the sheet")
                stack.keyboard(nil, local: false)
                try await stack.assertBaseline(1, "another app's keyboard hides")
            }),
            ("7 background and foreground with the keyboard up", { app, stack in
                try await stack.present()
                stack.keyboard(336)
                NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
                stack.keyboard(280, local: false)
                stack.keyboard(nil, local: false)
                try await stack.assertLifted(336, "another app's keyboard while backgrounded leaves our lift alone")
                NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: nil)
                stack.keyboard(336)
                try await stack.assertLifted(336, "back in the foreground")
                stack.keyboard(nil)
                try await stack.assertBaseline(1, "keyboard down after returning")
            }),
            ("9 rapid present and dismiss, three deep", { app, stack in
                UIView.setAnimationsEnabled(true)
                for _ in 0..<2 {
                    try await stack.tap("Open Settings")
                    stack.keyboard(336)
                    for _ in 0..<3 { await MountedFixture.nextFrame() }
                    try await stack.tap("Done")
                    stack.keyboard(nil)
                    try await app.until("the sheet closes") { stack.depth == 0 }
                }
                UIView.setAnimationsEnabled(false)
                try await stack.present()
                try await stack.assertBaseline(1, "after rapid present and dismiss")
                try await stack.push()
                _ = try await stack.reveal("Details for Fixture")
                try await app.activate("Details for Fixture")
                try await app.until("three deep") { stack.depth == 3 }
                try await app.waitForTopSheetToSettle()
                let deep = try await stack.layout()
                stack.keyboard(336)
                try await stack.assertLifted(336, "three deep")
                stack.keyboard(nil)
                try await stack.assertMatches(deep, "three deep, keyboard down")
                try await stack.pop()
                try await stack.pop()
                try await stack.assertBaseline(1, "popped back from three deep")
            }),
            ("hardware keyboard with zero overlap", { app, stack in
                try await stack.present()
                stack.keyboard(0)
                try await stack.assertBaseline(1, "a hardware keyboard lifts nothing")
                stack.keyboard(nil)
                try await stack.assertBaseline(1, "the hardware keyboard detaches")
            }),
        ]
        for (name, sequence) in sequences {
            try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
                let stack = KeyboardStack(app: app, test: self, name: name)
                try await stack.recordBaselines()
                try await sequence(app, stack)
                stack.keyboard(nil)
            }
        }
        var baseline: KeyboardStack.Layout?
        try await mounted(["-tron-settings-fixture", "-workspace-browser"]) { app in
            let stack = KeyboardStack(app: app, test: self, name: "8 content height changes while the keyboard is up")
            try await app.activate("Open Workspace")
            try await app.until("the four-folder listing") { app.element("Repo 4") != nil }
            _ = try XCTUnwrap(app.labelled("Go Up")).accessibilityActivate()
            try await app.until("twelve folders") { app.element("Repo 5") != nil }
            baseline = try await stack.layout()
        }
        try await mounted(["-tron-settings-fixture", "-workspace-browser"]) { app in
            let stack = KeyboardStack(app: app, test: self, name: "8 content height changes while the keyboard is up")
            try await app.activate("Open Workspace")
            try await app.until("the four-folder listing") { app.element("Repo 4") != nil }
            stack.keyboard(336)
            try await stack.assertLifted(336, "the picker is lifted")
            _ = try XCTUnwrap(app.labelled("Go Up")).accessibilityActivate()
            try await app.until("twelve folders") { app.element("Repo 5") != nil }
            try await stack.assertLifted(336, "the grown picker stays above the keyboard")
            stack.keyboard(nil)
            try await stack.assertMatches(try XCTUnwrap(baseline), "content grew under the keyboard, then the keyboard went down")
        }
    }

    func testFittedArtifactsMeasureTheSameContentWhateverTheirViewport() async throws {
        for (tools, days) in [(1, [1, 1, 2, 3]), (2, [1, 1, 2, 3, 3])] {
            var measured: [String: Int] = [:]
            for band in ["0", "34", "120", "300"] {
                try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-tools", "\(tools)",
                                   "-artifacts-scroll-above-home-indicator", band,
                                   "-artifacts-reports", "\(days.count)", "-artifacts-report-days", days.map(String.init).joined(separator: ",")]) { app in
                    try await app.activate("Artifacts")
                    try await app.until("the listing") { MountedFixture.elements(in: app.top).contains { (MountedFixture.identifier($0) ?? "").hasSuffix("_report-0-card-container") } }
                    try await settle(app, "band \(band)")
                    let scroll = try XCTUnwrap(mainScroll(app))
                    let needed = scroll.contentSize.height + scroll.adjustedContentInset.top
                    XCTAssertEqual(app.top.bounds.height, needed, accuracy: 1,
                        "band \(band): the sheet is as tall as its measured content, whatever its viewport (content \(scroll.contentSize.height), insets \(scroll.adjustedContentInset), sheet \(app.top.bounds.height))")
                    measured[band] = Int(scroll.contentSize.height.rounded())
                }
            }
            XCTAssertEqual(Set(measured.values).count, 1, "\(tools) tools, reports on days \(days): a fitted feed's content height must not depend on how much of it is in view, or the sheet's height chases it: \(measured)")
        }
    }

    func testCoveredSheetGoesBlankAndItsContentReturnsWhenUncovered() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let parent = sheetChain(app)[0]
            let content = parent.view!
            @MainActor func opacity(_ view: UIView) -> Float { (view.layer.presentation() ?? view.layer).opacity }
            let scroll = try XCTUnwrap(mainScroll(app))
            let offset = scroll.contentOffset
            XCTAssertEqual(opacity(content), 1, accuracy: 0.01, "an uncovered sheet shows its content")
            for close in ["swipe", "Done"] {
                _ = try await revealed(app, "settings-link-Connections")
                UIView.setAnimationsEnabled(true)
                try await app.activate("settings-link-Connections")
                try await app.until("Connections over Settings (\(close))") { sheetChain(app).count == 2 }
                for _ in 0..<60 { await MountedFixture.nextFrame() }
                let child = sheetChain(app)[1]
                XCTAssertEqual(opacity(content), 0, accuracy: 0.01, "\(close): the covered sheet's content is hidden")
                XCTAssertEqual(opacity(child.view), 1, accuracy: 0.01, "\(close): the front sheet shows its content")
                XCTAssertEqual(content.superview.map(opacity) ?? 0, 1, accuracy: 0.01, "\(close): the covered card's glass band stays drawn")
                XCTAssertTrue(content.window != nil && parent.view === content, "\(close): the covered sheet stays mounted, not torn down")
                if close == "swipe" {
                    let drag = try XCTUnwrap(HostedPresentationProbe.sheetDrag)
                    drag(child, .began, 0, 0)
                    drag(child, .changed, 40, 0)
                    await MountedFixture.nextFrame()
                    drag(child, .ended, 40, 1800)
                } else {
                    try await app.activate("Done")
                }
                try await app.until("\(close) closes Connections") { sheetChain(app).count == 1 }
                for _ in 0..<60 { await MountedFixture.nextFrame() }
                UIView.setAnimationsEnabled(false)
                XCTAssertEqual(opacity(content), 1, accuracy: 0.01, "\(close): the uncovered sheet's content is back")
                XCTAssertTrue(sheetChain(app).first === parent, "\(close): the same sheet returns")
                XCTAssertEqual(scroll.contentOffset.y, offset.y, accuracy: 0.5, "\(close): the uncovered sheet keeps its scroll position")
            }
        }
    }

    func testSwipeDownDismissesOnlyTheTopSheet() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            _ = try await revealed(app, "settings-link-Connections")
            let parentStart = rendered(sheetChain(app)[0])
            try await app.activate("settings-link-Connections")
            try await app.until("Connections over Settings") { sheetChain(app).count == 2 }
            try await app.waitForTopSheetToSettle()
            let drag = try XCTUnwrap(HostedPresentationProbe.sheetDrag, "the sheet presenter takes drags")
            let parent = sheetChain(app)[0], child = sheetChain(app)[1]
            let childStart = rendered(child)
            UIView.setAnimationsEnabled(true)
            defer { UIView.setAnimationsEnabled(false) }
            drag(child, .began, 0, 0)
            for step in 1...6 {
                drag(child, .changed, CGFloat(step) * 8, 0)
                await MountedFixture.nextFrame()
            }
            XCTAssertEqual(rendered(child).minY, childStart.minY + 48, accuracy: 1, "The top sheet follows the finger down")
            XCTAssertEqual(rendered(child).height, childStart.height, accuracy: 0.5, "A dragged sheet keeps its height")
            drag(child, .ended, 48, 0)
            try await app.until("a short slow drag springs back") { sheetChain(app).count == 2 && abs(rendered(child).minY - childStart.minY) <= 0.5 }
            drag(child, .began, 0, 0)
            drag(child, .changed, 40, 0)
            await MountedFixture.nextFrame()
            weak var stage = TronSheetStage.stage(of: child)
            XCTAssertNotNil(stage, "the top sheet is drawn by a stage")
            drag(child, .ended, 40, 1800)
            try await app.until("a flick dismisses the top sheet") { sheetChain(app).count == 1 }
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            XCTAssertNil(stage, "A closed sheet's stage is freed")
            try await app.waitForTopSheetToSettle()
            XCTAssertTrue(sheetChain(app).first === parent, "Only the top sheet closes; its parent stays presented")
            XCTAssertEqual(rendered(parent).minY, parentStart.minY, accuracy: 0.5, "The parent is restored where it rested")
            XCTAssertEqual(rendered(parent).width, parentStart.width, accuracy: 0.5, "The parent is restored to its width")
            UIView.setAnimationsEnabled(false)
            try await app.activate("settings-link-Connections")
            try await app.until("the swiped-away sheet opens again") { sheetChain(app).count == 2 }
        }
    }

    func testSubagentTranscriptBlursAndDragsFromItsVisualTopNotItsNewestEnd() async throws {
        try await mounted(["-tron-session-configuration-fixture", "-subagent-transcript"]) { app in
            var blur: CGFloat = 0
            HostedPresentationProbe.record = { kind, value in if kind == "top-blur" { blur = CGFloat(Double(value) ?? -1) } }
            defer { HostedPresentationProbe.record = nil }
            try await openSubagent(app)
            let sheet = try XCTUnwrap(sheetChain(app).first)
            let scroll = try XCTUnwrap(mainScroll(app), "the transcript scrolls")
            let up = scroll.convert(CGPoint(x: 0, y: 1), to: nil).y < scroll.convert(CGPoint.zero, to: nil).y
            XCTAssertTrue(up, "the transcript is drawn newest-at-origin")
            let range = (min: -scroll.adjustedContentInset.top,
                         max: scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height)
            XCTAssertGreaterThan(range.max - range.min, TronTopBlurStyle.sheet.height, "the transcript is taller than its viewport")
            scroll.setContentOffset(CGPoint(x: 0, y: range.min), animated: false)
            try await app.until("At the newest messages older ones sit under the header, so the top blur shows") { blur > 0.99 }
            let pan = try XCTUnwrap(HostedPresentationProbe.sheetPan)
            let rest = rendered(sheet)
            let inside = CGPoint(x: scroll.convert(scroll.bounds, to: nil).midX, y: scroll.convert(scroll.bounds, to: nil).midY)
            pan(sheet, inside, .began, 0, 0)
            for step in 1...5 { pan(sheet, inside, .changed, CGFloat(step) * 8, 0); await MountedFixture.nextFrame() }
            XCTAssertEqual(rendered(sheet).minY, rest.minY, accuracy: 0.5, "A swipe down at the newest messages scrolls the transcript, not the sheet")
            pan(sheet, inside, .ended, 40, 1800)
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            XCTAssertTrue(sheetChain(app).first === sheet, "A flick down at the newest messages does not dismiss the sheet")

            scroll.setContentOffset(CGPoint(x: 0, y: range.max), animated: false)
            try await app.until("the top blur clears at the transcript's true top") { blur < 0.01 }
            pan(sheet, inside, .began, 0, 0)
            for step in 1...5 { pan(sheet, inside, .changed, CGFloat(step) * 8, 0); await MountedFixture.nextFrame() }
            XCTAssertEqual(rendered(sheet).minY, rest.minY + 40, accuracy: 1, "At the oldest message a swipe down moves the sheet")
            XCTAssertEqual(scroll.contentOffset.y, range.max, accuracy: 0.5, "The transcript stays at its true top while the sheet moves")
            pan(sheet, inside, .ended, 40, 1800)
            try await app.until("a flick at the true top dismisses the sheet") { sheetChain(app).isEmpty }
        }
    }

    func testSubagentSheetReopensAndLoadsAfterEveryClose() async throws {
        try await mounted(["-tron-session-configuration-fixture", "-subagent-transcript"]) { app in
            for round in 1...4 {
                try await openSubagent(app)
                try await app.activate("Done")
                try await app.until("round \(round): the sheet closes") { sheetChain(app).isEmpty }
                try await app.until("round \(round): closing releases the viewer lease") { leases(app) == "leases:0 opening:0" }
            }
            try await openSubagent(app)
            try await app.activate("Done")
            try await app.until("the sheet starts closing") { sheetChain(app).isEmpty || sheetChain(app).first?.isBeingDismissed == true }
            try await app.activate("Open subagent")
            try await app.until("a quick reopen loads its transcript") { sheetChain(app).count == 1 && rows(app) > 0 }
            try await app.activate("Done")
            try await app.until("the quick reopen closes") { sheetChain(app).isEmpty && leases(app) == "leases:0 opening:0" }

            for round in 1...3 {
                try await app.activate("Hold subagent opens")
                try await app.activate("Open subagent")
                try await app.until("round \(round): the held open is in flight") { leases(app) == "leases:0 opening:1" }
                try await app.activate("Done")
                try await app.until("round \(round): closing mid-load retires the opening viewer") { sheetChain(app).isEmpty && leases(app) == "leases:0 opening:0" }
                try await app.activate("Release subagent opens")
            }
            try await openSubagent(app)
            try await app.activate("Done")
            try await app.until("the sheet closes after the in-flight rounds") { sheetChain(app).isEmpty && leases(app) == "leases:0 opening:0" }

            try await app.activate("Finish subagent")
            for round in 1...3 {
                try await openSubagent(app)
                try await app.activate("Done")
                try await app.until("finished round \(round): the sheet closes and releases its lease") { sheetChain(app).isEmpty && leases(app) == "leases:0 opening:0" }
            }
        }
    }

    private func openSubagent(_ app: MountedFixture) async throws {
        try await app.activate("Open subagent")
        try await app.until("the subagent transcript loads") { sheetChain(app).count == 1 && rows(app) > 0 }
        try await app.waitForTopSheetToSettle()
    }

    private func rows(_ app: MountedFixture) -> Int {
        MountedFixture.views(ChatHostedNativeRowMarker.self, in: app.top).filter { $0.physicalID.contains("subagent-") && !$0.physicalID.hasPrefix("read-only-") }.count
    }

    private func leases(_ app: MountedFixture) -> String? {
        MountedFixture.elements(in: app.window).last { MountedFixture.identifier($0) == "fixture.subagent-leases" }?.accessibilityLabel
    }

    func testDragFromTheDeckAboveTheFrontSheetScrubsTheStack() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let scrubs = try XCTUnwrap(HostedPresentationProbe.sheetScrubBegins, "the stage offers the scrub")
            let scrub = try XCTUnwrap(HostedPresentationProbe.sheetScrub)
            let begins = try XCTUnwrap(HostedPresentationProbe.sheetDragBegins)
            let only = sheetFrame(app)
            XCTAssertFalse(scrubs(sheetChain(app)[0], CGPoint(x: only.midX, y: only.minY - 6)), "One sheet has no deck to scrub")
            var own: [CGRect] = []
            for (step, key) in ["settings-link-Connections", "Details for Fixture"].enumerated() {
                own.append(card(sheetChain(app)[step]))
                _ = try await revealed(app, key)
                try await app.activate(key)
                try await app.until("\(key) opens") { sheetChain(app).count == step + 2 }
                try await app.waitForTopSheetToSettle()
            }
            let chain = sheetChain(app)
            let front = chain[2]
            let held = card(front)
            let toolbar = CGPoint(x: held.midX, y: held.minY + 6), deck = CGPoint(x: held.midX, y: held.minY - 6)
            XCTAssertTrue(begins(front, toolbar), "The front sheet's toolbar still drags that sheet")
            XCTAssertFalse(scrubs(front, toolbar), "A drag on the front sheet is not a scrub")
            XCTAssertTrue(scrubs(front, deck), "A drag on the deck's strips above the front sheet scrubs")
            let ticks = TronHapticsProbe.shared.count(.selectionChanged)
            _ = scrub(front, .began, 0, 0)
            var translation: CGFloat = 0
            var position = CGFloat(2)
            while position > 1.5 { translation += 4; position = try XCTUnwrap(scrub(front, .changed, translation, 0)) }
            for _ in 0..<3 { await MountedFixture.nextFrame() }
            capture(app, "rolodex-scrub-mid")
            let middle = chain.map(card)
            XCTAssertEqual(middle[1].maxY, held.maxY, accuracy: 0.5, "Every sheet holds the front sheet's frame: \(middle) held \(held)")
            XCTAssertEqual(middle[0].maxY, held.maxY, accuracy: 0.5, "The deepest sheet holds the front sheet's bottom edge: \(middle)")
            XCTAssertGreaterThan(middle[2].minY, held.minY + 20, "The front sheet flips away under the finger")
            while position > 1.05 { translation += 4; position = try XCTUnwrap(scrub(front, .changed, translation, 0)) }
            XCTAssertGreaterThan(TronHapticsProbe.shared.count(.selectionChanged), ticks, "Each sheet passed ticks")
            _ = scrub(front, .ended, translation, 0)
            try await app.until("release keeps Connections in front and closes the sheet above it") { sheetChain(app).count == 2 }
            try await app.waitForTopSheetToSettle()
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            XCTAssertTrue(sheetChain(app)[1] === chain[1] && sheetChain(app)[0] === chain[0], "The same sheets stay presented")
            XCTAssertNil(TronSheetStage.stage(of: chain[2]), "The scrubbed-away sheet's stage retires")
            let back = card(chain[1])
            XCTAssertEqual(back.minY, own[1].minY, accuracy: 0.5, "The selected sheet springs to its own height: \(back) vs \(own[1])")
            let parent = card(chain[0])
            XCTAssertEqual(parent.maxY, back.maxY, accuracy: 0.5, "The deck sits on the selected sheet again")
            let next = chain[1]
            _ = scrub(next, .began, 0, 0)
            translation = 0
            position = 1
            while position > -0.9 { translation += 8; position = try XCTUnwrap(scrub(next, .changed, translation, 0)) }
            _ = scrub(next, .ended, translation, 0)
            try await app.until("scrubbing past the first sheet closes them all") { sheetChain(app).isEmpty }
        }
    }

    func testRaisedKeyboardTurnsOffTheSheetDragAndTheScrub() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            let stack = KeyboardStack(app: app, test: self, name: "keyboard gestures")
            try await stack.present()
            try await stack.push()
            try await app.waitForTopSheetToSettle()
            let begins = try XCTUnwrap(HostedPresentationProbe.sheetDragBegins)
            let scrubs = try XCTUnwrap(HostedPresentationProbe.sheetScrubBegins)
            let child = stack.chain[1]
            @MainActor func points() -> (toolbar: CGPoint, deck: CGPoint) {
                let frame = card(child)
                return (CGPoint(x: frame.midX, y: frame.minY + 6), CGPoint(x: frame.midX, y: frame.minY - 6))
            }
            XCTAssertTrue(begins(child, points().toolbar), "Without a keyboard the toolbar drags the sheet")
            XCTAssertTrue(scrubs(child, points().deck), "Without a keyboard the deck scrubs")
            let scrub = try XCTUnwrap(HostedPresentationProbe.sheetScrub)
            _ = scrub(child, .began, 0, 0)
            _ = scrub(child, .changed, 30, 0)
            stack.keyboard(336)
            XCTAssertNil(scrub(child, .changed, 60, 0), "A keyboard raised mid-scrub ends the scrub")
            try await stack.assertLifted(336, "the pushed sheet is lifted")
            XCTAssertEqual(stack.depth, 2, "Ending the scrub for the keyboard closes nothing")
            XCTAssertFalse(begins(child, points().toolbar), "With the keyboard up the sheet does not drag")
            XCTAssertFalse(scrubs(child, points().deck), "With the keyboard up the deck does not scrub")
            stack.keyboard(nil)
            try await app.waitForTopSheetToSettle()
            XCTAssertTrue(begins(child, points().toolbar), "The drag returns with the keyboard down")
            _ = scrub(child, .began, 0, 0)
            _ = scrub(child, .changed, 400, 0)
            stack.keyboard(336)
            _ = scrub(child, .ended, 400, 0)
            try await stack.assertLifted(336, "a scrub released after the keyboard rose")
            XCTAssertEqual(stack.depth, 2, "A scrub released with the keyboard up closes nothing")
            stack.keyboard(nil)
        }
    }

    func testEverySheetSearchReturnsWhereItWas() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-sheet-dashboard-workers", "-dashboard-view-home"]) { app in
            try await app.activate("home-completed-view-all")
            try await app.until("the section sheet") { app.element(containing: "worker-done-7") != nil }
            try await app.waitForTopSheetToSettle()
            try await sheetSearch(app, "sessions", query: "garden", hit: "home-completed-sheet-row-", missing: "worker-done-7") {}
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-history-long"]) { app in
            try await openManageHome(app)
            try await app.activate("home-manage-history")
            try await app.until("History opens") { app.element("home-history-event-e0") != nil }
            try await app.waitForTopSheetToSettle()
            let depth = sheetChain(app).count
            try await sheetSearch(app, "history", query: "gate", hit: "home-history-event-h1") {
                try await app.activate("home-history-event-h1")
                try await app.until("a hit opens the message sub sheet with its whole text") {
                    sheetChain(app).count == depth + 1 && app.element("Nothing else changed.") != nil
                }
                try await app.activate("home-history-done-message-h1")
                try await app.until("the sub sheet closes") { sheetChain(app).count == depth }
                try await app.waitForTopSheetToSettle()
            }
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-sheet-dashboard-workers", "-home-dashboard-other-sessions",
                           "-home-dashboard-archived", "-home-dashboard-behavior", "-home-decisions-empty", "-dashboard-view-home"]) { app in
            try await app.until("the dashboard with an empty Decisions row") {
                app.element("decision-dashboard-row")?.accessibilityLabel == "Decisions, No decisions waiting"
                    && app.element("home-other-sessions-view-all") != nil
            }
            XCTAssertNil(app.element("archived-sessions-container"), "Archived lives in Other Sessions, not on the dashboard")
            try await app.activate("home-other-sessions-view-all")
            try await app.until("Other Sessions") { app.element("home-other-sessions-layout") != nil }
            try await app.waitForTopSheetToSettle()
            for layout in ["By Project", "Recent"] {
                try await app.activate("home-other-sessions-layout")
                try await app.until("the \(layout) layout") { app.element("home-other-sessions-layout")?.accessibilityValue == layout }
                try await app.waitForTopSheetToSettle()
                let slug = layout == "Recent" ? "recent" : "project"
                let archived = try XCTUnwrap(app.element("archived-sessions-container"), "\(layout) ends with Archived")
                try await app.reveal(archived)
                try await app.activate("archived-sessions-container")
                try await app.until("\(layout): archived rows") { app.element(containing: ":archived-trip") != nil }
                let row = try XCTUnwrap(app.element(containing: ":archived-trip"))
                XCTAssertEqual(Set(row.accessibilityCustomActions?.map(\.name) ?? []), ["Unarchive", "Delete"], "\(layout): unarchive and delete stay reachable")
                try await app.activate("archived-sessions-container")
                try await app.until("\(layout): Archived collapses") { app.element(containing: ":archived-trip") == nil }
                try await app.waitForTopSheetToSettle()
                try await sheetSearch(app, "other-sessions-\(slug)", query: "budget",
                                      hit: "Monthly budget", missing: "Garden ideas", remeasure: layout == "By Project") {
                    try await app.until("\(layout): search finds archived rows too") { app.element(containing: ":archived-trip") != nil }
                    XCTAssertNil(app.element(containing: ":archived-notes"), "\(layout): archived rows are filtered by the query")
                }
                XCTAssertEqual(app.element("home-other-sessions-layout")?.accessibilityValue, layout, "search keeps the chosen layout")
            }
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-dashboard-archived", "-home-dashboard-behavior", "-dashboard-view-home"]) { app in
            try await app.activate("home-other-sessions-view-all")
            try await app.until("View All reaches Archived with five or fewer other sessions") { app.element("archived-sessions-container") != nil }
        }
        for (surface, query, hit, missing) in [("models", "kimi", "Kimi K2.7 Code", "DeepSeek V4 Pro"),
                                               ("session-picker", "budget", "Select Quarterly budget summary", "Select Raindrop triage")] {
            try await mounted(["-tron-settings-fixture", "-six-ui-surface", surface]) { app in
                try await app.until("the \(surface) sheet presents") { sheetChain(app).count == 1 }
                try await app.waitForTopSheetToSettle()
                try await sheetSearch(app, surface, query: query, hit: hit, missing: missing) {}
            }
        }
    }

    private func sheetSearch(_ app: MountedFixture, _ name: String, query: String, hit: String, missing: String? = nil,
                             remeasure: Bool = false, pick: () async throws -> Void) async throws {
        let stack = KeyboardStack(app: app, test: self, name: name)
        defer { stack.keyboard(nil) }
        let controller = try XCTUnwrap(sheetChain(app).last)
        let scroll = try XCTUnwrap(mainScroll(app))
        func bar() throws -> UITextField {
            try XCTUnwrap(MountedFixture.views(UITextField.self, in: app.top).last { MountedFixture.identifier($0) == "tron-sheet-search-field" },
                          "\(name) shows the shared search field")
        }
        func hidden(_ when: String) {
            XCTAssertNil(app.element("tron-sheet-search-results"), "\(name): \(when), search is hidden")
            XCTAssertNil(app.element("tron-sheet-search-field"), "\(name): \(when), the search field is hidden")
            XCTAssertNotNil(app.element("tron-sheet-search-button"), "\(name): \(when), the toolbar shows the search button")
        }
        func activate() async throws {
            try await app.activate("tron-sheet-search-button")
            try await app.until("\(name): search is active and focused") {
                app.element("tron-sheet-search-results") != nil && (try? bar().isFirstResponder) == true
            }
            for _ in 0..<30 where TronSheetKeyboard.shared.screenFrame == nil { await MountedFixture.nextFrame() }
            if TronSheetKeyboard.shared.screenFrame == nil { stack.keyboard(336) }
        }
        func cancel() async throws {
            try bar().resignFirstResponder()
            stack.keyboard(nil)
            try await app.activate("tron-sheet-search-cancel")
            try await app.until("\(name): search ends") { app.element("tron-sheet-search-results") == nil }
            XCTAssertEqual(sheetChain(app).last, controller, "\(name): ending search keeps the sheet open")
            hidden("after cancel")
        }
        hidden("before search")
        if remeasure {
            try await activate()
            try await cancel()
        }
        let end = scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height
        if end > -scroll.adjustedContentInset.top { scroll.setContentOffset(CGPoint(x: 0, y: min(end, 160)), animated: false) }
        _ = try await app.still("\(name) at rest") { [Double(scroll.contentOffset.y), Double(card(controller).minY), Double(card(controller).height)] }
        let frame = card(controller)
        let visible = scroll.convert(scroll.bounds, to: nil).inset(by: scroll.adjustedContentInset)
        let anchor = try XCTUnwrap(MountedFixture.elements(in: app.top).filter {
            $0.isAccessibilityElement && !($0.accessibilityLabel ?? "").isEmpty && visible.contains($0.accessibilityFrame)
        }.min { $0.accessibilityFrame.minY < $1.accessibilityFrame.minY }, "\(name) shows a row")
        let anchorKey = anchor.accessibilityLabel ?? ""
        let anchorY = anchor.accessibilityFrame.minY
        func assertReturned(_ when: String) async throws {
            _ = try await app.still("\(name) back at rest \(when)") { [Double(scroll.contentOffset.y), Double(card(controller).minY), Double(card(controller).height)] }
            let row = try XCTUnwrap(MountedFixture.elements(in: app.top).filter { $0.accessibilityLabel == anchorKey }
                .min { abs($0.accessibilityFrame.minY - anchorY) < abs($1.accessibilityFrame.minY - anchorY) }, "\(name): \(when), \(anchorKey) is still laid out")
            XCTAssertEqual(row.accessibilityFrame.minY, anchorY, accuracy: 0.5, "\(name): \(when), the list is back at the same scroll position (\(anchorKey))")
            XCTAssertEqual(card(controller).minY, frame.minY, accuracy: 0.5, "\(name): \(when), the sheet is back at the same place")
            XCTAssertEqual(card(controller).height, frame.height, accuracy: 0.5, "\(name): \(when), the sheet is back at the same height")
        }
        try await activate()
        try bar().insertText(query)
        try await app.until("\(name): results for \(query)") { app.element(containing: hit) != nil }
        _ = try await app.still("\(name) results under the keyboard") { [Double(card(controller).minY), Double(card(controller).height)] }
        XCTAssertEqual(card(controller).height, frame.height, accuracy: 0.5, "\(name): the keyboard does not shrink the sheet while searching")
        if let missing { XCTAssertNil(app.element(containing: missing), "\(name): results replace the sheet's content") }
        let searchBar = try bar().convert(try bar().bounds, to: nil)
        let rows = MountedFixture.elements(in: app.top).filter { MountedFixture.identifier($0)?.contains(hit) == true || $0.accessibilityLabel?.contains(hit) == true }
        XCTAssertTrue(rows.allSatisfy { $0.accessibilityFrame.minY >= searchBar.maxY - 0.5 }, "\(name): results sit below the field, never under it")
        try await pick()
        try await cancel()
        try await assertReturned("after cancel")
        for _ in 0..<5 {
            try await activate()
            try await cancel()
        }
        try await assertReturned("after five quick activate/cancel cycles")
    }

    private func openHome(_ app: MountedFixture) async throws {
        var frame = 0
        try await app.until("Home opens from the Home button") {
            if app.element("session-context-button") != nil { return true }
            frame += 1
            if frame % 15 == 1 { (app.element("dashboard.menu") as? UIControl)?.sendActions(for: .primaryActionTriggered) }
            return false
        }
    }

    private func openManageHome(_ app: MountedFixture) async throws {
        try await openHome(app)
        try await app.activate("session-context-button")
        try await app.until("Manage Home opens") { app.element("home-manage-state") != nil }
        try await app.waitForTopSheetToSettle()
    }

    private func revealed(_ app: MountedFixture, _ key: String) async throws -> NSObject {
        var node: NSObject?
        try await app.until("\(key) exists") {
            node = app.element(key)
            return node != nil
        }
        try await app.reveal(node!)
        return app.element(key) ?? node!
    }

    private func sheetChain(_ app: MountedFixture) -> [UIViewController] {
        var chain: [UIViewController] = []
        var next = app.window.rootViewController?.presentedViewController
        while let controller = next, !controller.isBeingDismissed { chain.append(controller); next = controller.presentedViewController }
        return chain
    }

    private func rendered(_ controller: UIViewController) -> CGRect {
        let layer = controller.view.layer.presentation() ?? controller.view.layer
        return layer.convert(layer.bounds, to: nil)
    }

    private func sheetFrame(_ app: MountedFixture) -> CGRect { app.top.convert(app.top.bounds, to: nil) }

    private func card(_ controller: UIViewController) -> CGRect {
        let view = controller.view.superview ?? controller.view!
        let layer = view.layer.presentation() ?? view.layer
        return layer.convert(layer.bounds, to: nil)
    }

    private func mainScroll(_ app: MountedFixture) -> UIScrollView? {
        let width = sheetFrame(app).width
        return MountedFixture.views(UIScrollView.self, in: app.top)
            .filter { $0.bounds.height > 100 && $0.bounds.width > width * 0.8 }.max { $0.bounds.height < $1.bounds.height }
    }

    private func settle(_ app: MountedFixture, _ name: String) async throws {
        _ = try await app.still("\(name) layout") {
            guard let scroll = mainScroll(app) else { return nil }
            return [scroll.contentSize.height, scroll.adjustedContentInset.bottom, scroll.bounds.height, sheetFrame(app).minY].map { Double($0) }
        }
    }

    private func assertFitted(_ app: MountedFixture, _ name: String) async throws {
        try await settle(app, name)
        capture(app, name)
        let scroll = try XCTUnwrap(mainScroll(app))
        try assertSizedToContent(app, name)
        try assertFitDecision(app, name)
        let needed = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom
        XCTAssertLessThanOrEqual(needed, scroll.bounds.height + 0.5,
            "\(name): a fitted sheet must not scroll (content \(scroll.contentSize.height), insets \(scroll.adjustedContentInset), bounds \(scroll.bounds.height))")
    }

    private func assertFitDecision(_ app: MountedFixture, _ name: String) throws {
        let controller = try XCTUnwrap(sheetChain(app).last)
        let cap = try XCTUnwrap(TronSheetStage.stage(of: controller), "\(name) is drawn by a stage").fitCap
        let scroll = try XCTUnwrap(mainScroll(app))
        let content = (scroll.contentSize.height + scroll.adjustedContentInset.top).rounded(.up)
        let fits = content < cap
        if fits {
            XCTAssertEqual(app.top.bounds.height, content, accuracy: 1, "\(name): a sheet under its fit cap is its content's height (content \(content), cap \(cap))")
        } else {
            XCTAssertGreaterThanOrEqual(app.top.bounds.height, cap - 1, "\(name): a sheet over its fit cap opens large (content \(content), cap \(cap), sheet \(app.top.bounds.height))")
        }
        XCTAssertEqual(scroll.clipsToBounds, !fits, "\(name): the sheet fits exactly when its content is under the cap (content \(content), cap \(cap))")
    }

    private func assertSizedToContent(_ app: MountedFixture, _ name: String) throws {
        let scroll = try XCTUnwrap(mainScroll(app))
        let needed = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom
        XCTAssertEqual(scroll.bounds.height, needed, accuracy: 1,
            "\(name) fits its content: the sheet is as tall as its measured content (content \(scroll.contentSize.height), insets \(scroll.adjustedContentInset), bounds \(scroll.bounds.height))")
    }

    private func assertEvenInset(_ app: MountedFixture, _ name: String, ready: String = "Done") async throws {
        try await app.until("\(name) presents") { app.button(ready) != nil || app.element("home-sheet-done-manage") != nil }
        try await app.until("\(name) fits its loaded content") {
            guard let scroll = mainScroll(app) else { return false }
            return scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom <= scroll.bounds.height + 0.5
        }
        try await settle(app, name)
        capture(app, "\(name)-bottom")
        let surfaces = MountedFixture.elements(in: app.top).filter {
            let id = MountedFixture.identifier($0) ?? ""
            return id.hasPrefix("tron-sheet-surface") || id.hasPrefix("tool-run-summary-") || id.hasPrefix("settings-link-")
        }
        let marker = try XCTUnwrap(surfaces.max { $0.accessibilityFrame.maxY < $1.accessibilityFrame.maxY }, "\(name) has a card")
        let card = marker.accessibilityFrame
        let sheet = sheetFrame(app)
        let inset = TronSheetLayout.inset * sheet.width / app.window.bounds.width
        try assertSizedToContent(app, name)
        try assertFitDecision(app, name)
        XCTAssertEqual(card.minX - sheet.minX, inset, accuracy: 1, "\(name): the last card sits one inset in from the sheet's side; card \(card) sheet \(sheet)")
        XCTAssertEqual(sheet.maxY - card.maxY, inset, accuracy: 1,
                       "\(name): the last card sits one inset above the sheet's bottom edge, with no band below it; card \(card) sheet \(sheet)")
        if MountedFixture.identifier(marker)?.hasPrefix("tron-sheet-surface") == true {
            XCTAssertEqual(MountedFixture.identifier(marker), "tron-sheet-surface.concentric",
                           "\(name): the last card's bottom corners are concentric with the sheet's, its radius the sheet's minus the inset")
        }
        let content = MountedFixture.elements(in: app.top).filter {
            !($0.accessibilityLabel ?? "").isEmpty && $0.accessibilityFrame.height < card.height - 1
                && card.insetBy(dx: -0.5, dy: -0.5).contains($0.accessibilityFrame)
        }.map(\.accessibilityFrame)
        let lowest = content.max { $0.maxY < $1.maxY } ?? card
        XCTAssertLessThanOrEqual(lowest.maxY, app.window.bounds.maxY - app.window.safeAreaInsets.bottom / 2,
                                 "\(name): the last card's content clears the home indicator; content \(lowest) window \(app.window.bounds)")
    }

    private func capture(_ app: MountedFixture, _ name: String) {
        let shot = XCTAttachment(image: app.render())
        shot.name = "sheet-\(name)"; shot.lifetime = .keepAlways; add(shot)
    }
}

@MainActor
final class KeyboardStack {
    struct Layout: CustomStringConvertible {
        let cards: [CGRect], contents: [CGRect], insets: [UIEdgeInsets], covers: [CGFloat], surfaces: [CGRect]

        func differs(from other: Layout) -> Bool {
            let rects = { (a: [CGRect], b: [CGRect]) in
                a.count != b.count || zip(a, b).contains { abs($0.minX - $1.minX) > 0.5 || abs($0.minY - $1.minY) > 0.5
                    || abs($0.width - $1.width) > 0.5 || abs($0.height - $1.height) > 0.5 }
            }
            return rects(cards, other.cards) || rects(contents, other.contents) || rects(surfaces, other.surfaces)
                || insets.count != other.insets.count
                || zip(insets, other.insets).contains { abs($0.top - $1.top) > 0.5 || abs($0.bottom - $1.bottom) > 0.5 }
                || covers.count != other.covers.count || zip(covers, other.covers).contains { abs($0 - $1) > 0.01 }
        }

        var description: String {
            "cards \(cards) contents \(contents) insets \(insets.map { "\($0.top)/\($0.bottom)" }) covers \(covers) surfaces \(surfaces)"
        }
    }

    let app: MountedFixture
    let test: XCTestCase
    let name: String
    private var baselines: [Int: Layout] = [:]

    init(app: MountedFixture, test: XCTestCase, name: String) {
        self.app = app
        self.test = test
        self.name = name
    }

    var chain: [UIViewController] {
        var chain: [UIViewController] = []
        var next = app.window.rootViewController?.presentedViewController
        while let controller = next, !controller.isBeingDismissed { chain.append(controller); next = controller.presentedViewController }
        return chain
    }

    var depth: Int { chain.count }

    func keyboard(_ height: CGFloat?, local: Bool = true, change: Bool = false) {
        let window = app.window.bounds
        let frame = CGRect(x: 0, y: window.maxY - (height ?? 0), width: window.width, height: height == 0 || height == nil ? 336 : height!)
        let shown = CGRect(x: 0, y: height == 0 ? window.maxY : frame.minY, width: frame.width, height: frame.height)
        let info: [AnyHashable: Any] = [
            UIResponder.keyboardFrameEndUserInfoKey: NSValue(cgRect: height == nil ? frame.offsetBy(dx: 0, dy: frame.height) : shown),
            UIResponder.keyboardIsLocalUserInfoKey: local,
            UIResponder.keyboardAnimationDurationUserInfoKey: 0.25,
            UIResponder.keyboardAnimationCurveUserInfoKey: 7,
        ]
        NotificationCenter.default.post(name: UIResponder.keyboardWillChangeFrameNotification, object: nil, userInfo: info)
        guard !change else { return }
        NotificationCenter.default.post(name: height == nil ? UIResponder.keyboardWillHideNotification : UIResponder.keyboardWillShowNotification,
                                        object: nil, userInfo: info)
    }

    func layout() async throws -> Layout {
        var found: Layout?
        _ = try await app.still("\(name): the sheet stack") {
            let layout = self.capture()
            found = layout
            return (layout.cards + layout.contents + layout.surfaces).flatMap { [$0.minX, $0.minY, $0.width, $0.height].map(Double.init) }
                + layout.covers.map(Double.init) + layout.insets.flatMap { [Double($0.top), Double($0.bottom)] }
        }
        return found!
    }

    private func capture() -> Layout {
        let chain = chain
        let cards = chain.compactMap { $0.view.superview }
        func frame(_ view: UIView) -> CGRect { let layer = view.layer.presentation() ?? view.layer; return layer.convert(layer.bounds, to: nil) }
        let surfaces = chain.last.map { front in
            MountedFixture.elements(in: front.view).filter { (MountedFixture.identifier($0) ?? "").hasPrefix("tron-sheet-surface") }.map(\.accessibilityFrame)
        } ?? []
        return Layout(cards: cards.map(frame), contents: chain.map { $0.view.frame }, insets: chain.map(\.additionalSafeAreaInsets),
                      covers: cards.map { card in card.superview?.subviews.first { $0 !== card }?.backgroundColor?.cgColor.alpha ?? 0 },
                      surfaces: surfaces)
    }

    func recordBaselines() async throws {
        try await present()
        baselines[1] = try await layout()
        try await push()
        baselines[2] = try await layout()
        try await pop()
        try await assertBaseline(1, "popped back while recording the baseline")
        try await dismiss()
    }

    func tap(_ key: String) async throws {
        for _ in 0..<MountedFixture.hangFrames {
            if let node = app.element(key), node.accessibilityActivate() { return }
            await MountedFixture.nextFrame()
        }
        throw FixtureNotReady(description: "\(name): \(key) never activated\n\(app.tree())")
    }

    func reveal(_ key: String) async throws -> NSObject {
        var node: NSObject?
        try await app.until("\(key) exists") { node = app.element(key); return node != nil }
        try await app.reveal(node!)
        return app.element(key) ?? node!
    }

    func present() async throws {
        try await app.activate("Open Settings")
        try await app.until("\(name): Settings opens") { depth == 1 }
    }

    func push() async throws {
        let from = depth
        _ = try await reveal("settings-link-Connections")
        try await app.activate("settings-link-Connections")
        try await app.until("\(name): Connections opens") { depth == from + 1 }
    }

    func pop() async throws {
        let from = depth
        try await app.activate("Done")
        try await app.until("\(name): the top sheet closes") { depth == from - 1 }
    }

    func dismiss() async throws { try await pop() }

    func swipe(complete: Bool) async throws {
        let drag = try XCTUnwrap(HostedPresentationProbe.sheetDrag)
        let top = try XCTUnwrap(chain.last)
        drag(top, .began, 0, 0)
        drag(top, .changed, 40, 0)
        await MountedFixture.nextFrame()
        drag(top, .ended, 40, complete ? 1800 : 0)
        try await app.until("\(name): the swipe settles") { true }
    }

    func assertLifted(_ height: CGFloat, _ what: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let layout = try await layout()
        let keyboard = app.window.bounds.maxY - height
        XCTAssertEqual(layout.cards.last?.maxY ?? 0, keyboard - 8, accuracy: 0.5,
                       "\(name), \(what): the front sheet rests 8 pt above the keyboard\n\(layout)", file: file, line: line)
        XCTAssertEqual(layout.covers.first ?? 0, 1, accuracy: 0.01,
                       "\(name), \(what): the chat's chrome is covered while the keyboard lifts the sheet\n\(layout)", file: file, line: line)
    }

    func assertBaseline(_ depth: Int, _ what: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        try await assertMatches(try XCTUnwrap(baselines[depth], "\(name): a \(depth)-deep baseline"), what, file: file, line: line)
    }

    func assertMatches(_ baseline: Layout, _ what: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        try await app.until("\(name), \(what): the stack settles") { true }
        let layout = try await layout()
        XCTAssertFalse(layout.differs(from: baseline),
                       "\(name), \(what): the layout matches the no-keyboard baseline\nnow  \(layout)\nbase \(baseline)", file: file, line: line)
    }
}
