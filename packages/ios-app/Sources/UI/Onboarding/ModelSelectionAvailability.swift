enum ModelSelectionAvailability: Equatable {
    case ready
    case blocked(String)
    case applying

    var canSelect: Bool { self == .ready }
    var isApplying: Bool { self == .applying }
    var isBlocked: Bool { if case .blocked = self { return true }; return false }

    var accessibilityValue: String {
        switch self {
        case .ready: ""
        case .blocked(let reason): reason
        case .applying: "Applying configuration"
        }
    }
}
