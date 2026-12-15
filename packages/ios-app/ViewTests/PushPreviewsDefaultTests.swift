import Foundation
@testable import TronMobile
import XCTest

@MainActor
final class PushPreviewsDefaultTests: XCTestCase {
    private func fresh() -> UserDefaults {
        let suite = "push-previews-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        return defaults
    }

    func testFreshReleaseInstallReadsPreviewsOff() {
        XCTAssertFalse(AppLocalBehaviorSettings(defaults: fresh(), buildRole: "release").pushPreviewsEnabled)
    }

    func testFreshLocalDeviceInstallKeepsPreviewsOn() {
        XCTAssertTrue(AppLocalBehaviorSettings(defaults: fresh(), buildRole: "local-device").pushPreviewsEnabled)
    }

    func testStoredChoiceWinsOverTheBuildDefault() {
        let defaults = fresh()
        defaults.set(true, forKey: AppLocalBehaviorSettings.pushPreviewsEnabledKey)
        XCTAssertTrue(AppLocalBehaviorSettings(defaults: defaults, buildRole: "release").pushPreviewsEnabled)
    }
}
