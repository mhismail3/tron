import Foundation
import Observation

@MainActor
@Observable
final class AppLocalBehaviorSettings {
    static let shared = AppLocalBehaviorSettings(
        defaults: .standard,
        buildRole: Bundle.main.object(forInfoDictionaryKey: "TRONBuildRole") as? String
    )

    static let dashboardChatsPerProjectKey = "dashboardChatsPerProject.v1"
    nonisolated static let defaultDashboardChatsPerProject = 10
    nonisolated static let dashboardChatsPerProjectRange = 1...100

    nonisolated static func boundedDashboardChatsPerProject(_ value: Int) -> Int {
        dashboardChatsPerProjectRange.clamp(value)
    }

    static let pushPreviewsEnabledKey = "pushPreviewsEnabled.v1"

    private let defaults: UserDefaults

    var pushPreviewsEnabled: Bool {
        didSet { defaults.set(pushPreviewsEnabled, forKey: Self.pushPreviewsEnabledKey) }
    }

    var dashboardFilter: DashboardServerFilterState {
        didSet {
            if dashboardFilter != oldValue { DashboardServerFilterPreferences.save(dashboardFilter, to: defaults) }
        }
    }

    var dashboardChatsPerProject: Int {
        didSet {
            let bounded = Self.boundedDashboardChatsPerProject(dashboardChatsPerProject)
            if bounded != dashboardChatsPerProject { dashboardChatsPerProject = bounded }
            defaults.set(bounded, forKey: Self.dashboardChatsPerProjectKey)
        }
    }

    init(defaults: UserDefaults, buildRole: String?) {
        self.defaults = defaults
        dashboardFilter = DashboardServerFilterPreferences.load(from: defaults)
        pushPreviewsEnabled = defaults.object(forKey: Self.pushPreviewsEnabledKey) as? Bool ?? (buildRole != "release")
        dashboardChatsPerProject = Self.boundedDashboardChatsPerProject(
            (defaults.object(forKey: Self.dashboardChatsPerProjectKey) as? Int)
                ?? Self.defaultDashboardChatsPerProject
        )
    }
}

private extension ClosedRange where Bound == Int {
    func clamp(_ value: Int) -> Int { Swift.min(upperBound, Swift.max(lowerBound, value)) }
}
