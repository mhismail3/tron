import WebKit
import XCTest
@testable import TronMobile

@MainActor
final class ArtifactShareViewTests: ShuffledTestCase {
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
        var moved = ArtifactEntry(name: "usage", title: "Usage v2", updatedAt: "2026-12-11T01:00:00Z",
                                  url: try XCTUnwrap(URL(string: "https://renamed.ts.net:8443/artifacts/usage/")))
        moved.shareUrl = URL(string: "https://tron-share.example.ts.net/s/token/")
        pins.reconcile(ArtifactsListing(tools: [moved], reports: []), profileID: "a")
        XCTAssertEqual(pins.entries(profileID: "a"), [moved], "A listed pin takes the Mac's current title, URL and public link; an unlisted one is dropped")
        let reread = ArtifactPins(defaults: defaults)
        moved.shareUrl = nil
        XCTAssertEqual(reread.entries(profileID: "a"), [moved], "The public link is never written to this iPhone")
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
}
