import UIKit
import WebKit
import XCTest
@testable import TronMobile

@MainActor
final class ArtifactShareViewTests: ShuffledTestCase {
    func testArtifactViewerSharesThePageOrSaysWhyNot() async throws {
        try await mounted(["-tron-integrations-fixture", "-integrations-scenario", "artifacts", "-artifacts-base-url", "https://127.0.0.1:9"]) { app in
            try await app.activate("Artifacts")
            try await app.activate("artifact-row-usage-dashboard")
            try await app.until("the unreachable page's failure") {
                MountedFixture.elements(in: app.top).contains { $0.accessibilityLabel?.hasPrefix("The page could not be opened") == true }
            }
            try await app.activate("More")
            var share: [NSObject] = []
            try await app.until("the ⋯ menu offers Open in Safari and Share") {
                let items = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).flatMap { MountedFixture.elements(in: $0) }
                share = items.filter { $0.accessibilityLabel == "Share" }
                return ["Open in Safari", "Share"].allSatisfy(items.compactMap(\.accessibilityLabel).contains)
            }
            let cell = share.lazy.compactMap { node -> UICollectionViewCell? in
                var view = node as? UIView ?? (node as? UIAccessibilityElement)?.accessibilityContainer as? UIView
                while let current = view, !(current is UICollectionViewCell) { view = current.superview }
                return view as? UICollectionViewCell
            }.first
            let list = cell.flatMap { cell in sequence(first: cell.superview, next: { $0?.superview }).lazy.compactMap { $0 as? UICollectionView }.first }
            let index = try XCTUnwrap(cell.flatMap { list?.indexPath(for: $0) }, "the Share row is a menu list cell")
            try XCTUnwrap(list).delegate?.collectionView?(list!, didSelectItemAt: index)
            try await app.until("the share failure is shown, never silent") {
                MountedFixture.elements(in: app.top).contains { $0.accessibilityLabel?.hasPrefix("The page could not be shared") == true }
            }
        }
    }

    func testPinsPersistPerServerInPinOrderAndDropWhatTheMacNoLongerLists() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let tool = ArtifactEntry(name: "usage", title: "Usage", updatedAt: "2026-12-10T00:00:00Z",
                                 url: try XCTUnwrap(URL(string: "https://mac.ts.net:8443/artifacts/usage/")))
        let report = ArtifactEntry(name: "2026-12-11_q", title: "Q", updatedAt: "2026-12-11T00:00:00Z",
                                   url: try XCTUnwrap(URL(string: "https://mac.ts.net:8443/reports/2026-12-11_q/")), day: "2026-12-11")
        let pins = ArtifactPins(defaults: defaults)
        pins.toggle(report, profileID: "a")
        pins.toggle(tool, profileID: "a")
        pins.toggle(tool, profileID: "b")
        XCTAssertEqual(ArtifactPins(defaults: defaults).entries(profileID: "a").map(\.name), ["2026-12-11_q", "usage"], "Pins survive a relaunch in pin order")
        let moved = ArtifactEntry(name: "usage", title: "Usage v2", updatedAt: "2026-12-11T01:00:00Z",
                                  url: try XCTUnwrap(URL(string: "https://renamed.ts.net:8443/artifacts/usage/")))
        pins.reconcile(ArtifactsListing(tools: [moved], reports: []), profileID: "a")
        let reread = ArtifactPins(defaults: defaults)
        XCTAssertEqual(reread.entries(profileID: "a"), [moved], "A listed pin takes the Mac's current title and URL; an unlisted one is dropped")
        XCTAssertEqual(reread.entries(profileID: "b"), [tool], "Another server's pins are untouched")
        reread.toggle(tool, profileID: "a")
        XCTAssertTrue(reread.entries(profileID: "a").isEmpty, "Toggling a pinned artifact unpins it")
    }

    func testArtifactPageMayAskForTheMicrophoneAndNothingElse() {
        let purpose = Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String
        XCTAssertFalse(purpose?.isEmpty ?? true, "Without a microphone purpose string iOS aborts the app when a page calls getUserMedia")
        XCTAssertEqual(ArtifactWebView.captureDecision(.microphone), .prompt, "The page's microphone request gets the system prompt")
        XCTAssertEqual(ArtifactWebView.captureDecision(.camera), .deny, "No camera from an artifact page")
        XCTAssertEqual(ArtifactWebView.captureDecision(.cameraAndMicrophone), .deny, "No camera from an artifact page")
    }

    func testSharedFileIsThePageNamedAfterItsTitle() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let page = folder.appending(path: "index.html")
        try Data("<title>Q3</title>".utf8).write(to: page)
        let entry = ArtifactEntry(name: "2026-11-26_q3", title: "Q3/Q4 report: draft", updatedAt: "", url: page)
        let file = try await entry.sharedFile()
        XCTAssertEqual(file.lastPathComponent, "Q3-Q4 report- draft.html")
        XCTAssertEqual(try Data(contentsOf: file), Data("<title>Q3</title>".utf8))
    }

    func testFinishedShareRemovesItsTemporaryCopy() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let page = folder.appending(path: "index.html")
        try Data("<title>Q4</title>".utf8).write(to: page)
        let file = try await ArtifactEntry(name: "2026-11-27_q4", title: "Q4", updatedAt: "", url: page).sharedFile()
        let copy = file.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: copy) }
        let controller = ArtifactEntry.activityController(sharing: file)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), "The copy stays while the share sheet holds it")
        controller.completionWithItemsHandler?(nil, false, nil, nil)
        XCTAssertFalse(FileManager.default.fileExists(atPath: copy.path), "A finished share leaves no temporary copy behind")
    }
}
