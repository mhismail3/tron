import SwiftUI
import TronMobileCore
import UIKit

private struct HandoffStartParams: Encodable { let commandId, sessionId, toolCallId, offer: String }
private struct HandoffViewParams: Encodable { let sessionId, toolCallId, offer: String }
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
    let offer: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var privateHeld = false
    @State private var controlID: String?
    @State private var connectionID: Int?
    @State private var touchStarted = Date.distantPast
    @State private var interacted = Date.distantPast
    @State private var requestedEnd: String?
    @State private var interactive = true
    @State private var didPinch = false
    @State private var capture: String?
    @State private var frameImage: UIImage?
    @State private var frameSize = CGSize.zero
    @State private var message: String?
    @State private var ended = false
    @State private var ending = false
    @State private var isSending = false
    @State private var isFetching = false
    @State private var frameFailures = 0
    @State private var touchCapture: String?
    @State private var zoom: CGFloat = 1
    @State private var pan = CGSize.zero
    @State private var controlling = false
    @State private var takenAt: Date?
    @State private var inputAt: Date?
    @State private var shownData: String?
    @State private var viewNotice: String?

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
                            .accessibilityLabel(controlling ? "Mac window" : "Mac window, view only")
                            .gesture(DragGesture(minimumDistance: 0)
                                .onChanged { _ in
                                    interacted = Date()
                                    if touchCapture == nil {
                                        touchCapture = capture ?? ""
                                        touchStarted = Date()
                                        didPinch = false
                                    } else if Date().timeIntervalSince(touchStarted) > 3 {
                                        touchCapture = ""
                                    }
                                }
                                .onEnded { value in
                                    interacted = Date()
                                    let aimed = touchCapture
                                    touchCapture = nil
                                    guard !didPinch else { return }
                                    let moved = abs(value.translation.width) >= 12 || abs(value.translation.height) >= 12
                                    if zoom > 1 && moved {
                                        pan = CGSize(width: pan.width + value.translation.width, height: pan.height + value.translation.height)
                                        return
                                    }
                                    guard controlling else {
                                        message = "Take Over to control the Mac."
                                        return
                                    }
                                    guard interactive else {
                                        message = "View only: Tron can't find the page area here."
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
                                        send(.object(point.merging(["kind": .string("scroll"), "dx": .number(Double(dx)), "dy": .number(Double(dy))]) { $1 }))
                                    } else {
                                        send(.object(point.merging(["kind": .string("tap")]) { $1 }))
                                    }
                                })
                            .simultaneousGesture(MagnificationGesture()
                                .onChanged { didPinch = true; zoom = min(4, max(1, $0)) }
                                .onEnded { _ in if zoom == 1 { pan = .zero } })
                    }
                    .frame(minHeight: 260)
                    .clipped()
                } else if !ended && message == nil && viewNotice == nil {
                    TronSheetLoadingState(label: "Connecting to the Mac…", accent: .tronAccent)
                }
                if let notice = message ?? viewNotice { Text(notice).font(.footnote).foregroundStyle(.secondary) }
                if controlling && !ended {
                    HStack {
                        Spacer()
                        Button("Stop", role: .destructive) { Task { await finish(handBack: false) } }
                            .disabled(requestedEnd != nil)
                    }
                    HStack {
                        Button("Hand Back") { Task { await finish(handBack: true) } }
                            .buttonStyle(.borderedProminent)
                            .disabled(requestedEnd != nil)
                        Spacer()
                    }
                }
            }
            .padding()
            .navigationTitle("Computer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if ended {
                        Button("Done") { dismiss() }
                            .accessibilityIdentifier("computer-handoff.done")
                    } else if !controlling {
                        Button("Take Over", systemImage: "cursorarrow.motionlines") { Task { await start() } }
                            .labelStyle(.titleAndIcon)
                            .disabled(!privateHeld)
                            .accessibilityIdentifier("computer-handoff.take-over")
                    }
                }
            }
            .interactiveDismissDisabled(controlling && !ended)
            .onAppear { if !privateHeld { privateHeld = TronScreenCapture.holdPrivate() } }
            .onChange(of: scenePhase) { _, phase in if phase != .active { mask() } }
            .task {
                while !Task.isCancelled && !controlling && !ended {
                    if foreground { await fetchView() }
                    try? await Task.sleep(for: .seconds(1))
                }
            }
            .task(id: controlID) {
                guard controlID != nil else { return }
                while !Task.isCancelled && !ended {
                    try? await Task.sleep(for: .seconds(1))
                    let touching = touchCapture != nil && Date().timeIntervalSince(touchStarted) <= 3
                    if !Task.isCancelled && !ended && !touching && foreground && Date().timeIntervalSince(interacted) >= 2 { await fetchFrame() }
                }
            }
            .onDisappear {
                mask()
                if privateHeld { TronScreenCapture.releasePrivate() }
                privateHeld = false
                guard !ended, foreground, let controlID else { return }
                Task { await endBestEffort(controlID) }
            }
        }
    }

    private var foreground: Bool { UIApplication.shared.applicationState == .active }

    private var current: Bool { model.selectedGatewayProfileID() == profileID }

    private func fetchView() async {
        guard privateHeld, current, !controlling, !ended, !isFetching else { return }
        isFetching = true
        defer { isFetching = false }
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.view",
                HandoffViewParams(sessionId: sessionID, toolCallId: toolCallID, offer: offer))
            let frame = try value.decodeWire(ComputerHandoffFrame.decode)
            guard current, !controlling, !ended, foreground, frame.width > 0, frame.height > 0,
                  let data = Data(base64Encoded: frame.data), let image = UIImage(data: data) else { return }
            capture = nil
            frameSize = CGSize(width: frame.width, height: frame.height)
            frameImage = image
            viewNotice = nil
        } catch {
            mask()
            let text = (error as? GatewayFailure)?.message ?? ""
            if text.contains("read-only") {
                ended = true
                viewNotice = "This offer has ended."
            } else {
                viewNotice = if text.contains("private control") {
                    "The Mac is under private control. Take Over to resume if it was you."
                } else if text.hasPrefix("mac_locked") {
                    "The Mac is locked. Take Over unlocks it to show the window."
                } else if text.hasPrefix("display_asleep") {
                    "The Mac's display is asleep. Wake it to show the window."
                } else {
                    "Can't show the window: \(text.isEmpty ? "the Mac didn't answer." : text)"
                }
            }
        }
    }

    private func start() async {
        guard !controlling else { return }
        controlling = true
        viewNotice = nil
        mask()
        takenAt = Date()
        do {
            guard privateHeld, current, let connection = await model.client.activeConnectionID() else { throw GatewayClient.LiveError.ended }
            connectionID = connection
            let result: JSONValue = try await model.client.requestValue("computer.handoff.start",
                HandoffStartParams(commandId: UUID().uuidString, sessionId: sessionID, toolCallId: toolCallID, offer: offer), expectedEpochID: connection)
            let id = try result.decodeWire(ComputerHandoffStarted.decode).controlId
            guard privateHeld else {
                await endBestEffort(id)
                return
            }
            controlID = id
            if let reason = requestedEnd {
                requestedEnd = nil
                await finish(handBack: reason == "handBack")
                return
            }
            await fetchFrame()
        } catch { stopControl() }
    }

    private func fetchFrame() async {
        guard let controlID, let connectionID, !ended, !isFetching, !isSending, foreground else { return }
        isFetching = true
        defer { isFetching = false }
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.frame", HandoffFrameParams(controlId: controlID), expectedEpochID: connectionID)
            let frame = try value.decodeWire(ComputerHandoffFrame.decode)
            guard current, !ended, self.controlID == controlID, foreground, frame.width > 0, frame.height > 0,
                  let data = Data(base64Encoded: frame.data), let image = UIImage(data: data) else { throw GatewayClient.LiveError.ended }
            capture = frame.capture
            frameSize = CGSize(width: frame.width, height: frame.height)
            interactive = frame.interactive
            frameImage = image
            frameFailures = 0
            if let takenAt {
                self.takenAt = nil
                await model.appLog.recordCausal(name: "computer.handoff.takeover-to-frame", outcome: "shown", durationMilliseconds: Int(Date().timeIntervalSince(takenAt) * 1000))
            }
            if let inputAt, frame.data != shownData {
                self.inputAt = nil
                await model.appLog.recordCausal(name: "computer.handoff.input-to-changed-frame", outcome: "shown", durationMilliseconds: Int(Date().timeIntervalSince(inputAt) * 1000))
            }
            shownData = frame.data
        } catch {
            mask()
            frameFailures += 1
            if frameFailures >= 5 || (error as? GatewayFailure)?.message.contains("does not have control") == true { stopControl() }
        }
    }

    private func send(_ input: JSONValue) {
        guard let controlID, let connectionID, current, !ended else { return }
        guard !isSending, !isFetching else {
            message = "Busy. Try again."
            return
        }
        isSending = true
        Task {
            guard input.objectValue?["capture"]?.stringValue == capture else {
                isSending = false
                message = "The screen changed. Tap again."
                return
            }
            capture = nil
            inputAt = Date()
            do {
                let value: JSONValue = try await model.client.requestValue("computer.handoff.input",
                    HandoffInputParams(commandId: UUID().uuidString, controlId: controlID, input: input), expectedEpochID: connectionID)
                let result = try value.decodeWire(ComputerHandoffInputResult.decode)
                message = result.outcome == .completed ? nil : Self.uncertain
            } catch {
                message = Self.notSent(error) ? "Not sent. Check the screen and try again." : Self.uncertain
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

    private func finish(handBack: Bool) async {
        guard controlID != nil || ended else {
            requestedEnd = handBack ? "handBack" : "stop"
            message = handBack ? "Handing back…" : "Stopping…"
            return
        }
        guard !ending else { return }
        ending = true
        defer { ending = false }
        var lost = false
        if let controlID, let connectionID, !ended {
            do {
                let _: JSONValue = try await model.client.requestValue("computer.handoff.end",
                    HandoffEndParams(commandId: UUID().uuidString, controlId: controlID, reason: handBack ? "handBack" : "stop"), expectedEpochID: connectionID)
            } catch where handBack && (error as? GatewayFailure)?.message.contains("does not have control") != true {
                message = "Hand Back did not complete. Wait for the last input, then try again."
                return
            } catch { lost = handBack }
        }
        ended = true
        frameImage = nil
        message = lost ? "Control had already ended. Check the chat." : handBack ? "Handed back to Tron." : "Stopped. Tron will not continue this step."
    }

    private func endBestEffort(_ id: String) async {
        guard let connectionID else { return }
        do {
            let _: JSONValue = try await model.client.requestValue("computer.handoff.end",
                HandoffEndParams(commandId: UUID().uuidString, controlId: id, reason: "stop"), expectedEpochID: connectionID)
        } catch {}
    }

    private func mask() {
        frameImage = nil
        capture = nil
    }

    private func stopControl() {
        guard !ended else { return }
        ended = true
        frameImage = nil
        message = "Control ended"
        if let controlID { Task { await endBestEffort(controlID) } }
    }
}
