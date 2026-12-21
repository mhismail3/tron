import SwiftUI
import TronMobileCore
import UIKit

private struct HandoffStartParams: Encodable { let commandId, sessionId, toolCallId: String }
private struct HandoffFrameParams: Encodable { let controlId: String }
private struct HandoffEndParams: Encodable { let commandId, controlId, reason: String }
private struct HandoffInputParams: Encodable {
    let commandId, controlId: String
    let input: JSONValue
}

struct HandoffControlView: View {
    let sessionID: String
    let profileID: String
    let toolCallID: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var controlID: String?
    @State private var connectionID: Int?
    @State private var touchStarted = Date.distantPast
    @State private var didPinch = false
    @State private var capture: String?
    @State private var frameImage: UIImage?
    @State private var frameSize = CGSize.zero
    @State private var typedText = ""
    @State private var message: String?
    @State private var ended = false
    @State private var ending = false
    @State private var isSending = false
    @State private var isFetching = false
    @State private var frameFailures = 0
    @State private var touchCapture: String?
    @State private var fieldPoint: (x: Double, y: Double)?
    @State private var zoom: CGFloat = 1
    @State private var pan = CGSize.zero

    private var busy: Bool { ended || isSending || isFetching }

    var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                if let frameImage {
                    GeometryReader { proxy in
                        let size = frameSize
                        let fit = min(proxy.size.width / size.width, proxy.size.height / size.height)
                        let displayed = CGSize(width: size.width * fit * zoom, height: size.height * fit * zoom)
                        Image(uiImage: frameImage)
                            .resizable()
                            .frame(width: displayed.width, height: displayed.height)
                            .position(x: proxy.size.width / 2 + pan.width, y: proxy.size.height / 2 + pan.height)
                            .contentShape(Rectangle())
                            .accessibilityLabel("Mac Chrome window")
                            .gesture(DragGesture(minimumDistance: 0)
                                .onChanged { _ in
                                    if touchCapture == nil {
                                        touchCapture = capture ?? ""
                                        touchStarted = Date()
                                        didPinch = false
                                    } else if Date().timeIntervalSince(touchStarted) > 3 {
                                        touchCapture = ""
                                    }
                                }
                                .onEnded { value in
                                    let aimed = touchCapture
                                    touchCapture = nil
                                    guard !didPinch else { return }
                                    let moved = abs(value.translation.width) >= 12 || abs(value.translation.height) >= 12
                                    if zoom > 1 && moved {
                                        pan = CGSize(width: pan.width + value.translation.width, height: pan.height + value.translation.height)
                                        return
                                    }
                                    guard let aimed, !aimed.isEmpty, aimed == capture else {
                                        message = "The screen changed. Tap again."
                                        return
                                    }
                                    let start = value.startLocation
                                    let px = (start.x - (proxy.size.width - displayed.width) / 2 - pan.width) / (fit * zoom)
                                    let py = (start.y - (proxy.size.height - displayed.height) / 2 - pan.height) / (fit * zoom)
                                    guard px >= 0, py >= 0, px < size.width, py < size.height else { return }
                                    let point: [String: JSONValue] = ["capture": .string(aimed), "x": .number(Double(Int(px))), "y": .number(Double(Int(py)))]
                                    if moved {
                                        let horizontal = abs(value.translation.width) > abs(value.translation.height)
                                        let dx = horizontal ? min(50, max(-50, Int(-value.translation.width / 40))) : 0
                                        let dy = horizontal ? 0 : min(50, max(-50, Int(-value.translation.height / 40)))
                                        guard dx != 0 || dy != 0 else { return }
                                        fieldPoint = nil
                                        send(.object(point.merging(["kind": .string("scroll"), "dx": .number(Double(dx)), "dy": .number(Double(dy))]) { $1 }))
                                    } else {
                                        let tapped = (x: Double(Int(px)), y: Double(Int(py)))
                                        fieldPoint = nil
                                        send(.object(point.merging(["kind": .string("tap")]) { $1 })) { fieldPoint = tapped }
                                    }
                                })
                            .simultaneousGesture(MagnificationGesture()
                                .onChanged { didPinch = true; zoom = min(4, max(1, $0)) }
                                .onEnded { _ in if zoom == 1 { pan = .zero } })
                    }
                    .frame(minHeight: 260)
                    .clipped()
                } else if !ended {
                    TronSheetLoadingState(label: "Connecting to the Mac…", accent: .tronAccent)
                }
                if let message { Text(message).font(.footnote).foregroundStyle(.secondary) }
                HStack {
                    SecureField("Text", text: $typedText)
                        .textContentType(.none)
                        .autocorrectionDisabled()
                        .onSubmit { sendText() }
                    Button("Send") { sendText() }
                        .disabled(typedText.isEmpty || busy)
                }
                HStack {
                    Button("Return") { sendKey("return") }
                        .disabled(busy)
                    Button("Tab") { sendKey("tab") }
                        .disabled(busy)
                    Spacer()
                    Button("Stop", role: .destructive) { Task { await finish(handBack: false) } }
                }
                HStack {
                    Button("Hand Back") { Task { await finish(handBack: true) } }
                        .buttonStyle(.borderedProminent)
                        .disabled(ended)
                    Spacer()
                    if ended { Text("Control ended").font(.footnote) }
                }
            }
            .padding()
            .navigationTitle("Computer")
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(!ended)
            .onAppear { TronScreenCapture.privateControls += 1 }
            .task { await start() }
            .task(id: controlID) {
                guard controlID != nil else { return }
                while !Task.isCancelled && !ended {
                    try? await Task.sleep(for: .seconds(1))
                    let touching = touchCapture != nil && Date().timeIntervalSince(touchStarted) <= 3
                    if !Task.isCancelled && !ended && !touching { await fetchFrame() }
                }
            }
            .onDisappear {
                TronScreenCapture.privateControls -= 1
                typedText = ""
                guard !ended, let controlID else { return }
                Task { await endBestEffort(controlID) }
            }
        }
    }

    private var current: Bool { model.selectedGatewayProfileID() == profileID }

    private func start() async {
        do {
            guard current, let connection = await model.client.activeConnectionID() else { throw GatewayClient.LiveError.ended }
            connectionID = connection
            let result: JSONValue = try await model.client.requestValue("computer.handoff.start",
                HandoffStartParams(commandId: UUID().uuidString, sessionId: sessionID, toolCallId: toolCallID), expectedEpochID: connection)
            let id = try result.decodeWire(ComputerHandoffStarted.decode).controlId
            controlID = id
            if ending || ended {
                await endBestEffort(id)
                return
            }
            await fetchFrame()
        } catch { stopControl() }
    }

    private func fetchFrame() async {
        guard let controlID, let connectionID, !ended, !isFetching, !isSending else { return }
        isFetching = true
        defer { isFetching = false }
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.frame", HandoffFrameParams(controlId: controlID), expectedEpochID: connectionID)
            let frame = try value.decodeWire(ComputerHandoffFrame.decode)
            guard current, frame.width > 0, frame.height > 0,
                  let data = Data(base64Encoded: frame.data), let image = UIImage(data: data) else { throw GatewayClient.LiveError.ended }
            capture = frame.capture
            frameSize = CGSize(width: frame.width, height: frame.height)
            frameImage = image
            frameFailures = 0
        } catch {
            capture = nil
            frameFailures += 1
            if frameFailures >= 5 || (error as? GatewayFailure)?.message.contains("does not have control") == true { stopControl() }
        }
    }

    private func send(_ input: JSONValue, completed: @escaping () -> Void = {}) {
        guard let controlID, let connectionID, current, !ended else { return }
        guard !isSending, !isFetching else {
            message = "Busy. Try again."
            return
        }
        capture = nil
        isSending = true
        Task {
            do {
                let value: JSONValue = try await model.client.requestValue("computer.handoff.input",
                    HandoffInputParams(commandId: UUID().uuidString, controlId: controlID, input: input), expectedEpochID: connectionID)
                let result = try value.decodeWire(ComputerHandoffInputResult.decode)
                message = result.outcome == .completed ? nil : Self.uncertain
                if result.outcome == .completed { completed() } else { fieldPoint = nil }
            } catch {
                message = Self.notSent(error) ? "Not sent. Check the screen and try again." : Self.uncertain
                fieldPoint = nil
            }
            isSending = false
            await fetchFrame()
        }
    }

    private static let uncertain = "May have been sent. Check the screen; do not resend."

    private static func notSent(_ error: Error) -> Bool {
        if error is GatewayDefinitelyNotSentError { return true }
        guard let failure = error as? GatewayFailure else { return false }
        return failure.answeredByGateway == true && failure.code == "invalid_request"
            && failure.details?.objectValue?["outcomeUnknown"]?.boolValue != true
    }

    private func sendText() {
        guard !typedText.isEmpty, let capture, !busy else { return }
        guard let fieldPoint else {
            message = "Tap the password field first."
            return
        }
        let text = typedText
        typedText = ""
        send(.object(["kind": .string("text"), "capture": .string(capture), "x": .number(fieldPoint.x), "y": .number(fieldPoint.y), "text": .string(text)]))
    }

    private func sendKey(_ key: String) {
        guard let capture else { return }
        guard let fieldPoint else {
            message = "Tap the field first."
            return
        }
        send(.object(["kind": .string("key"), "capture": .string(capture), "x": .number(fieldPoint.x), "y": .number(fieldPoint.y), "key": .string(key)]))
    }

    private func finish(handBack: Bool) async {
        guard !ending else { return }
        ending = true
        defer { ending = false }
        typedText = ""
        if let controlID, let connectionID, !ended {
            do {
                let _: JSONValue = try await model.client.requestValue("computer.handoff.end",
                    HandoffEndParams(commandId: UUID().uuidString, controlId: controlID, reason: handBack ? "handBack" : "stop"), expectedEpochID: connectionID)
            } catch where handBack && (error as? GatewayFailure)?.message.contains("does not have control") != true {
                message = "Hand Back did not complete. Wait for the last input, then try again."
                return
            } catch {}
        }
        ended = true
        frameImage = nil
        dismiss()
    }

    private func endBestEffort(_ id: String) async {
        guard let connectionID else { return }
        do {
            let _: JSONValue = try await model.client.requestValue("computer.handoff.end",
                HandoffEndParams(commandId: UUID().uuidString, controlId: id, reason: "stop"), expectedEpochID: connectionID)
        } catch {}
    }

    private func stopControl() {
        guard !ended else { return }
        ended = true
        frameImage = nil
        typedText = ""
        message = "Control ended"
        if let controlID { Task { await endBestEffort(controlID) } }
    }
}
