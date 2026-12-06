#if HOSTED_TEST
import Foundation
import TronMobileCore

struct HostedProfileItem: Codable, Equatable, Sendable {
    var id: String
    var revisionId: String
    var kind: String
    var path: String
    var text: String
    var confirmed: Bool
    var status: String
    var createdAt: String
    var updatedAt: String
}

enum HostedHomeToolFixture {
    static var profileItems: [HostedProfileItem] {
        struct List: Decodable { let items: [HostedProfileItem] }
        let items = try! JSONDecoder.gateway.decode(List.self, from: Data(profileJSON.utf8)).items
        return HostedLaunch.arguments.contains("-home-profile-hierarchy")
            ? items + HostedProfileHierarchyFixture.additionalItems : items
    }

    private static let profileJSON = #"""
{"items": [{"id": "9a364c45-34fe-4f0a-93e6-fc507e2b0bdc", "revisionId": "6c6089c8-e735-4a20-8208-a22da0f17b79", "path": "inferred/needs-split", "kind": "preference", "text": "For UI changes, show **screenshots** first, then test, validate and land.", "confirmed": false, "status": "active", "createdAt": "2026-10-12T09:00:00Z", "updatedAt": "2026-10-12T09:00:00Z"}, {"id": "6a26bfb7-f0d1-44ce-b0ae-9da01da3e55c", "revisionId": "7a26bfb7-f0d1-44ce-b0ae-9da01da3e55c", "path": "communication/questions", "kind": "preference", "text": "Ask every decision with the `ask_user` question tool, never in prose.", "confirmed": true, "status": "active", "createdAt": "2026-10-11T09:00:00Z", "updatedAt": "2026-10-13T09:00:00Z"}, {"id": "00a809ef-ca94-49ec-938d-1a11444c657b", "revisionId": "e074d3c2-5ff5-4069-a7e4-bf05abaec1bf", "path": "inferred/project-rules", "kind": "standing-decision", "text": "Settings layers, top wins: Chat > Home profile > Project > Mac > Built-in.", "confirmed": false, "status": "active", "createdAt": "2026-10-12T10:00:00Z", "updatedAt": "2026-10-12T10:00:00Z"}, {"id": "9d8a53ff-0353-44c8-be5c-125cf20d843d", "revisionId": "932cdf7c-c2ea-4d98-b397-fcd7f93be814", "path": "inferred/review", "kind": "delegation-default", "text": "Start workers on Opus 5.5 with Home's thinking level; subagents use Haiku 5.5.", "confirmed": true, "status": "active", "createdAt": "2026-10-10T10:00:00Z", "updatedAt": "2026-10-13T11:00:00Z"}, {"id": "2b1f0000-0000-4000-8000-000000000001", "revisionId": "2b1f0000-0000-4000-8000-000000000002", "path": "resources/computers", "kind": "fact", "text": "Mohsin's Mac hosts the Stable Gateway; iOS builds install over Synology.", "confirmed": false, "status": "active", "createdAt": "2026-10-09T10:00:00Z", "updatedAt": "2026-10-09T10:00:00Z"}, {"id": "3f3264c8-5ad4-44bd-853b-c0b3a2008196", "revisionId": "3f3264c8-5ad4-44bd-853b-c0b3a2008197", "path": "prior", "kind": "standing-decision", "text": "Settings layers: Chat over Project over Mac.", "confirmed": false, "status": "superseded", "createdAt": "2026-10-08T10:00:00Z", "updatedAt": "2026-10-08T10:00:00Z"}], "unclassified": 0}
"""#

}
#endif
