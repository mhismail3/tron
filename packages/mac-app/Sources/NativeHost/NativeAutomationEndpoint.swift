import Foundation

public struct NativeAutomationEndpoint: Sendable, Equatable {
    public let socket: String
    public let generation: UUID
    public let pid: Int32
    public init(socket: String, generation: UUID, pid: Int32) {
        self.socket = socket
        self.generation = generation
        self.pid = pid
    }
}
