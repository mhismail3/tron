import Foundation

struct LipClip: Equatable, Sendable {
    let name: String
    let text: String
    let frames: Int
    let sent: Bool
    let replay: Bool
}

enum LipSentenceState: Equatable, Sendable {
    case todo
    case saved
    case sent
}

struct LipClipStore: Sendable {
    let directory: URL

    static var standard: LipClipStore {
        LipClipStore(directory: URL.documentsDirectory.appendingPathComponent("LipLab/clips", isDirectory: true))
    }

    private func file(_ name: String, _ ext: String) -> URL { directory.appendingPathComponent("\(name).\(ext)") }

    func clips() -> [LipClip] {
        let fm = FileManager.default
        let names = ((try? fm.contentsOfDirectory(atPath: directory.path)) ?? [])
            .filter { $0.hasSuffix(".u8") }.map { String($0.dropLast(3)) }.sorted()
        return names.compactMap { name in
            guard let text = try? String(contentsOf: file(name, "txt"), encoding: .utf8),
                  let size = try? fm.attributesOfItem(atPath: file(name, "u8").path)[.size] as? Int else { return nil }
            return LipClip(name: name, text: text, frames: size / 9216,
                           sent: fm.fileExists(atPath: file(name, "sent").path),
                           replay: fm.fileExists(atPath: file(name, "replay").path))
        }
    }

    @discardableResult
    func save(_ crops: [[UInt8]], text: String, replay: Bool) throws -> LipClip {
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        let earlier = clips().filter { $0.text == text }
        let name = String(format: "%013lld-%@", Int64(Date().timeIntervalSince1970 * 1000), String(UUID().uuidString.prefix(8)))
        do {
            try Data(crops.joined()).write(to: file(name, "u8"))
            if replay { try Data().write(to: file(name, "replay")) }
            try Data(text.utf8).write(to: file(name, "txt"))
        } catch {
            for ext in ["txt", "u8", "replay"] { try? fm.removeItem(at: file(name, ext)) }
            throw error
        }
        for old in earlier {
            for ext in ["txt", "u8", "sent", "replay"] { try? fm.removeItem(at: file(old.name, ext)) }
        }
        return LipClip(name: name, text: text, frames: crops.count, sent: false, replay: replay)
    }

    func markSent(_ name: String) throws {
        try Data().write(to: file(name, "sent"))
    }

    func unsent() -> [LipClip] { clips().filter { !$0.sent } }

    func crops(of clip: LipClip) throws -> Data { try Data(contentsOf: file(clip.name, "u8")) }

    func states(for sentences: [String]) -> [LipSentenceState] {
        let all = clips()
        let sent = Set(all.filter(\.sent).map(\.text)), saved = Set(all.map(\.text))
        return sentences.map { sent.contains($0) ? .sent : saved.contains($0) ? .saved : .todo }
    }
}
