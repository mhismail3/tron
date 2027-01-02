import AVKit
import SwiftUI
import TronMobileCore

enum DecisionPresentation {
    static let cornerRadius: CGFloat = 18

    static func prose(_ text: String) -> Text {
        guard text.range(of: "https://", options: .caseInsensitive) != nil else { return Text(text) }
        let links = #/(?i)\[([^\[\]\n]+)\]\((https:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)\)|\bhttps:\/\/(?:[^\s()<>"`]|\([^\s()<>]*\))+/#
        var result = AttributedString()
        var start = text.startIndex
        for match in text.matches(of: links) {
            var target = match.2 ?? match.0
            if match.2 == nil {
                while let last = target.last, ".,;:!?‘’“”']".contains(last) { target = target.dropLast() }
            }
            guard let url = URL(string: String(target), encodingInvalidCharacters: false),
                  url.scheme?.lowercased() == "https", url.user == nil, url.password == nil, let host = url.host,
                  (1...65535).contains(url.port ?? 443),
                  host.wholeMatch(of: #/[a-zA-Z0-9.-]+/#) != nil else { continue }
            result += AttributedString(text[start..<match.range.lowerBound])
            let destination = host + (url.port.map { ":\($0)" } ?? "")
            var link = AttributedString(match.1.map { "\($0) (\(destination))" } ?? String(target))
            link.link = url
            link.underlineStyle = .single
            result += link
            start = match.2 == nil ? target.endIndex : match.range.upperBound
        }
        result += AttributedString(text[start...])
        return Text(result)
    }

    @MainActor static func cardShape(fitted: Bool) -> AnyShape {
        guard fitted, TronSheetStage.isEnabled else { return TronSurfaceShape.resolve(cornerRadius: cornerRadius, inFittedSheet: fitted) }
        let bottom = TronSheetStage.surfaceBottomRadius(minimum: cornerRadius)
        return AnyShape(UnevenRoundedRectangle(cornerRadii: RectangleCornerRadii(topLeading: cornerRadius, bottomLeading: bottom,
                                                                                 bottomTrailing: bottom, topTrailing: cornerRadius), style: .continuous))
    }

    static func color(_ category: DecisionCategory) -> Color {
        switch category {
        case .taste: .tronPurple
        case .land: .tronSuccess
        case .spend, .publish, .delete, .delivery, .access, .personal: .tronAmber
        case .deviceTest, .handsOn: .tronBlue
        default: .tronPrimary
        }
    }

    static func label(_ category: DecisionCategory) -> String {
        switch category {
        case .deviceTest: "Device test"
        case .handsOn: "Hands-on"
        default: category.rawValue.prefix(1).uppercased() + category.rawValue.dropFirst()
        }
    }

    static func poster(_ decision: Decision) -> String {
        decision.poster.taskId ?? (decision.kind == .tap || decision.kind == .rule ? "Change card" : "A chat")
    }

    static func cardBacked(_ decision: Decision) -> Bool { decision.kind == .tap || decision.kind == .rule }
    static func invitation(_ decision: Decision) -> Bool {
        decision.pattern == "handoff:invite" && decision.category == .handsOn && decision.audience == .maintainer && !cardBacked(decision)
    }

    static func handoff(_ source: DecisionResolvedSource, for decision: Decision) -> ComputerRoute.Source? {
        guard source.kind == "handoff", source.unavailable == nil, decision.state == .open, decision.audience == .maintainer,
              let target = source.openTarget, let url = URL(string: target), url.scheme == "tron", url.host == "handoff",
              url.pathComponents.count == 3, url.pathComponents[1] == decision.poster.sessionId,
              let toolCallID = url.pathComponents.last, !toolCallID.isEmpty,
              let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems, query.count == 1,
              query[0].name == "offer", let offer = HandoffOffer(query[0].value, guide: source.excerpt) else { return nil }
        return .handoff(toolCallID: toolCallID, offer: offer)
    }

    static func swipeAnswers(_ decision: Decision) -> Bool { !cardBacked(decision) && !invitation(decision) && decision.category != .taste }
    static func needsPick(_ decision: Decision) -> Bool { !cardBacked(decision) && decision.category == .taste }

    static func emphasis(_ optionID: String, in decision: Decision, selection: String?, swipe: Double) -> Double {
        guard decision.state == .open else { return decision.answer?.optionId == optionID ? 1 : 0 }
        let swipe = min(max(swipe, 0), 1)
        let selected: Double = selection == optionID ? 1 : 0
        return optionID == decision.recommended ? max(selected, swipe) : selected * (1 - swipe)
    }

    static func waiting(_ decision: Decision) -> String? {
        guard let task = decision.waitingTask else { return nil }
        return ["Worker waiting", task.title, TronListTime.short(iso: task.since)].compactMap { $0 }.joined(separator: " · ")
    }

    static func images(_ decision: Decision) -> [String] {
        decision.evidence.compactMap { item -> String? in if case .image(let name, _, _) = item { return name }; return nil }
    }

    static func videos(_ decision: Decision) -> [DecisionVideo] {
        decision.evidence.compactMap { item -> DecisionVideo? in if case .video(let name, _, let bytes) = item { return DecisionVideo(name: name, bytes: bytes) }; return nil }
    }

    static func state(_ decision: Decision) -> String {
        switch decision.state {
        case .answered: decision.delivery?.state == .pending ? "Waiting to deliver" : "Delivered"
        case .expired: "Expired"
        case .withdrawn: "Withdrawn"
        case .superseded: "Superseded"
        case .open: "Open"
        }
    }

    static func answerTag(reversed: Bool, recommended: Bool) -> String {
        reversed ? "Reversed" : recommended ? "Recommended" : "Override"
    }

    static func answerLine(_ decision: Decision) -> String? {
        guard let answer = decision.answer else { return nil }
        let label = decision.options.first { $0.id == answer.optionId }?.label
        return [label, answer.text.map { "“\($0)”" }].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct DecisionTakeOver: View {
    private struct Scope: Equatable {
        let id: String
        let revision: Int
        let event: Int
        let profile: String
        let connection: Int
    }

    let decision: Decision
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @PresentationState private var window: ComputerRoute?
    @PresentationState private var loaded: Scope?
    @PresentationState private var source: ComputerRoute.Source?

    init(decision: Decision) {
        self.decision = decision
        _window = PresentationState(wrappedValue: nil, key: decision.id)
        _loaded = PresentationState(wrappedValue: nil, key: decision.id)
        _source = PresentationState(wrappedValue: nil, key: decision.id)
    }

    private var scope: Scope? {
        guard decision.sources.count == 1, model.connectionState == .connected,
              let profile = model.selectedGatewayProfileID(), let connection = model.gatewayConnectionID,
              model.gatewayInfo?.capabilities.contains("computer-handoff.v2") == true else { return nil }
        return Scope(id: decision.id, revision: decision.revision, event: model.decisionRevision, profile: profile, connection: connection)
    }

    var body: some View {
        Group {
            if let scope, loaded != scope {
                TronLoadingState(label: "Checking the offer…")
            } else if let scope, let source, case .handoff(_, let offer) = source {
                HandoffInstructions(offer: offer)
                TronPrimaryActionButton(title: "Take Over", systemImage: "cursorarrow.motionlines") {
                    guard window == nil, scenePhase == .active, self.scope == scope else { return }
                    window = ComputerRoute(profileID: scope.profile, sessionID: decision.poster.sessionId,
                                           source: source, claim: .init(connectionID: scope.connection, isChromeChat: false))
                }
                .accessibilityIdentifier("decision-take-over")
            } else {
                Text("No guided offer available. Control stays with Tron.")
                    .font(TronTypography.sans(size: TronTypography.sizeBody3))
                    .foregroundStyle(Color.tronTextMuted)
            }
        }
        .task(id: scope) {
            guard let scope else { loaded = nil; source = nil; return }
            let context = try? await model.decisionContext(scope.id)
            guard !Task.isCancelled, self.scope == scope else { return }
            source = context?.id == scope.id && context?.sources.count == 1
                ? context?.sources.first.flatMap { DecisionPresentation.handoff($0, for: decision) } : nil
            loaded = scope
        }
        .tronManagedSheet(item: $window, instance: decision.id, identity: { _ in "decision.handoff.\(decision.id)" }) { ComputerSheet(route: $0) }
        .onChange(of: model.gatewayConnectionID) {
            guard window != nil else { return }
            window = nil
            model.postNotice("Connection changed. Take Over again to resume a paused offer.")
        }
        .onChange(of: model.selectedGatewayProfileID()) { window = nil }
    }
}

struct DecisionCardFace: View {
    let decision: Decision
    let submitting: Bool
    @Binding var note: String
    let selection: String?
    let swipe: Double
    let stackFront: Bool
    let onInfo: () -> Void
    let onSelect: (DecisionOption) -> Void
    let onSubmit: () -> Void
    let onOpenCard: () -> Void
    @FocusState private var noteFocused: Bool
    private var showsSteps: Bool {
        decision.steps?.isEmpty == false && !DecisionPresentation.invitation(decision) && !DecisionPresentation.cardBacked(decision)
    }

    private static let indicatorWidth: CGFloat = 22
    private static let indicatorSpacing: CGFloat = 10

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            meta
            DecisionWaitingBadge(decision: decision)
            DecisionPresentation.prose(decision.question)
                .font(TronTypography.headline)
                .foregroundStyle(Color.tronPrimary)
                .accessibilityAddTraits(.isHeader)
            if !decision.context.isEmpty {
                DecisionPresentation.prose(decision.context)
                    .font(TronTypography.sans(size: TronTypography.sizeBody3))
                    .foregroundStyle(Color.tronPrimary)
            }
            if DecisionPresentation.invitation(decision) {
                if decision.state == .open { DecisionTakeOver(decision: decision) }
            } else if DecisionPresentation.cardBacked(decision) {
                Button(action: onOpenCard) {
                    Label("Review the exact card", systemImage: "checkmark.shield")
                        .font(TronTypography.buttonSM)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.tronAccent)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronAccent.opacity(0.12)))
                .disabled(decision.state != .open)
                .accessibilityIdentifier("decision-open-card-\(decision.id)")
            } else {
                if showsSteps {
                    Label("View steps", systemImage: "list.number")
                        .font(TronTypography.buttonSM)
                        .foregroundStyle(Color.tronAccent)
                        .padding(.horizontal, 12)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .background(Color.tronAccent.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                        .contentShape(Rectangle())
                        .onTapGesture(perform: onInfo)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("View steps")
                        .accessibilityAddTraits(.isButton)
                        .accessibilityAction { onInfo() }
                        .accessibilityIdentifier("decision-info-\(decision.id)")
                }
                VStack(spacing: 8) {
                    ForEach(decision.options, id: \.id) { option in optionRow(option) }
                }
                if decision.state == .open {
                    HStack(spacing: Self.indicatorSpacing) {
                        Image(systemName: "pencil").foregroundStyle(Color.tronTextMuted)
                            .frame(width: Self.indicatorWidth)
                        TextField("Add a note", text: $note, axis: .vertical)
                            .font(TronTypography.sans(size: TronTypography.sizeBody))
                            .focused($noteFocused)
                            .id(stackFront)
                            .accessibilityIdentifier("decision-note-\(decision.id)")
                    }
                    .padding(12)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronInnerFill))
                    .contentShape(Rectangle())
                    .onTapGesture { noteFocused = true }
                    if selection != nil || !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { submit }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-card-\(decision.id)")
    }

    private var meta: some View {
        HStack(spacing: 6) {
            Circle().fill(DecisionPresentation.color(decision.category)).frame(width: 6, height: 6)
            Text(DecisionPresentation.label(decision.category))
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .foregroundStyle(DecisionPresentation.color(decision.category))
            Text("· \(DecisionPresentation.poster(decision))")
                .font(TronTypography.sans(size: TronTypography.sizeBodySM))
                .foregroundStyle(Color.tronPrimary)
                .lineLimit(1)
            if DecisionPresentation.needsPick(decision) && decision.state == .open { tasteChip }
            Spacer(minLength: 4)
            if let age = TronListTime.short(iso: decision.createdAt) {
                Text(age).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronTextMuted)
            }
            if !showsSteps {
                Button(action: onInfo) {
                    Image(systemName: "info.circle")
                        .font(TronTypography.sans(size: 18))
                        .foregroundStyle(Color.tronPrimary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.vertical, -12)
                .padding(.trailing, -10)
                .accessibilityLabel("Details")
                .accessibilityIdentifier("decision-info-\(decision.id)")
            }
        }
    }

    private var tasteChip: some View {
        Label("Your call", systemImage: "paintpalette.fill")
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
            .foregroundStyle(Color.tronPurple)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(TronPillShape().fill(Color.tronPurple.opacity(0.14)))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Your call")
            .accessibilityHint("A taste decision: pick an option and submit. Swiping right does not answer it.")
            .accessibilityIdentifier("decision-taste-\(decision.id)")
    }

    private var submit: some View {
        Button(action: onSubmit) {
            HStack(spacing: 8) {
                if submitting { TronPulseLoadingIndicator(accent: Color(uiColor: .systemBackground), size: 14) }
                Text("Submit")
            }
            .font(TronTypography.buttonSM)
            .foregroundStyle(Color(uiColor: .systemBackground))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronAccent))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(submitting)
        .preference(key: DecisionEditingSubmit.self, value: noteFocused)
        .accessibilityIdentifier("decision-submit-\(decision.id)")
    }

    private func optionRow(_ option: DecisionOption) -> some View {
        let recommended = option.id == decision.recommended
        let emphasis = DecisionPresentation.emphasis(option.id, in: decision, selection: selection, swipe: swipe)
        let enabled = decision.state == .open && !submitting
        return HStack(alignment: .top, spacing: Self.indicatorSpacing) {
            ZStack {
                Image(systemName: "circle").foregroundStyle(Color.tronTextMuted).opacity(1 - emphasis)
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.tronAccent).opacity(emphasis)
            }
            .font(TronTypography.sans(size: 20))
            .frame(width: Self.indicatorWidth)
            VStack(alignment: .leading, spacing: 3) {
                Text(option.label)
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                    .foregroundStyle(Color.tronPrimary)
                (recommended
                    ? Text("Recommended").font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold)).foregroundColor(.tronPrimary)
                        + Text(" · \(option.consequence)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundColor(.tronPrimary)
                    : Text(option.consequence).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundColor(.tronPrimary))
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronAccent.opacity(0.12 * emphasis)))
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronInnerFill))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.tronAccent.opacity(0.35 * emphasis), lineWidth: 1))
        .animation(.interactiveSpring(response: 0.18, dampingFraction: 0.86), value: emphasis)
        .contentShape(Rectangle())
        .onTapGesture { if enabled { onSelect(option) } }
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(enabled ? .isButton : [])
        .accessibilityAction { if enabled { onSelect(option) } }
        .accessibilityLabel(recommended ? "\(option.label), recommended" : option.label)
        .accessibilityValue(option.consequence)
        .accessibilityAddTraits(emphasis >= 1 ? .isSelected : [])
        .accessibilityIdentifier("decision-option-\(decision.id)-\(option.id)")
    }
}

struct DecisionWaitingBadge: View {
    let decision: Decision

    var body: some View {
        if let text = DecisionPresentation.waiting(decision) {
            HStack(spacing: 6) {
                Image(systemName: "hourglass").accessibilityHidden(true)
                Text(text).lineLimit(2)
            }
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
            .foregroundStyle(Color.tronAmber)
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(TronPillShape().fill(Color.tronAmber.opacity(0.14)))
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("decision-waiting-\(decision.id)")
        }
    }
}

struct DecisionBlocksLine: View {
    let decision: Decision

    var body: some View {
        if decision.waitingTask != nil {
            Label { DecisionPresentation.prose(decision.blocks.text) } icon: { Image(systemName: "pause.circle") }
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAmber)
        } else {
            DecisionPresentation.prose("Blocks: \(decision.blocks.text)")
                .font(TronTypography.sans(size: TronTypography.sizeBody3))
                .foregroundStyle(Color.tronPrimary)
        }
    }
}

struct DecisionEvidenceImages: View {
    let decision: Decision
    @State private var loaded: [String: UIImage] = [:]
    @State private var failed: Set<String> = []
    @State private var preview: Preview?

    private struct Preview: Identifiable {
        let id: String
        let images: [(name: String, image: UIImage)]
    }

    var body: some View {
        let names = DecisionPresentation.images(decision)
        VStack(spacing: 8) {
            ForEach(names, id: \.self) { name in
                DecisionEvidenceImage(decisionID: decision.id, name: name, image: $loaded[name], failed: Binding(
                    get: { failed.contains(name) }, set: { if $0 { failed.insert(name) } })) {
                    guard names.allSatisfy({ loaded[$0] != nil || failed.contains($0) }) else { return }
                    preview = Preview(id: name, images: names.compactMap { name in loaded[name].map { (name, $0) } })
                }
            }
        }
        .tronManagedSheet(item: $preview, instance: decision.id, identity: { "decision.evidence.\(decision.id).\($0.id)" }) { request in
            AttachmentImagePreviewSheet(pages: request.images.map {
                AttachmentImagePage(id: $0.name, source: .local($0.image), title: "Evidence", accessibilityLabel: "Evidence image")
            }, selection: request.id)
        }
    }
}

private struct DecisionEvidenceImage: View {
    @Environment(AppModel.self) private var model
    let decisionID: String
    let name: String
    @Binding var image: UIImage?
    @Binding var failed: Bool
    let onOpen: () -> Void

    var body: some View {
        if !failed {
            Button { if image != nil { onOpen() } } label: {
                DecisionEvidenceTile {
                    if let image {
                        Image(uiImage: image).resizable().scaledToFill()
                    } else {
                        TronLoadingPlaceholder(label: "Loading evidence image") { Color.tronSurfaceElevated }
                    }
                }
            }
            .buttonStyle(.plain)
            .task(id: "\(decisionID)/\(name)") {
                guard image == nil else { return }
                if let file = try? await model.decisionEvidence(decisionID, name: name),
                   let data = Data(base64Encoded: file.data), let loaded = UIImage(data: data) {
                    image = loaded
                } else {
                    failed = true
                }
            }
            .accessibilityAddTraits(.isImage)
            .accessibilityLabel("Evidence image")
            .accessibilityHint("Opens full size")
            .accessibilityIdentifier(image == nil ? "" : "decision-evidence-loaded")
        }
    }
}

private struct DecisionEvidenceTile<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        Color.tronSurfaceElevated
            .frame(maxWidth: .infinity)
            .frame(height: 200)
            .overlay { ZStack { content() } }
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
    }
}

struct DecisionVideo: Hashable {
    let name: String
    let bytes: Int
}

private struct DecisionVideoClip {
    let url: URL
    let poster: UIImage
    let duration: String
}

struct DecisionEvidenceVideo: View {
    @Environment(AppModel.self) private var model
    let decisionID: String
    let video: DecisionVideo
    @State private var clip: DecisionVideoClip?
    @State private var failed = false

    var body: some View {
        Button { if let clip { Self.play(clip.url) } } label: {
            DecisionEvidenceTile {
                if let clip {
                    Image(uiImage: clip.poster).resizable().scaledToFill()
                } else if !failed {
                    TronLoadingPlaceholder(label: "Loading evidence video") { Color.tronSurfaceElevated }
                }
                if failed {
                    Label("Video unavailable", systemImage: "exclamationmark.triangle")
                        .font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundStyle(Color.tronTextMuted)
                } else {
                    Image(systemName: "play.fill").font(.system(size: 22, weight: .semibold)).foregroundStyle(.white)
                        .frame(width: 52, height: 52).background(.black.opacity(0.45), in: Circle())
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if let clip {
                    Text(clip.duration).font(TronFont.mono(12, weight: .semibold)).foregroundStyle(.white)
                        .padding(.horizontal, 7).padding(.vertical, 3).background(.black.opacity(0.55), in: Capsule()).padding(8)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(failed ? "Video unavailable" : clip.map { "Evidence video, \($0.duration)" } ?? "Loading evidence video")
        .accessibilityHint(clip == nil ? "" : "Plays full screen")
        .accessibilityIdentifier(failed ? "decision-evidence-video-failed" : clip == nil ? "" : "decision-evidence-video")
        .task(id: "\(decisionID)/\(video.name)") {
            guard clip == nil, !failed else { return }
            do { clip = try await load() } catch { if !(error is CancellationError) { failed = true } }
        }
    }

    private func load() async throws -> DecisionVideoClip {
        let url = FileManager.default.temporaryDirectory.appending(path: "decision-evidence-\(decisionID)-\((video.name as NSString).lastPathComponent)")
        if (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) != video.bytes {
            var chunks: [String] = []
            var count = 0
            while count < video.bytes {
                let file = try await model.decisionEvidence(decisionID, name: video.name, offset: count)
                chunks.append(file.data)
                count += file.data.count / 4 * 3 - file.data.suffix(2).filter { $0 == "=" }.count
                if file.data.isEmpty { throw URLError(.cannotDecodeContentData) }
            }
            try Task.checkCancellation()
            try await Task.detached {
                var data = Data(capacity: count)
                for chunk in chunks {
                    guard let bytes = Data(base64Encoded: chunk) else { throw URLError(.cannotDecodeContentData) }
                    data.append(bytes)
                }
                try data.write(to: url, options: .atomic)
            }.value
        }
        let asset = AVURLAsset(url: url)
        let length = try await asset.load(.duration).seconds
        let seconds = length.isFinite ? max(0, Int(length.rounded())) : 0
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 1200, height: 1200)
        let (frame, _) = try await generator.image(at: .zero)
        return DecisionVideoClip(url: url, poster: UIImage(cgImage: frame), duration: "\(seconds / 60):" + (seconds % 60 < 10 ? "0" : "") + "\(seconds % 60)")
    }

    private static func play(_ url: URL) {
        guard var presenter = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first?.rootViewController else { return }
        while let next = presenter.presentedViewController, !next.isBeingDismissed { presenter = next }
        let controller = AVPlayerViewController()
        controller.player = AVPlayer(url: url)
        controller.modalPresentationStyle = .fullScreen
        presenter.present(controller, animated: true) { controller.player?.play() }
    }
}

struct DecisionSurface<Content: View>: View {
    var height: CGFloat? = nil
    @ViewBuilder let content: () -> Content
    @Environment(\.tronSheetFitsContent) private var fits

    var body: some View {
        let shape = DecisionPresentation.cardShape(fitted: fits)
        content()
            .transaction { $0.animation = nil }
            .padding(18)
            .frame(height: height, alignment: .top)
            .clipShape(shape)
            #if HOSTED_TEST
            .background { Color.clear.accessibilityElement().accessibilityIdentifier(fits ? "tron-sheet-surface.concentric" : "tron-sheet-surface") }
            #endif
            .background(shape.fill(Color.tronSurface))
            .overlay(shape.stroke(Color.tronTextMuted.opacity(0.15), lineWidth: 0.5))
            .shadow(color: .black.opacity(0.10), radius: 14, y: 6)
    }
}
