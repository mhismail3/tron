import Foundation
import Synchronization
@testable import TronMobileCore
@testable import TronMobile

actor ScriptedGatewaySocket: GatewaySocketConnection {
    private struct Receiver {
        let token: Int
        let continuation: CheckedContinuation<Data, Error>
    }

    private struct Waiter {
        let token: Int
        let count: Int
        let continuation: CheckedContinuation<Void, Error>
    }

    private var inbound: [Data] = []
    private var receivers: [Receiver] = []
    private var nextReceiverToken = 0
    private var sent: [Data] = []
    private var sentWaiters: [Waiter] = []
    private var nextWaiterToken = 0
    private var isClosed = false

    func send(_ data: Data) async throws {
        guard !isClosed else { throw CancellationError() }
        try Task.checkCancellation()
        sent.append(data)
        let ready = sentWaiters.filter { sent.count >= $0.count }
        sentWaiters.removeAll { sent.count >= $0.count }
        for waiter in ready { waiter.continuation.resume() }
    }

    func ping() async throws {
        guard !isClosed else { throw CancellationError() }
        try Task.checkCancellation()
    }

    func receive() async throws -> Data {
        guard !isClosed else { throw CancellationError() }
        if !inbound.isEmpty { return inbound.removeFirst() }
        let token = nextReceiverToken
        nextReceiverToken += 1
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                receivers.append(.init(token: token, continuation: continuation))
            }
        } onCancel: {
            Task { await self.cancelReceiver(token: token) }
        }
    }

    func leave() async { await close() }
    func close() async {
        guard !isClosed else { return }
        isClosed = true
        let pendingReceivers = receivers
        receivers.removeAll()
        for receiver in pendingReceivers { receiver.continuation.resume(throwing: CancellationError()) }
    }

    func enqueue(_ data: Data) {
        guard !isClosed else { return }
        if receivers.isEmpty {
            inbound.append(data)
        } else {
            receivers.removeFirst().continuation.resume(returning: data)
        }
    }

    func sentFrames() -> [Data] { sent }

    func waitUntilSent(count: Int) async throws {
        if sent.count >= count { return }
        let token = nextWaiterToken
        nextWaiterToken += 1
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                } else {
                    sentWaiters.append(Waiter(token: token, count: count, continuation: continuation))
                }
            }
        } onCancel: {
            Task { await self.cancelWaiter(token: token) }
        }
    }

    private func cancelReceiver(token: Int) {
        guard let index = receivers.firstIndex(where: { $0.token == token }) else { return }
        receivers.remove(at: index).continuation.resume(throwing: CancellationError())
    }

    private func cancelWaiter(token: Int) {
        guard let index = sentWaiters.firstIndex(where: { $0.token == token }) else { return }
        sentWaiters.remove(at: index).continuation.resume(throwing: CancellationError())
    }
}

final class ScriptedGatewaySocketFactory: Sendable {
    private struct State {
        var sockets: [ScriptedGatewaySocket]
        var nextSocket = 0
    }

    private let state: Mutex<State>

    init(socket: ScriptedGatewaySocket) {
        state = Mutex(State(sockets: [socket]))
    }

    var factory: GatewaySocketFactory {
        GatewaySocketFactory { request in
            self.state.withLock { state in
                precondition(state.nextSocket < state.sockets.count, "Scripted socket factory exhausted")
                defer { state.nextSocket += 1 }
                return state.sockets[state.nextSocket]
            }
        }
    }
}
