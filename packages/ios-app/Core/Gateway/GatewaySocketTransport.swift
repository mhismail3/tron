import Foundation

final class GatewayPingCompletion: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var terminalResult: Result<Void, Error>?

    func install(_ continuation: CheckedContinuation<Void, Error>) -> Bool {
        lock.lock()
        let terminal = terminalResult
        if terminal == nil { self.continuation = continuation }
        lock.unlock()
        if let terminal { continuation.resume(with: terminal) }
        return terminal == nil
    }

    func settle(_ result: Result<Void, Error>) {
        lock.lock()
        guard terminalResult == nil else { lock.unlock(); return }
        terminalResult = result
        let continuation = self.continuation
        self.continuation = nil
        lock.unlock()
        continuation?.resume(with: result)
    }

    func cancel() { settle(.failure(CancellationError())) }
}

package struct GatewaySocketMetadata: Sendable, Equatable {
    let closeCode: Int?
    let httpStatusCode: Int?

    package init(closeCode: Int?, httpStatusCode: Int?, transportOpenMilliseconds: Int? = nil, waitedForConnectivity: Bool = false, certificatePinRejected: Bool = false, closeReason: String? = nil) {
        self.closeCode = closeCode
        self.httpStatusCode = httpStatusCode
        self.transportOpenMilliseconds = transportOpenMilliseconds
        self.waitedForConnectivity = waitedForConnectivity
        self.certificatePinRejected = certificatePinRejected
        self.closeReason = closeReason
    }
    var transportOpenMilliseconds: Int? = nil
    var waitedForConnectivity = false
    var certificatePinRejected = false
    var closeReason: String? = nil
}

package typealias GatewaySendCheck = @MainActor @Sendable () -> Bool

package protocol GatewaySocketConnection: Sendable {
    @MainActor func sendIfAllowed(_ data: Data, check: GatewaySendCheck) async throws -> Bool
    func send(_ data: Data) async throws
    func ping() async throws
    func receive() async throws -> Data
    func close() async
    func leave() async
    func metadata() async -> GatewaySocketMetadata
}

extension GatewaySocketConnection {
    @MainActor package func sendIfAllowed(_ data: Data, check: GatewaySendCheck) async throws -> Bool { false }
    package func metadata() async -> GatewaySocketMetadata { GatewaySocketMetadata(closeCode: nil, httpStatusCode: nil) }
}


package struct GatewaySocketFactory: Sendable {
    let makeConnection: @Sendable (URLRequest, String?) -> any GatewaySocketConnection

    package init(makeConnection: @escaping @Sendable (URLRequest, String?) -> any GatewaySocketConnection) {
        self.makeConnection = makeConnection
    }

    package init(makeConnection: @escaping @Sendable (URLRequest) -> any GatewaySocketConnection) {
        self.init { request, _ in makeConnection(request) }
    }

    static let urlSession = GatewaySocketFactory { request, pin in
        URLSessionGatewaySocketConnection(request: request, pinnedPublicKey: pin)
    }

    package static func urlSession(admitSend: @escaping @Sendable (() -> Void) -> Bool) -> GatewaySocketFactory {
        GatewaySocketFactory { request, pin in
            URLSessionGatewaySocketConnection(request: request, pinnedPublicKey: pin, admitSend: admitSend)
        }
    }
}

private final class GatewayWebSocketDelegate: NSObject, URLSessionWebSocketDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var closeCode: Int?
    private var closeReason: String?
    private var httpStatusCode: Int?
    private let startedAt = ContinuousClock.now
    private var openedAt: ContinuousClock.Instant?
    private var waitedForConnectivity = false
    private var certificatePinRejected = false
    private var closeSettled = false
    private var closeWaiters: [CheckedContinuation<Void, Never>] = []
    private let pinnedPublicKey: String?

    init(pinnedPublicKey: String?) {
        self.pinnedPublicKey = pinnedPublicKey
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard let pinnedPublicKey,
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard GatewayLanPin.admitsServerTrust(trust, pin: pinnedPublicKey) else {
            lock.lock(); certificatePinRejected = true; lock.unlock()
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didOpenWithProtocol protocol: String?) {
        let now = ContinuousClock.now
        lock.lock(); if openedAt == nil { openedAt = now }; lock.unlock()
    }

    func urlSession(_ session: URLSession, taskIsWaitingForConnectivity task: URLSessionTask) {
        lock.lock(); waitedForConnectivity = true; lock.unlock()
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        lock.lock()
        self.closeCode = closeCode.rawValue
        if let reason { self.closeReason = String(decoding: reason, as: UTF8.self) }
        lock.unlock()
        settleClose()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let response = task.response as? HTTPURLResponse {
            lock.lock(); httpStatusCode = response.statusCode; lock.unlock()
        }
        settleClose()
    }

    func closed() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            lock.lock()
            guard !closeSettled else { lock.unlock(); continuation.resume(); return }
            closeWaiters.append(continuation)
            lock.unlock()
        }
    }

    func settleClose() {
        lock.lock()
        closeSettled = true
        let waiters = closeWaiters
        closeWaiters.removeAll()
        lock.unlock()
        waiters.forEach { $0.resume() }
    }

    func metadata() -> GatewaySocketMetadata {
        lock.lock(); defer { lock.unlock() }
        return GatewaySocketMetadata(
            closeCode: closeCode,
            httpStatusCode: httpStatusCode,
            transportOpenMilliseconds: openedAt.map { Self.milliseconds(startedAt.duration(to: $0)) },
            waitedForConnectivity: waitedForConnectivity,
            certificatePinRejected: certificatePinRejected,
            closeReason: closeReason
        )
    }

    private static func milliseconds(_ duration: Duration) -> Int {
        let components = duration.components
        return max(0, Int(components.seconds) * 1_000 + Int(components.attoseconds / 1_000_000_000_000_000))
    }
}

private actor URLSessionGatewaySocketConnection: GatewaySocketConnection {
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let delegate: GatewayWebSocketDelegate
    private var closed = false
    private var activePing: GatewayPingCompletion?
    private let admitSend: (@Sendable (() -> Void) -> Bool)?

    init(request: URLRequest, pinnedPublicKey: String?, admitSend: (@Sendable (() -> Void) -> Bool)? = nil) {
        self.admitSend = admitSend
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = pinnedPublicKey == nil
        configuration.timeoutIntervalForRequest = GatewayConnectionPolicy.requestInactivityTimeout
        let delegate = GatewayWebSocketDelegate(pinnedPublicKey: pinnedPublicKey)
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        self.delegate = delegate
        self.session = session
        let task = session.webSocketTask(with: request)
        self.task = task
        if let admitSend {
            if !admitSend({ task.resume() }) { session.invalidateAndCancel() }
        } else {
            task.resume()
        }
    }

    @MainActor func sendIfAllowed(_ data: Data, check: GatewaySendCheck) async throws -> Bool {
        try await withCheckedThrowingContinuation { continuation in
            guard admitSend == nil, !Task.isCancelled, check() else {
                continuation.resume(returning: false)
                return
            }
            task.send(.data(data)) { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume(returning: true) }
            }
        }
    }

    func send(_ data: Data) async throws {
        guard let admitSend else { return try await task.send(.data(data)) }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            guard !closed, !Task.isCancelled, admitSend({
                task.send(.data(data)) { error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                }
            }) else {
                continuation.resume(throwing: CancellationError())
                return
            }
        }
    }

    func ping() async throws {
        guard !closed else { throw URLError(.cancelled) }
        let completion = GatewayPingCompletion()
        activePing = completion
        defer { if activePing === completion { activePing = nil } }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                guard completion.install(continuation) else { return }
                task.sendPing { error in
                    completion.settle(
                        error.map { Result<Void, Error>.failure($0) }
                            ?? Result<Void, Error>.success(())
                    )
                }
            }
        } onCancel: {
            completion.cancel()
        }
    }

    func metadata() -> GatewaySocketMetadata {
        let observed = delegate.metadata()
        return GatewaySocketMetadata(
            closeCode: observed.closeCode ?? (task.closeCode == .invalid ? nil : task.closeCode.rawValue),
            httpStatusCode: observed.httpStatusCode ?? (task.response as? HTTPURLResponse)?.statusCode,
            transportOpenMilliseconds: observed.transportOpenMilliseconds,
            waitedForConnectivity: observed.waitedForConnectivity,
            certificatePinRejected: observed.certificatePinRejected,
            closeReason: observed.closeReason ?? task.closeReason.map { String(decoding: $0, as: UTF8.self) }
        )
    }

    func receive() async throws -> Data {
        switch try await task.receive() {
        case .data(let data):
            return data
        case .string(let value):
            return Data(value.utf8)
        @unknown default:
            return Data()
        }
    }

    func close() { finish(.goingAway) }

    func leave() async {
        finish(.normalClosure)
        await delegate.closed()
    }

    private func finish(_ code: URLSessionWebSocketTask.CloseCode) {
        activePing?.cancel()
        activePing = nil
        guard !closed else { return }
        closed = true
        task.cancel(with: code, reason: nil)
        session.finishTasksAndInvalidate()
        let retiringSession = session
        let retiringDelegate = delegate
        Task.detached {
            try? await Task.sleep(for: GatewayConnectionPolicy.gracefulCloseLimit)
            retiringSession.invalidateAndCancel()
            retiringDelegate.settleClose()
        }
    }
}
