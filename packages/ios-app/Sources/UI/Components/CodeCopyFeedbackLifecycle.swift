import Foundation

@MainActor
@Observable
final class CodeCopyFeedbackLifecycle {
    private(set) var copied = false
    private(set) var generation = 0
    private var mounted = true
    private let sleep: @Sendable (Duration) async throws -> Void

    init() {
        sleep = { duration in try await Task.sleep(for: duration) }
    }

    #if HOSTED_TEST
    init(sleep: @escaping @Sendable (Duration) async throws -> Void) {
        self.sleep = sleep
    }
    #endif

    func markCopied() {
        copied = true
        generation &+= 1
    }

    func appear() {
        mounted = true
    }

    func disappear() {
        mounted = false
        generation &+= 1
        copied = false
    }

    @discardableResult
    func resetIfCurrent(_ taskGeneration: Int) async -> Bool {
        do {
            try await sleep(.seconds(1.2))
            guard !Task.isCancelled, mounted, generation == taskGeneration else { return false }
            copied = false
            return true
        } catch {
            return false
        }
    }
}
