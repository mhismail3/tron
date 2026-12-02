#if HOSTED_TEST
import Foundation
@testable import TronMobileCore

enum HostedGatewayLimits {
    static let json = #"{"maxUploadBytes":26214400,"automations":{"minimumIntervalSeconds":60,"minimumWorkspaceIntervalSeconds":86400,"maximumIntervalSeconds":31536000,"minimumDeadlineSeconds":300,"maximumDeadlineSeconds":86400,"defaultDeadlineSeconds":3600,"maximumPromptBytes":65536,"maximumNotificationBytes":512,"maximumHistory":64,"maximumPreviewOccurrences":20},"automationCatalog":{"maximumItems":1024,"maximumBytes":134217728,"maximumPageItems":100},"providerCatalog":{"maximumItems":1000,"maximumBytes":4194304,"maximumPageItems":1000},"modelCatalog":{"maximumItems":25000,"maximumBytes":16777216,"maximumPageItems":500},"recentModels":12}"#
    static var value: JSONValue { try! JSONValue.wire(json) }
}
#endif
