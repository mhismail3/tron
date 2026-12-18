import XCTest
@testable import TronMobile

final class ComposerDraftStoreTests: XCTestCase {
    func testAnUnreadableDraftIsKeptAndACorruptDraftIsRemoved() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "composer-drafts-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let kept = ComposerDraftScope(profileID: "first", sessionID: "kept")
        let corrupt = ComposerDraftScope(profileID: "second", sessionID: "corrupt")
        let value = ComposerDraftStore.Value(text: "Unsent words",
                                             attachments: [.init(name: "note.txt", mimeType: "text/plain", data: Data("payload".utf8))])
        let writer = ComposerDraftStore(root: root)
        await writer.save(value, for: kept)
        await writer.save(value, for: corrupt)
        let keptDirectory = await writer.hostedPath(for: kept)
        let corruptDirectory = await writer.hostedPath(for: corrupt)
        let manifest = keptDirectory.appending(path: "manifest.json")
        let payload = try XCTUnwrap(FileManager.default.contentsOfDirectory(atPath: corruptDirectory.path).first { $0.hasSuffix(".payload") })
        try Data("PAYLOAD".utf8).write(to: corruptDirectory.appending(path: payload))
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: manifest.path)

        let reader = ComposerDraftStore(root: root)
        var unreadableFailed = false
        do { _ = try await reader.load(kept) } catch { unreadableFailed = true }
        XCTAssertTrue(unreadableFailed, "a read error is reported, not mistaken for an absent draft")
        XCTAssertTrue(FileManager.default.fileExists(atPath: manifest.path), "a read error that is not corruption keeps the stored draft")

        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: manifest.path)
        let restored = try await reader.load(kept)
        XCTAssertEqual(restored, value, "the kept draft restores once it is readable")
        let relaunched = try await ComposerDraftStore(root: root).load(kept)
        XCTAssertEqual(relaunched, value, "a new store instance restores the same draft")

        let tampered = try await reader.load(corrupt)
        XCTAssertNil(tampered)
        XCTAssertFalse(FileManager.default.fileExists(atPath: corruptDirectory.path), "a draft whose payload fails its digest is removed")
    }
}
