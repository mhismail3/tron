import Foundation
import XCTest
@testable import TronMobile

final class LipLabClipStoreTests: ShuffledTestCase {
    func testKeptRetakeReplacesItsSentenceAndMustBeSentAgain() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = LipClipStore(directory: directory)
        let sentences = ["The birch canoe slid", "Glue the sheet", "Rice is often served"]
        let crop = [UInt8](repeating: 7, count: 9216)

        let first = try store.save(Array(repeating: crop, count: 12), text: sentences[0], replay: false)
        try store.save(Array(repeating: crop, count: 20), text: sentences[2], replay: true)
        XCTAssertEqual(store.states(for: sentences), [.saved, .todo, .saved])

        try store.markSent(first.name)
        XCTAssertEqual(store.states(for: sentences), [.sent, .todo, .saved])
        XCTAssertEqual(store.unsent().map(\.text), [sentences[2]])
        XCTAssertEqual(store.unsent().map(\.replay), [true])

        let retake = try store.save(Array(repeating: crop, count: 15), text: sentences[0], replay: false)
        XCTAssertEqual(store.clips().count, 2, "a kept retake replaces the earlier clip of that sentence")
        XCTAssertEqual(store.states(for: sentences), [.saved, .todo, .saved], "the retake has not reached the Mac yet")
        XCTAssertEqual(Set(store.unsent().map(\.name)), Set([retake.name, store.clips().first { $0.text == sentences[2] }!.name]))
        XCTAssertEqual(try store.crops(of: retake).count, 15 * 9216)
        XCTAssertEqual(store.clips().first { $0.text == sentences[0] }?.frames, 15)
    }
}
