import CryptoKit
import Foundation
import TronMobileCore

enum ComposerDraftStorePolicy {
    static let version = 1
    static let maximumDraftCount = 24
    static let maximumTextBytes = 256 * 1_024
    static let maximumManifestBytes = 128 * 1_024
    static let maximumNameBytes = 512
    static let maximumMIMETypeBytes = 256
    static let maximumDiskBytes = 256 * 1_048_576
}

actor ComposerDraftStore {
    struct Attachment: Sendable, Equatable {
        let name: String
        let mimeType: String
        let data: Data
    }

    struct Value: Sendable, Equatable {
        let text: String
        let attachments: [Attachment]
    }

    private struct Manifest: Codable {
        let version: Int
        let updatedAt: UInt64
        let text: String
        let attachments: [AttachmentManifest]
    }

    private struct AttachmentManifest: Codable, Equatable {
        let name: String
        let mimeType: String
        let size: Int
        let payload: String
    }

    private struct PersistedAttachments {
        let scope: ComposerDraftScope
        let attachments: [Attachment]
        let manifests: [AttachmentManifest]
        let payloadIdentities: [PayloadIdentity]
    }

    private struct PayloadIdentity: Equatable {
        let fileNumber: UInt64
        let modificationDate: Date
        let size: UInt64
    }

    private let root: URL
    private var logicalClock: UInt64 = 0
    private var entries: [URL: Entry]?
    private var persistedAttachments: PersistedAttachments?
    #if HOSTED_TEST
    private let hostedBlocksLoads: Bool
    private var hostedLoadWaiters: [CheckedContinuation<Void, Never>] = []
    #endif

    init(root: URL? = nil) {
        if let root {
            self.root = root
        } else {
            self.root = FileManager.default.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            )[0].appending(path: "ComposerDrafts", directoryHint: .isDirectory)
        }
        #if HOSTED_TEST
        hostedBlocksLoads = false
        #endif
    }

    #if HOSTED_TEST
    init(root: URL, hostedBlocksLoads: Bool) {
        self.root = root
        self.hostedBlocksLoads = hostedBlocksLoads
    }

    #endif

    func load(_ scope: ComposerDraftScope) async throws -> Value? {
        #if HOSTED_TEST
        if hostedBlocksLoads {
            await withCheckedContinuation { hostedLoadWaiters.append($0) }
        }
        #endif
        let directory = path(for: scope)
        do {
            try prepareRoot()
            try recoverIfNeeded()
            let manifestURL = directory.appending(path: "manifest.json", directoryHint: .notDirectory)
            let manifestData = try readBounded(
                manifestURL,
                maximumBytes: ComposerDraftStorePolicy.maximumManifestBytes
            )
            let manifest = try JSONDecoder().decode(Manifest.self, from: manifestData)
            guard manifest.version == ComposerDraftStorePolicy.version,
                  manifest.updatedAt < UInt64.max,
                  manifest.text.utf8.count <= ComposerDraftStorePolicy.maximumTextBytes,
                  manifest.attachments.count <= ComposerAttachmentPolicy.maximumCount else {
                throw CocoaError(.fileReadCorruptFile)
            }
            logicalClock = max(logicalClock, manifest.updatedAt)
            var seenPayloads: Set<String> = []
            var totalBytes = 0
            var attachments: [Attachment] = []
            var payloadIdentities: [PayloadIdentity?] = []
            for (index, item) in manifest.attachments.enumerated() {
                guard item.size > 0,
                      item.size <= ComposerAttachmentPolicy.maximumTotalBytes,
                      item.name.utf8.count <= ComposerDraftStorePolicy.maximumNameBytes,
                      item.mimeType.utf8.count <= ComposerDraftStorePolicy.maximumMIMETypeBytes,
                      Self.isPayloadName(item.payload),
                      seenPayloads.insert(item.payload).inserted,
                      totalBytes <= ComposerAttachmentPolicy.maximumTotalBytes - item.size else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                let payloadURL = directory.appending(path: item.payload, directoryHint: .notDirectory)
                let data = try readBounded(payloadURL, maximumBytes: item.size)
                guard data.count == item.size,
                      item.payload == "\(Self.digest(prefix: Data("\(index)\u{0}".utf8), body: data)).payload" else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                totalBytes += data.count
                attachments.append(Attachment(name: item.name, mimeType: item.mimeType, data: data))
                payloadIdentities.append(Self.payloadIdentity(payloadURL))
            }
            let expectedNames = seenPayloads.union(["manifest.json"])
            let actualNames = Set(try FileManager.default.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: []
            ).map(\.lastPathComponent))
            guard actualNames == expectedNames else { throw CocoaError(.fileReadCorruptFile) }

            logicalClock = try nextLogicalClock()
            let refreshedManifest = Manifest(
                version: manifest.version,
                updatedAt: logicalClock,
                text: manifest.text,
                attachments: manifest.attachments
            )
            let refreshedData = try JSONEncoder().encode(refreshedManifest)
            guard refreshedData.count <= ComposerDraftStorePolicy.maximumManifestBytes else {
                throw CocoaError(.fileWriteOutOfSpace)
            }
            try replaceManifest(refreshedData, in: directory)
            entries?[directory] = Entry(url: directory, updatedAt: logicalClock, bytes: refreshedData.count + totalBytes)
            rememberPersistedAttachments(
                attachments,
                manifests: manifest.attachments,
                payloadIdentities: payloadIdentities,
                for: scope
            )
            return Value(text: manifest.text, attachments: attachments)
        } catch where Self.isCorruption(error) {
            remove(scope)
            return nil
        } catch {
            Self.log("load", error)
            throw error
        }
    }

    func save(_ value: Value, for scope: ComposerDraftScope) {
        let directory = path(for: scope)
        guard Self.admits(value) else {
            remove(scope)
            return
        }
        let profileDirectory = directory.deletingLastPathComponent()
        let staging = profileDirectory.appending(
            path: ".staging-\(UUID().uuidString)",
            directoryHint: .isDirectory
        )
        do {
            try prepareRoot()
            try recoverIfNeeded()
            logicalClock = try nextLogicalClock()
            let bytes = try replaceManifestKeepingPayloads(value, scope: scope, directory: directory)
                ?? writeDraftDirectory(value, scope: scope, directory: directory, staging: staging)
            entries?[directory] = Entry(url: directory, updatedAt: logicalClock, bytes: bytes)
            enforceGlobalBounds(preserving: directory)
        } catch {
            entries = nil
            if persistedAttachments?.scope == scope { persistedAttachments = nil }
            if ownsProfileDirectory(scope.profileID) {
                try? FileManager.default.removeItem(at: staging)
            }
            Self.log("save", error)
        }
    }

    private func writeDraftDirectory(
        _ value: Value,
        scope: ComposerDraftScope,
        directory: URL,
        staging: URL
    ) throws -> Int {
        let profileDirectory = directory.deletingLastPathComponent()
        Self.removeNonDirectoryEntry(at: profileDirectory)
        try FileManager.default.createDirectory(
            at: profileDirectory,
            withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        Self.removeNonDirectoryEntry(at: directory)
        try FileManager.default.createDirectory(
            at: staging,
            withIntermediateDirectories: false,
            attributes: [
                .posixPermissions: 0o700,
                .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
            ]
        )
        var manifests: [AttachmentManifest] = []
        for (index, attachment) in value.attachments.enumerated() {
            let payloadName = "\(Self.digest(prefix: Data("\(index)\u{0}".utf8), body: attachment.data)).payload"
            try attachment.data.write(
                to: staging.appending(path: payloadName, directoryHint: .notDirectory),
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            manifests.append(AttachmentManifest(
                name: attachment.name,
                mimeType: attachment.mimeType,
                size: attachment.data.count,
                payload: payloadName
            ))
        }
        let manifest = Manifest(
            version: ComposerDraftStorePolicy.version,
            updatedAt: logicalClock,
            text: value.text,
            attachments: manifests
        )
        let manifestData = try JSONEncoder().encode(manifest)
        guard manifestData.count <= ComposerDraftStorePolicy.maximumManifestBytes else {
            throw CocoaError(.fileWriteOutOfSpace)
        }
        try manifestData.write(
            to: staging.appending(path: "manifest.json", directoryHint: .notDirectory),
            options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        )
        if FileManager.default.fileExists(atPath: directory.path) {
            _ = try FileManager.default.replaceItemAt(
                directory,
                withItemAt: staging,
                backupItemName: nil,
                options: []
            )
        } else {
            try FileManager.default.moveItem(at: staging, to: directory)
        }
        rememberPersistedAttachments(
            value.attachments,
            manifests: manifests,
            payloadIdentities: manifests.map {
                Self.payloadIdentity(directory.appending(path: $0.payload, directoryHint: .notDirectory))
            },
            for: scope
        )
        return manifestData.count + value.attachments.reduce(0) { $0 + $1.data.count }
    }

    private func rememberPersistedAttachments(
        _ attachments: [Attachment],
        manifests: [AttachmentManifest],
        payloadIdentities: [PayloadIdentity?],
        for scope: ComposerDraftScope
    ) {
        let identities = payloadIdentities.compactMap { $0 }
        persistedAttachments = identities.count == manifests.count
            ? PersistedAttachments(
                scope: scope,
                attachments: attachments,
                manifests: manifests,
                payloadIdentities: identities
            )
            : nil
    }

    private func replaceManifestKeepingPayloads(
        _ value: Value,
        scope: ComposerDraftScope,
        directory: URL
    ) throws -> Int? {
        guard let persisted = persistedAttachments,
              persisted.scope == scope,
              persisted.attachments == value.attachments,
              ownsProfileDirectory(scope.profileID),
              Self.isOwnedDirectory(directory),
              let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path),
              Set(names) == Set(persisted.manifests.map(\.payload)).union(["manifest.json"]),
              Self.isRegularFile(directory.appending(path: "manifest.json", directoryHint: .notDirectory)),
              persisted.manifests.indices.allSatisfy({ index in
                  Self.payloadIdentity(
                      directory.appending(path: persisted.manifests[index].payload, directoryHint: .notDirectory)
                  ) == persisted.payloadIdentities[index]
              }) else { return nil }
        let manifestData = try JSONEncoder().encode(Manifest(
            version: ComposerDraftStorePolicy.version,
            updatedAt: logicalClock,
            text: value.text,
            attachments: persisted.manifests
        ))
        guard manifestData.count <= ComposerDraftStorePolicy.maximumManifestBytes else {
            throw CocoaError(.fileWriteOutOfSpace)
        }
        try replaceManifest(manifestData, in: directory)
        return manifestData.count + persisted.manifests.reduce(0) { $0 + $1.size }
    }

    private func replaceManifest(_ data: Data, in directory: URL) throws {
        let temporary = directory.deletingLastPathComponent().appending(
            path: ".manifest-\(UUID().uuidString)",
            directoryHint: .notDirectory
        )
        do {
            try data.write(
                to: temporary,
                options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication]
            )
            let destination = directory.appending(path: "manifest.json", directoryHint: .notDirectory)
            guard rename(temporary.path, destination.path) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }

    func remove(_ scope: ComposerDraftScope) {
        if persistedAttachments?.scope == scope { persistedAttachments = nil }
        guard ownsProfileDirectory(scope.profileID) else { return }
        let directory = path(for: scope)
        if Self.removed(directory) { entries?[directory] = nil }
    }

    func removeProfile(_ profileID: String) {
        if persistedAttachments?.scope.profileID == profileID { persistedAttachments = nil }
        guard Self.isOwnedDirectory(root) else { return }
        let profile = profilePath(profileID)
        if Self.removed(profile) {
            entries = entries?.filter { $0.key.deletingLastPathComponent().lastPathComponent != profile.lastPathComponent }
        }
    }

    private func ownsProfileDirectory(_ profileID: String) -> Bool {
        Self.isOwnedDirectory(root) && Self.isOwnedDirectory(profilePath(profileID))
    }

    private static func removed(_ url: URL) -> Bool {
        try? FileManager.default.removeItem(at: url)
        return !FileManager.default.fileExists(atPath: url.path)
    }

    private static func isOwnedDirectory(_ url: URL) -> Bool {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return attributes?[.type] as? FileAttributeType == .typeDirectory
    }

    private static func isRegularFile(_ url: URL) -> Bool {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return attributes?[.type] as? FileAttributeType == .typeRegular
    }

    private static func removeNonDirectoryEntry(at url: URL) {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
              attributes[.type] as? FileAttributeType != .typeDirectory else { return }
        try? FileManager.default.removeItem(at: url)
    }

    private static func payloadIdentity(_ url: URL) -> PayloadIdentity? {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
              attributes[.type] as? FileAttributeType == .typeRegular,
              let fileNumber = (attributes[.systemFileNumber] as? NSNumber)?.uint64Value,
              let modificationDate = attributes[.modificationDate] as? Date,
              let size = (attributes[.size] as? NSNumber)?.uint64Value else {
            return nil
        }
        return PayloadIdentity(fileNumber: fileNumber, modificationDate: modificationDate, size: size)
    }

    #if HOSTED_TEST
    func hostedPath(for scope: ComposerDraftScope) -> URL { path(for: scope) }
    #endif

    private func prepareRoot() throws {
        try FileManager.default.createDirectory(
            at: root,
            withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        guard Self.isOwnedDirectory(root) else { throw CocoaError(.fileReadCorruptFile) }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableRoot = root
        try mutableRoot.setResourceValues(values)
    }

    private func profilePath(_ profileID: String) -> URL {
        root.appending(path: Self.digest(Data(profileID.utf8)), directoryHint: .isDirectory)
    }

    private func path(for scope: ComposerDraftScope) -> URL {
        profilePath(scope.profileID).appending(
            path: Self.digest(Data(scope.sessionID.utf8)),
            directoryHint: .isDirectory
        )
    }

    private func readBounded(_ url: URL, maximumBytes: Int) throws -> Data {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard values.isRegularFile == true,
              let size = values.fileSize,
              size >= 0,
              size <= maximumBytes else { throw CocoaError(.fileReadTooLarge) }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: maximumBytes + 1) ?? Data()
        guard data.count <= maximumBytes else { throw CocoaError(.fileReadTooLarge) }
        return data
    }

    private func enforceGlobalBounds(preserving preserved: URL) {
        guard var entries else { return }
        var ordered = entries.values.sorted { ($0.updatedAt, $0.url.path) < ($1.updatedAt, $1.url.path) }
        var total = ordered.reduce(0) { sum, entry in
            let (next, overflow) = sum.addingReportingOverflow(entry.bytes)
            return overflow ? Int.max : next
        }
        while ordered.count > ComposerDraftStorePolicy.maximumDraftCount
                || total > ComposerDraftStorePolicy.maximumDiskBytes {
            guard let index = ordered.firstIndex(where: { $0.url != preserved }) else { break }
            let removed = ordered.remove(at: index)
            guard Self.removed(removed.url) else { continue }
            total = max(0, total - removed.bytes)
            entries[removed.url] = nil
            if let persisted = persistedAttachments, path(for: persisted.scope) == removed.url {
                persistedAttachments = nil
            }
        }
        self.entries = entries
    }

    private struct Entry {
        let url: URL
        let updatedAt: UInt64
        let bytes: Int
    }

    private func recoverIfNeeded() throws {
        guard entries == nil else { return }
        let recovered = try scannedEntries()
        logicalClock = max(logicalClock, recovered.map(\.updatedAt).max() ?? 0)
        entries = Dictionary(uniqueKeysWithValues: recovered.map { ($0.url, $0) })
    }

    private func nextLogicalClock() throws -> UInt64 {
        guard logicalClock < UInt64.max else { throw CocoaError(.fileWriteUnknown) }
        return logicalClock + 1
    }

    private func scannedEntries() throws -> [Entry] {
        var entries: [Entry] = []
        for profileURL in try FileManager.default.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: []
        ) {
            guard let isDirectory = try? profileURL.resourceValues(forKeys: [.isDirectoryKey]).isDirectory else { continue }
            guard isDirectory, Self.isHashedComponent(profileURL.lastPathComponent) else {
                try? FileManager.default.removeItem(at: profileURL)
                continue
            }
            let profile = root.appending(path: profileURL.lastPathComponent, directoryHint: .isDirectory)
            guard let urls = try? FileManager.default.contentsOfDirectory(
                at: profile,
                includingPropertiesForKeys: [.isDirectoryKey],
                options: []
            ) else { continue }
            for url in urls {
                guard let isDirectory = try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory else { continue }
                guard isDirectory, Self.isHashedComponent(url.lastPathComponent) else {
                    try? FileManager.default.removeItem(at: url)
                    continue
                }
                let directory = profile.appending(path: url.lastPathComponent, directoryHint: .isDirectory)
                do {
                    entries.append(try validatedEntry(at: directory))
                } catch where Self.isCorruption(error) {
                    try? FileManager.default.removeItem(at: directory)
                } catch {
                    Self.log("scan", error)
                }
            }
            if (try? FileManager.default.contentsOfDirectory(atPath: profile.path))?.isEmpty == true {
                try? FileManager.default.removeItem(at: profile)
            }
        }
        return entries
    }

    private func validatedEntry(at directory: URL) throws -> Entry {
        let manifestData = try readBounded(
            directory.appending(path: "manifest.json", directoryHint: .notDirectory),
            maximumBytes: ComposerDraftStorePolicy.maximumManifestBytes
        )
        let manifest = try JSONDecoder().decode(Manifest.self, from: manifestData)
        guard manifest.version == ComposerDraftStorePolicy.version,
              manifest.updatedAt < UInt64.max,
              manifest.text.utf8.count <= ComposerDraftStorePolicy.maximumTextBytes,
              manifest.attachments.count <= ComposerAttachmentPolicy.maximumCount else {
            throw CocoaError(.fileReadCorruptFile)
        }
        var expectedNames: Set<String> = ["manifest.json"]
        var bytes = manifestData.count
        for item in manifest.attachments {
            guard item.size > 0,
                  item.size <= ComposerAttachmentPolicy.maximumTotalBytes,
                  item.name.utf8.count <= ComposerDraftStorePolicy.maximumNameBytes,
                  item.mimeType.utf8.count <= ComposerDraftStorePolicy.maximumMIMETypeBytes,
                  Self.isPayloadName(item.payload),
                  expectedNames.insert(item.payload).inserted,
                  bytes <= ComposerAttachmentPolicy.maximumTotalBytes
                    + ComposerDraftStorePolicy.maximumManifestBytes - item.size else {
                throw CocoaError(.fileReadCorruptFile)
            }
            let values = try directory.appending(path: item.payload)
                .resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard values.isRegularFile == true, values.fileSize == item.size else {
                throw CocoaError(.fileReadCorruptFile)
            }
            bytes += item.size
        }
        let actualNames = Set(try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil,
            options: []
        ).map(\.lastPathComponent))
        guard actualNames == expectedNames else { throw CocoaError(.fileReadCorruptFile) }
        return Entry(url: directory, updatedAt: manifest.updatedAt, bytes: bytes)
    }

    private static func isCorruption(_ error: Error) -> Bool {
        guard let code = (error as? CocoaError)?.code else { return error is DecodingError }
        return [.fileReadCorruptFile, .fileReadTooLarge, .fileReadNoSuchFile, .fileNoSuchFile].contains(code)
    }

    private static func log(_ operation: String, _ error: Error) {
        let error = error as NSError
        let details = "domain=\(error.domain) code=\(error.code)"
        Task { await AppLog.shared.recordCausal(name: "composer.draft.\(operation)", outcome: "failure", details: details) }
    }

    private static func admits(_ value: Value) -> Bool {
        guard !value.text.isEmpty || !value.attachments.isEmpty,
              value.text.utf8.count <= ComposerDraftStorePolicy.maximumTextBytes,
              value.attachments.count <= ComposerAttachmentPolicy.maximumCount else { return false }
        var total = 0
        for attachment in value.attachments {
            guard !attachment.data.isEmpty,
                  attachment.name.utf8.count <= ComposerDraftStorePolicy.maximumNameBytes,
                  attachment.mimeType.utf8.count <= ComposerDraftStorePolicy.maximumMIMETypeBytes,
                  total <= ComposerAttachmentPolicy.maximumTotalBytes - attachment.data.count else {
                return false
            }
            total += attachment.data.count
        }
        return true
    }

    private static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func digest(prefix: Data, body: Data) -> String {
        var hasher = SHA256()
        hasher.update(data: prefix)
        hasher.update(data: body)
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private static func isPayloadName(_ value: String) -> Bool {
        guard value.count == 72, value.hasSuffix(".payload") else { return false }
        return isHashedComponent(String(value.dropLast(8)))
    }

    private static func isHashedComponent(_ value: String) -> Bool {
        value.count == 64 && value.allSatisfy { $0.isHexDigit && !$0.isUppercase }
    }
}
