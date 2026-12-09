import XCTest
@testable import TronMobile

@MainActor
final class FeedStoreTests: XCTestCase {
    private struct Reconnect: PresentationReadIdentity, Hashable {
        let connection: Int
        func retainsContent(from previous: Self) -> Bool { true }
    }

    func testARetainingIdentityChangeLeavesNoGapBetweenLoadedPages() async throws {
        let store = FeedStore<[Int], Int, Reconnect>()
        var feed = Array(0..<12)
        func load(_ request: FeedStore<[Int], Int, Reconnect>.Request, _ identity: Reconnect) async {
            await store.load(request, identity: identity, isCurrent: { true }) { Array(feed.dropFirst($0 ?? 0).prefix(3)) }
        }
        await load(.reset, Reconnect(connection: 1))
        await load(.append(3), Reconnect(connection: 1))
        XCTAssertEqual(store.pages.flatMap(\.page), Array(0..<6))
        feed.insert(contentsOf: [-2, -1], at: 0)
        let reconnected = Reconnect(connection: 2)
        await load(try XCTUnwrap(store.request(for: reconnected)), reconnected)
        let rows = store.pages.flatMap(\.page)
        XCTAssertEqual(rows, Array(feed.prefix(rows.count)), "after a reconnect the loaded rows are the newest rows with none missing between pages")
    }
}
