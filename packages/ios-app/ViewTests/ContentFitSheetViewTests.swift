import UIKit
import UIKit.UIGestureRecognizerSubclass
import XCTest
@testable import TronMobile

@MainActor
final class ContentFitSheetViewTests: ShuffledTestCase {
    func testToolsSheetOpensAtItsFinalHeight() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-expanded-review", "-six-ui-surface", "worker-tools-short"]) { app in
            let trace = try await SheetTrace.record(app, frames: 90)
            trace.assertStill("Tools opens at its final content height")
            XCTAssertGreaterThan(trace.final.minY, app.window.bounds.height * 0.4, "Two tools fit, so the sheet does not open large\n\(trace)")
        }
    }

    func testManageHomeShowsItsStructureBeforeDataAndKeepsItsHeight() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-sheet-presentation-loading"]) { app in
            try await openHome(app)
            UIView.setAnimationsEnabled(true)
            try await app.activate("session-context-button")
            let structure = ["home-context-summary", "home-manage-tasks", "home-manage-controls"]
            var opened: [String: Bool] = [:]
            let trace = try await SheetTrace.record(app, frames: 240, ready: { app.element("home-sheet-done-manage") != nil }) { index in
                if index == 0 {
                    for id in structure + ["sheet-loading", "home-manage-placeholder"] { opened[id] = app.element(id) != nil }
                }
                if index == 20 {
                    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
                        CFNotificationName(rawValue: "com.tron.mobile.fixture.home.release-task-list" as CFString), nil, nil, true)
                }
            }
            for id in structure { XCTAssertEqual(opened[id], true, "\(id) is laid out in the first presented frame") }
            XCTAssertEqual(opened["home-manage-placeholder"], true, "Loading content uses the shared placeholder style")
            XCTAssertEqual(opened["sheet-loading"], false, "Manage Home shows its structure, not a sheet-wide pulse")
            try await app.until("Home data arrives") { app.element("home-manage-state") != nil && app.element("home-manage-placeholder") == nil }
            trace.assertStill("Arriving data fills the placeholders without resizing the sheet", against: app)
        }
    }

    func testFittedSheetsNeitherScrollNorClipTheirContent() async throws {
        for surface in ["worker-tools-short", "worker-thinking"] {
            try await mounted(["-tron-settings-fixture", "-settings-expanded-review", "-six-ui-surface", surface]) { app in
                try await assertFitted(app, surface)
            }
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready"]) { app in
            try await openManageHome(app)
            try await assertFitted(app, "manage-home")
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("Decisions opens") { app.element("decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001") != nil }
            try await assertFitted(app, "decisions")
            try await app.activate("decision-center-history")
            try await app.until("History opens") { app.element("decision-history-dc-aaaaaaaa-0000-0000-0000-000000000004") != nil && sheetChain(app).count == 2 }
            try await assertFitted(app, "decision-history")
            try await app.activate("decision-history-dc-aaaaaaaa-0000-0000-0000-000000000004")
            try await app.until("details load") { app.element("decision-details-option-land") != nil && sheetChain(app).count == 3 }
            try await assertFitted(app, "decision-details")
        }
        for (row, child) in [("Subagent History", nil), ("Instructions", nil), ("Session History", "history-row-fixture-prompt")] as [(String, String?)] {
            try await mounted(["-tron-session-configuration-fixture", "-manage-session-review"]) { app in
                try await app.activate("Manage running session")
                try await app.activate(row)
                if let child { try await app.activate(child) }
                try await app.until("\(row) presents") { app.element("sheet-loading") == nil && app.button("Done") != nil }
                try await assertFitted(app, child == nil ? row.lowercased().replacingOccurrences(of: " ", with: "-") : "history-entry")
            }
        }
    }

    func testLastCardSitsOneInsetInsideTheSheetWithConcentricCorners() async throws {
        for surface in ["worker-tools-short", "worker-report", "worker-ask-user", "worker-zoom"] {
            try await mounted(["-tron-settings-fixture", "-settings-expanded-review", "-six-ui-surface", surface]) { app in
                try await assertEvenInset(app, surface)
            }
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready"]) { app in
            try await openManageHome(app)
            try await assertEvenInset(app, "manage-home")
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions"]) { app in
            try await app.activate("decision-dashboard-row")
            try await app.until("Decisions opens") { app.element("decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001") != nil }
            try await assertEvenInset(app, "decisions")
        }
        try await mounted(["-tron-ask-user-fixture", "-tron-ask-user-queued-message"]) { app in
            try await app.until("the queued message editor") { app.element("Queued message") != nil }
            try await assertEvenInset(app, "queued-message", ready: "Save queued message")
        }
        try await mounted(["-tron-session-configuration-fixture", "-manage-session-review"]) { app in
            try await app.activate("Manage running session")
            try await app.activate("Session History")
            try await app.activate("history-row-fixture-prompt")
            try await app.until("the history entry content") { app.element("sheet-loading") == nil && app.element("Nested history prompt") != nil }
            try await assertEvenInset(app, "history-entry")
        }
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            try await assertEvenInset(app, "settings")
            for (step, (key, checked)) in [("settings-link-Connections", true), ("Details for Fixture", true), ("Server info", true)].enumerated() {
                try await app.waitForTopSheetToSettle()
                _ = try await revealed(app, key)
                try await app.activate(key)
                try await app.until("\(key) opens") { sheetChain(app).count == step + 2 }
                if checked { try await assertEvenInset(app, key) }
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

    func testOnlyTheLastCardOfAFittedSheetTakesTheCornerClearance() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-inbound-events"]) { app in
            try await openHome(app)
            _ = try await revealed(app, "inbound-event-inbound-updated")
            try await app.activate("inbound-event-inbound-updated")
            try await app.until("Tron updated opens") { app.button("Technical details") != nil }
            try await app.activate("Technical details")
            try await app.until("its technical details open") { sheetChain(app).count == 2 }
            try await assertEvenInset(app, "tron-updated-technical")
            let nodes = MountedFixture.elements(in: app.top)
            let cards = nodes.filter { (MountedFixture.identifier($0) ?? "").hasPrefix("tron-sheet-surface") }.map(\.accessibilityFrame).sorted { $0.maxY < $1.maxY }
            let scale = sheetFrame(app).width / app.window.bounds.width
            let excess = cards.map { card in
                let content = nodes.filter { !($0.accessibilityLabel ?? "").isEmpty && card.insetBy(dx: -0.5, dy: -0.5).contains($0.accessibilityFrame) }.map(\.accessibilityFrame)
                let above = (content.map(\.minY).min() ?? card.minY) - card.minY
                let below = card.maxY - (content.map(\.maxY).max() ?? card.maxY)
                return (below - above) / scale
            }
            XCTAssertEqual(cards.count, 3, "Event metadata, raw text and details JSON are the sheet's cards: \(cards)")
            for value in excess.dropLast() {
                XCTAssertEqual(value, 0, accuracy: 0.5, "A card that is not last pads its bottom like its top: \(cards) \(excess)")
            }
            XCTAssertEqual(excess.last ?? -1, TronSheetLayout.lastSurfaceClearance(radius: 12), accuracy: 0.5,
                           "Only the last card clears the sheet's concentric corner: \(cards) \(excess)")
        }
    }

    func testAPromotedDecisionCardsTextHoldsItsPlaceInTheCard() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-decisions"]) { app in
            let front = "decision-card-dc-aaaaaaaa-0000-0000-0000-000000000001"
            let next = "decision-card-dc-aaaaaaaa-0000-0000-0000-000000000002"
            try await app.activate("decision-dashboard-row")
            try await app.until("the stack") { app.element(front) != nil }
            try await app.waitForTopSheetToSettle()
            let later = try XCTUnwrap(MountedFixture.elements(in: app.top).lazy.compactMap { node in
                node.accessibilityCustomActions?.first { $0.name == "Later" }
            }.first, "the front card offers Later")
            UIView.setAnimationsEnabled(true)
            _ = later.actionHandler?(later)
            var samples: [[String: CGRect]] = []
            var width: CGFloat = 0
            for _ in 0..<90 {
                await MountedFixture.nextFrame()
                guard let card = app.element(next)?.accessibilityFrame, card.width > 0 else { continue }
                width = card.width
                var texts: [String: CGRect] = [:]
                for node in MountedFixture.elements(in: app.top) where node !== app.element(next) {
                    let frame = node.accessibilityFrame
                    guard let label = node.accessibilityLabel, !label.isEmpty, node.isAccessibilityElement,
                          card.insetBy(dx: -1, dy: -1).contains(frame) else { continue }
                    texts[label] = CGRect(x: (frame.minX - card.minX) / card.width, y: (frame.minY - card.minY) / card.width,
                                          width: frame.width / card.width, height: frame.height / card.width)
                }
                if !texts.isEmpty { samples.append(texts) }
            }
            UIView.setAnimationsEnabled(false)
            let settled = try XCTUnwrap(samples.last, "the promoted card's content was sampled")
            XCTAssertGreaterThan(settled.count, 5, "the promoted card's text was found: \(settled.keys)")
            for (label, rest) in settled {
                let drift = samples.compactMap { $0[label] }.map { max(abs($0.minX - rest.minX), abs($0.minY - rest.minY), abs($0.width - rest.width), abs($0.height - rest.height)) }.max() ?? 0
                XCTAssertLessThan(drift * width, 1.5, "\(label): text arrives laid out and moves only with its card, it never slides or rewraps (drift \(drift * width) pt)")
            }
        }
    }

    func testADecisionCardKeepsTheRestingCornerUnderAHardwareKeyboard() async throws {
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready"]) { app in
            let window = app.window.bounds
            let post = { (name: Notification.Name, frame: CGRect) in
                NotificationCenter.default.post(name: name, object: nil, userInfo: [
                    UIResponder.keyboardFrameEndUserInfoKey: NSValue(cgRect: frame), UIResponder.keyboardIsLocalUserInfoKey: true,
                    UIResponder.keyboardAnimationDurationUserInfoKey: 0.25, UIResponder.keyboardAnimationCurveUserInfoKey: 7])
            }
            post(UIResponder.keyboardWillShowNotification, CGRect(x: 0, y: window.maxY, width: window.width, height: 336))
            defer { post(UIResponder.keyboardWillHideNotification, CGRect(x: 0, y: window.maxY, width: window.width, height: 336)) }
            await MountedFixture.nextFrame()
            let card = CGRect(x: 0, y: 0, width: 300, height: 200)
            let corner = DecisionPresentation.cardShape(fitted: true).path(in: card)
            XCTAssertFalse(corner.contains(CGPoint(x: 8, y: card.maxY - 8)),
                           "A hardware keyboard that overlaps nothing leaves the card's bottom corner at the resting concentric radius")
            XCTAssertTrue(corner.contains(CGPoint(x: 8, y: 8)), "The top corner keeps the card radius")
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

    func testArtifactsOpensAtItsFinalHeightWithEveryRowInside() async throws {
        for delayed in [false, true] {
            try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts"] + (delayed ? ["-artifacts-delay"] : [])) { app in
                try await app.activate("Artifacts")
                var placeholder = false
                let trace = try await SheetTrace.record(app, frames: 150, ready: { app.element("Done") != nil }) { index in
                    if index == 0 { placeholder = app.element("artifacts-placeholder") != nil }
                }
                if delayed { XCTAssertTrue(placeholder, "Artifacts lays out placeholder rows while it loads") }
                trace.assertStill("Artifacts opens at its final height", against: app)
                try await app.until("the artifact rows") { app.element("artifact-row-usage-dashboard-card-container") != nil }
                try await assertFitted(app, "artifacts\(delayed ? "-delayed" : "")")
            }
        }
    }

    func testScrollingFeedShowsThePositionChipWhereItRests() async throws {
        try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-reports", "40"]) { app in
            try await app.activate("Artifacts")
            var chips: [CGFloat?] = []
            let trace = try await SheetTrace.record(app, frames: 150, ready: { app.element("Done") != nil }) { _ in
                chips.append(app.element("feed-position-chip").map { $0.accessibilityFrame.maxY - sheetFrame(app).maxY })
            }
            try await app.waitForTopSheetToSettle()
            try await settle(app, "artifacts-40")
            let rests = app.element("feed-position-chip").map { $0.accessibilityFrame.maxY - sheetFrame(app).maxY }
            let scroll = try XCTUnwrap(mainScroll(app))
            let scrolls = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom > scroll.bounds.height + 1
            let log = "chip offsets per frame: \(chips.map { $0.map { "\(Int($0))" } ?? "-" }.joined(separator: " "))\n\(trace)"
            XCTAssertTrue(scrolls, "Forty reports scroll in the full-height sheet")
            let rest = try XCTUnwrap(rests, "A feed that scrolls shows the position chip\n\(log)")
            let first = try XCTUnwrap(chips.firstIndex { $0 != nil }, "The chip appears while the sheet opens\n\(log)")
            XCTAssertTrue(chips[first...].allSatisfy { $0.map { abs($0 - rest) <= 0.5 } ?? false },
                          "Once shown, the chip stays at its resting position on every frame\n\(log)")
        }
    }

    func testFeedThatFitsItsViewportNeverShowsThePositionChip() async throws {
        for delayed in [false, true] {
            try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-reports", "2"] + (delayed ? ["-artifacts-delay"] : [])) { app in
                try await app.activate("Artifacts")
                var chips: [Bool] = []
                let trace = try await SheetTrace.record(app, frames: 150, ready: { app.element("Done") != nil }) { _ in
                    chips.append(app.element("feed-position-chip") != nil)
                }
                try await app.until("the report rows") { MountedFixture.elements(in: app.top).contains { (MountedFixture.identifier($0) ?? "").hasSuffix("_report-1-card-container") } }
                try await settle(app, "artifacts-2\(delayed ? "-delayed" : "")")
                let scroll = try XCTUnwrap(mainScroll(app))
                let needed = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom
                XCTAssertLessThanOrEqual(needed, scroll.bounds.height + 0.5, "Two reports fit their viewport (delayed \(delayed))\n\(trace)")
                XCTAssertNil(app.element("feed-position-chip"), "A feed that fits its viewport shows no position chip (delayed \(delayed))\n\(trace)")
                XCTAssertFalse(chips.contains(true), "A feed that fits never shows the chip while its sheet opens (delayed \(delayed)): \(chips.map { $0 ? "C" : "-" }.joined())\n\(trace)")
            }
        }
    }

    func testArtifactsNearTheFitBoundaryKeepTheirHeightAndChipStill() async throws {
        for reports in 7...12 {
            try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-reports", "\(reports)"]) { app in
                try await app.activate("Artifacts")
                var chips: [CGFloat?] = []
                let trace = try await SheetTrace.record(app, frames: 150, ready: { app.element("Done") != nil }) { _ in
                    chips.append(app.element("feed-position-chip").map { $0.accessibilityFrame.maxY - sheetFrame(app).maxY })
                }
                let log = "\(reports) reports; chip offsets per frame: \(chips.map { $0.map { "\(Int($0))" } ?? "-" }.joined(separator: " "))\n\(trace)"
                trace.assertStill("\(reports) reports open at their final height", against: app)
                try await settle(app, "artifacts-\(reports)")
                let scroll = try XCTUnwrap(mainScroll(app))
                let overflows = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom > scroll.bounds.height + 0.5
                let rest = app.element("feed-position-chip").map { $0.accessibilityFrame.maxY - sheetFrame(app).maxY }
                XCTAssertEqual(rest != nil, overflows, "The chip shows exactly when the feed overflows its viewport\n\(log)")
                let first = chips.firstIndex { $0 != nil } ?? chips.endIndex
                XCTAssertTrue(chips[first...].allSatisfy { chip in chip.map { abs($0 - (rest ?? .nan)) <= 0.5 } ?? false },
                              "Once shown, the chip never hides or moves while the sheet opens\n\(log)")
            }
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

    func testNestedSheetFitsItsOwnContentWhileItsParentStepsBackUnresized() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            _ = try await revealed(app, "settings-link-Connections")
            try await assertNested(app, "settings-connections") { try await app.activate("settings-link-Connections") }
        }
        try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready"]) { app in
            try await openManageHome(app)
            try await app.activate("home-manage-controls")
            try await app.until("the Disable Home row") { app.element("home-manage-disable") != nil && sheetChain(app).count == 2 }
            try await assertNested(app, "manage-home-disable-confirmation") { try await app.activate("home-manage-disable") }
        }
    }

    func testCoveredSheetsMatchTheFrontSheetsHeightAndBottomEdge() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let parent = sheetChain(app)[0]
            @MainActor func card(_ controller: UIViewController) -> CGRect {
                let view = controller.view.superview!
                let layer = view.layer.presentation() ?? view.layer
                return layer.convert(layer.bounds, to: nil)
            }
            let own = card(parent)
            _ = try await revealed(app, "settings-link-Connections")
            try await app.activate("settings-link-Connections")
            try await app.until("Connections over Settings") { sheetChain(app).count == 2 }
            try await app.waitForTopSheetToSettle()
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            let front = card(sheetChain(app)[1])
            let covered = card(parent)
            let log = "own \(own) covered \(covered) front \(front)"
            XCTAssertLessThan(front.minY, own.minY - 12, "the sheet over it is taller than the covered sheet: \(log)")
            XCTAssertEqual(covered.minX, front.minX + 10, accuracy: 0.5, "the covered card keeps the deck's 10 pt side inset: \(log)")
            XCTAssertEqual(covered.width, front.width - 20, accuracy: 0.5, "the covered card keeps the deck's 10 pt side inset: \(log)")
            XCTAssertEqual(covered.maxY, front.maxY, accuracy: 0.5, "the covered card grows down to the front sheet's bottom: \(log)")
            XCTAssertEqual(covered.minY, front.minY - 12, accuracy: 0.5, "the covered card keeps its 12 pt band above the front sheet: \(log)")
            try await app.activate("Done")
            try await app.until("Connections closes") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            let back = card(parent)
            XCTAssertEqual(back.minY, own.minY, accuracy: 0.5, "the uncovered card shrinks back to its own height: \(back) vs \(own)")
            XCTAssertEqual(back.width, own.width, accuracy: 0.5, "the uncovered card returns to its own width: \(back) vs \(own)")
        }
    }

    func testDeepStackIsACompactDeck() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            for (step, key) in ["settings-link-Connections", "Details for Fixture", "Server info"].enumerated() {
                try await app.waitForTopSheetToSettle()
                _ = try await revealed(app, key)
                try await app.activate(key)
                try await app.until("\(key) opens") { sheetChain(app).count == step + 2 }
            }
            try await app.waitForTopSheetToSettle()
            let frames = sheetChain(app).map(rendered)
            let front = frames.last!
            let log = frames.map { "\(Int($0.minY))/\(Int($0.minX))x\(Int($0.width))" }.joined(separator: " ")
            for i in (0..<frames.count - 1).reversed() {
                let above = frames[i].minY, next = frames[i + 1].minY
                XCTAssertLessThan(above, next - 1, "sheet \(i + 1) peeks above sheet \(i + 2): \(log)")
                XCTAssertGreaterThanOrEqual(above, next - 12.5, "sheet \(i + 1) shows at most one 12 pt band above sheet \(i + 2): \(log)")
                XCTAssertLessThan(frames[i].width, frames[i + 1].width - 1, "sheet \(i + 1) is narrower than sheet \(i + 2): \(log)")
                XCTAssertEqual(frames[i].midX, front.midX, accuracy: 0.5, "the deck is centred: \(log)")
                XCTAssertGreaterThan(above, app.window.safeAreaInsets.top, "inside the screen, clear of the status bar: \(log)")
            }
            XCTAssertLessThan(front.minY - frames[0].minY, 40, "a compact deck: \(log)")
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

    func testDragsStartingOnTheTerminalNeverMoveTheSheet() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let sheet = sheetChain(app)[0]
            let begins = try XCTUnwrap(HostedPresentationProbe.sheetDragBegins)
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            let surface = terminal.convert(terminal.bounds, to: nil)
            let chrome = sheetFrame(app)
            XCTAssertTrue(begins(sheet, CGPoint(x: chrome.midX, y: chrome.minY + 6)), "The sheet still drags from its chrome above the terminal")
            for touchScrolling in [false, true] {
                terminal.allowMouseReporting = !touchScrolling
                XCTAssertFalse(begins(sheet, CGPoint(x: surface.midX, y: surface.midY)),
                               "A drag on the terminal goes to the terminal, not the sheet (touch scrolling \(touchScrolling))")
            }
        }
    }

    func testTerminalKeyBarRidesTheKeyboardOutsideTheSheet() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let sheet = sheetChain(app)[0]
            let resting = card(sheet)
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            let keys = UIView(frame: CGRect(x: 0, y: 0, width: app.window.bounds.width, height: 300))
            keys.autoresizingMask = .flexibleWidth
            terminal.inputView = keys
            defer { terminal.inputView = nil; _ = terminal.resignFirstResponder() }
            @MainActor func onScreen(_ view: UIView) -> CGRect {
                let layer = view.layer.presentation() ?? view.layer
                return layer.convert(layer.bounds, to: nil)
            }
            @MainActor func bar(_ label: String) -> NSObject? {
                for scene in UIApplication.shared.connectedScenes {
                    guard let scene = scene as? UIWindowScene else { continue }
                    for window in scene.windows { if let node = app.element(label, in: window) { return node } }
                }
                return nil
            }
            @MainActor func screen(_ name: String) {
                let windows = (app.window.windowScene?.windows ?? []).filter { !$0.isHidden }.sorted { $0.windowLevel < $1.windowLevel }
                let shot = XCTAttachment(image: UIGraphicsImageRenderer(bounds: app.window.bounds).image { _ in
                    for window in windows { window.drawHierarchy(in: window.frame, afterScreenUpdates: true) }
                })
                shot.name = "terminal-key-bar-\(name)"; shot.lifetime = .keepAlways; add(shot)
            }

            XCTAssertTrue(terminal.becomeFirstResponder())
            _ = try await app.still("the keyboard comes up") {
                keys.window == nil ? nil : [onScreen(keys).minY, card(sheet).maxY].map(Double.init)
            }
            let keyboardTop = onScreen(keys).minY
            let lifted = card(sheet)
            XCTAssertNil(app.element("Dismiss keyboard", in: app.top), "No key of the bar stays inside the sheet")
            for label in ["Escape", "Dismiss keyboard"] {
                let key = try XCTUnwrap(bar(label), "\(label) is on screen with the keyboard").accessibilityFrame
                XCTAssertGreaterThan(key.minY, lifted.maxY, "\(label) sits below the sheet's bottom, outside it: key \(key) sheet \(lifted)")
                XCTAssertLessThanOrEqual(key.maxY, keyboardTop + 0.5, "\(label) sits on the keyboard, not under it: key \(key) keyboard \(keyboardTop)")
                XCTAssertLessThan(keyboardTop - key.maxY, 12, "\(label) rests on the keyboard's top: key \(key) keyboard \(keyboardTop)")
            }
            let gap = keyboardTop - lifted.maxY
            screen("keyboard-up")
            XCTAssertGreaterThan(gap, 42, "The sheet lifts above the whole key bar: gap \(gap)")

            for show in [false, true] {
                UIView.setAnimationsEnabled(true)
                _ = show ? terminal.becomeFirstResponder() : terminal.resignFirstResponder()
                var samples: [String] = []
                for _ in 0..<45 {
                    await MountedFixture.nextFrame()
                    guard keys.window != nil else { continue }
                    let now = onScreen(keys).minY - card(sheet).maxY
                    samples.append(String(format: "%.1f", now))
                    XCTAssertEqual(now, gap, accuracy: 2, "The sheet and the key bar move with the keyboard as one (\(show ? "show" : "hide")): \(samples)")
                }
                UIView.setAnimationsEnabled(false)
                try await app.until("the keyboard settles") { show == (keys.window != nil) }
            }

            _ = terminal.resignFirstResponder()
            try await app.until("the keyboard goes down") { keys.window == nil && bar("Dismiss keyboard") == nil }
            try await app.waitForTopSheetToSettle()
            XCTAssertEqual(card(sheet).maxY, resting.maxY, accuracy: 0.5, "The sheet returns to where it rested")
            screen("keyboard-down")
        }
    }

    func testTwoFingerPansScrollTmuxWithWheelStepsWhileOneFingerStillDrags() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            try await app.waitForTopSheetToSettle()
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            var sent = ""
            HostedPresentationProbe.record = { kind, value in if kind == "terminal-send" { sent += value } }
            defer { HostedPresentationProbe.record = nil }
            terminal.feed(text: "\u{1b}[?1002h\u{1b}[?1006h")
            let line = terminal.bounds.height / CGFloat(terminal.getTerminal().rows)
            let center = CGPoint(x: terminal.bounds.midX, y: terminal.bounds.midY)

            let finger = ScriptedPan(host: terminal, touches: 1, at: center)
            XCTAssertTrue(terminal.gestureRecognizerShouldBegin(finger), "A one-finger pan still begins")
            for state in [UIGestureRecognizer.State.began, .changed] {
                finger.scriptedState = state
                finger.point.y += line * 2
                terminal.perform(NSSelectorFromString("panMouseHandler:"), with: finger)
            }
            XCTAssertTrue(sent.contains("\u{1b}[<0;") && sent.contains("\u{1b}[<32;"), "One finger sends a button-1 press and drag: \(sent.debugDescription)")
            XCTAssertFalse(sent.contains("\u{1b}[<64;") || sent.contains("\u{1b}[<65;"), "One finger sends no wheel steps: \(sent.debugDescription)")

            XCTAssertFalse(terminal.gestureRecognizerShouldBegin(ScriptedPan(host: terminal, touches: 2, at: center)),
                           "A two-finger pan never starts a mouse drag or selection")
            let wheel = try XCTUnwrap(terminal.gestureRecognizers?.first { ($0 as? UIPanGestureRecognizer)?.minimumNumberOfTouches == 2 },
                                      "The terminal has a two-finger pan")
            XCTAssertTrue(terminal.gestureRecognizerShouldBegin(wheel), "The two-finger pan begins while the app reports the mouse")
            let pan = ScriptedPan(host: terminal, touches: 2, at: center)
            pan.scriptedState = .changed
            for (travel, button, steps) in [(3.4, 64, 3), (-2.2, 65, 2)] {
                sent = ""
                pan.travel = CGPoint(x: 0, y: line * travel)
                terminal.perform(NSSelectorFromString("wheelPanned:"), with: pan)
                XCTAssertEqual(sent.components(separatedBy: "\u{1b}[<\(button);").count - 1, steps,
                               "Moving two fingers \(travel) lines sends \(steps) wheel \(button) steps: \(sent.debugDescription)")
                XCTAssertFalse(sent.contains("\u{1b}[<0;") || sent.contains("\u{1b}[<32;"), "Two fingers send no press or drag: \(sent.debugDescription)")
            }
            terminal.allowMouseReporting = false
            XCTAssertFalse(terminal.gestureRecognizerShouldBegin(wheel), "Touch scrolling keeps local scrolling instead of wheel steps")
        }
    }

    func testTerminalCopiesLandOnTheClipboardAsPlainText() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-terminal"]) { app in
            try await app.activate("Open Terminal")
            try await app.until("the terminal sheet opens") { sheetChain(app).count == 1 }
            let terminal = try XCTUnwrap(MountedFixture.views(TronNativeTerminalView.self, in: app.top).first)
            let copied = "tmux copy — ünïcode ✓"
            UIPasteboard.general.items = []
            terminal.feed(text: "\u{1b}]52;c;\(Data(copied.utf8).base64EncodedString())\u{7}")
            XCTAssertEqual(UIPasteboard.general.string, copied, "An OSC 52 copy from tmux is plain text on the clipboard")
            XCTAssertEqual(UIPasteboard.general.types, ["public.utf8-plain-text"], "An OSC 52 copy is never raw data")
            UIPasteboard.general.items = []
            terminal.selectAll(nil)
            terminal.copy(nil)
            XCTAssertEqual(UIPasteboard.general.string?.contains("fixture$"), true, "A native selection copies as plain text")
            XCTAssertEqual(UIPasteboard.general.types, ["public.utf8-plain-text"], "A native selection copy is never raw data")
        }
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

    func testLiftedSheetTakesTheKeyboardsCornerRadius() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-nested", "-settings-expanded-review"]) { app in
            let stack = KeyboardStack(app: app, test: self, name: "keyboard corners")
            try await stack.present()
            try await stack.push()
            try await app.waitForTopSheetToSettle()
            @MainActor func bottomRadius(_ controller: UIViewController) -> CGFloat {
                let card = controller.view.superview!
                return card.effectiveRadius(corner: .bottomLeft) * card.transform.a
            }
            let resting = bottomRadius(stack.chain[1])
            XCTAssertGreaterThan(resting, 45, "On the display the sheet keeps the display-concentric bottom corners")
            stack.keyboard(336)
            try await stack.assertLifted(336, "the pushed sheet is lifted")
            capture(app, "keyboard-lifted-corners")
            XCTAssertEqual(bottomRadius(stack.chain[1]), 27, accuracy: 0.5, "The lifted sheet's bottom corners match the keyboard's 27 pt corners")
            stack.keyboard(nil)
            try await app.waitForTopSheetToSettle()
            XCTAssertEqual(bottomRadius(stack.chain[1]), resting, accuracy: 0.5, "The display corners return with the keyboard down")
        }
    }

    func testTextEntryEndsOnTheKeyboardsDoneKeyWithNoBarAboveIt() async throws {
        XCTAssertTrue(TronTextEntry.isTypedReturn(from: "one two", to: "one\n two"), "A typed return in a multi-line field ends entry")
        XCTAssertFalse(TronTextEntry.isTypedReturn(from: "one", to: "one\ntwo"), "Pasted lines are text, not a return")
        XCTAssertFalse(TronTextEntry.isTypedReturn(from: "one", to: "one\r\n"), "A pasted line break is text, not a return")
        try await mounted(["-tron-settings-fixture", "-settings-nested"]) { app in
            try await app.activate("Open Settings")
            try await app.until("Settings opens") { sheetChain(app).count == 1 }
            _ = try await revealed(app, "settings-link-Appearance")
            try await app.activate("settings-link-Appearance")
            var found: UITextField?
            try await app.until("Chats per project") {
                found = MountedFixture.views(UITextField.self, in: app.top).first
                return found != nil
            }
            let field = try XCTUnwrap(found)
            XCTAssertEqual(field.keyboardType, .numbersAndPunctuation, "A whole-number field uses a keyboard that has a return key")
            XCTAssertEqual(field.returnKeyType, .done, "The keyboard's return key is the Done key")
            field.inputView = UIView(frame: .zero)
            XCTAssertTrue(field.becomeFirstResponder())
            for _ in 0..<10 { await MountedFixture.nextFrame() }
            let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
            XCTAssertFalse(windows.contains { window in MountedFixture.elements(in: window).contains { MountedFixture.identifier($0) == "text-entry-done" } },
                           "No Done bar above the keyboard")
            field.resignFirstResponder()
        }
    }

    func testEditingTheProviderKeyKeepsTheFittedHeight() async throws {
        try await mounted(["-tron-ask-user-fixture", "-tron-provider-key-fixture"]) { app in
            try await app.until("the provider-key review") { app.element("change-review-secret") != nil }
            try await app.waitForTopSheetToSettle()
            let field = try XCTUnwrap(MountedFixture.views(UITextField.self, in: app.top).first)
            let idle = try XCTUnwrap(mainScroll(app)).contentSize.height
            field.inputView = UIView(frame: .zero)
            field.inputAssistantItem.leadingBarButtonGroups = []
            field.inputAssistantItem.trailingBarButtonGroups = []
            XCTAssertTrue(field.becomeFirstResponder())
            field.insertText("sk-fixture-typed-key")
            for _ in 0..<30 { await MountedFixture.nextFrame() }
            NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil)
            try await app.waitForTopSheetToSettle()
            XCTAssertTrue(field.isFirstResponder, "the key field is still editing")
            XCTAssertEqual(try XCTUnwrap(mainScroll(app)).contentSize.height, idle, accuracy: 0.5,
                           "The key row keeps its height while its field editor is up")
            let trace = try await SheetTrace.record(app, frames: 90)
            trace.assertStill("Editing the provider key keeps the fitted height", against: app)
            try await assertFitted(app, "provider-key-editing")
            field.resignFirstResponder()
        }
    }

    func testQuestionPagesAreMeasuredBeforeTheSwipeAndTheSheetFollowsTheTurn() async throws {
        try await mounted(["-tron-ask-user-fixture", "-tron-ask-user-four-pages", "-tron-ask-user-styled"]) { app in
            try await app.until("the form") { app.element("Submit all answers") != nil }
            try await app.waitForTopSheetToSettle()
            @MainActor func pages() -> [UIScrollView] {
                MountedFixture.views(UIScrollView.self, in: app.top).filter { $0.bounds.width > 300 && $0.contentSize.height > 100 }
            }
            for turn in 1...3 {
                _ = try await app.still("page \(turn) settled") { [Double(sheetFrame(app).minY)] }
                XCTAssertEqual(pages().count, 4, "Turn \(turn): every page is laid out and measured before the finger moves")
                let drag = try XCTUnwrap(HostedPresentationProbe.questionPageDrag)
                let steps = 12
                var dragYs: [CGFloat] = []
                let trace = try await SheetTrace.record(app, frames: steps + 60, each: { index in
                    if index == 0 { drag(.began, -1, 0) }
                    if index > 0, index <= steps { drag(.changed, -CGFloat(index) * 22, 0) }
                    if index == steps + 1 { drag(.ended, -CGFloat(steps) * 22, -600) }
                    if index <= steps { dragYs.append(sheetFrame(app).minY) }
                })
                XCTAssertTrue(dragYs.allSatisfy { abs($0 - dragYs[0]) <= 0.5 }, "Turn \(turn): the sheet keeps its height under the finger: \(dragYs.map { Int($0) })")
                let moves = zip(trace.samples, trace.samples.dropFirst()).map { $1.minY - $0.minY }.filter { abs($0) > 0.5 }
                XCTAssertTrue(zip(moves, moves.dropFirst()).allSatisfy { ($0 > 0) == ($1 > 0) },
                              "Turn \(turn): the sheet takes the new page's height in one move\n\(trace)")
                XCTAssertEqual(trace.final.minY, sheetFrame(app).minY, accuracy: 0.5, "Turn \(turn): the sheet settles\n\(trace)")
            }
        }
    }

    func testKeyboardLiftsTheFittedSheetAboveIt() async throws {
        try await mounted(["-tron-ask-user-fixture"]) { app in
            try await app.until("the form") { app.element("Submit all answers") != nil }
            try await app.waitForTopSheetToSettle()
            _ = try await app.still("the fitted form") { [Double(sheetFrame(app).minY)] }
            let start = sheetFrame(app).minY
            let idle = try XCTUnwrap(mainScroll(app)).bounds.height
            XCTAssertGreaterThan(start, 120, "the form fits its content")
            let window = app.window.bounds
            let keyboard = CGRect(x: 0, y: window.maxY - 336, width: window.width, height: 336)
            let shown = try await SheetTrace.record(app, frames: 90, each: { index in
                guard index == 0 else { return }
                NotificationCenter.default.post(name: UIResponder.keyboardWillShowNotification, object: nil,
                                                userInfo: [UIResponder.keyboardFrameEndUserInfoKey: NSValue(cgRect: keyboard)])
            })
            let height = sheetFrame(app).height
            XCTAssertEqual(sheetFrame(app).maxY, keyboard.minY - 8, accuracy: 0.5, "The sheet rests 8 pt above the keyboard\n\(shown)")
            XCTAssertEqual(try XCTUnwrap(mainScroll(app)).bounds.height, idle, accuracy: 0.5, "The lifted sheet keeps its fitted height\n\(shown)")
            XCTAssertTrue(shown.samples.allSatisfy { abs($0.height - height) <= 0.5 }, "The sheet lifts without resizing\n\(shown)")
            shown.assertStill("The sheet rises above the keyboard in one move", against: app)
            let hidden = try await SheetTrace.record(app, frames: 90, each: { index in
                if index == 0 { NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil) }
            })
            XCTAssertEqual(hidden.final.minY, start, accuracy: 0.5, "Hiding the keyboard restores the fitted height\n\(hidden)")
        }
    }

    func testArtifactsErrorStaysInsideTheSheetInsets() async throws {
        try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts-error"]) { app in
            try await app.activate("Artifacts")
            try await app.until("the artifacts error") { app.element("artifacts-error") != nil }
            try await assertFitted(app, "artifacts-error")
            let sheet = sheetFrame(app)
            let notice = try XCTUnwrap(app.element("artifacts-error")).accessibilityFrame
            XCTAssertGreaterThanOrEqual(sheet.maxY - notice.maxY, notice.minX - sheet.minX - 1,
                "The error card keeps at least its side inset above the sheet's bottom edge: card \(notice) sheet \(sheet)")
        }
    }

    func testParentSheetAndItsCardsStayStillWhileASubsheetComesAndGoes() async throws {
        try await mounted(["-tron-settings-fixture", "-settings-expanded-review", "-six-ui-surface", "worker-report"]) { app in
            try await app.until("the report sheet") { app.button("Technical details") != nil && sheetChain(app).count == 1 }
            _ = try await app.still("the report sheet") { [Double(sheetFrame(app).minY)] }
            let parent = try XCTUnwrap(sheetChain(app).first)
            try assertSizedToContent(app, "the report sheet")
            @MainActor func bottomCard() -> CGRect? {
                MountedFixture.elements(in: parent.view).filter { (MountedFixture.identifier($0) ?? "").hasPrefix("tron-sheet-surface") }
                    .map(\.accessibilityFrame).max { $0.maxY < $1.maxY }
            }
            @MainActor func laidOut(_ card: CGRect) -> CGFloat {
                card.height * parent.view.bounds.height / parent.view.convert(parent.view.bounds, to: nil).height
            }
            let startCard = laidOut(try XCTUnwrap(bottomCard(), "the bottom card"))
            var ys: [CGFloat] = [], cards: [CGFloat] = [], sizes: [CGSize] = []
            let laidOutSize = parent.view.bounds.size
            UIView.setAnimationsEnabled(true)
            defer { UIView.setAnimationsEnabled(false) }
            try await app.activate("Technical details")
            var closedAt: Int?
            for index in 0..<200 {
                let layer = parent.view.layer.presentation() ?? parent.view.layer
                let frame = layer.convert(layer.bounds, to: nil)
                ys.append(frame.minY)
                sizes.append(layer.bounds.size)
                if let card = bottomCard() { cards.append(laidOut(card)) }
                if closedAt == nil, index > 40, sheetChain(app).count == 2 { try await app.activate("Done"); closedAt = index }
                await MountedFixture.nextFrame()
            }
            let trace = "PARENT_TRACE " + ys.enumerated().filter { $0.offset == 0 || abs($0.element - ys[$0.offset - 1]) > 0.25 }
                .map { "\($0.offset):\(Int($0.element))" }.joined(separator: " ")
            print(trace)
            let close = try XCTUnwrap(closedAt, "the subsheet closed")
            let opening = ys[..<close].indices.allSatisfy { index in ys[index] <= ys[..<close][...index].min()! + 0.5 }
            let closing = ys[close...].indices.allSatisfy { index in ys[index] >= ys[close...index].max()! - 0.5 }
            XCTAssertTrue(opening, "The sheet under a subsheet only steps back up, never tucked down\n\(trace)")
            XCTAssertTrue(closing, "The sheet under a subsheet returns down in one move, never up-down-up\n\(trace)")
            XCTAssertTrue(sizes.allSatisfy { abs($0.height - laidOutSize.height) <= 0.5 && abs($0.width - laidOutSize.width) <= 0.5 },
                          "The sheet under a subsheet never resizes: \(Set(sizes.map { "\(Int($0.width))x\(Int($0.height))" }))")
            XCTAssertEqual(ys.last!, ys.first!, accuracy: 0.5, "The sheet under a subsheet returns to its own height\n\(trace)")
            XCTAssertTrue(cards.allSatisfy { abs($0 - startCard) <= 0.5 },
                          "The bottom card keeps its laid-out height on every frame: \(Set(cards.map { Int($0) }).sorted())")
        }
    }

    func testHistoryOpensAtTheTopAndOpensSubSheets() async throws {
        for dark in [false, true] {
            let look = dark ? "dark" : "light"
            try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-history-long"] + (dark ? ["-home-dark"] : [])) { app in
                try await openManageHome(app)
                try await app.activate("home-manage-history")
                try await app.until("History opens on what Home reads now") { app.element("home-history-event-e0") != nil }
                try await settledCapture(app, "history-main-\(look)")
                let sheet = sheetFrame(app)
                let budget = try XCTUnwrap(app.element("home-history-window"), "the budget header is laid out")
                XCTAssertTrue(sheet.contains(budget.accessibilityFrame), "History opens at the top, its budget visible\n\(app.tree())")
                let scroll = try XCTUnwrap(mainScroll(app))
                try await app.until("the list rests at its end") {
                    let end = scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height
                    guard abs(scroll.contentOffset.y - end) < 0.5 else { scroll.setContentOffset(CGPoint(x: 0, y: end), animated: false); return false }
                    return app.element("home-history-event-e59") != nil
                }
                try await settledCapture(app, "history-bottom-\(look)")
                let last = try XCTUnwrap(app.element("home-history-event-e59")).accessibilityFrame
                XCTAssertLessThanOrEqual(last.maxY, sheet.maxY - app.window.safeAreaInsets.bottom / 2, "the last entry ends above the sheet's bottom edge")
                XCTAssertNil(app.element("tron-sheet-search-field"), "search stays hidden until the toolbar button opens it")
                let depth = sheetChain(app).count
                try await app.activate("home-history-event-e58")
                try await app.until("the message opens in a sub sheet") { sheetChain(app).count == depth + 1 && app.element("home-history-text-e58") != nil }
                try await settledCapture(app, "history-message-\(look)")
                try await closeTop(app, "home-history-done-message-e58", depth: depth)
                try await sheetSearch(app, "history-\(look)", query: "gate", hit: "home-history-event-h1") {
                    try await app.activate("home-history-event-h1")
                    try await app.until("a hit opens the message sub sheet with its whole text") {
                        sheetChain(app).count == depth + 1 && app.element("Nothing else changed.") != nil
                    }
                    try await closeTop(app, "home-history-done-message-h1", depth: depth)
                }
                try await app.activate("home-history-open-chapters")
                try await app.until("Chapters opens as a sub sheet") { sheetChain(app).count == depth + 1 && app.element("home-chapter-1") != nil }
                try await settledCapture(app, "history-chapters-\(look)")
                try await app.activate("home-chapter-1")
                try await app.until("the chapter opens as a sub sheet") { sheetChain(app).count == depth + 2 && app.element("home-history-chapter") != nil }
                try await settledCapture(app, "history-chapter-\(look)")
                var row = ""
                try await app.until("the chapter shows its messages") {
                    row = MountedFixture.elements(in: app.top).compactMap(MountedFixture.identifier)
                        .filter { $0.hasPrefix("home-history-event-e") }
                        .max { Int($0.dropFirst(20)) ?? 0 < Int($1.dropFirst(20)) ?? 0 } ?? ""
                    return !row.isEmpty
                }
                try await app.activate(row)
                try await app.until("a chapter message opens with its whole text") {
                    sheetChain(app).count == depth + 3 && app.element("Nothing else changed.") != nil
                }
                try await closeTop(app, "home-history-done-message-\(row.dropFirst(19))", depth: depth + 2)
                try await app.activate("home-history-transcript")
                try await app.until("the transcript opens as a sub sheet") { sheetChain(app).count == depth + 3 && app.element("home-chapter-transcript") != nil }
                try await settledCapture(app, "history-transcript-\(look)")
            }
        }
    }

    func testEverySheetSearchReturnsWhereItWas() async throws {
        for dark in [false, true] {
            let look = dark ? "dark" : "light"
            try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-sheet-dashboard-workers", "-dashboard-view-home"] + (dark ? ["-home-dark"] : [])) { app in
                try await app.activate("home-completed-view-all")
                try await app.until("the section sheet") { app.element(containing: "worker-done-7") != nil }
                try await app.waitForTopSheetToSettle()
                try await sheetSearch(app, "sessions-\(look)", query: "garden", hit: "home-completed-sheet-row-", missing: "worker-done-7") {}
            }
            try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-sheet-dashboard-workers", "-home-dashboard-other-sessions",
                               "-home-dashboard-archived", "-home-dashboard-behavior", "-home-decisions-empty", "-dashboard-view-home"] + (dark ? ["-home-dark"] : [])) { app in
                try await app.until("the dashboard with an empty Decisions row") {
                    app.element("decision-dashboard-row")?.accessibilityLabel == "Decisions, No decisions waiting"
                        && app.element("home-other-sessions-view-all") != nil
                }
                _ = try await app.still("the dashboard at rest") { app.element("home-other-sessions-view-all").map { [Double($0.accessibilityFrame.minY)] } }
                XCTAssertNil(app.element("archived-sessions-container"), "Archived lives in Other Sessions, not on the dashboard")
                capture(app, "dashboard-\(look)")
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
                    try await settledCapture(app, "other-sessions-\(slug)-archived-collapsed-\(look)")
                    try await app.activate("archived-sessions-container")
                    try await app.until("\(layout): archived rows") { app.element(containing: ":archived-trip") != nil }
                    let row = try XCTUnwrap(app.element(containing: ":archived-trip"))
                    XCTAssertEqual(Set(row.accessibilityCustomActions?.map(\.name) ?? []), ["Unarchive", "Delete"], "\(layout): unarchive and delete stay reachable")
                    try await app.reveal(row)
                    try await settledCapture(app, "other-sessions-\(slug)-archived-open-\(look)")
                    try await app.activate("archived-sessions-container")
                    try await app.until("\(layout): Archived collapses") { app.element(containing: ":archived-trip") == nil }
                    try await settledCapture(app, "other-sessions-\(slug)-search-hidden-\(look)")
                    try await sheetSearch(app, "other-sessions-\(slug)-\(look)", query: "budget",
                                          hit: "Monthly budget", missing: "Garden ideas", remeasure: layout == "By Project") {
                        try await app.until("\(layout): search finds archived rows too") { app.element(containing: ":archived-trip") != nil }
                        XCTAssertNil(app.element(containing: ":archived-notes"), "\(layout): archived rows are filtered by the query")
                    }
                    XCTAssertEqual(app.element("home-other-sessions-layout")?.accessibilityValue, layout, "search keeps the chosen layout")
                }
            }
            try await mounted(["-tron-home-dashboard-fixture", "-home-shell-ready", "-home-dashboard-archived", "-home-dashboard-behavior",
                               "-dashboard-view-home"] + (dark ? ["-home-dark"] : [])) { app in
                try await app.activate("home-other-sessions-view-all")
                try await app.until("View All reaches Archived with five or fewer other sessions") { app.element("archived-sessions-container") != nil }
            }
            for surface in ["models", "session-picker"] {
                try await mounted(["-tron-settings-fixture", "-six-ui-surface", surface] + (dark ? ["-settings-dark"] : [])) { app in
                    try await app.until("the \(surface) sheet presents") { sheetChain(app).count == 1 }
                    try await app.waitForTopSheetToSettle()
                    if surface == "models" {
                        try await sheetSearch(app, "models-\(look)", query: "kimi", hit: "Kimi K2.7 Code", missing: "DeepSeek V4 Pro") {}
                    } else {
                        try await sheetSearch(app, "session-picker-\(look)", query: "budget", hit: "Select Quarterly budget summary", missing: "Select Raindrop triage") {}
                    }
                }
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
        captureScreen(app, "search-\(name)")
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

    private func captureScreen(_ app: MountedFixture, _ name: String) {
        let windows = (app.window.windowScene?.windows ?? [app.window]).filter { !$0.isHidden }.sorted { $0.windowLevel < $1.windowLevel }
        let image = UIGraphicsImageRenderer(bounds: app.window.bounds, format: UIGraphicsImageRendererFormat(for: app.window.traitCollection)).image { _ in
            for window in windows { window.drawHierarchy(in: window.frame, afterScreenUpdates: true) }
        }
        let shot = XCTAttachment(image: image)
        shot.name = "sheet-\(name)"; shot.lifetime = .keepAlways; add(shot)
    }

    private func closeTop(_ app: MountedFixture, _ done: String, depth: Int) async throws {
        try await app.activate(done)
        try await app.until("the sub sheet closes") { sheetChain(app).count == depth }
        try await app.waitForTopSheetToSettle()
    }

    private func settledCapture(_ app: MountedFixture, _ name: String) async throws {
        try await app.waitForTopSheetToSettle()
        for _ in 0..<30 { await MountedFixture.nextFrame() }
        capture(app, name)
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

    private func assertNested(_ app: MountedFixture, _ name: String, open: () async throws -> Void) async throws {
        try await app.waitForTopSheetToSettle()
        let parent = try XCTUnwrap(sheetChain(app).last)
        let depth = sheetChain(app).count
        let start = rendered(parent)
        let model = parent.view.bounds.size
        var frames: [CGRect] = [], sizes: [CGSize] = []
        @MainActor func sample() {
            frames.append(rendered(parent))
            sizes.append((parent.view.layer.presentation() ?? parent.view.layer).bounds.size)
        }
        UIView.setAnimationsEnabled(true)
        try await open()
        let trace = try await SheetTrace.record(app, frames: 120, ready: { sheetChain(app).count == depth + 1 }) { _ in sample() }
        trace.assertStill("\(name): the nested sheet opens at its final height", against: app)
        try await assertFitted(app, "\(name)-over-parent")
        let child = sheetFrame(app)
        let covered = rendered(parent)
        XCTAssertLessThan(covered.width, child.width - 10, "\(name): the parent steps back narrower than the sheet over it, a deck card: \(covered) under \(child)")
        XCTAssertLessThanOrEqual(covered.minY, child.minY - 11.5, "\(name): the parent's top peeks above the sheet over it: \(covered) under \(child)")
        XCTAssertEqual(covered.minY, child.minY - 12, accuracy: 0.5, "\(name): the parent shows one 12 pt deck band above the sheet over it: \(covered) under \(child)")
        XCTAssertEqual(covered.width, child.width - 20, accuracy: 0.5, "\(name): the parent is 10 pt narrower per side: \(covered) under \(child)")
        XCTAssertEqual(covered.midX, child.midX, accuracy: 0.5, "\(name): the deck is centred")
        let window = app.window.bounds
        let keyboard = CGRect(x: 0, y: window.maxY - 336, width: window.width, height: 336)
        let keyboardFrom = sizes.count
        UIView.setAnimationsEnabled(true)
        NotificationCenter.default.post(name: UIResponder.keyboardWillShowNotification, object: nil,
                                        userInfo: [UIResponder.keyboardFrameEndUserInfoKey: NSValue(cgRect: keyboard)])
        for _ in 0..<60 { sample(); await MountedFixture.nextFrame() }
        XCTAssertLessThanOrEqual(sheetFrame(app).maxY, keyboard.minY - 7.5, "\(name): the keyboard lifts the nested sheet above it")
        XCTAssertTrue(sizes[keyboardFrom...].allSatisfy { abs($0.height - model.height) <= 0.5 },
                      "\(name): the keyboard never resizes the covered parent: \(Set(sizes[keyboardFrom...].map { Int($0.height) }))")
        NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil)
        for _ in 0..<60 { sample(); await MountedFixture.nextFrame() }
        _ = sheetChain(app).last?.presentingViewController?.dismiss(animated: true)
        for _ in 0..<90 { sample(); await MountedFixture.nextFrame() }
        UIView.setAnimationsEnabled(false)
        try await app.until("\(name) closes") { sheetChain(app).count == depth }
        let log = "\(name) parent frames: " + frames.map { "\(Int($0.minY))/\(Int($0.width))x\(Int($0.height))" }.joined(separator: " ")
        XCTAssertTrue(sizes.allSatisfy { abs($0.height - model.height) <= 0.5 && abs($0.width - model.width) <= 0.5 },
                      "\(name): the parent never resizes while a nested sheet comes and goes: \(Set(sizes.map { "\(Int($0.width))x\(Int($0.height))" }))")
        XCTAssertTrue(frames.allSatisfy { abs($0.width / $0.height - start.width / start.height) <= 0.005 },
                      "\(name): the parent only scales as a card, never reflows\n\(log)")
        XCTAssertTrue(frames.allSatisfy { $0.minY <= max(start.minY, child.minY - 12) + 0.5 },
                      "\(name): the parent travels only between its own place and its deck band, never below either\n\(log)")
        XCTAssertTrue(frames[..<keyboardFrom].allSatisfy { $0.minY >= min(start.minY, child.minY - 12) - 0.5 },
                      "\(name): the parent rises no further than its deck peek above the nested sheet\n\(log)")
        try await app.waitForTopSheetToSettle()
        XCTAssertEqual(rendered(parent).minY, start.minY, accuracy: 0.5, "\(name): closing the nested sheet restores its parent")
        XCTAssertEqual(rendered(parent).width, start.width, accuracy: 0.5, "\(name): closing the nested sheet restores its parent")
        XCTAssertEqual(rendered(parent).height, start.height, accuracy: 0.5, "\(name): closing the nested sheet restores its parent")
    }

    func testHeightChangesAfterOpeningAnimateWithTheContent() async throws {
        try await mounted(["-tron-settings-fixture", "-workspace-browser"]) { app in
            try await app.activate("Open Workspace")
            try await app.until("the four-folder listing") { app.element("Repo 4") != nil && app.element("Repo 5") == nil }
            _ = try await app.still("the fitted picker") { [Double(sheetFrame(app).minY)] }
            let start = sheetFrame(app).minY
            let goUp = try XCTUnwrap(MountedFixture.elements(in: app.top).last {
                $0.accessibilityTraits.contains(.button) && $0.accessibilityLabel?.contains("Go Up") == true
            })
            let trace = try await SheetTrace.record(app, frames: 90, each: { index in
                if index == 0 { _ = goUp.accessibilityActivate() }
            })
            let end = trace.final.minY
            XCTAssertLessThan(end, start - 100, "Go Up to twelve folders grows the sheet\n\(trace)")
            let steps = zip(trace.samples, trace.samples.dropFirst()).map { abs($1.minY - $0.minY) }
            XCTAssertLessThan(steps.max() ?? .infinity, (start - end) * 0.5,
                              "The sheet grows continuously, never in one frame\n\(trace)")
            let between = Set(trace.samples.map(\.minY).filter { $0 < start - 1 && $0 > end + 1 }.map { Int($0) })
            XCTAssertGreaterThanOrEqual(between.count, 4, "The resize passes through intermediate heights\n\(trace)")
        }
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
        let needed = scroll.contentSize.height + scroll.adjustedContentInset.top + scroll.adjustedContentInset.bottom
        XCTAssertLessThanOrEqual(needed, scroll.bounds.height + 0.5,
            "\(name): a fitted sheet must not scroll (content \(scroll.contentSize.height), insets \(scroll.adjustedContentInset), bounds \(scroll.bounds.height))")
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

struct SheetTrace: CustomStringConvertible {
    struct Sample { let frame: Int; let minY: CGFloat; let height: CGFloat; let scroll: String }
    let samples: [Sample]
    var final: Sample { samples.last! }

    @MainActor static func record(_ app: MountedFixture, frames: Int, ready: () -> Bool = { true },
                                  each: (Int) -> Void = { _ in }) async throws -> SheetTrace {
        UIView.setAnimationsEnabled(true)
        defer { UIView.setAnimationsEnabled(false) }
        var waited = 0
        while !(ready() && presented(app)) {
            waited += 1
            guard waited < MountedFixture.hangFrames else { throw FixtureNotReady(description: "the sheet never presented") }
            await MountedFixture.nextFrame()
        }
        var samples: [Sample] = []
        for index in 0..<frames {
            each(index)
            let layer = app.top.layer.presentation() ?? app.top.layer
            let frame = layer.convert(layer.bounds, to: nil)
            let scroll = MountedFixture.views(UIScrollView.self, in: app.top).filter { $0.bounds.height > 100 }.map {
                "content \($0.contentSize.height) inset \($0.adjustedContentInset.top)/\($0.adjustedContentInset.bottom) bounds \($0.bounds.height)"
            }.joined(separator: ";")
            samples.append(Sample(frame: index, minY: frame.minY, height: frame.height, scroll: scroll))
            await MountedFixture.nextFrame()
        }
        let trace = SheetTrace(samples: samples)
        print(trace)
        return trace
    }

    @MainActor private static func presented(_ app: MountedFixture) -> Bool {
        let frame = app.top.convert(app.top.bounds, to: nil)
        return frame.minY > 0 && frame.minY < app.window.bounds.height
    }

    @MainActor func assertStill(_ message: String, against app: MountedFixture? = nil, file: StaticString = #filePath, line: UInt = #line) {
        let current = app.map { $0.top.convert($0.top.bounds, to: nil).minY } ?? final.minY
        XCTAssertEqual(final.minY, current, accuracy: 0.5, "\(message): the sheet resized after the trace\n\(self)", file: file, line: line)
        let overshoot = samples.filter { $0.minY < current - 0.5 }
        XCTAssertTrue(overshoot.isEmpty, "\(message): the sheet rose above its final height, then shrank\n\(self)", file: file, line: line)
        let rises = zip(samples, samples.dropFirst()).filter { $1.minY > $0.minY + 0.5 }
        XCTAssertTrue(rises.isEmpty, "\(message): the sheet moved down after it began opening\n\(self)", file: file, line: line)
        let rest = samples.firstIndex { abs($0.minY - current) <= 0.5 } ?? samples.count
        let moves = samples[rest...].filter { abs($0.minY - current) > 0.5 }
        XCTAssertTrue(moves.isEmpty, "\(message): the sheet reached its height, then moved again\n\(self)", file: file, line: line)
    }

    var description: String {
        var runs: [String] = []
        var previous: Sample?
        for sample in samples where previous.map({ abs($0.minY - sample.minY) > 0.25 || $0.scroll != sample.scroll }) ?? true {
            runs.append("frame \(sample.frame): minY \(sample.minY) height \(sample.height) [\(sample.scroll)]")
            previous = sample
        }
        return "SHEET_TRACE " + runs.joined(separator: " | ")
    }
}

private final class ScriptedPan: UIPanGestureRecognizer {
    weak var host: UIView?
    let touches: Int
    var scriptedState = UIGestureRecognizer.State.possible
    var point: CGPoint
    var travel = CGPoint.zero

    init(host: UIView, touches: Int, at point: CGPoint) {
        self.host = host
        self.touches = touches
        self.point = point
        super.init(target: nil, action: nil)
    }

    override var view: UIView? { host }
    override var numberOfTouches: Int { touches }
    override var state: UIGestureRecognizer.State { get { scriptedState } set { scriptedState = newValue } }
    override func location(in view: UIView?) -> CGPoint { point }
    override func translation(in view: UIView?) -> CGPoint { travel }
    override func setTranslation(_ translation: CGPoint, in view: UIView?) { travel = translation }
}
