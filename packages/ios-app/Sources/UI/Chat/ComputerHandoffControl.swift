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

struct HandoffOffer: Hashable, Sendable {
    let generation: String
    let task, action, handBack, verification: String

    init?(_ generation: String?, guide: String?) {
        guard let generation, !generation.isEmpty, let guide, guide.utf8.count <= 600 else { return nil }
        let lines = guide.components(separatedBy: "\n")
        guard lines.count == 4, lines.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return nil }
        self.generation = generation
        (task, action, handBack, verification) = (lines[0], lines[1], lines[2], lines[3])
    }
}

struct HandoffInstructions: View {
    let offer: HandoffOffer
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Text(verbatim: scenePhase == .active ? [offer.task, offer.action, offer.handBack, offer.verification].joined(separator: "\n") : "")
            .font(TronTypography.sans(size: TronTypography.sizeBody3))
            .foregroundStyle(Color.tronPrimary)
            .multilineTextAlignment(.leading)
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct HandoffControlView: View {
    let route: ComputerRoute
    private var sessionID: String { route.sessionID }
    let toolCallID: String
    let offer: HandoffOffer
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
    @State private var pendingPoint: CGPoint?
    @State private var heldTap: (input: JSONValue, point: CGPoint, data: String?)?
    @State private var tappedAt: Date?
    @State private var deferredHandBack = false
    @State private var lastView = false
    @State private var claim: ComputerRoute.Claim?
    @State private var guideHeight: CGFloat = .infinity

    private var guide: some View {
        VStack(alignment: .leading, spacing: TronSpacing.sm) {
            Text(verbatim: offer.task)
                .font(TronTypography.subheadline)
                .foregroundStyle(Color.tronPrimary.opacity(0.75))
            Text(verbatim: offer.action)
                .font(TronTypography.largeTitle)
                .accessibilityAddTraits(.isHeader)
            Label {
                Text(verbatim: offer.handBack)
            } icon: {
                Image(systemName: "arrow.uturn.backward")
            }
            .font(TronTypography.buttonSM)
            .foregroundStyle(Color.tronAccent)
            .padding(.top, TronSpacing.xs)
            Text(verbatim: offer.verification)
                .font(TronTypography.subheadline)
                .foregroundStyle(Color.tronPrimary.opacity(0.75))
        }
        .foregroundStyle(Color.tronPrimary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .opacity(scenePhase == .active ? 1 : 0)
        .accessibilityHidden(scenePhase != .active)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: TronSpacing.md) {
                if !ended {
                    ScrollView {
                        guide.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { guideHeight = $0 }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(maxHeight: min(guideHeight, 220))
                }
                if lastView || (controlling && !ended) {
                    Text(lastView ? "Last view · not live" : controlID == nil ? "Connecting…" : "You’re in control · Taps and scrolling only")
                        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                        .foregroundStyle(Color.tronPrimary)
                        .padding(.horizontal, TronSpacing.lg)
                        .padding(.vertical, TronSpacing.sm)
                        .background(Color.tronPrimary.opacity(0.07), in: Capsule())
                        .padding(.top, TronSpacing.xs)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                ZStack {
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
                            .opacity(isSending || heldTap != nil ? 0.6 : 1)
                            .accessibilityLabel(lastView ? "Mac window, last view" : controlling ? "Mac window" : "Mac window, view only")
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
                                    guard !ended else { return }
                                    guard controlling else {
                                        message = "Take Over to control the Mac."
                                        return
                                    }
                                    guard interactive else {
                                        message = "View only: Tron can't find the page area here."
                                        return
                                    }
                                    guard !isSending, heldTap == nil, !ending, !deferredHandBack, requestedEnd == nil else { return }
                                    guard let aimed, !aimed.isEmpty, aimed == capture else {
                                        message = Self.changed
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
                                        send(.object(point.merging(["kind": .string("scroll"), "dx": .number(Double(dx)), "dy": .number(Double(dy))]) { $1 }), at: start)
                                    } else {
                                        send(.object(point.merging(["kind": .string("tap")]) { $1 }), at: start)
                                    }
                                })
                            .simultaneousGesture(MagnificationGesture()
                                .onChanged { didPinch = true; zoom = min(4, max(1, $0)) }
                                .onEnded { _ in if zoom == 1 { pan = .zero } })
                            .id(proxy.size)
                            .onChange(of: proxy.size) { _, _ in
                                touchCapture = nil
                                pendingPoint = nil
                                pan = .zero
                                zoom = 1
                            }
                        if let pendingPoint {
                            Circle()
                                .stroke(Color.tronAccent, lineWidth: 3)
                                .frame(width: 36, height: 36)
                                .position(pendingPoint)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                    .clipped()
                } else if !ended && message == nil && viewNotice == nil {
                    TronSheetLoadingState(label: "Connecting to the Mac…", accent: .tronAccent)
                }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.tronPrimary.opacity(0.06))
                Text(message ?? viewNotice ?? " ")
                    .font(TronTypography.sans(size: TronTypography.sizeBodySM))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .lineLimit(2, reservesSpace: true)
                    .frame(maxWidth: .infinity)
                    .accessibilityHidden((message ?? viewNotice) == nil)
                if controlling && !ended {
                    HStack(spacing: TronSpacing.md) {
                        TronPrimaryActionButton(title: "Hand Back", systemImage: "arrow.uturn.backward", isEnabled: requestedEnd == nil && !ending && !deferredHandBack) {
                            Task { await finish(handBack: true) }
                        }
                        TronPrimaryActionButton(title: "Stop", systemImage: "stop.fill", isEnabled: requestedEnd != "stop" && !ending, role: .destructive) {
                            Task { await finish(handBack: false) }
                        }
                    }
                }
            }
            .padding()
            .tronNavigationTitle("Computer", icon: "display")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    if ended {
                        Button("Close") { dismiss() }
                            .accessibilityIdentifier("computer-handoff.done")
                    } else if !controlling {
                        Button { let connection = model.gatewayConnectionID; Task { await start(connection) } } label: {
                            TronToolbarTextLabel("Take Over", systemImage: "cursorarrow.motionlines")
                                .font(TronTypography.buttonSM)
                                .tronToolbarAction(accent: .tronAccent)
                        }
                        .disabled(!privateHeld)
                        .accessibilityLabel("Take Over")
                        .accessibilityIdentifier("computer-handoff.take-over")
                    }
                }
            }
            .interactiveDismissDisabled(controlling && !ended)
            .onChange(of: scenePhase) { _, phase in if phase != .active { mask() } }
            .task {
                guard !Task.isCancelled, !ended else { return }
                if !privateHeld { privateHeld = TronScreenCapture.holdPrivate() }
                guard privateHeld else {
                    ended = true
                    message = "Couldn’t pause screen sharing. No control was requested."
                    return
                }
                if let pending = route.consumeClaim() {
                    claim = pending
                    await start(pending.connectionID)
                }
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
                    if !Task.isCancelled && !ended && !ending && !touching && foreground && Date().timeIntervalSince(interacted) >= 2 { await fetchFrame() }
                }
            }
            .onDisappear {
                mask()
                if privateHeld { TronScreenCapture.releasePrivate() }
                privateHeld = false
                guard !ended, !ending, foreground, let controlID else { return }
                Task { await endBestEffort(controlID) }
            }
        }
    }

    private var foreground: Bool { UIApplication.shared.applicationState == .active }

    private var current: Bool { model.selectedGatewayProfileID() == route.profileID }

    private func fetchView() async {
        guard privateHeld, current, !controlling, !ended, !isFetching else { return }
        isFetching = true
        defer { isFetching = false }
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.view",
                HandoffViewParams(sessionId: sessionID, toolCallId: toolCallID, offer: offer.generation))
            let frame = try value.decodeWire(ComputerHandoffFrame.decode)
            guard current, !controlling, !ended, foreground, frame.width > 0, frame.height > 0,
                  let data = Data(base64Encoded: frame.data), let image = UIImage(data: data) else { return }
            capture = nil
            frameSize = CGSize(width: frame.width, height: frame.height)
            frameImage = image
            viewNotice = nil
        } catch {
            guard !controlling, !ended else { return }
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

    private func start(_ connection: Int?) async {
        guard !controlling, !ended else { return }
        controlling = true
        viewNotice = nil
        mask()
        takenAt = Date()
        do {
            guard let connection, model.gatewayConnectionID == connection,
                  current, foreground, scenePhase == .active, privateHeld, !Task.isCancelled else { throw GatewayClient.LiveError.ended }
            connectionID = connection
            let result: JSONValue = try await model.client.requestValue("computer.handoff.start",
                HandoffStartParams(commandId: UUID().uuidString, sessionId: sessionID, toolCallId: toolCallID, offer: offer.generation), expectedEpochID: connection)
            let id = try result.decodeWire(ComputerHandoffStarted.decode).controlId
            guard privateHeld, current, model.gatewayConnectionID == connection, foreground, !Task.isCancelled else {
                await endBestEffort(id)
                throw GatewayClient.LiveError.ended
            }
            controlID = id
            if let reason = requestedEnd {
                requestedEnd = nil
                await finish(handBack: reason == "handBack")
                return
            }
            await fetchFrame()
        } catch { stopControl("Take Over wasn’t confirmed. Check the current offer before trying again.") }
    }

    private func fetchFrame() async {
        guard let controlID, let connectionID, !ended, !ending, !isFetching, !isSending, foreground else { return }
        isFetching = true
        defer { isFetching = false }
        do {
            let value: JSONValue = try await model.client.requestValue("computer.handoff.frame", HandoffFrameParams(controlId: controlID), expectedEpochID: connectionID)
            let frame = try value.decodeWire(ComputerHandoffFrame.decode)
            guard current, !ended, self.controlID == controlID, foreground, frame.width > 0, frame.height > 0,
                  let data = Data(base64Encoded: frame.data), let image = UIImage(data: data) else { throw GatewayClient.LiveError.ended }
            let held = heldTap, unchanged = frame.data == shownData
            heldTap = nil
            capture = frame.capture
            frameSize = CGSize(width: frame.width, height: frame.height)
            interactive = frame.interactive
            frameImage = image
            shownData = frame.data
            frameFailures = 0
            if let held {
                if held.data == frame.data, var rebound = held.input.objectValue {
                    rebound["capture"] = .string(frame.capture)
                    Task { dispatch(.object(rebound)) }
                } else { clearPending(Self.changed) }
            } else if !unchanged && !isSending {
                pendingPoint = nil
                if message == Self.sent { message = nil }
            }
            if let takenAt {
                self.takenAt = nil
                await model.appLog.recordCausal(name: "computer.handoff.takeover-to-frame", outcome: "shown", durationMilliseconds: Int(Date().timeIntervalSince(takenAt) * 1000))
            }
            if let inputAt, !unchanged {
                self.inputAt = nil
                await model.appLog.recordCausal(name: "computer.handoff.tap-to-changed-frame", outcome: "applied", durationMilliseconds: Int(Date().timeIntervalSince(inputAt) * 1000))
            }
        } catch {
            if ended || ending { return }
            if heldTap != nil {
                heldTap = nil
                clearPending("Not sent. Check the screen first.")
            }
            mask()
            frameFailures += 1
            if frameFailures >= 5 || (error as? GatewayFailure)?.message.contains("does not have control") == true { stopControl() }
        }
    }

    private var accepting: Bool { !ended && !ending && !deferredHandBack && requestedEnd == nil }

    private func send(_ input: JSONValue, at point: CGPoint) {
        guard controlID != nil, current, accepting, !isSending, heldTap == nil else { return }
        pendingPoint = point
        tappedAt = Date()
        message = Self.sending
        if isFetching {
            heldTap = (input, point, shownData)
            return
        }
        dispatch(input)
    }

    private func dispatch(_ input: JSONValue) {
        guard let controlID, let connectionID, current, accepting else { return clearPending(ended ? message : nil) }
        guard input.objectValue?["capture"]?.stringValue == capture else { return clearPending(Self.changed) }
        isSending = true
        capture = nil
        inputAt = tappedAt
        Task {
            var notice = Self.uncertain, sent = true
            do {
                let value: JSONValue = try await model.client.requestValue("computer.handoff.input",
                    HandoffInputParams(commandId: UUID().uuidString, controlId: controlID, input: input), expectedEpochID: connectionID)
                if try value.decodeWire(ComputerHandoffInputResult.decode).outcome == .completed { notice = Self.sent }
            } catch where Self.notSent(error) {
                notice = "Not sent. Check the screen first."
                sent = false
            } catch {}
            isSending = false
            let handBack = deferredHandBack
            deferredHandBack = false
            guard current, !ended, !ending, self.controlID == controlID else { return }
            if notice == Self.uncertain { stopControl(notice); return }
            if !sent { pendingPoint = nil }
            message = notice
            if handBack {
                await finish(handBack: true)
                return
            }
            await fetchFrame()
        }
    }

    private func clearPending(_ notice: String?) {
        pendingPoint = nil
        message = notice
    }

    private static let sending = "Sending…"
    private static let sent = "Sent. Updating the screen…"
    private static let changed = "Not sent: the screen changed while you touched it."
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
        heldTap = nil
        if handBack && isSending {
            deferredHandBack = true
            message = "Handing back after the last tap…"
            return
        }
        deferredHandBack = false
        guard !ending else { return }
        ending = true
        defer { ending = false }
        let inFlight = isSending
        var lost = false, unconfirmed = false
        if handBack { message = "Checking the target…" }
        if let controlID, let connectionID, !ended {
            do {
                let _: JSONValue = try await model.client.requestValue("computer.handoff.end",
                    HandoffEndParams(commandId: UUID().uuidString, controlId: controlID, reason: handBack ? "handBack" : "stop"), expectedEpochID: connectionID)
            } catch {
                lost = (error as? GatewayFailure)?.message.contains("does not have control") == true
                unconfirmed = !lost
                if handBack && !lost { await endBestEffort(controlID) }
            }
        }
        ended = true
        if handBack && !lost && !unconfirmed {
            capture = nil
            pendingPoint = nil
            lastView = frameImage != nil
        } else {
            mask()
        }
        message = lost ? "Control had already ended. Check the chat."
            : handBack && unconfirmed ? "Return unconfirmed. Check the chat; don’t repeat the last step."
            : handBack ? "Handed back to Tron."
            : unconfirmed ? "Stop may not have reached the Mac. Control ends within 15 seconds."
            : inFlight ? "Stopped. The last tap may have been sent."
            : "Stopped. Tron will not continue this step."
        if let claim, !(claim.isChromeChat && lastView), let message { model.postNotice(message) }
    }

    private func endBestEffort(_ id: String) async {
        guard let connectionID else { return }
        do {
            let _: JSONValue = try await model.client.requestValue("computer.handoff.end",
                HandoffEndParams(commandId: UUID().uuidString, controlId: id, reason: "stop"), expectedEpochID: connectionID)
        } catch {}
    }

    private func mask() {
        lastView = false
        frameImage = nil
        capture = nil
        heldTap = nil
        shownData = nil
        pendingPoint = nil
    }

    private func stopControl(_ notice: String = "Control ended. Check the chat.") {
        guard !ended else { return }
        ended = true
        mask()
        message = notice
        if claim != nil { model.postNotice(notice) }
        if let controlID { Task { await endBestEffort(controlID) } }
    }
}
