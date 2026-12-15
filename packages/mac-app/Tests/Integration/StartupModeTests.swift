import Testing
@testable import TronMac

@Suite("Startup mode")
struct StartupModeTests {
    @Test func misplacedReleaseShowsMoveScreenAndDebugKeepsCompanion() {
        let misplaced = MacStartupMode.resolve(variant: .misplacedRelease(actualPath: "/Volumes/Tron/Tron.app"), onboarded: false, underTests: false)
        let debug = MacStartupMode.resolve(variant: .xcodeDebug, onboarded: false, underTests: false)
        #expect(AppMode.initial(for: misplaced) == .moveToApplications)
        #expect(AppMode.initial(for: debug) == .companion)
    }
}
