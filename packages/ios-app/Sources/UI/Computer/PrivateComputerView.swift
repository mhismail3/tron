#if TRON_PRIVATE_COMPUTER
import SwiftUI
import TronMobileCore

struct PrivateRehearsalButton: View {
    @Environment(AppModel.self) private var model
    @PresentationState private var rehearsing = false

    var body: some View {
        if model.gatewayInfo?.gatewayChannel == "dev", model.gatewayInfo?.capabilities.contains("computer-private-synthetic.v1") == true {
            Button("Rehearse Private Computer") { rehearsing = true }
                .accessibilityIdentifier("decision-private-rehearsal")
                .tronManagedSheet(isPresented: $rehearsing, identity: "decision.private-rehearsal") {
                    PrivateComputerView()
                }
        }
    }
}

private struct PrivateComputerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.isSceneCaptured) private var captured
    @PresentationState private var held = false
    @PresentationState private var epoch: Int?
    @PresentationState private var control: String?
    @PresentationState private var status = "Waiting"
    @PresentationState private var channel: PrivateSurfaceChannel?
    @PresentationState private var frame: UIImage?
    @PresentationState private var ticket = ""
    @PresentationState private var entry = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Text("Synthetic only · Verify fixture-channel").font(.headline)
                Text("Mac WebKit · 127.0.0.1 · No real credentials").font(.caption)
                Text(status)
                if status == "Waiting" {
                    Button("Take Over") { status = "Opening"; Task { await begin() } }
                        .disabled(!held || captured || phase != .active).accessibilityIdentifier("computer-handoff.take-over")
                } else if status == "Returned" || status == "Stopped" {
                    Button("Done") { dismiss() }.accessibilityIdentifier("private.done")
                } else {
                    if let frame, let sample, phase == .active, !captured {
                        Image(uiImage: frame).resizable().scaledToFit().privacySensitive().accessibilityLabel("Private Mac form").accessibilityIdentifier("private.frame")
                        Text("Test value: \(sample)")
                        SecureField("Private entry", text: $entry)
                            .autocorrectionDisabled().textInputAutocapitalization(.never).textFieldStyle(.roundedBorder)
                            .accessibilityIdentifier("private.entry").id(ticket)
                        Button("Submit") { submit() }.disabled(entry != sample)
                    } else if status == "Ready to return" {
                        Button("Hand Back") { submit() }
                    }
                    Button("Stop") { stop() }
                }
            }
            .padding()
            .navigationTitle("Computer")
            .interactiveDismissDisabled(control != nil || status == "Opening")
            .onAppear { if !held { held = TronScreenCapture.holdPrivate() } }
            .onChange(of: model.gatewayConnectionID) { stop() }
            .onChange(of: model.selectedGatewayProfileID()) { stop() }
            .onChange(of: phase) { _, new in if new != .active { stop() } }
            .onChange(of: captured) { _, active in if active { stop() } }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.userDidTakeScreenshotNotification)) { _ in stop() }
            .onDisappear(perform: retire)
            .onPresentationRetire(perform: retire)
            .task(id: control) {
                guard let id = control else { return }
                do {
                    while control == id {
                        try await Task.sleep(for: .seconds(4))
                        _ = try await request("keep", id: id)
                    }
                } catch { if control == id { stop() } }
            }
        }
    }

    private var sample: String? {
        switch status {
        case "Account": "orchid2476"
        case "Passphrase": "violet917"
        case "Ready to return": ""
        default: nil
        }
    }

    private func request(_ operation: String, id: String, box: String = "", peer: String = "") async throws -> JSONValue {
        guard held, !captured, control == id, let epoch, phase == .active, TronScreenCapture.privateControls > 0,
              TronScreenCapture.capture() == nil else { throw SurfaceFailure.refused }
        let result: JSONValue = try await model.client.requestValue("computer.private.exchange", ["controlId": id, "operation": operation,
            "box": box, "peer": peer, "commandId": UUID().uuidString], expectedEpochID: epoch)
        guard control == id, held, !captured, phase == .active else { throw SurfaceFailure.refused }
        guard result.objectValue?["ready"]?.boolValue == true else { return result }
        let frame: JSONValue = try await model.client.requestValue("computer.private.frame", ["controlId": id], expectedEpochID: epoch)
        guard control == id, held, !captured, phase == .active else { throw SurfaceFailure.refused }
        return frame
    }

    private func begin() async {
        guard let connection = await model.client.activeConnectionID(), model.gatewayConnectionID == connection,
              model.gatewayInfo?.gatewayChannel == "dev", model.gatewayInfo?.capabilities.contains("computer-private-synthetic.v1") == true,
              status == "Opening", held, !captured, phase == .active else { stop(); return }
        do {
            let start: JSONValue = try await model.client.requestValue("computer.private.start",
                ["operation": "rehearse", "commandId": UUID().uuidString], expectedEpochID: connection)
            guard let id = start.objectValue?["controlId"]?.stringValue else { throw SurfaceFailure.refused }
            epoch = connection
            control = id
            guard status == "Opening", let offer = start.objectValue?["offer"]?.stringValue else { throw SurfaceFailure.refused }
            let key = PrivateSurfaceChannel.Key()
            let result = try await request("open", id: id, peer: key.publicKey.rawRepresentation.base64EncodedString())
            guard let parts = result.objectValue?["box"]?.stringValue?.components(separatedBy: ":"), parts.count == 3 else { throw SurfaceFailure.refused }
            channel = try PrivateSurfaceChannel(key: key, peer: parts[1], control: id, offer: offer, challenge: parts[0])
            try show(parts[2], expecting: "account")
        } catch { stop() }
    }

    private func show(_ box: String, expecting stage: String) throws {
        guard let message = try channel?.open(box), message["stage"] == stage, let next = message["ticket"], UUID(uuidString: next) != nil else { throw SurfaceFailure.refused }
        ticket = next
        if stage == "return" { status = "Ready to return"; return }
        guard let encoded = message["frame"], let data = Data(base64Encoded: encoded), let image = UIImage(data: data) else { throw SurfaceFailure.refused }
        frame = image
        status = stage == "account" ? "Account" : "Passphrase"
    }

    private func submit() {
        guard held, !captured, phase == .active, let id = control, let channel, !ticket.isEmpty,
              let sample, entry == sample else { stop(); return }
        let stage = status == "Account" ? "account" : status == "Passphrase" ? "secret" : "return"
        let box = try? channel.seal(["stage": stage, "ticket": ticket, "value": sample])
        clearInput()
        status = "Checking"
        Task {
            do {
                guard let box else { throw SurfaceFailure.refused }
                let result = try await request(stage == "return" ? "return" : "enter", id: id, box: box)
                if stage == "return" {
                    self.channel = nil
                    control = nil
                    status = result.objectValue?["verified"]?.boolValue == true ? "Returned" : "Stopped"
                    return
                }
                guard let next = result.objectValue?["box"]?.stringValue else { throw SurfaceFailure.refused }
                try show(next, expecting: stage == "account" ? "secret" : "return")
            } catch { stop() }
        }
    }

    private func clearInput() { entry = ""; ticket = ""; frame = nil }

    private func retire() {
        stop()
        if held { TronScreenCapture.releasePrivate(); held = false }
    }

    private func stop() {
        clearInput()
        channel = nil
        status = "Stopped"
        guard let id = control, let epoch else { return }
        control = nil
        Task {
            let _: JSONValue? = try? await model.client.requestValue("computer.handoff.end", ["controlId": id, "reason": "stop", "commandId": UUID().uuidString], expectedEpochID: epoch)
        }
    }
}
#endif
