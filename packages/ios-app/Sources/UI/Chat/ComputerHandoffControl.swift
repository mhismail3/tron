import SwiftUI
import TronMobileCore
import UIKit

private struct HandoffStartParams: Encodable { let commandId, sessionId: String }
private struct HandoffFrameParams: Encodable { let controlId: String }
private struct HandoffEndParams: Encodable { let commandId, controlId, reason: String }
private struct HandoffInputParams: Encodable {
    let commandId, controlId: String
    let input: JSONValue
}

struct HandoffControlView: View {
    let sessionID: String
    let profileID: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var controlID: String?
    @State private var capture: String?
    @State private var frameImage: UIImage?
    @State private var frameSize = CGSize.zero
    @State private var typedText = ""
    @State private var message: String?
    @State private var ended = false
    @State private var ending = false
    @State private var isSending = false
    @State private var isFetching = false
    @State private var zoom: CGFloat = 1
    @State private var pan = CGSize.zero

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
                            .gesture(DragGesture(minimumDistance: 0).onEnded { value in
                                guard let capture, let controlID else { return }
                                let px = (value.location.x - (proxy.size.width - displayed.width) / 2 - pan.width) / (fit * zoom)
                                let py = (value.location.y - (proxy.size.height - displayed.height) / 2 - pan.height) / (fit * zoom)
                                guard px >= 0, py >= 0, px < size.width, py < size.height else { return }
                                let x = Double(Int(px))
                                let y = Double(Int(py))
                                if zoom > 1, abs(value.translation.width) >= 12 || abs(value.translation.height) >= 12 {
                                    return
                                } else if abs(value.translation.width) >= 12 || abs(value.translation.height) >= 12 {
                                    let horizontal = abs(value.translation.width) > abs(value.translation.height)
                                    let dx = horizontal ? min(50, max(-50, Int(value.translation.width / 4))) : 0
                                    let dy = horizontal ? 0 : min(50, max(-50, Int(-value.translation.height / 4)))
                                    if dx != 0 || dy != 0 {
                                        Task { await send(.object(["kind": .string("scroll"), "capture": .string(capture), "x": .number(x), "y": .number(y), "dx": .number(Double(dx)), "dy": .number(Double(dy))]), controlID: controlID) }
                                    }
                                } else {
                                    Task { await send(.object(["kind": .string("tap"), "capture": .string(capture), "x": .number(x), "y": .number(y)]), controlID: controlID) }
                                }
                            })
                            .simultaneousGesture(MagnificationGesture().onChanged { zoom = min(4, max(1, $0)) })
                            .simultaneousGesture(DragGesture(minimumDistance: 8).onChanged { if zoom > 1 { pan = $0.translation } })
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
                        .disabled(typedText.isEmpty || ended || isSending || isFetching)
                }
                HStack {
                    Button("Return") { sendKey("return") }
                        .disabled(ended || isSending || isFetching)
                    Button("Tab") { sendKey("tab") }
                        .disabled(ended || isSending || isFetching)
                    Spacer()
                    Button("Stop", role: .destructive) { Task { await finish(reason: "stop", dismissAfter: true) } }
                }
                HStack {
                    Button("Hand Back") { Task { await finish(reason: "handBack", dismissAfter: true) } }
                        .buttonStyle(.borderedProminent)
                    Spacer()
                    if ended { Text("Control ended").font(.footnote) }
                }
            }
            .padding()
            .navigationTitle("Computer")
            .navigationBarTitleDisplayMode(.inline)
            .task { await start() }
            .task(id: capture) {
                guard controlID != nil, !ended else { return }
                while !Task.isCancelled && !ended {
                    try? await Task.sleep(for: .seconds(1))
                    if !Task.isCancelled && !ended { await fetchFrame() }
                }
            }
            .onDisappear {
                guard !ended, let controlID else { return }
                Task { await endBestEffort(controlID, reason: "stop") }
            }
        }
    }

    private func start() async {
        do {
            guard model.selectedGatewayProfileID() == profileID else { throw GatewayClient.LiveError.ended }
            let result: JSONValue = try await model.client.requestValue("computer.handoff.start", HandoffStartParams(commandId: UUID().uuidString, sessionId: sessionID))
            controlID = try result.decodeWire(ComputerHandoffStarted.decode).controlId
            await fetchFrame()
        } catch { stopControl() }
    }

    private func fetchFrame() async {
        guard let controlID, !ended, !isFetching, !isSending else { return }
        isFetching = true
        defer { isFetching = false }
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.frame", HandoffFrameParams(controlId: controlID))
            let frame = try value.decodeWire(ComputerHandoffFrame.decode)
            guard model.selectedGatewayProfileID() == profileID, frame.width > 0, frame.height > 0,
                  let data = Data(base64Encoded: frame.data), let image = UIImage(data: data) else { stopControl(); return }
            self.capture = frame.capture
            frameSize = CGSize(width: frame.width, height: frame.height)
            frameImage = image
        } catch { stopControl() }
    }

    private func send(_ input: JSONValue, controlID: String) async {
        guard let capture, !ended, !isFetching, !isSending else { return }
        isSending = true
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.input", HandoffInputParams(commandId: UUID().uuidString, controlId: controlID, input: input))
            let result = try value.decodeWire(ComputerHandoffInputResult.decode)
            message = result.outcome == .completed ? nil : "May have been sent. Check the screen; do not resend."
        } catch {
            message = "Not sent. Check the screen and try again."
        }
        isSending = false
        await fetchFrame()
    }

    private func sendText() {
        let text = typedText
        typedText = ""
        guard let capture, let controlID, !text.isEmpty else { return }
        Task { await send(.object(["kind": .string("text"), "capture": .string(capture), "text": .string(text)]), controlID: controlID) }
    }

    private func sendKey(_ key: String) {
        guard let capture, let controlID, !ended else { return }
        Task { await send(.object(["kind": .string("key"), "capture": .string(capture), "key": .string(key)]), controlID: controlID) }
    }

    private func finish(reason: String, dismissAfter: Bool) async {
        guard !ending else { return }
        ending = true
        defer { ending = false }
        if let controlID {
            do {
                let _: JSONValue = try await model.client.requestValue("computer.handoff.end", HandoffEndParams(commandId: UUID().uuidString, controlId: controlID, reason: reason))
            } catch where reason == "handBack" && !ended {
                message = "Hand Back did not complete. Wait for the last input, then try again."
                return
            } catch {}
        }
        ended = true
        if dismissAfter { dismiss() }
    }

    private func endBestEffort(_ id: String, reason: String) async {
        do {
            let _: JSONValue = try await model.client.requestValue("computer.handoff.end", HandoffEndParams(commandId: UUID().uuidString, controlId: id, reason: reason))
        } catch {}
    }

    private func stopControl() {
        guard !ended else { return }
        ended = true
        message = "Control ended"
        if let controlID { Task { await endBestEffort(controlID, reason: "stop") } }
    }
}
